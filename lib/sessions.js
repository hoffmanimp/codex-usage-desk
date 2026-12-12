'use strict';
const crypto = require('node:crypto');
const { AgentDirectory } = require('./agents');
const { dayKey, dayStart } = require('./metrics');
const { timingLimits, screenTiming } = require('./timing');
const { valid, createMetrics, addMetrics, mergeMetrics, finishMetrics, explainCharge, createFees, addFees, finishFees } = require('./session-metrics');

const PAGE_SIZE = 8, DETAIL_PAGE_SIZE = 15;
class SessionError extends Error { constructor(code) { super(code); this.code = code; } }

function conversationRoot(id, lookup) {
  const chain = [], seen = new Map(); let current = id;
  for (let depth = 0; depth < 100; depth++) {
    if (seen.has(current)) return { id: chain.slice(seen.get(current)).sort()[0], incomplete: true };
    seen.set(current, chain.length); chain.push(current);
    const agent = lookup(current);
    if (!agent.parentId) return { id: current, incomplete: agent.kind === 'subagent' || chain.length > 1 && agent.kind === 'unknown' };
    current = agent.parentId;
  }
  return { id, incomplete: true };
}

class SessionAnalytics {
  constructor(db, options = {}) {
    this.db = db; this.home = options.home;
    this.now = options.now || Date.now; this.yieldControl = options.yieldControl || (() => new Promise(resolve => setImmediate(resolve)));
    this.chunkSize = options.chunkSize || 160; this.maxDetailRows = options.maxDetailRows || 20000;
    this.timeoutMs = options.timeoutMs || 5000;
    this.revision = 0; this.priceRevision = 0; this.versions = new Map();
    this.snapshots = new Map(); this.latest = new Map(); this.pending = new Map(); this.queue = Promise.resolve(); this.queued = 0;
    this.closed = false;
    this.agents = new AgentDirectory(db, { ...options, yieldControl: this.yieldControl, onChange: () => this.changed() });
    this.maxRow = db.prepare('SELECT MAX(rowid) AS value FROM responses');
    this.newTimings = db.prepare('SELECT data FROM responses WHERE rowid>? AND rowid<=? AND json_valid(data) ORDER BY rowid');
    this.timingGroups = new Map();
    this.threadIds = db.prepare("SELECT DISTINCT json_extract(data,'$.thread') AS thread FROM responses WHERE at>=? AND at<=? AND rowid<=? AND json_valid(data)");
    this.batch = db.prepare(`SELECT r.rowid AS sequence,r.at,r.data,c.amount,c.data AS charge
      FROM responses r LEFT JOIN charges c ON c.id=r.id
      WHERE r.at>=? AND r.at<=? AND r.rowid<=? AND (r.at>? OR r.rowid>?)
      ORDER BY r.at,r.rowid LIMIT ?`);
  }
  changed() { this.revision++; }
  // Share one bounded reference across live windows, recent rows and sessions.
  // A snapshot retains its own limits while a concurrent scan admits new rows.
  speedLimits(limit = this.maxRow.get().value || 0) {
    const previous = this.timingSnapshot?.limit ?? 0;
    if (!this.timingSnapshot || previous !== limit) {
      if (limit < previous) this.timingGroups.clear();
      const rows = this.newTimings.iterate(limit < previous ? 0 : previous, limit);
      const bounds = timingLimits(rows.map(row => JSON.parse(row.data)), this.timingGroups);
      this.timingSnapshot = { limit, bounds };
    }
    return this.timingSnapshot.bounds;
  }
  setPrices(versions) { this.versions = new Map(versions.map(v => [v.id, v])); this.priceRevision++; }
  close() { this.closed = true; this.agents.close(); }

  prune() {
    const now = this.now();
    for (const [id, snapshot] of this.snapshots) if (now - snapshot.accessedAt > 10 * 60000) this.snapshots.delete(id);
    const details = [...this.snapshots.values()].filter(s => s.kind === 'detail').sort((a, b) => a.accessedAt - b.accessedAt);
    while (details.length > 2) this.snapshots.delete(details.shift().id);
    while (this.snapshots.size > 8) {
      const oldest = [...this.snapshots.values()].sort((a, b) => a.accessedAt - b.accessedAt)[0];
      this.snapshots.delete(oldest.id);
    }
    for (const [key, id] of this.latest) if (!this.snapshots.has(id)) this.latest.delete(key);
  }

