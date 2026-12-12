'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { quoteResponse } = require('../lib/pricing');
const { explainCharge } = require('../lib/session-metrics');
const { SessionAnalytics, parseSessionQuery } = require('../lib/sessions');

const NOW = Date.parse('2026-10-23T08:00:00Z');
function version(id='v1', multiplier=1) {
  return { id, observedAt:NOW-3*86400000, models:{m:{standard:{threshold:1000,
    short:[2,.2,3,10].map(n=>n*multiplier),long:[4,.4,6,15].map(n=>n*multiplier)}}} };
}
function record(id, thread='s1', extras={}) {
  return {id,thread,project:'same-name',at:NOW-20000,requestedAt:NOW-25000,model:'m',tier:'standard',
    input:1000,cached:700,written:100,output:100,reasoning:50,duration:10000,stream:5000,...extras};
}
function charge(r, v=version()) {
  return {...quoteResponse(r,[v]),model:r.model,requestedAt:r.requestedAt,
    usage:{input:r.input,cached:r.cached,written:r.written,output:r.output,...(r.cacheWriteTtl?{cacheWriteTtl:r.cacheWriteTtl}:{})}};
}
function fixture(options={}) {
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE responses(id TEXT PRIMARY KEY,at INTEGER,data TEXT); CREATE INDEX response_time ON responses(at); CREATE TABLE charges(id TEXT PRIMARY KEY,at INTEGER,amount REAL,data TEXT);');
  const insert=db.prepare('INSERT OR IGNORE INTO responses VALUES(?,?,?)'), cost=db.prepare('INSERT OR REPLACE INTO charges VALUES(?,?,?,?)');
  let now=NOW;
  const analytics=new SessionAnalytics(db,{now:()=>now,chunkSize:2,...options}); analytics.setPrices([version()]);
  return {db,analytics,advance(ms){now+=ms;},put(r,c=charge(r)){insert.run(r.id,r.at,JSON.stringify(r));if(c)cost.run(r.id,r.at,c.amount,JSON.stringify(c));analytics.changed();},close(){analytics.close();db.close();}};
}
const request=(kind='list',extra={})=>({kind,scope:'agent',days:1,page:0,sort:'tokens',q:'',...extra});

test('stored timing outliers are screened in session totals, model details and rows without rewriting charges',async()=>{
  const f=fixture();
  try {
    const burst=record('burst','s1',{output:665,reasoning:484,stream:78,duration:26431,firstDelay:26353});
    f.put(burst);
    f.put(record('ordinary'));
    const original=f.db.prepare('SELECT r.data,c.data AS charge FROM responses r JOIN charges c USING(id) WHERE r.id=?').get('burst');
    const detail=await f.analytics.query(request('detail',{id:'s1'}));
    const row=detail.rows.find(r=>r.id==='burst');
    assert.equal(row.stream,null);
    assert.equal(row.streamReason,'timing_outlier');
    assert.equal(row.duration,26431);
    assert.equal(row.pricing.amount,charge(burst).amount);
    assert.equal(detail.session.priced,2);
    assert.equal(detail.session.output,765);
    assert.equal(detail.session.timedCount,2);
    assert.equal(detail.session.streamCount,1);
    assert.equal(detail.session.generationTps,20);
    assert.equal(detail.models[0].generationTps,20);
    assert.deepEqual(f.db.prepare('SELECT r.data,c.data AS charge FROM responses r JOIN charges c USING(id) WHERE r.id=?').get('burst'),original);
  } finally {f.close();}
});

test('frozen costs decompose into disjoint input/read/write/output using their original version and context',()=>{
  const original=version(),later=version('v2',20),r=record('r'),frozen=charge(r,original);
  const before=JSON.stringify(frozen),result=explainCharge(frozen,new Map([[original.id,original],[later.id,later]]));
  assert.equal(result.available,true);assert.equal(result.versionId,'v1');
  assert.deepEqual(result.parts.map(p=>p.tokens),[200,700,100,100]);
  assert.ok(Math.abs(result.parts.reduce((s,p)=>s+p.amount,0)-frozen.amount)<1e-12);
  assert.equal(result.parts[0].rate,2);assert.equal(JSON.stringify(frozen),before);
  const long=explainCharge(charge(record('long','s',{input:2001})),new Map([['v1',original]]));
  assert.equal(long.long,true);assert.equal(long.parts[0].rate,4);
  assert.equal(explainCharge({...frozen,amount:frozen.amount+1},new Map([['v1',original]])).reason,'breakdown_amount_mismatch');
  assert.equal(explainCharge(frozen,new Map()).reason,'breakdown_version_missing');
});

