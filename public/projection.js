'use strict';
// Shared by the overview, taskbar preview and always-on-top window. The
// observation anchors the deadline even when the page has stopped polling.
function quotaProjection(limit,at,now,fit) {
  const reset=limit.resetAt*1000,left=100-limit.usedPercent;
  if(![300,10080].includes(limit.minutes)||!Number.isFinite(limit.usedPercent)||left<0||left>100||
      !(reset>now)||!(at>0&&at<=now))return null;
  if(now-at>=900000)return {state:'stale'};
  if(left===0)return {state:'empty'};
  const rate=fit?.perHour;
  if(!Number.isFinite(rate)||rate<0||!(fit.spanMs>=600000))return {state:'pending'};
  if(rate===0)return {state:'flat'};
  const finish=at+left/rate*3600000;
  if(finish<=now)return {state:'elapsed'};
  if(finish>=reset)return {state:'reset',rate,balance:Math.max(0,left-rate*(reset-at)/3600000)};
  return {state:'early',rate,finish,remaining:finish-now,earlyBy:reset-finish};
}
if(typeof module==='object'&&module.exports)module.exports=quotaProjection;
