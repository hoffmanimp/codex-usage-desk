'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {view,defaults}=require('../public/forecast');
const {message,localizedNotes}=require('../public/updates');
const now=1800000000000, m=60000;
const week={minutes:10080,usedPercent:70,resetAt:now/1000+86400};
const short={minutes:300,usedPercent:70,resetAt:now/1000+2*3600};
const fit={perHour:10,spanMs:60*m};

test('separate defaults and time-to-empty use the observation timestamp',()=>{
  assert.deepEqual(defaults,{300:120,10080:60});
  const run=view(week,now-5*m,now,fit);
  assert.equal(run.summary,'预计还可用 2 小时 55 分钟');
  assert.equal(run.early,true);
  assert.match(run.tip,/早于重置/);
  assert.equal(view(week,now-5*m,now+2*m,fit).detail,run.detail);
  const lasts=view(short,now,now,fit);
  assert.equal(lasts.summary,'重置时预计剩余 10%');
  assert.equal(lasts.early,undefined);
  assert.equal(view(short,now,now,{...fit,perHour:15}).summary,'重置时预计剩余 0%');
  assert.equal(view(short,now,now,{...fit,perHour:30}).early,true);
});

test('no extrapolation from a stale, missing or discontinuous reading',()=>{
  assert.equal(view({...week,resetAt:now/1000},now,now,fit),null);
  assert.equal(view({...short,resetAt:null},now,now,fit),null);
  assert.equal(view({...short,minutes:60},now,now,fit),null);
  assert.equal(view(week,now-15*m,now,fit).summary,'等待读数更新');
  assert.equal(view({...week,usedPercent:100},now,now,fit).summary,'额度已用尽');
  assert.equal(view({...short,usedPercent:99},now-10*m,now,fit).summary,'预测已到期，等待读数');
  assert.equal(view(short,now,now,{...fit,perHour:0}).summary,'未见净消耗');
  assert.equal(view(short,now,now,{}).summary,'正在积累观测');
  assert.equal(view(short,now,now,{adjusted:true,perHour:null}).summary,'额度突变，重新观测');
  assert.match(view(short,now,now,{...fit,adjusted:true}).adjustment,/趋势变化/);
});

test('version check labels distinguish errors, upgrades, current and local builds',()=>{
  assert.match(message({error:'rate_limited'}),/限制/);
  assert.match(message({error:'invalid_release'}),/无法确认/);
  assert.match(message({error:'unavailable'}),/无法连接/);
  const result={current:'0.8.0',latest:'0.8.0',available:false};
  assert.equal(message(result),'已是最新正式版');
  assert.match(message({...result,latest:'0.7.1'}),/本机版本高于/);
  assert.equal(message({...result,latest:'0.10.0',available:true}),'发现新版本 v0.10.0');
  const notes='## Update\r\n\r\n**Details**\r\n## 应用更新\r\n\r\n说明';
  assert.equal(localizedNotes(notes,'zh'),'应用更新\n\n说明');
  assert.equal(localizedNotes(notes,'en'),'Update\n\nDetails');
  assert.equal(localizedNotes('## One\n## Two','zh'),'One\nTwo');
});
