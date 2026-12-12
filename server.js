'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { History, shouldRefreshHistory } = require('./lib/history');
const { HISTORY_SOURCE_VERSION } = require('./lib/history-source');
const { Pricing } = require('./lib/pricing');
const { summarizeHistory, summarizeSpeed, dayKey } = require('./lib/metrics');
const { parseSessionQuery } = require('./lib/sessions');
const { parseQuotaQuery } = require('./lib/quota');
const { ResetCredits } = require('./lib/reset-credits');
const root = __dirname;
const appVersion = require('./package.json').version;
const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const stateDir = process.env.CODEX_DESK_STATE || path.join(root, '.state');
const port = Number(process.env.CODEX_DESK_PORT || 48765);
fs.mkdirSync(stateDir, { recursive: true });
try { os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
const nonce = crypto.randomBytes(24).toString('hex');
const instanceId = crypto.randomUUID();
const history = new History(path.join(stateDir,'history-source'), stateDir);
const resetCredits = new ResetCredits(stateDir, { home });
let cache = { rows: [], recent: [], quota: null, collector: { backlog: 0, discovered: false, paused: false } };
let lastVisible = 0, lastChanged = Date.now(), workerError = null;
const pendingSessionQueries = new Map();
let sessionQueryId = 0;
const worker = new Worker(path.join(root, 'collector.js'), { workerData: { home, stateDir }, resourceLimits: { maxOldGenerationSizeMb: 128 } });
worker.on('message', result => {
  if (result.type === 'session-result' || result.type === 'quota-result') {
    const pending = pendingSessionQueries.get(result.id);
    if (!pending) return;
    pending.done();
    if (pending.res.destroyed || pending.res.writableEnded) return;
    if (result.error) {
      const status = result.error === 'not_found' ? 404 : result.error === 'expired' ? 409 : result.error === 'busy' ? 429 : 503;
      return json(pending.res, status, { error: result.error });
    }
    if (result.type === 'quota-result') return json(pending.res, 200, result.value);
    return json(pending.res, 200, { ...result.value, source: { indexedResponsesOnly: true, preparing: !cache.collector.discovered,
      backlog: cache.collector.backlog || 0, failedFiles: cache.collector.failedFiles || 0, unresolvedParents: cache.collector.unresolvedParents || 0 } });
  }
  if (result.type !== 'snapshot') return;
  if (result.collector.bytesRead !== cache.collector.bytesRead) lastChanged = Date.now();
  cache = result;
  if (result.collector.sourceReady) history.setSourceReady();
});
worker.on('error', () => {
  workerError = '采集进程已停止，请重启面板。';
  for (const pending of pendingSessionQueries.values()) { pending.done(); if(!pending.res.destroyed&&!pending.res.writableEnded)json(pending.res,503,{error:'unavailable'}); }
});
const pricing = new Pricing(stateDir, {onChange: versions => worker.postMessage({type:'prices',versions})});
const pricingTimer = setInterval(() => { pricing.check().catch(()=>{}); }, 60000);
let pricingStartup;
let previousCpu = process.cpuUsage(), previousTime = Date.now(), resources = { cpu: 0, memoryMb: 0 };
const resourceTimer = setInterval(() => {
  const now = Date.now(), cpu = process.cpuUsage();
  resources = { cpu: (cpu.user + cpu.system - previousCpu.user - previousCpu.system) / ((now - previousTime) * 10),
    memoryMb: process.memoryUsage().rss / 1048576 };
  previousCpu = cpu; previousTime = now;
  if (shouldRefreshHistory({ now, lastVisible, lastChanged, status: history.status(), collector: cache.collector })) history.refresh();
}, 5000);
const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.md':'text/plain; charset=utf-8' };
function json(res, status, value) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); }
const server = http.createServer((req, res) => {
  const allowed = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  let originAllowed = true;
  if (req.headers.origin) { try { originAllowed = allowed.has(new URL(req.headers.origin).host); } catch { originAllowed = false; } }
  if (!allowed.has(req.headers.host) || !originAllowed) return json(res, 403, { error: 'Local requests only' });
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (url.pathname === '/api/health') return json(res, 200, { app: 'codex-usage-desk', ok: !workerError, version: appVersion, pid: process.pid, instanceId });
  if (['/api/sessions','/api/sessions/detail','/api/quota/history'].includes(url.pathname) && req.method === 'GET') {
    if (workerError) return json(res,503,{error:'unavailable'});
    if (pendingSessionQueries.size >= 8) return json(res,429,{error:'busy'});
    let query;
    const isQuota = url.pathname === '/api/quota/history';
    try { query = isQuota ? parseQuotaQuery(url.searchParams) : parseSessionQuery(url.searchParams, url.pathname.endsWith('/detail') ? 'detail' : 'list'); }
    catch { return json(res,400,{error:'invalid_query'}); }
    lastVisible = Date.now();
    const id = ++sessionQueryId;
    const timer = setTimeout(() => { done(); if (!res.destroyed) json(res,503,{error:'query_budget'}); },12000);
    const done = () => { clearTimeout(timer); pendingSessionQueries.delete(id); res.removeListener('close',done); };
    pendingSessionQueries.set(id,{res,done}); res.on('close',done);
    worker.postMessage({type:isQuota?'quota-query':'session-query',id,query});
    return;
  }
  if (url.pathname === '/api/pricing/version' && req.method === 'GET') {
    const version=pricing.versions.find(v=>v.id===url.searchParams.get('id'));
    return version?json(res,200,version):json(res,404,{error:'Version not found'});
  }
  if (url.pathname === '/api/data' && req.method === 'GET') {
    const now = Date.now(); lastVisible = now;
    const seconds = [60,300,900].includes(Number(url.searchParams.get('window'))) ? Number(url.searchParams.get('window')) : 300;
    const summary=summarizeHistory(history.snapshot, Number(url.searchParams.get('days')), now);
    if ((!history.sourceReady && history.snapshot?.sourceVersion !== HISTORY_SOURCE_VERSION) || cache.collector.failedFiles || cache.collector.unresolvedParents) summary.incomplete = true;
    const daily=(cache.pricingDays||[]).filter(d=>d.date>=summary.from&&d.date<=summary.through);
    const priced= daily.reduce((s,d)=>s+d.priced,0),records=daily.reduce((s,d)=>s+d.records,0);
    const versionedCost={daily,priced,records,unpriced:records-priced,amount:priced?daily.reduce((s,d)=>s+(d.amount||0),0):null,
      assumed:daily.reduce((s,d)=>s+d.assumed,0),pending:cache.pricingPending||false};
    const historyStatus = history.status();
    historyStatus.pending = !!historyStatus.capturedAt && (lastChanged > historyStatus.sourceCapturedAt || dayKey(historyStatus.capturedAt) !== dayKey(now));
    return json(res, 200, { now, nonce, history: summary, pricing:pricing.status(), versionedCost,
      historyStatus, live: summarizeSpeed(cache.rows, now, seconds, cache.speedLimits), recent: cache.recent,
      quota: cache.quota, quotaStatus: cache.quotaStatus, resetCredits: resetCredits.status(),
      collector: { ...cache.collector, error: workerError || (cache.collector.failedFiles ? `${cache.collector.failedFiles} 个本机日志暂时无法读取，后台将重试。` : null) }, resources });
  }
  if (['/api/refresh','/api/pause','/api/pricing/check','/api/reset-credits/refresh'].includes(url.pathname)) {
    if (req.method !== 'POST' || req.headers['x-desk-token'] !== nonce) return json(res, 403, { error: 'Invalid local action' });
    if (url.pathname === '/api/reset-credits/refresh') {
      const task=resetCredits.refresh();
      if(!task)return json(res,202,{started:false,resetCredits:resetCredits.status()});
      task.then(()=>{if(!res.destroyed&&!res.writableEnded)json(res,200,{started:true,resetCredits:resetCredits.status()});});
      return;
    }
    if (url.pathname === '/api/refresh') return json(res, 202, { started: history.refresh() });
    if (url.pathname === '/api/pricing/check') {
      const status=pricing.status();
      if(status.running || !status.loaded || nowTooSoon(status))return json(res,202,{started:false});
      pricing.check(true).catch(()=>{});return json(res,202,{started:true});
    }
    const paused = url.searchParams.get('value') === 'true';
    worker.postMessage({ type: 'pause', value: paused });
    if (paused) history.stop();
    return json(res, 200, { paused });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed' });
  const names = new Map([['/', 'index.html'], ['/app.js', 'app.js'], ['/styles.css', 'styles.css'], ['/icon.svg', 'icon.svg'], ['/logo.svg','logo.svg'],
    ['/i18n.js','i18n.js'],['/locales/en.js','locales/en.js'],['/readme.zh','../README.zh-CN.md'],
    ['/appearance.js','appearance.js'],['/appearance.css','appearance.css'],['/navigation.js','navigation.js'],['/requests.js','requests.js'],
    ['/sessions.js','sessions.js'],['/sessions.css','sessions.css'],['/quota.js','quota.js'],['/quota.css','quota.css'],['/reset-credits.js','reset-credits.js'],['/meaning.js','meaning.js'],['/clarity.css','clarity.css'],['/readme','../README.md'],
    ['/assets/moonlit.png','assets/moonlit.png'],['/assets/cloudsea.png','assets/cloudsea.png']]);
  const name = names.get(url.pathname);
  if (!name) return json(res, 404, { error: 'Not found' });
  const file = path.join(root, 'public', name);
  if (path.extname(file)==='.png') {
    try {
      const stat=fs.statSync(file),etag=`W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
      const headers={'Content-Type':'image/png','Cache-Control':'private, max-age=86400',ETag:etag};
      if(req.headers['if-none-match']===etag){res.writeHead(304,headers);return res.end();}
      res.writeHead(200,{...headers,'Content-Length':stat.size});
      if(req.method==='HEAD')return res.end();
      const stream=fs.createReadStream(file);stream.on('error',()=>res.destroy());
      res.on('close',()=>stream.destroy());stream.pipe(res);return;
    }catch{return json(res,404,{error:'Image not found'});}
  }
  try { const body = fs.readFileSync(file); res.writeHead(200, { 'Content-Type': mime[path.extname(file)], 'Cache-Control': 'no-cache' }); res.end(req.method === 'HEAD' ? undefined : body); }
  catch { json(res, 503, { error: 'Dashboard is being prepared' }); }
});
function nowTooSoon(status){return Date.now()<status.manualAvailableAt;}
server.on('error', error => { process.exitCode = 1; console.error(error.code === 'EADDRINUSE' ? `Port ${port} is occupied. Set CODEX_DESK_PORT to use another port.` : 'Server could not start.'); shutdown(); });
server.listen(port, '127.0.0.1', () => {
  console.log(`Codex Usage Desk: http://127.0.0.1:${port}`);
  fs.writeFileSync(path.join(stateDir, 'server.json'), JSON.stringify({ pid: process.pid, port, executable: process.execPath, script: __filename, instanceId }));
  if (!history.snapshot || dayKey(history.snapshot.capturedAt)!==dayKey(Date.now())) history.refresh();
  pricingStartup=setTimeout(()=>{pricing.ready.then(()=>pricing.check()).catch(()=>{});},2000);
});
let closing = false;
function shutdown() {
  if (closing) return; closing = true;
  clearInterval(resourceTimer); clearInterval(pricingTimer);clearTimeout(pricingStartup);pricing.close();history.stop();resetCredits.close(); worker.postMessage({ type: 'stop' });
  server.close(); setTimeout(() => process.exit(process.exitCode || 0), 500).unref();
}
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
