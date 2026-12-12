'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { UsageParser } = require('../lib/parser');
const { summarizeSpeed, summarizeHistory } = require('../lib/metrics');
const origin = Date.parse('2026-10-13T08:00:00Z');
const row = (type, payload, seconds) => ({ type, payload, timestamp: new Date(origin + seconds * 1000).toISOString() });
const usage = (id, seconds, extra = {}) => row('token_usage_record', { response_id: id, thread_id: 'own', usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 90, reasoning_output_tokens: 60, ...extra } }, seconds);
function parser() { const p = new UsageParser(); p.feed(row('session_meta', { id:'own', cwd:'C:\\work\\project' },0));p.feed(row('turn_context',{model:'test-model'},0));return p; }

test('excludes tool wait and delayed accounting, preserves next tool boundary',()=>{
  const p=parser();p.feed(row('event_msg',{type:'task_started'},1));
  p.feed(row('event_msg',{type:'item_completed',item:{type:'Reasoning',id:'r1'},started_at_ms:origin+5000,completed_at_ms:origin+6000},6));
  p.feed(row('response_item',{type:'reasoning',id:'r1'},6));
  p.feed(row('response_item',{type:'function_call',id:'f1'},7));
  p.feed(row('response_item',{type:'function_call_output'},20));
  const first=p.feed(usage('response-1',21));
  assert.equal(first.at,origin+7000);assert.equal(first.duration,6000);assert.equal(first.stream,2000);
  p.feed(row('event_msg',{type:'item_completed',item:{type:'AgentMessage',id:'m2'},started_at_ms:origin+22000,completed_at_ms:origin+23000},23));
  const second=p.feed(usage('response-2',23));assert.equal(second.duration,3000);assert.equal(second.stream,1000);
});

test('delayed and replayed legacy snapshots never double count ledger records',()=>{
  const p=parser();p.feed(row('event_msg',{type:'task_started'},0));
  p.feed(row('response_item',{type:'message',role:'assistant',id:'a'},2));
  assert.equal(p.feed(usage('a',2)).kind,'response');
  p.feed(row('response_item',{type:'message',role:'assistant',id:'b'},5));
  const late=row('event_msg',{type:'token_count',info:{last_token_usage:{input_tokens:1000,output_tokens:90}}},6);
  assert.equal(p.feed(late),null);assert.equal(p.feed(late),null);
  assert.equal(p.feed(usage('b',7)).duration,3000);
});

test('missing first-item timing remains unknown even if a later item has timing',()=>{
  const p=parser();p.feed(row('event_msg',{type:'task_started'},0));
  p.feed(row('response_item',{type:'function_call',id:'tool'},2));
  p.feed(row('event_msg',{type:'item_completed',item:{type:'Reasoning',id:'later'},started_at_ms:origin+3000,completed_at_ms:origin+4000},4));
  assert.equal(p.feed(usage('missing',4)).stream,null);
});

test('joins completion metadata after output by item id; omits content',()=>{
  const p=parser();p.feed(row('event_msg',{type:'task_started'},0));
  p.feed(row('response_item',{type:'message',role:'assistant',id:'a',content:'PRIVATE BODY'},4));
  p.feed(row('event_msg',{type:'item_completed',item:{type:'AgentMessage',id:'a',content:'PRIVATE BODY'},started_at_ms:origin+1000,completed_at_ms:origin+4000},4));
  const r=p.feed(usage('a',4));assert.equal(r.stream,3000);assert.equal(JSON.stringify([r,p.state]).includes('PRIVATE'),false);
});

