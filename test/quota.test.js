'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { limitView, windowName, chart, windows, shortStatus } = require('../public/quota');
const NOW=Date.parse('2026-10-31T12:00:00Z');
function observation(time, used = 67, extra = {}) {
  return {time, limitId:'codex', primary:{usedPercent:used,minutes:10080,resetAt:extra.primary?.resets_at ?? NOW/1000+86400}};
}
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
test('weekly-only reports distinguish their source and never turn into a five-hour balance',()=>{
  const weekly=observation(NOW);
  assert.equal(windows(weekly).length,1);
  assert.equal(shortStatus(weekly),'日志未提供 5 小时额度');
  assert.equal(shortStatus({...weekly,account:true}),'账户未返回 5 小时额度');
  const both={...weekly,secondary:{minutes:300,usedPercent:100,observedAt:NOW-60000}};
  assert.equal(shortStatus(both),'');
  const limits=windows(both);
  assert.deepEqual(limits.map(l=>l.minutes),[300,10080]);
  assert.equal(windowName(limits[0].minutes),'5 小时');
  assert.equal(limitView(limits[0],limits[0].observedAt,NOW).remaining,0);
  assert.equal(shortStatus({primary:{minutes:60,usedPercent:10}}),'');
  const expired=limitView(limits[0],NOW,NOW+300*60000);
  assert.equal(expired.remaining,null);
  assert.equal(expired.countdown,'记录已过期，等待新观测');
});
test('a weekly-only primary slot never connects to five-hour observations',()=>{
  const five={minutes:300,usedPercent:20,resetAt:NOW/1000+3600};
  const week=observation(NOW).primary;
  const points=[{primary:five,secondary:week},{primary:week},{primary:week,secondary:five}]
    .map((p,i)=>({...p,time:NOW+i*60000,lastAt:NOW+i*60000}));
  const svg=chart({points});
  const paths=[...svg.matchAll(/data-quota-series="\w+" d="([^"]*)"/g)].map(m=>m[1]);
  assert.deepEqual(paths.map(s=>(s.match(/M/g)||[]).length),[2,1]);
  assert.equal((svg.match(/5 小时剩余/g)||[]).length,2);
  assert.equal((svg.match(/7 天剩余/g)||[]).length,3);
});