test('cache write retention is never guessed and unpriced amounts stay unknown',()=>{
  const v=version();v.models.m.standard.short[2]=null;v.models.m.standard.cacheWrites={short:{'30m':3,'12h':6}};
  const r=record('r','s',{cacheWriteTtl:'12h'}),c=charge(r,v),versions=new Map([['v1',v]]);
  assert.equal(explainCharge(c,versions).parts[2].rate,6);
  const missing={...c,usage:{...c.usage}};delete missing.usage.cacheWriteTtl;
  assert.equal(explainCharge(missing,versions).reason,'cache_write_ttl_missing');
  assert.equal(explainCharge({amount:null,reason:'historical_price_unavailable'},versions).amount,null);
  const old=version();old.models.m.standard.short[2]=null;
  const oldCharge=charge(record('old','s',{written:null}),old);
  assert.equal(explainCharge(oldCharge,new Map([['v1',old]])).parts[2].tokens,null);
  old.models.m.standard.short[2]=Infinity;
  assert.equal(explainCharge({...oldCharge,usage:{...oldCharge.usage,written:0}},new Map([['v1',old]])).available,false);
});

test('session ranks respect Shanghai date bounds, separate equal project names, deduplicate IDs and expose pricing coverage',async()=>{
  const f=fixture();
  try{
    const a=record('a');f.put(a);f.put(a);
    f.put(record('b','s1',{at:NOW-10000,cached:900,written:0,output:900,reasoning:100,stream:45000,duration:90000}));
    f.put(record('c','s1',{at:NOW-5000,cached:800,written:null,output:200,stream:null,duration:null}),{amount:null,reason:'cache_write_count_missing'});
    f.put(record('zero','s2',{input:0,cached:0,written:0,output:0,reasoning:0,stream:null,duration:null}));
    f.put(record('unknown','s3',{input:100,cached:0,written:0,output:10,reasoning:0}),{amount:null,reason:'historical_price_unavailable'});
    f.put(record('yesterday','s4',{at:Date.parse('2026-10-22T15:59:59Z')}));
    const list=await f.analytics.query(request('list',{sort:'cost'}));
    assert.equal(list.total,3);assert.equal(list.records,5);assert.deepEqual(list.rows.map(s=>s.id),['s1','s2','s3']);
    const s=list.rows[0];assert.equal(s.count,3);assert.equal(s.tokens,4200);assert.equal(s.cacheRate,.8);
    assert.equal(s.generationTps,20);assert.equal(s.effectiveTps,10);assert.equal(s.priced,2);assert.equal(s.unpriced,1);
    assert.equal(list.rows[1].amount,0);assert.equal(list.rows[2].amount,null);
    const longer=await f.analytics.query(request('list',{days:7}));assert.equal(longer.total,4);
    const detail=await f.analytics.query(request('detail',{id:'s1'}));
    assert.equal(detail.session.count,3);assert.equal(detail.fees.priced,2);assert.equal(detail.fees.unpriced,1);
    assert.ok(Math.abs(detail.fees.parts.reduce((s,p)=>s+p.amount,0)-detail.session.amount)<1e-12);
    assert.deepEqual(detail.fees.reasons,[{reason:'cache_write_count_missing',count:1}]);
  }finally{f.close();}
});

test('cooperative scans freeze their row boundary; cached pages remain stable when new responses arrive',async()=>{
  let f,inserted=false,yields=0;
  f=fixture({yieldControl:async()=>{yields++;if(!inserted){inserted=true;f.put(record('late','new',{input:9999}));}}});
  try{
    for(let i=0;i<10;i++)f.put(record('r'+i,'s'+i,{at:NOW-30000+i}));
    const list=await f.analytics.query(request());assert.equal(list.total,10);assert.ok(yields>1);
    const page=await f.analytics.query(request('list',{page:1,view:list.view}));assert.equal(page.total,10);assert.equal(page.rows.length,2);
    f.advance(2000);const fresh=await f.analytics.query(request('list',{fresh:true}));assert.equal(fresh.total,11);assert.equal(fresh.rows[0].id,'new');
    const same=await f.analytics.query(request('list',{view:list.view,page:1}));assert.deepEqual(same.rows,page.rows);
    const count=yields;await f.analytics.query(request());assert.equal(yields,count);
  }finally{f.close();}
});

test('session detail pages keep a consistent cost snapshot while previously unpriced records are priced',async()=>{
  const f=fixture();
  try{
    for(let i=0;i<20;i++)f.put(record('r'+i,'s',{at:NOW-30000+i}),i===0?{amount:null,reason:'pricing_pending'}:undefined);
    const first=await f.analytics.query(request('detail',{id:'s'}));assert.equal(first.pages,2);assert.equal(first.fees.priced,19);
    f.put(record('r0','s',{at:NOW-30000}));
    const page=await f.analytics.query(request('detail',{id:'s',view:first.view,page:1}));
    assert.equal(page.fees.priced,19);assert.equal(page.rows.find(r=>r.id==='r0').pricing.amount,null);
    f.advance(2000);const fresh=await f.analytics.query(request('detail',{id:'s',fresh:true}));assert.equal(fresh.fees.priced,20);
    await assert.rejects(f.analytics.query(request('detail',{id:'other',view:first.view})),e=>e.code==='expired');
  }finally{f.close();}
});

