'use strict';
const DAY = 86400000, GAP = 15 * 60000;
const bucketId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(value) ? value : 'unidentified';
const positive = value => Number.isFinite(value) && value > 0 ? value : null;
const validTime = value => positive(value) && Number.isFinite(new Date(value).getTime());
function cleanLimit(limit, raw = false) {
  if (!limit) return null;
  const used = raw ? limit.used_percent : limit.usedPercent;
  if (!Number.isFinite(used)) return null;
  const reset = raw ? limit.resets_at : limit.resetAt;
  return { usedPercent: Math.max(0, Math.min(100, used)),
    minutes: positive(raw ? limit.window_minutes : limit.minutes), resetAt: Number.isFinite(reset) && validTime(reset * 1000) ? reset : null };
}
function quotaEvent(limits, time, raw = true) {
  if (!limits || !validTime(time)) return null;
  const primary = cleanLimit(limits.primary, raw), secondary = cleanLimit(limits.secondary, raw);
  if (!primary && !secondary) return null;
  const name = raw ? limits.limit_name : limits.limitName;
  return { kind: 'quota', time, limitId: bucketId(raw ? limits.limit_id : limits.limitId),
    limitName: typeof name === 'string' ? name.replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 80) || null : null, primary, secondary };
}
const signature = q => JSON.stringify([q.limitName, q.primary, q.secondary]);
const fail = code => Object.assign(new Error(code), { code });

class QuotaHistory {
  constructor(db, options = {}) {
    this.db = db; this.now = options.now || Date.now;
    this.yieldControl = options.yieldControl || (() => new Promise(resolve => setImmediate(resolve)));
    this.latest = new Map(); this.persisted = new Map(); this.cache = new Map();
    this.startedAt = this.now(); this.error = null; this.closed = false; this.running = false; this.nextPrune = 0;
    // Only the tiny current-state cache is read at startup, never history/logs.
    try {
      const saved = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='quota-history-state'").get()?.value || 'null');
      if (saved?.version === 1) {
        this.startedAt = positive(saved.startedAt) || this.startedAt;
        for (const value of (Array.isArray(saved.buckets) ? saved.buckets : []).slice(0, 32)) {
          const q = quotaEvent(value, value.time, false);
          if (q) { this.latest.set(q.limitId, q); this.persisted.set(q.limitId, q); }
        }
      } else {
        const old = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='quota'").get()?.value || 'null');
        const q = quotaEvent(old, old?.time, false); if (q) this.latest.set(q.limitId, q);
      }
    } catch { this.error = 'history_unavailable'; }
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS quota_observations(bucket TEXT,at INTEGER,data TEXT,PRIMARY KEY(bucket,at));
        CREATE INDEX IF NOT EXISTS quota_observation_time ON quota_observations(at);`);
      this.insert = db.prepare('INSERT OR IGNORE INTO quota_observations VALUES(?,?,?)');
      this.save = db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)');
      this.prune = db.prepare('DELETE FROM quota_observations WHERE at<?');
      this.batch = db.prepare('SELECT at,data FROM quota_observations WHERE bucket=? AND at>=? AND at<=? AND rowid<=? AND at>? ORDER BY at LIMIT 160');
      this.maxRow = db.prepare('SELECT MAX(rowid) AS value FROM quota_observations');
      this.ingest([...this.latest.values()], true);
    } catch { this.error = 'history_unavailable'; }
  }

  ingest(events, seed = false) {
    if (this.closed) return;
    const pending = new Map(this.persisted), points = [];
    for (const value of events.slice().sort((a, b) => a.time - b.time)) {
      const q = quotaEvent(value, value.time, false);
      if (!q || q.time > this.now() + 60000 || !seed && q.time < this.startedAt) continue;
      const old = this.latest.get(q.limitId);
      if (!seed && old && q.time <= old.time) continue;
      this.latest.set(q.limitId, q);
      const saved = pending.get(q.limitId);
      // Changed values/reset times are retained immediately. Unchanged values
      // have at most one persisted heartbeat per minute; live freshness is exact.
      if (!saved || signature(q) !== signature(saved) || q.time - saved.time >= 60000) {
        points.push(q); pending.set(q.limitId, q);
      }
    }
    if (!points.length) return;
    // The collector calls this AFTER committing usage. Quota storage errors are
    // contained here, so they cannot roll back, block or re-price response usage.
    let transaction = false, pruned = false;
    try {
      if (!this.insert) throw fail('history_unavailable');
      this.db.exec('BEGIN'); transaction = true;
      for (const q of points) if (q.time >= this.now() - 30 * DAY) this.insert.run(q.limitId, q.time, JSON.stringify(q));
      this.save.run('quota-history-state', JSON.stringify({ version: 1, startedAt: this.startedAt, buckets: [...pending.values()] }));
      this.save.run('quota', JSON.stringify(this.current()));
      if (this.now() >= this.nextPrune) { this.prune.run(this.now() - 30 * DAY); pruned = true; }
      this.db.exec('COMMIT'); transaction = false;
      if (pruned) this.nextPrune = this.now() + 3600000;
      this.persisted = pending; this.error = null;
    } catch {
      if (transaction) { try { this.db.exec('ROLLBACK'); } catch {} }
      this.error = 'history_unavailable';
    }
  }
  current() { return [...this.latest.values()].sort((a, b) => b.time - a.time)[0] || null; }
  status() { return { startedAt: this.startedAt, error: this.error, buckets: [...this.latest.values()].sort((a, b) => b.time - a.time) }; }
  close() { this.closed = true; }

  async history(query) {
    if (this.closed || !this.batch || this.error) throw fail('unavailable');
    const now = this.now(), key = `${query.bucket}:${query.days}`, cached = this.cache.get(key);
    if (cached && now - cached.capturedAt < (query.fresh ? 1000 : 15000)) return cached;
    if (this.running) throw fail('busy');
    this.running = true;
    try {
      const from = now - query.days * DAY, limit = this.maxRow.get().value || 0;
      const latest = this.latest.get(query.bucket), points = []; let cursor = from - 1, scanned = 0, truncated = false;
      const start = performance.now();
      const add = q => {
        const previous = points.at(-1);
        if (previous && signature(previous) === signature(q) && q.time - previous.lastAt <= GAP) previous.lastAt = q.time;
        else points.push({ ...q, lastAt: q.time });
        if (points.length > 2000) { points.shift(); truncated = true; }
      };
      while (limit) {
        if (this.closed) throw fail('unavailable');
        if (performance.now() - start > 3000 || scanned >= 100000) throw fail('query_budget');
        const rows = this.batch.all(query.bucket, from, now, limit, cursor);
        if (!rows.length) break;
        for (const row of rows) {
          scanned++; const q = quotaEvent(JSON.parse(row.data), row.at, false); if (q) add(q);
        }
        cursor = rows.at(-1).at; await this.yieldControl();
      }
      if (latest && latest.time >= from && latest.time <= now && latest.time > cursor) add(latest);
      const result = { bucket: query.bucket, days: query.days, from, through: now, capturedAt: now,
        startedAt: this.startedAt, observations: scanned, points, truncated };
      this.cache.set(key, result); if (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value);
      return result;
    } finally { this.running = false; }
  }
}
function parseQuotaQuery(search) {
  const days = Number(search.get('days') || 7), bucket = search.get('bucket') || 'codex';
  if (![1, 7, 30].includes(days) || bucketId(bucket) !== bucket) throw fail('invalid_query');
  return { days, bucket, fresh: search.get('fresh') === '1' };
}
module.exports = { quotaEvent, QuotaHistory, parseQuotaQuery };