  async build(kind, days, threadId, scope) {
    if (this.closed) throw new SessionError('unavailable');
    const startedAt = performance.now(), now = this.now(), fromMs = dayStart(now) - (days - 1) * 86400000;
    const revision = this.revision, priceRevision = this.priceRevision, versions = this.versions;
    const limit = this.maxRow.get().value || 0;
    const bounds = this.speedLimits(limit);
    const ids = this.threadIds.all(fromMs, now, limit).map(r => r.thread).filter(id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(id));
    await this.agents.read(threadId ? [...ids, threadId] : ids);
    const metadata = new Map(), lookup = id => {
      if (!metadata.has(id)) metadata.set(id, this.agents.get(id));
      return metadata.get(id);
    };
    const roots = new Map([...ids, ...(threadId ? [threadId] : [])].map(id => [id, conversationRoot(id, lookup)]));
    const selected = scope === 'conversation' && threadId ? roots.get(threadId).id : threadId;
    const sessions = new Map(), models = new Map(), rows = [], fees = createFees();
    let cursorAt = fromMs, cursorRow = 0, scanned = 0, invalid = 0;
    while (limit) {
      if (this.closed) throw new SessionError('unavailable');
      if (performance.now() - startedAt > this.timeoutMs) throw new SessionError('query_budget');
      const batch = this.batch.all(cursorAt, now, limit, cursorAt, cursorRow, this.chunkSize);
      if (!batch.length) break;
      for (const entry of batch) {
        scanned++;
        let r, charge;
        try { r = JSON.parse(entry.data); charge = entry.charge ? JSON.parse(entry.charge) : null; }
        catch { invalid++; continue; }
        if (typeof r.id !== 'string' || typeof r.thread !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(r.thread)
          || ![r.at, r.input, r.cached, r.output].every(valid) || r.cached > r.input
          || r.reasoning != null && !valid(r.reasoning) || r.written != null && (!valid(r.written) || r.written + r.cached > r.input)) { invalid++; continue; }
        r = screenTiming(r, bounds);
        if (charge) charge = { ...charge, amount: entry.amount };
        const session = sessions.get(r.thread) || { id: r.thread, project: '', metrics: createMetrics() };
        if (!session.metrics.lastAt || r.at >= session.metrics.lastAt) session.project = r.project || session.project;
        addMetrics(session.metrics, r, charge); sessions.set(r.thread, session);
        if (kind === 'detail' && (scope === 'conversation' ? roots.get(r.thread)?.id === selected : r.thread === selected)) {
          if (rows.length >= this.maxDetailRows) throw new SessionError('detail_too_large');
          const model = models.get(r.model || 'unknown') || createMetrics();
          addMetrics(model, r, charge); models.set(r.model || 'unknown', model);
          addFees(fees, charge, versions);
          // The response view is immutable while paging. Only numeric/routing
          // fields from our ledger are retained, never original message bodies.
          rows.push({ id: r.id, thread: r.thread, at: r.at, model: r.model, tier: r.tier, input: r.input, cached: r.cached,
            written: r.written, output: r.output, reasoning: r.reasoning, duration: r.duration, stream: r.stream,
            streamReason: r.streamReason, timingBasis: r.timingBasis, charge });
        }
      }
      const last = batch.at(-1); cursorAt = last.at; cursorRow = last.sequence;
      await this.yieldControl();
    }
    const own = [...sessions.values()].map(s => this.agents.label({ id: s.id, project: s.project, ...finishMetrics(s.metrics) }));
    const byId = new Map(own.map(s => [s.id, s]));
    let values = own;
    if (scope === 'conversation') {
      const groups = new Map();
      for (const s of sessions.values()) {
        const root = roots.get(s.id) || { id: s.id, incomplete: true };
        const group = groups.get(root.id) || { id: root.id, project: '', metrics: createMetrics(), members: [], incomplete: root.incomplete };
        if (!group.project || s.id === root.id) group.project = s.project;
        mergeMetrics(group.metrics, s.metrics); group.members.push(s.id); groups.set(root.id, group);
      }
      values = [...groups.values()].map(g => ({ ...this.agents.label({ id: g.id, project: g.project, ...finishMetrics(g.metrics) }),
        memberIds: g.members, agentCount: g.members.length, ownershipIncomplete: g.incomplete,
        search: g.members.map(id => { const s = byId.get(id); return [s.title, s.id, s.project, s.agent.path, s.agent.nickname, s.agent.role].filter(Boolean).join(' '); }).join(' ') }));
    }
    if (kind === 'detail' && !values.some(s => s.id === selected)) throw new SessionError('not_found');
    const snapshot = { id: crypto.randomUUID(), kind, days, threadId, selected, scope, from: dayKey(fromMs), through: dayKey(now), capturedAt: now,
      accessedAt: this.now(), revision, priceRevision, scanned, invalid, sessions: values, versions, agents: own.length };
    if (kind === 'detail') {
      const related = id => ({ ...(byId.get(id) || this.agents.label({id, project: ''})), available: byId.has(id) });
      const parentId = lookup(threadId).parentId;
      snapshot.relations = { parent: parentId ? related(parentId) : null,
        children: this.agents.children(threadId).map(related),
        conversation: related(roots.get(threadId).id),
        members: scope === 'conversation' ? values.find(s => s.id === selected).memberIds.map(related) : [] };
      for (const row of rows) row.sessionTitle = byId.get(row.thread)?.title;
      snapshot.rows = rows.reverse(); snapshot.fees = finishFees(fees);
      snapshot.models = [...models].map(([name, metrics]) => ({ name, ...finishMetrics(metrics) })).sort((a, b) => b.tokens - a.tokens);
    }
    this.snapshots.set(snapshot.id, snapshot); this.prune();
    return snapshot;
  }

