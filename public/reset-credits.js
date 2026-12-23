'use strict';
const DeskResetCredits = (() => {
  const I18n = typeof DeskI18n === 'undefined' ? require('./i18n') : DeskI18n;

  function view(status = {}, now = Date.now()) {
    const known = Number.isSafeInteger(status.count) && status.count >= 0;
    const errors = { client_missing:I18n.t('未找到本机 Codex 客户端。'), client_unavailable:I18n.t('暂时无法启动查询，请稍后重试。'),
      timeout:I18n.t('查询超时，保留上次结果。'), not_signed_in:I18n.t('请先在 Codex 中登录账户。'), query_failed:I18n.t('查询失败，保留上次结果。'),
      invalid_response:I18n.t('返回的次数无法确认，保留上次结果。'), cache_unavailable:I18n.t('本地缓存不可用，请手动刷新。'), cache_write_failed:I18n.t('结果已更新，但缓存未能保存。') };
    return { value: known ? I18n.tpl`${status.count} 次` : '—', disabled: !!status.running || now < (status.manualAvailableAt || 0),
      message: errors[status.error] || (status.updatedAt && !known ? I18n.t('服务暂未提供重置卡次数。') : '') };
  }
  if (typeof document === 'undefined') return { view };
  const $ = id => document.getElementById(id);
  const date = at => new Date(at).toLocaleString(I18n.locale,{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
  let initialized=false, status={}, nonce=null, now=Date.now(), pending=false, actionError='';
  function apply(next) { if(next && (next.observedAt || 0) >= (status.observedAt || 0)) status=next; }
  function init(onRefresh) {
    if(initialized)return;initialized=true;
    $('resetCreditsArea').innerHTML=I18n.t('<div class="reset-credit-heading"><h3>手动重置卡</h3><strong id="resetCreditsCount">—</strong><button class="text-button" id="resetCreditsRefresh" title="只读查询额度和次数，不会使用重置卡">刷新 ↻</button></div><p class="reset-credit-meta"><span id="resetCreditsTime">尚未查询</span><span>只读查询</span></p><p class="reset-credit-message" id="resetCreditsMessage" role="status" hidden></p>');
    async function query() {
      if(pending||!nonce||view(status,Date.now()).disabled)return;
      pending=true;actionError='';paint();
      try {
        const response=await fetch('/api/reset-credits/refresh',{method:'POST',headers:{'x-desk-token':nonce},signal:AbortSignal.timeout(20000)});
        if(!response.ok)throw Error('request_failed');
        const result=await response.json();apply(result.resetCredits);
        await onRefresh();
      } catch {actionError=I18n.t('暂时无法完成查询，保留上次结果。');}
      finally {pending=false;now=Date.now();paint();}
    }
    $('resetCreditsRefresh').addEventListener('click',query);
    $('quotaRefresh')?.addEventListener('click',query);
  }
  function paint() {
    const v=view(status,now), button=$('resetCreditsRefresh'),quota=$('quotaRefresh');
    $('resetCreditsCount').textContent=v.value;
    $('resetCreditsTime').textContent=status.updatedAt?I18n.tpl`更新于 ${date(status.updatedAt)}（北京时间）`:status.loaded?I18n.t('尚未查询 · 点击刷新'):I18n.t('正在读取本地缓存…');
    button.disabled=pending||v.disabled;button.textContent=pending||status.running?I18n.t('查询中…'):I18n.t('刷新 ↻');
    button.title=pending||status.running?I18n.t('正在查询额度和次数'):v.disabled?I18n.tpl`请 ${Math.max(1,Math.ceil((status.manualAvailableAt-now)/1000))} 秒后再查询`:I18n.t('只读查询额度和次数，不会使用重置卡');
    if(quota){
      quota.disabled=button.disabled||!nonce;
      quota.title=button.title;
      quota.textContent=pending||status.running?I18n.t('查询中…'):I18n.t('查询额度');
    }
    const message=actionError||v.message;$('resetCreditsMessage').hidden=!message;$('resetCreditsMessage').textContent=message;
  }
  function render(data,onRefresh) {init(onRefresh);nonce=data.nonce;now=data.now;apply(data.resetCredits);paint();}
  return {render,view};
})();
if(typeof module==='object'&&module.exports)module.exports=DeskResetCredits;
