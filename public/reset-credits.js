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
  const intervals=[1,3,5,10,30,0];
  function intervalLabel(minutes) {
    return minutes===0?I18n.t('仅手动'):I18n.tpl`每 ${minutes} 分钟`;
  }
  if (typeof document === 'undefined') return { view,intervals,intervalLabel };
  const $ = id => document.getElementById(id);
  const date = at => new Date(at).toLocaleString(I18n.locale,{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
  let initialized=false, status={}, nonce=null, now=Date.now(), pending=false, actionError='';
  let saving=false,saveError='',paused=false;
  const clock=at=>new Intl.DateTimeFormat(I18n.locale,{hour:'2-digit',minute:'2-digit',hourCycle:'h23',timeZone:'Asia/Shanghai'}).format(at);
  function apply(next) { if(next && (next.observedAt || 0) >= (status.observedAt || 0)) status=next; }
  function initIntervals(){
    const button=$('quotaInterval'),menu=$('quotaIntervalMenu');
    for (const n of intervals){
      const item=document.createElement('button');
      item.type='button';
      item.tabIndex=-1;
      item.setAttribute('role','menuitemradio');
      item.dataset.minutes=String(n);
      item.textContent=n?I18n.tpl`${n} 分钟`:intervalLabel(n);
      menu.append(item);
    }
    DeskModes.quotaMenu(button,menu,async item=>{
      const n=Number(item.dataset.minutes);
      if(saving||!nonce||!intervals.includes(n)||(n===status.refresh?.minutes&&!status.refresh.configError))return;
      saving=true;saveError='';paint();
      try {
        const response=await fetch(DeskModes.url('/api/quota/interval?minutes='+n),{method:'POST',headers:{'x-desk-token':nonce},signal:AbortSignal.timeout(6000)});
        if(!response.ok)throw Error('setting_failed');
        apply((await response.json()).resetCredits);
      }catch{
        saveError=I18n.t('未能保存刷新间隔，请重试。');
      }finally{saving=false;paint();}
    });
    $('quotaActions').hidden=false;
  }
  function paintInterval(){
    const plan=status.refresh,button=$('quotaInterval');
    const value=plan?.minutes??0;
    const label=intervalLabel(value);
    if($('quotaIntervalLabel').textContent!==label)$('quotaIntervalLabel').textContent=label;
    button.disabled=saving||!plan||!nonce;
    for(const option of $('quotaIntervalMenu').querySelectorAll('[data-minutes]')){
      option.setAttribute('aria-checked',String(Number(option.dataset.minutes)===value));
    }
    const next=plan?.nextAt&&!paused?I18n.tpl`下次检查 ${clock(plan.nextAt)}`:'';
    const source=DeskModes.mode==='agy'?'agy usage --json':I18n.t('优先读取本机日志，额度缺失或过期时只读查询账户。');
    button.title=[I18n.t('额度自动刷新'),next,paused?I18n.t('采集已暂停'):value?source:label].filter(Boolean).join(' · ');
    const note=$('quotaIntervalWarning');
    const message=saveError||(plan?.configError?I18n.t('设置读取失败，已暂停自动刷新，请重新选择。'):
      plan?.failures&&plan.nextAt&&!paused&&!status.running?I18n.tpl`查询失败，将在 ${clock(plan.nextAt)} 重试。`:'');
    note.hidden=!message;
    note.textContent=message;
  }
  function init(onRefresh) {
    if(initialized)return;initialized=true;
    initIntervals();
    $('resetCreditsArea').innerHTML=I18n.t('<div class="reset-credit-heading"><h3>手动重置卡</h3><strong id="resetCreditsCount">—</strong><button class="text-button" id="resetCreditsRefresh" title="只读查询额度和次数，不会使用重置卡">刷新 ↻</button></div><p class="reset-credit-meta"><span id="resetCreditsTime">尚未查询</span><span>只读查询</span></p><p class="reset-credit-message" id="resetCreditsMessage" role="status" hidden></p>');
    async function query() {
      if(pending||!nonce||view(status,Date.now()).disabled)return;
      pending=true;actionError='';paint();
      try {
        const endpoint=DeskModes.mode==='agy'?'/api/agy/usage':'/api/reset-credits/refresh';
        const response=await fetch(DeskModes.url(endpoint),{method:'POST',headers:{'x-desk-token':nonce},signal:AbortSignal.timeout(20000)});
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
    paintInterval();
    const v=view(status,now), button=$('resetCreditsRefresh'),quota=$('quotaRefresh');
    if(DeskModes.mode==='agy'){
      const busy=!!(pending||status.running);
      const warning=$('quotaIntervalWarning');
      const message=actionError||(status.error==='client_missing'?I18n.t('未找到 agy CLI。本地用量仍可查看，额度可通过状态栏接入。'):
        status.error?I18n.t('未能读取额度，请确认 agy 已登录且支持 usage --json。'):'');
      if(message&&!saveError){
        warning.hidden=false;
        warning.textContent=message;
      }
      quota.disabled=busy||v.disabled||!nonce;
      quota.title=busy?I18n.t('查询中…'):v.disabled?I18n.tpl`请 ${Math.max(1,Math.ceil((status.manualAvailableAt-now)/1000))} 秒后再查询`:'agy usage --json';
      quota.classList.toggle('updating',busy);
      quota.setAttribute('aria-busy',String(busy));
      return;
    }
    $('resetCreditsCount').textContent=v.value;
    const next=status.refresh?.nextAt;
    $('resetCreditsTime').textContent=status.updatedAt?I18n.tpl`更新于 ${date(status.updatedAt)}（北京时间）`
      :!status.loaded?I18n.t('正在读取本地缓存…'):status.running?I18n.t('查询中…')
      :next&&!paused?I18n.tpl`下次检查 ${clock(next)}`:I18n.t('尚未查询 · 点击刷新');
    button.disabled=pending||v.disabled;button.textContent=pending||status.running?I18n.t('查询中…'):I18n.t('刷新 ↻');
    button.title=pending||status.running?I18n.t('正在查询额度和次数'):v.disabled?I18n.tpl`请 ${Math.max(1,Math.ceil((status.manualAvailableAt-now)/1000))} 秒后再查询`:I18n.t('只读查询额度和次数，不会使用重置卡');
    if(quota){
      quota.disabled=button.disabled||!nonce;
      quota.title=button.title;
      const busy=!!(pending||status.running);
      quota.classList.toggle('updating',busy);
      quota.setAttribute('aria-busy',String(busy));
      quota.setAttribute('aria-label',busy?I18n.t('查询中…'):I18n.t('查询额度'));
    }
    const message=actionError||v.message;$('resetCreditsMessage').hidden=!message;$('resetCreditsMessage').textContent=message;
  }
  function render(data,onRefresh) {init(onRefresh);nonce=data.nonce;now=data.now;paused=!!data.collector?.paused;apply(data.resetCredits);paint();}
  return {render,view};
})();
if(typeof module==='object'&&module.exports)module.exports=DeskResetCredits;
