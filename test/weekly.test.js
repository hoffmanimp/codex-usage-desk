'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {amount,interval,format,workValue,cycleSummary}=require('../public/weekly');
const {describe}=require('../public/meter');
const {preferences}=require('../public/meter-settings');
test('weekly USD uses the same base rates as the ledger at any context length',()=>{
  const r={credits:500,baseUsd:22,requests:21,baseUsdCount:21,unpriced:0,remaining:100,full:2000,median:1800};
  assert.equal(amount(r,'remaining',true),4.4);
  assert.equal(amount(r,'full',true),88);
  assert.equal(amount(r,'credits',true),22);
  assert.equal(format(r,'credits',true),'$22.00');
  assert.equal(format({...r,baseUsd:null},'credits',true),'—');
  assert.equal(amount(r,'median',true),79.2);
  assert.equal(amount({...r,remaining:0},'remaining',true),0);
  assert.equal(amount(r,'full',false),2000);
  assert.equal(amount({...r,unpriced:2},'full',true),null);
  assert.equal(amount({...r,baseUsdCount:15},'full',true),null);
  assert.equal(amount({...r,baseUsdCount:15},'credits',true),22);
  assert.equal(amount({...r,baseUsd:null},'credits',true),null);
  assert.equal(amount({...r,baseUsd:undefined},'full',true),null);
  assert.equal(amount({...r,full:null},'full',true),null);
});
const now=1800000000000,end=now+86400000;
const current={active:true,start:end-604800000,end,observedAt:now-10000,full:28000,
  remaining:5000,credits:21000,baseUsd:840,requests:210,baseUsdCount:210,unpriced:0,usedPercent:82};
const replay={result:{at:now-5000,current}};
const account=({used=82,reset=end,at=now}={})=>({quotaStatus:{buckets:[
  {limitId:'other',time:at,primary:{minutes:10080,usedPercent:5,resetAt:(end+500000)/1000}},
  {limitId:'codex',time:at,primary:{minutes:300,usedPercent:63,resetAt:now/1000+60},
    secondary:{minutes:10080,usedPercent:used,resetAt:reset/1000}}
]}});
test('cycle total is independent of the chosen overview period and local spending',()=>{
  for(const days of [1,7,30]){
    const result=cycleSummary(replay,{...account(),history:{days},versionedCost:{amount:100*days}},now);
    assert.equal(result.total,1120);
    assert.equal(result.spent,840);
    assert.equal(result.left,200);
    assert.equal(result.used,82);
    assert.equal(result.state,null);
  }
  assert.equal(cycleSummary(replay,{quotaStatus:{buckets:[]}},now).total,1120);
  assert.equal(cycleSummary(replay,account({reset:end+1000}),now).total,1120);
});
test('a newer account reading updates only the matching weekly balance',()=>{
  const view=cycleSummary(replay,account({used:90}),now);
  assert.equal(view.total,1120);
  assert.ok(Math.abs(view.left-112)<1e-8);
  assert.equal(view.spent,840);
  assert.equal(cycleSummary(replay,account({used:100}),now).left,0);
  assert.equal(cycleSummary(replay,account({used:79,at:now-60000}),now).used,82);
  assert.equal(cycleSummary(replay,account({used:84,at:now-7000}),now).left,null);
});
test('expired or replaced weeks never show the previous cycle amount',()=>{
  for(const view of [cycleSummary(replay,account({reset:end+900000}),now),cycleSummary(replay,null,end)]){
    assert.equal(view.row,null);
    assert.equal(view.spent,null);
    assert.equal(view.total,null);
    assert.equal(view.left,null);
  }
  const pending=cycleSummary(null,account(),now);
  assert.equal(pending.used,82);
  assert.equal(pending.total,null);
  assert.equal(cycleSummary(replay,null,now+900000).stale,true);
});
test('incomplete or uncalibrated cycles show local usage without fabricating capacity',()=>{
  for(const changes of [{full:null},{baseUsdCount:209},{unpriced:1},{incomplete:true}]){
    const summary=cycleSummary({result:{current:{...current,...changes}}},account(),now);
    assert.equal(summary.total,null);
    assert.equal(summary.left,null);
    assert.equal(summary.spent,840);
    assert.ok(summary.state);
  }
});
test('Work is conditional and percentage rounding can hide a small difference',()=>{
  const g={net:120,low:20,high:220};
  assert.equal(workValue(g,false).onlyWork,false);
  assert.equal(workValue(g,true).onlyWork,true);
  assert.equal(workValue({...g,low:0},true).amount,null);
  assert.equal(workValue(null,true),null);
});
test('calibration requires an elapsed interval',()=>{
  const a='2026-12-10T03:00Z',b='2026-12-10T06:00Z';
  assert.deepEqual(interval(a,b,Date.parse(b)),[Date.parse(a),Date.parse(b)]);
  assert.equal(interval(a,b,Date.parse(a)),null);
  assert.equal(interval(b,a,Date.parse(b)),null);
  assert.equal(interval('',b,Date.parse(b)),null);
});
test('the optional weekly credit label never replaces observed balances',()=>{
  const t=1800000000000;
  const w={at:t,minutes:10080,usedPercent:50,remainingCredits:1100};
  assert.equal(preferences({detail:'credits'}).detail,'credits');
  assert.equal(describe(w,'credits',false,t).hint,'≈ 1100 C');
  assert.equal(describe(w,'credits',false,t).amount,'50%');
  assert.equal(describe({...w,minutes:300},'credits',false,t).hint,'');
  assert.equal(describe({...w,remainingCredits:null},'credits',false,t).hint,'');
  assert.equal(describe(w,'credits',false,t+900000).hint,'');
});
