'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldRefreshHistory } = require('../lib/history');
const { select, matchesModel, csvCell, csv, agentLabel } = require('../public/requests');

test('model searches accept shorthand without changing the original ID or the exact model filter', () => {
  const model = 'gpt-6.3-astra';
  const rows = [{ model, at: 1 }, { model: 'gpt-6.2-astra', at: 2 }];
  for (const query of ['63a', '6.3 Astra', '  GPT‑6.3 ASTRA ', 'gpt-6.3-astra']) {
    assert.equal(matchesModel(model, query), true);
    assert.equal(matchesModel('gpt-6.2-astra', query), false);
    assert.deepEqual(select(rows, { query }).map(r => r.model), [model]);
  }
  assert.equal(matchesModel('gpt-6.3-sol', '63a'), false);
  assert.equal(matchesModel(model, '___'), false);
  assert.equal(matchesModel(model, ''), true);
  assert.deepEqual(select(rows, { model: 'gpt-6.2-astra', query: '63a' }), []);
});

test('history refresh remains due during continuous output, waits for published data, and respects visibility/pause/cooldown', () => {
  const now = Date.parse('2026-10-23T06:00:00Z');
  const context = { now, lastVisible:now-1000, lastChanged:now-10,
    status:{capturedAt:now-1200000,sourceCapturedAt:now-1201000,nextAutoAfter:now-300000,running:false},
    collector:{sourceReady:true,paused:false} };
  assert.equal(shouldRefreshHistory(context),true);
  assert.equal(shouldRefreshHistory({...context,lastVisible:now-46000}),false);
  assert.equal(shouldRefreshHistory({...context,collector:{sourceReady:true,paused:true}}),false);
  assert.equal(shouldRefreshHistory({...context,collector:{sourceReady:false,paused:false}}),false);
  assert.equal(shouldRefreshHistory({...context,status:{...context.status,running:true}}),false);
  assert.equal(shouldRefreshHistory({...context,status:{...context.status,nextAutoAfter:now+1}}),false);
  assert.equal(shouldRefreshHistory({...context,lastChanged:now-1300000}),false);
});

test('history refresh includes events received during the previous scan and rolls over a quiet day', () => {
  const now = Date.parse('2026-10-23T06:00:00Z');
  const context = { now,lastVisible:now,lastChanged:now-1200500,
    status:{capturedAt:now-1200000,sourceCapturedAt:now-1201000,nextAutoAfter:now-300000,running:false},
    collector:{sourceReady:true,paused:false} };
  assert.equal(shouldRefreshHistory(context),true);
  assert.equal(shouldRefreshHistory({...context,lastChanged:now-172800000,status:{...context.status,capturedAt:now-86400000}}),true);
});

test('request search combines metadata filters and ranking keeps missing prices/timings last without mutating a frozen view', () => {
  const rows = [
    {id:'c',at:3,model:'alpha',project:'地图',thread:'thread-1',duration:null,output:10,pricing:null},
    {id:'b',at:2,model:'alpha',project:'地图',thread:'thread-2',duration:8000,output:50,pricing:{amount:0}},
    {id:'a',at:1,model:'beta',project:'文档',thread:'thread-3',duration:1000,output:30,pricing:{amount:1}},
  ];
  const before=JSON.stringify(rows);
  assert.deepEqual(select(rows,{query:'ALPHA 地图 thread-2'}).map(r=>r.id),['b']);
  assert.deepEqual(select(rows,{model:'beta',query:'地图'}),[]);
  assert.deepEqual(select(rows,{order:'cost'}).map(r=>r.id),['a','b','c']);
  assert.deepEqual(select(rows,{order:'duration'}).map(r=>r.id),['b','a','c']);
  assert.deepEqual(select(rows,{order:'output'}).map(r=>r.id),['b','a','c']);
  assert.deepEqual(select(rows,{order:'oldest'}).map(r=>r.id),['a','b','c']);
  assert.equal(JSON.stringify(rows),before);
});

test('CSV preserves unknown/zero values and escapes formulas, quotes and multiline project names', () => {
  assert.equal(csvCell(null),'""'); assert.equal(csvCell(0),'"0"');
  assert.equal(csvCell('  =SUM(A1)'),'"\'  =SUM(A1)"');
  assert.equal(csvCell('a,"b"\nc'),'"a,""b""\nc"');
});

test('request agent filters, task search and CSV preserve parent identity without modifying a fixed list',()=>{
  const rows=[{id:'r1',thread:'parent',at:1,agent:{kind:'main',childCount:1}},
    {id:'r2',thread:'child',at:2,sessionTitle:'校验公式',agent:{kind:'subagent',childCount:1,parentId:'parent',parentTitle:'验证主任务',path:'/root/check',nickname:'Newton',role:'=CHECK'}},
    {id:'r3',thread:'legacy',at:3}];
  const before=JSON.stringify(rows);
  assert.deepEqual(select(rows,{agent:'parent'}).map(r=>r.id),['r2','r1']);
  assert.deepEqual(select(rows,{agent:'main'}).map(r=>r.id),['r1']);
  assert.deepEqual(select(rows,{agent:'unknown'}).map(r=>r.id),['r3']);
  assert.deepEqual(select(rows,{agent:'subagent',query:'Newton 验证主任务 /root/check'}).map(r=>r.id),['r2']);
  assert.equal(agentLabel(rows[1].agent),'子代理 · 父代理');
  const result=csv(select(rows,{agent:'subagent'}));
  assert.match(result,/"parent_thread_id"/);assert.match(result,/"parent","验证主任务","\/root\/check","Newton","'=CHECK"/);
  assert.equal(result.split('\r\n').length,2);assert.equal(JSON.stringify(rows),before);
});
