'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createZstdDecompress, constants: zstdConstants } = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { UsageParser } = require('./lib/parser');
const { dayStart } = require('./lib/metrics');
const { screenTiming } = require('./lib/timing');
const { quoteResponse } = require('./lib/pricing');
const { historyRow, HISTORY_SOURCE_VERSION } = require('./lib/history-source');
const { ZstdFrames } = require('./lib/zstd-frames');
const { SessionAnalytics } = require('./lib/sessions');
const { QuotaHistory } = require('./lib/quota');
const { home, stateDir } = workerData;
const CHUNK = 256 * 1024, MAX_LINE = 16 * 1024 * 1024;
const sourceDir = path.join(stateDir,'history-source','sessions');
const cutoff = () => dayStart(Date.now()) - 29 * 86400000;
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(sourceDir, { recursive: true });
const db = new DatabaseSync(path.join(stateDir, 'timing.sqlite'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-4096;
  CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, offset INTEGER, state TEXT);
  CREATE TABLE IF NOT EXISTS responses (id TEXT PRIMARY KEY, at INTEGER, data TEXT);
  CREATE INDEX IF NOT EXISTS response_time ON responses(at);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS charges (id TEXT PRIMARY KEY, at INTEGER, amount REAL, data TEXT);
  CREATE INDEX IF NOT EXISTS charge_time ON charges(at);`);
const selectFile = db.prepare('SELECT offset,state FROM files WHERE path=?');
const saveFile = db.prepare('INSERT OR REPLACE INTO files VALUES(?,?,?)');
const insert = db.prepare('INSERT OR IGNORE INTO responses VALUES(?,?,?)');
const rowQuery = db.prepare('SELECT data FROM responses WHERE at>=? ORDER BY at DESC LIMIT 2000');
const recentQuery = db.prepare('SELECT data FROM responses ORDER BY at DESC LIMIT 200');
const countQuery = db.prepare('SELECT COUNT(*) AS n FROM responses WHERE at>=?');
const insertCharge = db.prepare('INSERT INTO charges VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET amount=excluded.amount,data=excluded.data WHERE charges.amount IS NULL');
const chargeCandidates = db.prepare('SELECT r.id,r.data FROM responses r LEFT JOIN charges c ON c.id=r.id WHERE (c.id IS NULL OR c.amount IS NULL) AND r.id>? ORDER BY r.id LIMIT 50');
const chargeGroups = db.prepare(`SELECT strftime('%Y-%m-%d',at/1000,'unixepoch','+8 hours') AS date,COUNT(*) AS records,
  COUNT(amount) AS priced,SUM(amount) AS amount,SUM(CASE WHEN json_extract(data,'$.assumedTier')=1 THEN 1 ELSE 0 END) AS assumed
  FROM charges WHERE at>=? GROUP BY date ORDER BY date`);
let priceVersions=null,chargeCursor=null;
const sessionAnalytics = new SessionAnalytics(db, { home });
let paused = false, discovered = false, scanning = false, busy = false, queue = new Set(), archives = new Set(), tasks = new Map(), watchers = [];
let activeArchive = null;
const failures = new Set();
const sourcePaths = new Map(), requiredParents = new Set(), queuedParents = new Set();
let stats = { bytesRead: 0, lines: 0, malformed: 0, oversized: 0, records: 0, lastEvent: null, files: 0, compressedFiles:0, errors: 0, startedAt: Date.now() };
const quotas = new QuotaHistory(db);
const delay = time => new Promise(resolve => setTimeout(resolve, time));

function enqueue(file) {
  if (file.endsWith('.jsonl.zst')) archives.add(file);
  else if (file.endsWith('.jsonl')) queue.add(file);
}
function scheduleParents() {
  for(const id of requiredParents){
    const file=sourcePaths.get(id);
    if(file&&!queuedParents.has(file)){queuedParents.add(file);if(!tasks.get(file)?.complete)enqueue(file);}
  }
}
function sourceMetadata(file,payload) {
  sessionAnalytics.agents.ingest(payload);
  if(typeof payload?.id==='string')sourcePaths.set(payload.id,file);
  const parent=payload?.forked_from_id||payload?.parent_thread_id||payload?.source?.subagent?.thread_spawn?.parent_thread_id;
  if(typeof parent==='string')requiredParents.add(parent);
  scheduleParents();
}

async function discover() {
  if (scanning || paused) return;
  scanning = true;
  let checked = 0;
  async function walk(dir) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const item of entries) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) await walk(file);
      else if (item.isFile() && /\.jsonl(?:\.zst)?$/.test(item.name)) {
        try {
          const stat = await fsp.stat(file);
          const id=item.name.match(/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl(?:\.zst)?$/i)?.[1];
          if(id&&(!sourcePaths.has(id)||!file.endsWith('.zst')))sourcePaths.set(id,file);
          const known=tasks.get(file);
          if ((stat.mtimeMs >= cutoff() || requiredParents.has(id)) && (!known || known.size!==stat.size || known.mtime!==stat.mtimeMs)) enqueue(file);
        } catch {}
      }
      if (++checked % 40 === 0) await delay(10);
    }
  }
  for (const folder of ['sessions', 'archived_sessions']) await walk(path.join(home, folder));
  scheduleParents();
  scanning = false; discovered = true;
}

function watch() {
  for (const folder of ['sessions', 'archived_sessions']) {
    const root = path.join(home, folder);
    try {
      const watcher = fs.watch(root, { recursive: true }, (_, name) => {
        if (name) enqueue(path.join(root, String(name)));
      });
      watcher.on('error', () => { stats.errors++; }); watchers.push(watcher);
    } catch { stats.errors++; }
  }
}

function closeTask(task) {
  task?.input?.destroy(); task?.frames?.destroy(); task?.decoder?.destroy();
}
function newTask(file, stat) {
  const compressed = file.endsWith('.zst');
  const previous = selectFile.get(file);
  let saved;
  try { saved = JSON.parse(previous?.state || 'null'); } catch {}
  const spool = path.join(sourceDir,'rollout-'+crypto.createHash('sha256').update(file).digest('hex')+'.jsonl');
  const savedSpool = saved?.published ? spool : spool+'.part';
  const valid = saved?.version === HISTORY_SOURCE_VERSION && fileSize(savedSpool) >= saved.spoolBytes && fs.existsSync(savedSpool)
    && (compressed ? saved.complete && saved.size === stat.size && saved.mtime === stat.mtimeMs : previous.offset <= stat.size);
  // An interrupted compressed stream restarts from its beginning. Response IDs
  // deduplicate already indexed rows; the partial compatibility view is rebuilt.
  const offset = valid ? previous.offset : 0;
  const task = {compressed,offset,readOffset:offset,carry:Buffer.alloc(0),parser:new UsageParser(valid?saved.parser:null),
    skipping:false,spool,spoolBytes:valid?saved.spoolBytes:0,published:valid&&saved.published,
    complete:valid&&saved.complete,size:stat.size,mtime:stat.mtimeMs};
  task.spoolPath = task.published ? spool : spool+'.part';
  if (valid) fs.truncateSync(task.spoolPath,task.spoolBytes);
  else fs.writeFileSync(task.spoolPath,'');
  tasks.set(file,task); stats.files=tasks.size;
  stats.compressedFiles=[...tasks.values()].filter(t=>t.compressed).length;
  if(valid&&task.spoolBytes){
    // Compatibility headers are small, sanitized metadata. Reload dependency
    // edges even when an unchanged archive needs no decompression after restart.
    const fd=fs.openSync(task.spoolPath,'r'),header=Buffer.alloc(8192);let n;
    try{n=fs.readSync(fd,header,0,header.length,0);}finally{fs.closeSync(fd);}
    try{const row=JSON.parse(header.subarray(0,n).toString().split('\n')[0]);if(row.type==='session_meta')sourceMetadata(file,row.payload);}catch{}
  }
  return task;
}
function checkpoint(file,task) {
  saveFile.run(file,task.offset,JSON.stringify({version:HISTORY_SOURCE_VERSION,parser:task.parser.state,spoolBytes:task.spoolBytes,
    published:task.published,complete:task.complete,size:task.size,mtime:task.mtime}));
}
function publishSource(file,task) {
  if (!task.published) {
    fs.renameSync(task.spoolPath,task.spool);
    task.spoolPath=task.spool; task.published=true;
  }
  task.complete=true;
  checkpoint(file,task);
  closeTask(task);
}
async function readChunk(file) {
  let stat;
  try { stat = fs.statSync(file); } catch { closeTask(tasks.get(file));tasks.delete(file);failures.delete(file);return false; }
  let task = tasks.get(file);
  if (task && ((task.compressed && (stat.size!==task.size || stat.mtimeMs!==task.mtime)) || (!task.compressed && (stat.size<task.readOffset || (stat.size===task.size && stat.mtimeMs!==task.mtime))))) {
    closeTask(task);db.prepare('DELETE FROM files WHERE path=?').run(file);tasks.delete(file);task=null;
  }
  if (!task) task=newTask(file,stat);
  if (task.compressed && task.complete) return false;
  let buffer, finished=false;
  if (task.compressed) {
    if (!task.iterator) {
      task.input=fs.createReadStream(file,{highWaterMark:CHUNK});
      task.frames=new ZstdFrames({highWaterMark:CHUNK});
      task.decoder=createZstdDecompress({chunkSize:CHUNK,readableHighWaterMark:CHUNK,params:{[zstdConstants.ZSTD_d_windowLogMax]:24}});
      task.input.on('error',error=>task.frames.destroy(error));
      task.frames.on('error',error=>task.decoder.destroy(error));
      task.iterator=task.input.pipe(task.frames).pipe(task.decoder)[Symbol.asyncIterator]();
    }
    const next=await task.iterator.next();
    if (next.done) {finished=true;buffer=task.carry.length?Buffer.from('\n'):Buffer.alloc(0);}
    else buffer=next.value;
  } else {
    if (stat.size===task.readOffset) return false;
    buffer=Buffer.allocUnsafe(Math.min(CHUNK,stat.size-task.readOffset));
    const fd=fs.openSync(file,'r');let n;
    try {n=fs.readSync(fd,buffer,0,buffer.length,task.readOffset);}finally{fs.closeSync(fd);}
    buffer=buffer.subarray(0,n);finished=task.readOffset+n>=stat.size;
  }
  task.readOffset+=buffer.length;stats.bytesRead+=buffer.length;
  task.size=stat.size;task.mtime=stat.mtimeMs;task.complete=false;
  let joined = Buffer.concat([task.carry, buffer]), from = 0, end;
  const usageLines=[], quotaEvents=[];
  db.exec('BEGIN');
  try {
    while ((end = joined.indexOf(10, from)) !== -1) {
      const line = joined.subarray(from, end); from = end + 1;
      if (task.skipping) { task.skipping = false; continue; }
      stats.lines++;
      if (line.length > MAX_LINE) { stats.oversized++; continue; }
      const text = line.toString('utf8');
      // Discard unused rows before JSON parsing. This is particularly valuable
      // for large world_state and tool output records in existing rollouts.
      if (!/"type"\s*:\s*"(?:session_meta|turn_context|event_msg|response_item|token_usage_record|compacted)"/.test(text.slice(0, 300))) continue;
      let row;
      try { row = JSON.parse(text); } catch {
        stats.malformed++;
        if(task.compressed)throw new Error('Compressed usage source contains an incomplete record');
        continue;
      }
      if(row.type==='session_meta'&&(!task.parser.state.thread||(row.payload?.id||row.payload?.thread_id)===task.parser.state.thread))sourceMetadata(file,row.payload);
      const clean=historyRow(row);if(clean)usageLines.push(JSON.stringify(clean)+'\n');
      const event = task.parser.feed(row);
      if (event?.kind === 'response' && event.at >= cutoff()) {
        const result = insert.run(event.id, event.at, JSON.stringify(event));
        if (priceVersions) saveCharge(event);
        if (result.changes) { sessionAnalytics.changed(); stats.records++; stats.lastEvent = Math.max(stats.lastEvent || 0, event.at); }
      } else if (event?.kind === 'quota') quotaEvents.push(event);
    }
    task.offset = task.readOffset - (joined.length - from);
    task.carry = Buffer.from(joined.subarray(from));
    if (task.carry.length > MAX_LINE) { task.carry = Buffer.alloc(0); task.skipping = true; stats.oversized++; }
    if (usageLines.length) {
      const content=usageLines.join('');fs.appendFileSync(task.spoolPath,content);task.spoolBytes+=Buffer.byteLength(content);
    }
    // Never persist raw partial lines. A restart rereads the unfinished line.
    checkpoint(file,task);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  quotas.ingest(quotaEvents);
  if (finished) publishSource(file,task);
  failures.delete(file);
  return !finished;
}

let publishing = false;
async function publish() {
  if(publishing)return;
  publishing=true;
  try {
  const now = Date.now();
  const rows = rowQuery.all(now - 15 * 60000).map(r => JSON.parse(r.data));
  const speedLimits = sessionAnalytics.speedLimits();
  const chargeById=db.prepare('SELECT data FROM charges WHERE id=?');
  const recent = recentQuery.all().map(r => {
    const record = screenTiming(JSON.parse(r.data), speedLimits);
    record.pricing = JSON.parse(chargeById.get(record.id)?.data || 'null');
    return record;
  });
  if(!paused)await sessionAnalytics.agents.read(recent.map(r=>r.thread));
  if(sessionAnalytics.closed)return;
  for(const record of recent){const metadata=sessionAnalytics.agents.label({id:record.thread,project:record.project});record.agent=metadata.agent;record.sessionTitle=metadata.title;}
  const todayCount = countQuery.get(dayStart(now)).n;
  const pricingDays=chargeGroups.all(now-30*86400000);
  parentPort.postMessage({ type: 'snapshot', rows, recent, speedLimits, quota: quotas.current(), quotaStatus: quotas.status(), pricingDays, pricingPending:chargeCursor!==null, collector: { ...stats, paused,
    backlog: queue.size+archives.size+(activeArchive?1:0), discovered, scanning, busy, failedFiles:failures.size,
    unresolvedParents:[...requiredParents].filter(id=>!sourcePaths.has(id)).length,
    sourceReady:discovered&&!scanning&&!busy&&!queue.size&&!archives.size&&!activeArchive&&!failures.size,
    todayCount, databaseBytes: fileSize(path.join(stateDir, 'timing.sqlite')) } });
  } catch { if(!sessionAnalytics.closed)stats.errors++; }
  finally {publishing=false;}
}
function fileSize(file) { try { return fs.statSync(file).size; } catch { return 0; } }
function saveCharge(record) {
  const charge={...quoteResponse(record,priceVersions),model:record.model,requestedAt:record.requestedAt??record.at,
    usage:{input:record.input,cached:record.cached,written:record.written,output:record.output}};
  const changed = insertCharge.run(record.id,record.at,charge.amount,JSON.stringify(charge));
  if (changed.changes) sessionAnalytics.changed();
}

const pump = setInterval(async () => {
  if (paused || busy) return;
  if (chargeCursor!==null && priceVersions) {
    const batch=chargeCandidates.all(chargeCursor);
    db.exec('BEGIN');
    try {for(const row of batch)saveCharge(JSON.parse(row.data));db.exec('COMMIT');}
    catch {db.exec('ROLLBACK');stats.errors++;}
    chargeCursor=batch.length?batch.at(-1).id:null;
  }
  const live=queue.size>0;
  if (!live && !activeArchive && archives.size) {activeArchive=archives.values().next().value;archives.delete(activeArchive);}
  const file=live?queue.values().next().value:activeArchive;
  if (!file) return;
  if(live)queue.delete(file);
  busy=true;
  try {
    let more=await readChunk(file);
    // Bound background decompression to four chunks / 10ms per pump. Ordinary
    // growing logs take priority; only one archive decoder is open at a time.
    const until=performance.now()+10;
    for(let i=1;!live&&more&&i<4&&performance.now()<until;i++)more=await readChunk(file);
    if(live&&more)queue.add(file);
    if(!live&&!more)activeArchive=null;
  } catch {stats.errors++;failures.add(file);closeTask(tasks.get(file));tasks.delete(file);if(!live)activeArchive=null;}
  finally {busy=false;}
}, 50);
const publisher = setInterval(publish, 5000);
const discoverer = setInterval(discover, 60000);
parentPort.on('message', message => {
  if (message.type === 'quota-query') {
    quotas.history(message.query).then(value => parentPort.postMessage({type:'quota-result',id:message.id,value}))
      .catch(error => parentPort.postMessage({type:'quota-result',id:message.id,error:error.code||'query_failed'}));
    return;
  }
  if (message.type === 'session-query') {
    sessionAnalytics.query(message.query).then(value => parentPort.postMessage({type:'session-result',id:message.id,value}))
      .catch(error => parentPort.postMessage({type:'session-result',id:message.id,error:error.code||'query_failed'}));
    return;
  }
  if (message.type === 'prices') {priceVersions=message.versions;sessionAnalytics.setPrices(priceVersions);chargeCursor='';publish();}
  if (message.type === 'pause') { paused = !!message.value; if (!paused) discover(); publish(); }
  if (message.type === 'snapshot') publish();
  if (message.type === 'stop') {
    clearInterval(pump); clearInterval(publisher); clearInterval(discoverer);
    watchers.forEach(w => w.close());tasks.forEach(closeTask); sessionAnalytics.close(); quotas.close(); db.close(); process.exit(0);
  }
});
// Retain numeric response history for 30 days only.
db.prepare('DELETE FROM responses WHERE at<?').run(Date.now() - 30 * 86400000);
watch(); discover(); publish();
