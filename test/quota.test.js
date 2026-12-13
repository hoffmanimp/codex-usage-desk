'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { limitView, windowName, chart } = require('../public/quota');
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