  async snapshot(query) {
    this.prune();
    const { kind, days, id: threadId, view, fresh } = query, scope = query.scope || 'conversation';
    if (view) {
      const previous = this.snapshots.get(view);
      if (!previous || previous.kind !== kind || previous.days !== days || previous.scope !== scope || (kind === 'detail' && previous.threadId !== threadId)) throw new SessionError('expired');
      previous.accessedAt = this.now(); return previous;
    }
    const key = `${kind}:${scope}:${days}:${dayKey(this.now())}:${threadId || ''}`;
    const previous = this.snapshots.get(this.latest.get(key));
    if (previous && ((!fresh && previous.revision === this.revision && previous.priceRevision === this.priceRevision && this.now() - previous.capturedAt < 60000)
      || this.now() - previous.capturedAt < (fresh ? 1000 : 15000))) {
      previous.accessedAt = this.now(); return previous;
    }
    if (this.pending.has(key)) return this.pending.get(key);
    if (this.queued >= 4) throw new SessionError('busy');
    this.queued++;
    const task = this.queue.catch(() => {}).then(() => this.build(kind, days, threadId, scope));
    this.queue = task.catch(() => {});
    this.pending.set(key, task);
    try { const result = await task; this.latest.set(key, result.id); return result; }
    finally { this.queued--; this.pending.delete(key); }
  }

  async query(query) {
    const snapshot = await this.snapshot(query);
    const common = { view: snapshot.id, scope: snapshot.scope, days: snapshot.days, from: snapshot.from, through: snapshot.through, capturedAt: snapshot.capturedAt, invalid: snapshot.invalid };
    const publicSession = ({ search, ...s }) => s;
    if (query.kind === 'detail') {
      const pages = Math.max(1, Math.ceil(snapshot.rows.length / DETAIL_PAGE_SIZE));
      const page = Math.min(query.page || 0, pages - 1);
      return { ...common, session: publicSession(snapshot.sessions.find(s => s.id === snapshot.selected)), relations: snapshot.relations, models: snapshot.models, fees: snapshot.fees,
        page, pages, pageSize: DETAIL_PAGE_SIZE, rows: snapshot.rows.slice(page * DETAIL_PAGE_SIZE, (page + 1) * DETAIL_PAGE_SIZE).map(r => {
          const { charge, ...record } = r;
          return { ...record, pricing: charge && { amount: charge.amount, reason: charge.reason, versionId: charge.versionId,
            tier: charge.tier, long: charge.long, assumedTier: charge.assumedTier }, breakdown: explainCharge(charge, snapshot.versions) };
        }) };
    }
    const all = snapshot.sessions;
    const terms = (query.q || '').trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const field = { tokens: 'tokens', cost: 'amount', output: 'output', recent: 'lastAt' }[query.sort] || 'tokens';
    const rows = all.filter(s => {
      if (snapshot.scope === 'agent' && query.agent && query.agent !== 'all' && (query.agent === 'parent' ? !s.agent.childCount : s.agent.kind !== query.agent)) return false;
      const text = [s.title, s.project, s.id, s.agent.path, s.agent.nickname, s.agent.role, s.agent.parentId, s.agent.parentTitle, s.search].filter(Boolean).join(' ').toLocaleLowerCase();
      return terms.every(t => text.includes(t));
    });
    rows.sort((a, b) => {
      if (valid(a[field]) !== valid(b[field])) return valid(a[field]) ? -1 : 1;
      return (valid(a[field]) ? b[field] - a[field] : 0) || b.lastAt - a.lastAt || a.id.localeCompare(b.id);
    });
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE)), page = Math.min(query.page || 0, pages - 1);
    return { ...common, total: all.length, agents: snapshot.agents, records: all.reduce((n, s) => n + s.count, 0), matched: rows.length, page, pages, pageSize: PAGE_SIZE,
      rows: rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(publicSession) };
  }
}

function parseSessionQuery(search, kind) {
  const days = Number(search.get('days') || 1), page = Number(search.get('page') || 0);
  const sort = search.get('sort') || 'tokens', q = search.get('q') || '', view = search.get('view') || null;
  const id = search.get('id') || '', agent = search.get('agent') || 'all', scope = search.get('scope') || 'conversation';
  if (![1, 7, 30].includes(days) || !Number.isSafeInteger(page) || page < 0 || page > 10000
    || !['tokens', 'cost', 'output', 'recent'].includes(sort) || !['conversation', 'agent'].includes(scope) || !['all', 'main', 'parent', 'subagent', 'unknown'].includes(agent) || q.length > 160
    || view && !/^[a-f0-9-]{36}$/.test(view)
    || kind === 'detail' && !/^[A-Za-z0-9_.:-]{1,160}$/.test(id)) throw new SessionError('invalid_query');
  return { kind, days, page, sort, q, view, agent, scope, id: kind === 'detail' ? id : null, fresh: search.get('fresh') === '1' };
}
module.exports = { SessionAnalytics, SessionError, parseSessionQuery, PAGE_SIZE, DETAIL_PAGE_SIZE };
