'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { quotaEvent, QuotaHistory, parseQuotaQuery } = require('../lib/quota');
const { UsageParser } = require('../lib/parser');
const { limitView, windowName, chart } = require('../public/quota');
const NOW=Date.parse('2026-10-31T12:00:00Z');
const observation=(time,used=67,extras={})=>quotaEvent({limit_id:'codex',primary:{used_percent:used,window_minutes:10080,resets_at:Math.floor(NOW/1000)+86400},...extras},time);
function fixture(options={}) {
  const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT)');
  let now=NOW;const history=new QuotaHistory(db,{now:()=>now,...options});
  return {db,history,setNow:n=>now=n,close(){history.close();db.close();}};
}
test('quota extraction preserves named windows, treats absent reset as unknown, and does not change response usage',()=>{
  const q=observation(NOW,67,{limit_name:'Codex quota',credits:{balance:'PRIVATE'},secret:'PRIVATE'});
  assert.equal(q.limitId,'codex');assert.equal(q.primary.usedPercent,67);assert.equal(q.primary.minutes,10080);
  assert.equal(JSON.stringify(q).includes('PRIVATE'),false);
  assert.equal(quotaEvent({primary:{used_percent:12}},NOW).primary.resetAt,null);
  assert.equal(quotaEvent({primary:{used_percent:'12'}},NOW),null);
  assert.equal(quotaEvent({primary:{used_percent:12,resets_at:1e50}},NOW).primary.resetAt,null);
  assert.equal(quotaEvent({primary:{used_percent:12,resets_at:'1793774181'}},NOW).primary.resetAt,null);
  assert.equal(observation(1e50),null);
  const normal=new UsageParser(),withQuota=new UsageParser();
  for(const p of [normal,withQuota]){
    p.feed({type:'session_meta',timestamp:new Date(NOW).toISOString(),payload:{id:'t'}});
    p.feed({type:'event_msg',timestamp:new Date(NOW).toISOString(),payload:{type:'task_started'}});
  }
  withQuota.feed({type:'event_msg',timestamp:new Date(NOW+500).toISOString(),payload:{type:'token_count',rate_limits:{primary:{used_percent:67}}}});
  const output={type:'response_item',timestamp:new Date(NOW+1000).toISOString(),payload:{type:'message',role:'assistant',id:'m'}};
  const usage={type:'token_usage_record',timestamp:new Date(NOW+1100).toISOString(),payload:{response_id:'r',usage:{input_tokens:100,cached_input_tokens:50,output_tokens:20}}};
  normal.feed(output);withQuota.feed(output);assert.deepEqual(withQuota.feed(usage),normal.feed(usage));
});
test('quota history samples unchanged observations, keeps changes/resets and separates buckets across restart',async()=>{
  const f=fixture();
  try {
    f.history.ingest([observation(NOW)]);
    f.setNow(NOW+5000);f.history.ingest([observation(NOW+5000)]);
    assert.equal(f.history.current().time,NOW+5000);assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM quota_observations').get().n,1);
    f.setNow(NOW+60000);f.history.ingest([observation(NOW+60000)]);
    f.setNow(NOW+70000);f.history.ingest([observation(NOW+70000,68),observation(NOW+2000,66)]);
    const other=observation(NOW+70000,10,{limit_id:'other'});f.history.ingest([other]);
    f.setNow(NOW+80000);const reset=observation(NOW+80000,3,{primary:{used_percent:3,window_minutes:10080,resets_at:Math.floor(NOW/1000)+8*86400}});f.history.ingest([reset]);
    const h=await f.history.history({bucket:'codex',days:7});
    assert.equal(h.observations,4);assert.equal(h.points.length,3);assert.equal(h.points[0].lastAt,NOW+60000);
    assert.deepEqual(h.points.map(p=>p.primary.usedPercent),[67,68,3]);assert.equal(f.history.status().buckets.length,2);
    f.history.close();const reopened=new QuotaHistory(f.db,{now:()=>NOW+90000});
    assert.equal(reopened.current().primary.usedPercent,3);assert.equal(reopened.startedAt,NOW);
    reopened.ingest([reset]);assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM quota_observations').get().n,5);reopened.close();
  } finally {f.close();}
});
test('upgrade seeds an unclassified old snapshot without inventing a quota bucket or re-reading historical logs',async()=>{
  const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT)');
  const old={kind:'quota',time:NOW-3600000,primary:{usedPercent:50,minutes:10080,resetAt:0},secondary:null};
  db.prepare('INSERT INTO meta VALUES(?,?)').run('quota',JSON.stringify(old));
  const h=new QuotaHistory(db,{now:()=>NOW});
  try {assert.equal(h.current().limitId,'unidentified');assert.equal(h.current().primary.resetAt,null);
    h.ingest([observation(NOW-1000,12)]);assert.equal(h.current().primary.usedPercent,50);
    const result=await h.history({bucket:'unidentified',days:1});assert.equal(result.points.length,1);
    assert.equal(result.points[0].time,old.time);
  }finally{h.close();db.close();}
});
test('quota persistence errors are contained and live observations remain available',()=>{
  const f=fixture();
  try {f.history.ingest([observation(NOW)]);f.db.exec('DROP TABLE quota_observations');
    f.setNow(NOW+5000);assert.doesNotThrow(()=>f.history.ingest([observation(NOW+5000,68)]));
    assert.equal(f.history.current().primary.usedPercent,68);assert.equal(f.history.status().error,'history_unavailable');
    assert.equal(f.db.isTransaction,false);
  }finally{f.close();}
});
test('history queries yield, preserve capture bounds and validate public parameters',async()=>{
  let yields=0;const f=fixture({yieldControl:async()=>{yields++;}});
  try {for(let i=0;i<350;i++){f.setNow(NOW+i*60000);f.history.ingest([observation(NOW+i*60000,i%80)]);}
    const h=await f.history.history({bucket:'codex',days:1});assert.ok(yields>=3);assert.equal(h.observations,350);
    assert.equal(h.points.length,350);assert.equal(h.points.at(-1).time,NOW+349*60000);
    assert.equal(parseQuotaQuery(new URLSearchParams()).days,7);
    for(const query of ['days=999','days=0','bucket=../auth.json'])assert.throws(()=>parseQuotaQuery(new URLSearchParams(query)),/invalid_query/);
  }finally{f.close();}
});
test('continuous observations do not postpone the bounded history retention cleanup',()=>{
  const f=fixture();
  try {f.history.ingest([observation(NOW)]);
    const oldTime=NOW-30*86400000+30*60000;
    f.db.prepare('INSERT INTO quota_observations VALUES(?,?,?)').run('old-bucket',oldTime,JSON.stringify(observation(oldTime)));
    for(let i=1;i<=61;i++){f.setNow(NOW+i*60000);f.history.ingest([observation(NOW+i*60000)]);}
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM quota_observations WHERE bucket='old-bucket'").get().n,0);
    assert.equal(f.history.current().time,NOW+61*60000);
  }finally{f.close();}
});
test('reset countdown never fabricates 100% availability; stale and missing values are explicit',()=>{
  const limit={usedPercent:67,minutes:10080,resetAt:NOW/1000+60};
  assert.equal(limitView(limit,NOW,NOW).remaining,33);
  const elapsed=limitView(limit,NOW,NOW+60000);assert.equal(elapsed.remaining,null);assert.equal(elapsed.previousRemaining,33);assert.equal(elapsed.expired,true);
  assert.equal(limitView({...limit,resetAt:null},NOW,NOW+16*60000).stale,true);
  assert.equal(limitView({...limit,resetAt:null},NOW,NOW).resetText,'重置时间未记录');
  assert.equal(windowName(30),'30 分钟');assert.equal(windowName(10080),'7 天');
});
test('quota chart disconnects on reset changes and observation gaps, including multiple windows',()=>{
  const points=[{...observation(NOW),lastAt:NOW},{...observation(NOW+60000,68),lastAt:NOW+60000},
    {...observation(NOW+120000,1,{primary:{used_percent:1,window_minutes:10080,resets_at:NOW/1000+8*86400}}),lastAt:NOW+120000},
    {...observation(NOW+3600000,2),lastAt:NOW+3600000}];
  const svg=chart({points},600),d=svg.match(/data-quota-series="primary" d="([^"]*)"/)[1];
  assert.equal((d.match(/M/g)||[]).length,3);assert.ok(svg.includes('重置时间变化'));
  assert.equal(svg.includes('NaN'),false);assert.ok(chart({points:[]}).includes('还没有额度观测'));
});