test('buffered/empty items cannot manufacture generation TPS; usage and effective timing remain intact',()=>{
  for (const item of [{type:'Reasoning',id:'first',summary_text:[],raw_content:[]}, {type:'AgentMessage',id:'first'}]) {
    const p=parser();p.feed(row('event_msg',{type:'task_started'},0));
    const start=origin+1779, end=start+(item.type==='Reasoning'?1:0);
    p.feed(row('event_msg',{type:'item_completed',item,started_at_ms:start,completed_at_ms:end},1.78));
    p.feed(row('response_item',{type:'message',role:'assistant',id:'final'},1.807));
    const r=p.feed(usage('buffered',1.82,{output_tokens:109,reasoning_output_tokens:42,cache_write_input_tokens:0}));
    assert.equal(r.stream,null);assert.equal(r.firstDelay,null);assert.ok(r.streamReason);
    assert.equal(r.duration,1807);assert.equal(r.total,1109);assert.equal(r.cached,800);assert.equal(r.reasoning,42);
    const summary=summarizeSpeed([r],origin+2000,60);
    assert.equal(summary.count,1);assert.equal(summary.tokens,109);assert.equal(summary.throughput,109/60);
    assert.equal(summary.generation,null);assert.equal(summary.effective,109/1.807);
  }
});

test('genuine short generation timing is preserved without a TPS ceiling',()=>{
  const p=parser();p.feed(row('event_msg',{type:'task_started'},0));
  p.feed(row('event_msg',{type:'item_completed',item:{type:'AgentMessage',id:'fast'},started_at_ms:origin+1000,completed_at_ms:origin+1100},1.1));
  const r=p.feed(usage('fast',1.2,{output_tokens:500}));
  assert.equal(r.stream,100);assert.equal(r.streamReason,null);assert.equal(r.output*1000/r.stream,5000);
  assert.equal(summarizeSpeed([r], origin+2000, 60).generation,5000);
});

test('a buffered reasoning summary excludes only generation timing, even in a sparse window', () => {
  const p=parser();
  p.feed(row('event_msg',{type:'task_started'},0));
  p.feed(row('event_msg',{type:'item_completed',item:{type:'Reasoning',id:'r',summary_text:['summary'],raw_content:[]},
    started_at_ms:origin+26353,completed_at_ms:origin+26358},26.358));
  p.feed(row('response_item',{type:'reasoning',id:'r'},26.398));
  p.feed(row('response_item',{type:'custom_tool_call',id:'t'},26.431));
  const r=p.feed(usage('burst',26.466,{output_tokens:665,reasoning_output_tokens:484}));
  assert.equal(r.stream,78);
  const normal={at:origin+25000,output:100,stream:4000,duration:5000};
  const summary=summarizeSpeed([normal,Object.freeze(r)],origin+30000,60);
  assert.equal(summary.count,2);
  assert.equal(summary.outlierCount,1);
  assert.equal(summary.streamCount,1);
  assert.equal(summary.timedCount,2);
  assert.equal(summary.generation,25);
  assert.equal(summary.median,25);
  assert.equal(summary.points[1].generation,null);
  assert.equal(summary.points[1].effective,665000/26431);
  assert.equal(summary.throughput,765/60);
  assert.equal(r.stream,78);
});

test('clock outliers do not set the chart scale or bias either speed and never drop usage', () => {
  const now=100000;
  const normal=Array.from({length:10},(_,i)=>({at:now-i*1000,model:'m',tier:'default',output:120,stream:4000,duration:6000}));
  const burst={...normal[0],output:900,stream:900,duration:3000};
  const result=summarizeSpeed([...normal,burst],now,60);
  assert.equal(result.generation,30);
  assert.equal(result.effective,20);
  assert.equal(result.tokens,2100);
  assert.equal(result.outlierCount,1);
  assert.deepEqual(result.points.at(-1),{at:now,output:900,effective:null,generation:null});
  const instant=summarizeSpeed([{at:now,output:80,stream:1,duration:18}],now,60);
  assert.equal(instant.generation,null);
  assert.equal(instant.effective,null);
  assert.equal(instant.throughput,80/60);
  const sparseStreams=normal.map(r=>({...r,stream:null}));
  const badClocks={...normal[0],output:665,stream:78,duration:100};
  const sparse=summarizeSpeed([...sparseStreams,badClocks],now,60);
  assert.equal(sparse.generation,null);
  assert.equal(sparse.effective,20);
  assert.equal(sparse.outlierCount,1);
  for(const different of [{model:'faster-model'},{tier:'priority'}]) {
    const mixed=summarizeSpeed([...normal,{...burst,...different}],now,60);
    assert.equal(mixed.points.at(-1).generation,1000);
    assert.equal(mixed.outlierCount,0);
  }
});