test('bounded detail failure leaves the ranking usable; missing decomposition does not erase frozen cost',async()=>{
  const f=fixture({maxDetailRows:2});
  try{
    for(let i=0;i<3;i++)f.put(record('r'+i));
    const list=await f.analytics.query(request());
    await assert.rejects(f.analytics.query(request('detail',{id:'s1'})),e=>e.code==='detail_too_large');
    assert.equal((await f.analytics.query(request('list',{view:list.view}))).rows[0].count,3);
    f.analytics.maxDetailRows=10;f.analytics.setPrices([]);
    const detail=await f.analytics.query(request('detail',{id:'s1'}));
    assert.equal(detail.fees.decomposed,0);assert.equal(detail.fees.unexplained,detail.session.amount);
    assert.equal(detail.fees.parts[0].amount,null);
  }finally{f.close();}
});

test('session request validation bounds ranges, pages, text and identifiers',()=>{
  assert.equal(parseSessionQuery(new URLSearchParams('days=7&sort=cost'), 'list').days,7);
  for(const query of ['days=365','page=-1','sort=__proto__','agent=invalid','q='+'x'.repeat(161),'view=../../file']){
    assert.throws(()=>parseSessionQuery(new URLSearchParams(query),'list'),/invalid_query/);
  }
  assert.throws(()=>parseSessionQuery(new URLSearchParams('id=../../auth.json'),'detail'),/invalid_query/);
});

test('parent/child tasks keep disjoint usage, support nested parents, and freeze relation metadata with detail pages',async()=>{
  const f=fixture();
  try {
    f.analytics.agents.ingest({id:'parent',source:'cli'});
    f.analytics.agents.ingest({id:'child',parent_thread_id:'parent',agent_path:'/root/check',agent_nickname:'Newton'});
    f.analytics.agents.ingest({id:'grandchild',parent_thread_id:'child',agent_path:'/root/check/proof'});
    f.analytics.agents.ingest({id:'orphan',parent_thread_id:'outside',agent_path:'/root/orphan'});
    f.analytics.agents.ingest({id:'fork',source:'cli',forked_from_id:'parent'});
    f.analytics.agents.titles.set('parent','验证主任务');f.analytics.agents.titles.set('outside','旧父任务');
    for(const id of ['parent','child','grandchild','orphan','fork','unknown'])f.put(record(id,id));
    const all=await f.analytics.query(request());
    assert.equal(all.records,6);assert.equal(all.rows.reduce((n,s)=>n+s.tokens,0),6600);
    const parents=await f.analytics.query(request('list',{agent:'parent',view:all.view}));
    assert.deepEqual(parents.rows.map(r=>r.id).sort(),['child','parent']);
    const children=await f.analytics.query(request('list',{agent:'subagent',view:all.view}));assert.equal(children.matched,3);
    const main=await f.analytics.query(request('list',{agent:'main',view:all.view}));assert.equal(main.matched,2);
    assert.equal((await f.analytics.query(request('list',{agent:'unknown',view:all.view}))).matched,1);
    assert.equal((await f.analytics.query(request('list',{q:'Newton 验证主任务 /root/check',view:all.view}))).rows[0].id,'child');
    const detail=await f.analytics.query(request('detail',{id:'parent'}));
    assert.equal(detail.session.tokens,1100);assert.equal(detail.session.count,1);assert.deepEqual(detail.rows.map(r=>r.id),['parent']);
    assert.equal(detail.relations.children.length,1);assert.equal(detail.relations.children[0].id,'child');
    assert.equal(detail.relations.children[0].tokens,1100);assert.equal(detail.relations.children[0].available,true);
    f.analytics.agents.ingest({id:'new-child',parent_thread_id:'parent'});
    const frozen=await f.analytics.query(request('detail',{id:'parent',view:detail.view}));
    assert.deepEqual(frozen.relations,detail.relations);assert.equal(frozen.session.agent.childCount,1);
    const nested=await f.analytics.query(request('detail',{id:'child'}));
    assert.equal(nested.relations.parent.id,'parent');assert.equal(nested.relations.children[0].id,'grandchild');
    const orphan=await f.analytics.query(request('detail',{id:'orphan'}));
    assert.equal(orphan.relations.parent.title,'旧父任务');assert.equal(orphan.relations.parent.available,false);
    assert.equal(orphan.relations.parent.tokens,undefined);
    f.advance(2000);const fresh=await f.analytics.query(request('detail',{id:'parent',fresh:true}));
    assert.equal(fresh.relations.children.length,2);assert.equal(fresh.session.tokens,1100);
    assert.equal(fresh.relations.children.find(r=>r.id==='new-child').available,false);
  } finally {f.close();}
});

