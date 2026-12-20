'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {seriesFor,chartStep,axisLabel} = require('../public/series');
const hour = 3600000;
const start = Date.parse('2026-01-31T00:00:00+08:00');
const today = {days:1,from:'2026-01-31',daily:[]};
const receipt = {hour:1,input:1000,cached:810,output:90,amount:null,priced:0,records:1};
const hourly = {start,rows:[receipt,{...receipt,hour:10,amount:0,priced:1}]};

test('hourly bars count cached input once, keep gaps and distinguish free from unpriced',()=>{
  const {perHour,rows}=seriesFor(today,{},hourly,start+10*hour);
  assert.ok(perHour);
  assert.equal(rows.length,10);
  assert.deepEqual(rows[0],{label:'01:00',date:'01:00',total:1090,cached:810,fresh:190,output:90,cost:receipt});
  assert.equal(rows[1].total,0);
  assert.equal(rows[1].cost,undefined);
  assert.equal(rows[9].cost.amount,0);
  assert.equal(rows[9].label,'10:00');
});

test('hours roll over at Shanghai midnight and stop at the current hour',()=>{
  const atMidnight=seriesFor(today,{},hourly,start);
  assert.deepEqual(atMidnight.rows.map(r=>r.label),['00:00']);
  const last=seriesFor(today,{},hourly,start+24*hour-1);
  assert.equal(last.rows.at(-1).label,'23:00');
  const next={...today,from:'2026-02-01'};
  for (const partial of [undefined,hourly,{start:start+24*hour,rows:null}]) {
    const v=seriesFor(next,{},partial,start+24*hour);
    assert.equal(v.perHour,false);
    assert.equal(v.rows[0].date,'2026-02-01');
  }
});

test('daily counts come from the snapshot, prices match by local date across months',()=>{
  for (const days of [7,30]) {
    const date='2026-02-01';
    const history={...today,days,daily:[{date,cacheReadTokens:75,inputTokens:10,cacheCreationTokens:4,outputTokens:11,totalTokens:100}]};
    const cost={daily:[{date,amount:1.2,priced:2,records:3}]};
    const v=seriesFor(history,cost,hourly,start+hour);
    assert.equal(v.perHour,false);
    assert.equal(v.rows.length,days);
    assert.equal(v.rows[1].fresh,14);
    assert.equal(v.rows[1].total,100);
    assert.equal(v.rows[1].cost.amount,1.2);
    assert.equal(v.rows[1].label,'02/01');
  }
});

test('axis labels fit both very small charges and billions of tokens',()=>{
  for (const n of [0,0.000014,0.1,3,200,30000,2.91e9]) {
    const step=chartStep(n);
    assert.ok(Number.isFinite(step)&&step>0&&step*4>=n);
  }
  assert.equal(axisLabel(.000025,true),'$0.000025');
  assert.equal(axisLabel(1250000000,false),'1.25B');
});