test('inherited parent ledgers and parent model output do not become child usage',()=>{
  const p=parser();assert.equal(p.feed({...usage('parent',2),payload:{...usage('parent',2).payload,thread_id:'parent'}}),null);
  assert.equal(p.feed(row('event_msg',{type:'item_completed',thread_id:'parent',item:{type:'Reasoning',id:'foreign'},started_at_ms:origin,completed_at_ms:origin+10000},10)),null);
  const r=p.feed(usage('own-no-timing',11));assert.equal(r.duration,null);assert.equal(r.stream,null);
});

test('weighted speed, idle throughput, unknown timing and exact window boundaries',()=>{
  const now=1000000;
  const rows=[{at:now-1000,output:100,duration:10000,stream:5000},{at:now-2000,output:900,duration:90000,stream:45000},{at:now-3000,output:200,duration:null,stream:null},{at:now-60000,output:9999,duration:1,stream:1},{at:now+1,output:9999,duration:1,stream:1}];
  const result=summarizeSpeed(rows,now,60);assert.equal(result.count,3);assert.equal(result.generation,20);assert.equal(result.effective,10);assert.equal(result.throughput,20);assert.equal(result.streamCount,2);
  assert.equal(summarizeSpeed([],now,60).generation,null);assert.equal(summarizeSpeed([],now,60).throughput,0);
});

test('ccusage disjoint input buckets yield correct cache hit rate without double counting',()=>{
  const h=summarizeHistory({daily:[{date:'2026-10-13',inputTokens:200,cacheReadTokens:700,cacheCreationTokens:100,outputTokens:100,reasoningOutputTokens:50,totalTokens:1100,costUSD:.1,models:{x:{totalTokens:1100}}},{date:'2026-10-12',totalTokens:9999,costUSD:20}]},1,origin);
  assert.equal(h.total.cacheRate,.7);assert.equal(h.total.tokens,1100);assert.equal(h.total.cost,.1);
});

test('previous-day cached history does not claim today had zero usage',()=>{
  const h=summarizeHistory({capturedAt:origin-86400000,daily:[]},1,origin);
  assert.equal(h.available,false);assert.equal(h.incomplete,true);
});

test('Fast settings switch per response, survive unrelated settings, and clear without inheriting the old tier',()=>{
  const p=parser();
  const settings=(value,seconds)=>p.feed(row('event_msg',{type:'thread_settings_applied',thread_settings:value},seconds));
  settings({service_tier:'priority'},0);
  assert.equal(p.feed(usage('fast',1)).tier,'priority');
  settings({model:'test-model'},2);
  assert.equal(p.feed(usage('still-fast',3)).tier,'priority');
  settings({service_tier:'default'},4);
  assert.equal(p.feed(usage('normal',5)).tier,'default');
  settings({serviceTier:'priority'},6);
  settings({serviceTier:null},7);
  assert.equal(p.feed(usage('cleared',8)).tier,'unknown');
  p.feed(row('turn_context',{model:'test-model',service_tier:'fast'},9));
  assert.equal(p.feed(usage('context-fast',10)).tier,'fast');
});

test('a late usage record keeps the response tier across a toggle, while an explicit response tier wins',()=>{
  const p=parser();
  p.feed(row('event_msg',{type:'thread_settings_applied',thread_settings:{service_tier:'priority'}},0));
  p.feed(row('response_item',{type:'message',role:'assistant',id:'a'},1));
  p.feed(row('event_msg',{type:'thread_settings_applied',thread_settings:{service_tier:'default'}},2));
  assert.equal(p.feed(usage('late-fast',3)).tier,'priority');
  p.feed(row('response_item',{type:'message',role:'assistant',id:'b'},4));
  assert.equal(p.feed(usage('next-standard',5)).tier,'default');
  p.feed(row('event_msg',{type:'thread_settings_applied',thread_settings:{service_tier:'priority'}},6));
  p.feed(row('response_item',{type:'message',role:'assistant',id:'c'},7));
  const explicit=usage('served-standard',8);explicit.payload.service_tier='default';
  assert.equal(p.feed(explicit).tier,'default');
  assert.equal(p.state.tier,'priority');
});