test('conversation totals include nested agents exactly once and keep usage/cost independent of missing timing',async()=>{
  const f=fixture();
  try {
    for (const [id,parent] of [['root',null],['child','root'],['grandchild','child'],['outside-child','outside']])
      f.analytics.agents.ingest({id,source:parent?undefined:'cli',parent_thread_id:parent});
    f.analytics.agents.ingest({id:'fork',source:'cli',forked_from_id:'root'});
    f.analytics.agents.titles.set('child','检查缓存');
    f.put(record('a','root'));
    const noTiming=record('b','child',{stream:null,firstDelay:null,streamReason:'hidden_reasoning_timing',output:500});
    const frozen=charge(noTiming);f.put(noTiming,frozen);f.put(noTiming,frozen);
    f.put(record('c','grandchild'),{amount:null,reason:'historical_price_unavailable'});
    f.put(record('d','fork'));f.put(record('e','outside-child'));
    const own=await f.analytics.query(request());
    const all=await f.analytics.query(request('list',{scope:'conversation'}));
    assert.equal(all.total,3);assert.equal(all.agents,5);assert.equal(all.records,5);
    for(const key of ['tokens','input','cached','written','output','reasoning','count','priced'])
      assert.equal(all.rows.reduce((n,s)=>n+s[key],0),own.rows.reduce((n,s)=>n+s[key],0),key);
    const total=all.rows.find(s=>s.id==='root');assert.equal(total.count,3);assert.equal(total.tokens,3700);
    assert.equal(total.output,700);assert.equal(total.streamCount,2);assert.equal(total.generationTps,20);
    assert.ok(Math.abs(total.amount-own.rows.filter(s=>['root','child'].includes(s.id)).reduce((n,s)=>n+s.amount,0))<1e-12);
    const found=await f.analytics.query(request('list',{scope:'conversation',q:'检查缓存',view:all.view}));
    assert.equal(found.matched,1);assert.equal(found.rows[0].id,'root');
    const detail=await f.analytics.query(request('detail',{scope:'conversation',id:'root'}));
    assert.equal(detail.session.tokens,total.tokens);assert.equal(detail.fees.priced,2);assert.equal(detail.fees.unpriced,1);
    assert.equal(detail.models[0].tokens,total.tokens);assert.equal(detail.models[0].generationTps,20);
    assert.deepEqual(detail.rows.map(r=>r.id).sort(),['a','b','c']);
    assert.equal(detail.rows.find(r=>r.id==='b').pricing.amount,frozen.amount);
    assert.equal(detail.relations.members.length,3);
    const outside=await f.analytics.query(request('detail',{scope:'conversation',id:'outside'}));
    assert.equal(outside.session.tokens,1100);assert.equal(outside.session.agentCount,1);
    f.analytics.agents.ingest({id:'child',parent_thread_id:'fork'});
    const unchanged=await f.analytics.query(request('detail',{scope:'conversation',id:'root',view:detail.view}));
    assert.deepEqual(unchanged,detail);
    await assert.rejects(f.analytics.query(request('detail',{scope:'agent',id:'root',view:detail.view})),/expired/);
  } finally {f.close();}
});

test('unknown ancestry and cyclic metadata terminate without duplicating or dropping any usage',async()=>{
  const f=fixture();
  try {
    f.analytics.agents.ingest({id:'a',parent_thread_id:'b'});f.analytics.agents.ingest({id:'b',parent_thread_id:'a'});
    f.analytics.agents.ingest({id:'c',parent_thread_id:'b'});f.analytics.agents.ingest({id:'orphan',source:'subagent'});
    for(const id of ['a','b','c','orphan','unknown'])f.put(record(id,id));
    const all=await f.analytics.query(request('list',{scope:'conversation'}));
    assert.equal(all.records,5);assert.equal(all.total,3);assert.equal(all.rows.reduce((n,s)=>n+s.tokens,0),5500);
    assert.equal(all.rows.find(s=>s.id==='a').count,3);assert.equal(all.rows.find(s=>s.id==='a').ownershipIncomplete,true);
    assert.equal(all.rows.find(s=>s.id==='orphan').ownershipIncomplete,true);
    assert.equal(parseSessionQuery(new URLSearchParams(),'list').scope,'conversation');
    assert.throws(()=>parseSessionQuery(new URLSearchParams('scope=wrong'),'list'),/invalid_query/);
  } finally {f.close();}
});
