'use strict';
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value) ? value : null;
const text = (value, limit = 160) => typeof value === 'string' ? value.replace(/[\r\n\t\x00-\x1f]+/g, ' ').trim().slice(0, limit) || null : null;

// A fork is an inheritance boundary, not proof of an agent delegation.
function agentMetadata(payload = {}) {
  if (!payload || typeof payload !== 'object') payload = {};
  let source = payload.source;
  if (typeof source === 'string' && source.startsWith('{')) { try { source = JSON.parse(source); } catch { source = null; } }
  const spawn = source?.subagent?.thread_spawn;
  const id = identifier(payload.id || payload.thread_id);
  const candidate = identifier(payload.parent_thread_id) || identifier(spawn?.parent_thread_id);
  const parentId = candidate !== id ? candidate : null;
  const agentPath = text(payload.agent_path || spawn?.agent_path, 512);
  const child = !!(parentId || source?.subagent || source === 'subagent' || agentPath && agentPath !== '/root');
  const main = ['cli', 'vscode', 'exec', 'app_server', 'appServer', 'tui'].includes(source) || agentPath === '/root';
  return { id, kind: child ? 'subagent' : main ? 'main' : 'unknown', parentId,
    path: agentPath, nickname: text(payload.agent_nickname || spawn?.agent_nickname),
    role: text(payload.agent_role || spawn?.agent_role),
    depth: Number.isSafeInteger(spawn?.depth) && spawn.depth >= 0 && spawn.depth <= 100 ? spawn.depth : null };
}

class AgentDirectory {
  constructor(db, options = {}) {
    this.home = options.home; this.now = options.now || Date.now;
    this.yieldControl = options.yieldControl || (() => new Promise(resolve => setImmediate(resolve)));
    this.onChange = options.onChange || (() => {});
    this.titles = new Map(); this.checked = new Map(); this.closed = false;
    db.exec(`CREATE TABLE IF NOT EXISTS session_agents (id TEXT PRIMARY KEY,parent_id TEXT,data TEXT);
      CREATE INDEX IF NOT EXISTS session_agent_parent ON session_agents(parent_id);`);
    this.lookup = db.prepare('SELECT data FROM session_agents WHERE id=?');
    this.childQuery = db.prepare('SELECT id FROM session_agents WHERE parent_id=? ORDER BY id');
    this.save = db.prepare('INSERT INTO session_agents VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id,data=excluded.data');
  }
  get(id) {
    const row = this.lookup.get(id);
    return row ? JSON.parse(row.data) : agentMetadata({id});
  }
  ingest(payload) {
    const next = agentMetadata(payload);
    if (!next.id) return;
    const previous = this.get(next.id);
    const merged = { ...next, kind: previous.kind === 'subagent' || next.kind === 'subagent' ? 'subagent'
      : next.kind === 'unknown' ? previous.kind : next.kind };
    for (const key of ['parentId', 'path', 'nickname', 'role', 'depth']) merged[key] = next[key] ?? previous[key];
    if (JSON.stringify(previous) === JSON.stringify(merged)) return;
    this.save.run(next.id, merged.parentId, JSON.stringify(merged)); this.onChange();
  }
  children(id) { return this.childQuery.all(id).map(row => row.id); }
  label(row) {
    const title = this.titles.get(row.id), metadata = this.get(row.id);
    const { id, ...agent } = metadata;
    agent.childCount = this.children(row.id).length;
    agent.parentTitle = agent.parentId ? this.titles.get(agent.parentId) || agent.parentId : null;
    return { ...row, title: title || (agent.kind === 'subagent' ? agent.path?.split('/').filter(Boolean).at(-1) : null) || agent.nickname || row.project || '本地会话',
      titleFallback: !title, agent };
  }
  openSource() {
    if (this.source || !this.home) return;
    this.source = new DatabaseSync(path.join(this.home, 'state_5.sqlite'), {readOnly: true});
    this.source.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=25;');
    const columns = this.source.prepare('PRAGMA table_info(threads)').all().map(c => c.name);
    const fields = ['name', 'title', 'source', 'agent_path', 'agent_nickname', 'agent_role'].filter(c => columns.includes(c));
    this.query = this.source.prepare(`SELECT id${fields.length ? ',' + fields.join(',') : ''} FROM threads WHERE id=?`);
    const edges = this.source.prepare('PRAGMA table_info(thread_spawn_edges)').all().map(c => c.name);
    if (['parent_thread_id', 'child_thread_id'].every(c => edges.includes(c))) {
      this.edge = this.source.prepare('SELECT parent_thread_id FROM thread_spawn_edges WHERE child_thread_id=?');
    }
  }
  async read(ids, includeParents = true) {
    if (this.closed || !this.home) return;
    const now = this.now(), needed = [...new Set(ids)].filter(id => identifier(id) && (!this.checked.has(id) || now - this.checked.get(id) >= 60000));
    if (needed.length) {
      try {
        this.openSource();
        for (let i = 0; i < needed.length; i++) {
          if (this.closed) return;
          const id = needed[i], row = this.query.get(id), edge = this.edge?.get(id);
          if (row || edge) this.ingest({...row, id, parent_thread_id: edge?.parent_thread_id});
          this.titles.set(id, text(row?.name || row?.title)); this.checked.set(id, now);
          if ((i + 1) % 40 === 0) await this.yieldControl();
        }
      } catch {
        try { this.source?.close(); } catch {}
        this.source = null; this.query = null; this.edge = null;
        for (const id of needed) this.checked.set(id, now);
      }
    }
    if (includeParents && !this.closed) {
      const seen = new Set(ids); let current = ids;
      for (let depth = 0; current.length && depth < 100; depth++) {
        current = [...new Set(current.map(id => this.get(id).parentId).filter(id => id && !seen.has(id)))];
        for (const id of current) seen.add(id);
        await this.read(current, false);
      }
    }
  }
  close() { this.closed = true; try { this.source?.close(); } catch {} }
}

module.exports = { AgentDirectory, agentMetadata };
