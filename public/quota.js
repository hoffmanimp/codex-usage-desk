'use strict';
const DeskQuota = (() => {
  const I18n = typeof DeskI18n === 'undefined' ? require('./i18n') : DeskI18n;

  const GAP = 15 * 60000;
  const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const date = at => new Date(at).toLocaleString(I18n.locale,{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
  const clock = at => new Date(at).toLocaleTimeString(I18n.locale,{timeZone:'Asia/Shanghai',hour12:false});
  const windowName = minutes => !minutes?I18n.t('额度窗口'):minutes%1440===0?I18n.tpl`${minutes/1440} 天`:minutes%60===0?I18n.tpl`${minutes/60} 小时`:I18n.tpl`${minutes} 分钟`;
  const bucketName = q => q?.limitName || ({pi:'Pi',claude:'Claude Code',dsh:'DeepSeek Harness',agy:'Antigravity'})[q?.limitId] || (q?.limitId==='codex'?'Codex':q?.limitId==='unidentified'?I18n.t('未标记类别'):q?.limitId || I18n.t('额度'));
  const percent = value => `${Number(value.toFixed(1))}%`;
  function age(time,now) { const n=Math.max(0,now-time);return n<60000?I18n.t('刚刚'):n<3600000?I18n.tpl`${Math.floor(n/60000)} 分钟前`:n<86400000?I18n.tpl`${Math.floor(n/3600000)} 小时前`:I18n.tpl`${Math.floor(n/86400000)} 天前`; }
  function limitView(limit,time,now) {
    const remaining=100-limit.usedPercent;
    const expired=limit.resetAt>0?now>=limit.resetAt*1000:limit.minutes>0&&now-time>=limit.minutes*60000;
    const minutes=limit.resetAt>0?Math.max(0,Math.ceil((limit.resetAt*1000-now)/60000)):null;
    const countdown=minutes==null?null:minutes>=1440?I18n.tpl`${Math.floor(minutes/1440)} 天 ${Math.floor(minutes%1440/60)} 小时`:minutes>=60?I18n.tpl`${Math.floor(minutes/60)} 小时 ${minutes%60} 分钟`:I18n.tpl`${minutes} 分钟`;
    return {remaining:expired?null:remaining,previousRemaining:remaining,expired,stale:now-time>=GAP,
      resetText:limit.resetAt>0?I18n.tpl`${date(limit.resetAt*1000)} 重置`:I18n.t('重置时间未记录'),countdown:expired?(limit.resetAt>0?I18n.t('已到重置时间，等待新观测'):I18n.t('记录已过期，等待新观测')):countdown?I18n.tpl`距重置 ${countdown}`:null};
  }
  const windows = q => [q.primary,q.secondary].filter(Boolean).sort((a,b)=>(a.minutes??Infinity)-(b.minutes??Infinity));
  function shortStatus(q) {
    const limits=windows(q),short=limits.find(l=>l.minutes===300);
    if(short||!limits.some(l=>l.minutes===10080)||limits.some(l=>!l.minutes))return '';
    if(q.account||q.checked)return I18n.t('账户未返回 5 小时额度');
    return I18n.t('日志未提供 5 小时额度');
  }
  function seriesPoints(points) {
    // Weekly limits may switch slots when the short window is absent.
    const durations=new Set(points.flatMap(p=>windows(p).map(w=>w.minutes)));
    if(durations.size!==2||!durations.has(300)||!durations.has(10080))return points;
    return points.map(p=>{
      const limits=windows(p);
      return {...p,primary:limits.find(w=>w.minutes===300),secondary:limits.find(w=>w.minutes===10080)};
    });
  }
  function chart(history,width=600) {
    const points=seriesPoints(history.points||[]);
    if(!points.length)return I18n.t('<div class="quota-empty">这个时间范围内还没有额度观测。</div>');
    const first=points[0].time,last=points.at(-1).lastAt;
    const start=first===last?first-30000:first,end=first===last?last+30000:last;
    const left=38,top=12,height=200,innerW=width-left-14,innerH=151;
    const x=t=>left+(t-start)/(end-start)*innerW,y=v=>top+(100-v)/100*innerH;
    let body=[0,25,50,75,100].map(v=>`<line x1="${left}" x2="${width-14}" y1="${y(v)}" y2="${y(v)}" class="quota-grid"/><text x="${left-7}" y="${y(v)+4}" text-anchor="end">${v}%</text>`).join('');
    for(const [key,color] of [['primary','var(--blue)'],['secondary','var(--purple)']]) {
      let path='',previous=null,dots='';
      for(const p of points) {
        const l=p[key];if(!l){previous=null;continue;}
        const resetChanged=previous&&previous[key].resetAt!==l.resetAt;
        const connected=previous&&!resetChanged&&previous[key].minutes===l.minutes&&p.time-previous.lastAt<=GAP;
        const value=100-l.usedPercent;
        path+=`${connected?'L':'M'}${x(p.time).toFixed(2)},${y(value).toFixed(2)} L${x(p.lastAt).toFixed(2)},${y(value).toFixed(2)} `;
        const tip=I18n.tpl`${date(p.time)} · ${windowName(l.minutes)}剩余 ${percent(value)}${resetChanged?I18n.t(' · 重置时间变化'):''}`;
        dots+=`<circle cx="${x(p.time)}" cy="${y(value)}" r="${resetChanged?4:3}" fill="${resetChanged?'var(--amber)':color}"><title>${esc(tip)}</title></circle>`;
        previous=p;
      }
      body+=`<path data-quota-series="${key}" d="${path}" fill="none" stroke="${color}" stroke-width="2"/>${dots}`;
    }
    const ticks=width<450?3:5;
    for(let i=0;i<ticks;i++){const t=start+(end-start)*i/(ticks-1);body+=`<text x="${x(t)}" y="190" text-anchor="${i===0?'start':i===ticks-1?'end':'middle'}">${esc(end-start<600000?clock(t):date(t))}</text>`;}
    return I18n.tpl`<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="日志观测到的剩余额度，单位百分比">${body}</svg>`;
  }
  if(typeof document==='undefined')return {limitView,windowName,chart,shortStatus,windows};
  const $=id=>document.getElementById(id);
  let initialized=false,currentData=null,chosenBucket=null,historyBucket=null,historyDays=7,historyData=null,controller=null,sequence=0;
  function init() {
    if(initialized)return;initialized=true;
    if(DeskModes.mode==='agy')try{chosenBucket=localStorage.getItem('agy.desk.quotaBucket');}catch{}
    $('quotaBucket').addEventListener('change',()=>{
      chosenBucket=$('quotaBucket').value;
      if(DeskModes.mode==='agy')try{localStorage.setItem('agy.desk.quotaBucket',chosenBucket);}catch{}
      render(currentData);
    });
    $('quotaHistoryButton').addEventListener('click',()=>{historyBucket=$('quotaBucket').value;historyData=null;$('quotaDialog').showModal();loadHistory();});
    $('closeQuotaDialog').addEventListener('click',()=>$('quotaDialog').close());
    $('quotaDialog').addEventListener('close',()=>{controller?.abort();sequence++;});
    $('quotaHistoryDays').addEventListener('change',()=>{historyDays=Number($('quotaHistoryDays').value);historyData=null;loadHistory();});
    $('quotaHistoryRefresh').addEventListener('click',()=>loadHistory(true));
    new ResizeObserver(()=>{if(historyData&&$('quotaDialog').open)drawHistory();}).observe($('quotaHistoryChart'));
  }
  function render(data) {
    init();currentData=data;$('quotaArea').hidden=false;
    let buckets=data.quotaStatus?.buckets||[data.quota].filter(Boolean);
    const newestKnown=Math.max(0,...buckets.filter(q=>q.limitId!=='unidentified').map(q=>q.time));
    buckets=buckets.filter(q=>q.limitId!=='unidentified'||q.time>=newestKnown);
    const noAccountWindows=data.resetCredits?.quotaCheckedAt&&!data.resetCredits.quotaReturned;
    if(!buckets.length){
      $('quotaBucket').hidden=true;DeskModes.meter('',null);
      DeskForecast.render($('quotaCurrent'),null,[],data.now);
      $('quotaCurrent').innerHTML=I18n.t('<p class="quota-empty">尚未收到额度观测</p>');
      $('quotaFreshness').textContent=noAccountWindows?I18n.t('账户未返回额度数据'):DeskModes.codex?I18n.t('等待新日志，或点击查询额度'):DeskModes.mode==='agy'?(data.resetCredits?.running?I18n.t('查询中…'):I18n.t('刷新以读取各模型组额度')):I18n.t('当前模式暂无额度记录，不根据用量推算。');
      $('quotaHistoryButton').disabled=true;return;
    }
    const preferred=DeskModes.mode==='agy'?'agy.gemini':data.quota?.limitId;
    const q=buckets.find(q=>q.limitId===(chosenBucket||preferred))||buckets[0];
    const options=buckets.map(q=>`<option value="${esc(q.limitId)}">${esc(bucketName(q))} · ${esc(windows(q).map(l=>windowName(l.minutes)).join(' / '))}</option>`).join('');
    if($('quotaBucket').innerHTML!==options)$('quotaBucket').innerHTML=options;
    $('quotaBucket').value=q.limitId;$('quotaBucket').hidden=buckets.length<2;
    $('quotaHistoryButton').disabled=false;
    const root=$('quotaCurrent'),limits=windows(q);
    if(root.childElementCount!==limits.length||!root.firstElementChild?.classList.contains('quota-window')){
      root.replaceChildren(...limits.map(()=>{
        const col=document.createElement('div');
        col.className='quota-window';
        col.append(document.createElement('div'));
        return col;
      }));
    }
    for(const [i,l] of limits.entries()){
      const at=l.observedAt??q.time,v=limitView(l,at,data.now);
      const previous=l.observedAt?I18n.tpl`<div class="quota-previous">上次记录 · ${date(at)}</div>`:'';
      const col=root.children[i];
      col.classList.toggle('quota-expired',v.expired);
      col.firstElementChild.innerHTML=I18n.tpl`<div class="quota-line"><span>${esc(windowName(l.minutes))}</span><strong>${v.remaining==null?I18n.t('待更新'):percent(v.remaining)}</strong></div><div class="quota-bar" aria-hidden="true"><i style="width:${v.previousRemaining}%"></i></div><div class="quota-reset"><span title="北京时间">${esc(v.resetText)}</span>${v.expired?I18n.tpl`<span>上次剩余 ${percent(v.previousRemaining)}</span>`:''}</div>${v.countdown?`<div class="quota-countdown">${esc(v.countdown)}</div>`:''}${previous}`;
    }
    DeskForecast.render(root,q,limits,data.now);
    DeskModes.meter(q.limitId,q);
    const recent=q.account?I18n.tpl`账户查询 · ${age(q.time,data.now)}`:I18n.tpl`${age(q.time,data.now)}观测`;
    const state=data.collector?.paused?I18n.t('采集已暂停'):data.now-q.time>=GAP?I18n.t('较久未更新'):'';
    $('quotaFreshness').textContent=[bucketName(q),recent,state,noAccountWindows?I18n.t('账户未返回额度数据'):''].filter(Boolean).join(' · ');
    $('quotaFreshness').title=[I18n.tpl`观测时间 ${date(q.time)}（北京时间）`,shortStatus(q)].filter(Boolean).join(' · ');
    $('quotaWarning').hidden=!data.quotaStatus?.error;
    $('quotaWarning').textContent=data.quotaStatus?.error?I18n.t('额度历史暂不可用，当前观测及用量采集继续更新。'):'';
  }
  function drawHistory() {
    if(!historyData)return;
    const h=historyData,points=seriesPoints(h.points);
    $('quotaHistoryChart').innerHTML=chart(h,Math.max(300,$('quotaHistoryChart').clientWidth));
    $('quotaHistoryLegend').innerHTML=['primary','secondary'].filter(k=>points.some(p=>p[k])).map(k=>I18n.tpl`<span><i class="quota-dot quota-${k}"></i>${esc(windowName(points.findLast(p=>p[k])[k].minutes))}窗口</span>`).join('');
    $('quotaHistoryCaption').textContent=I18n.tpl`记录始于 ${date(h.startedAt)} · 本次读取 ${date(h.capturedAt)} · 未回填旧日志${h.truncated?I18n.t(' · 仅显示最近 2,000 段观测'):''}`;
    $('quotaHistoryRecent').innerHTML=points.slice(-6).reverse().map(p=>`<li><time>${esc(date(p.time))}</time><span>${['primary','secondary'].filter(k=>p[k]).map(k=>`${windowName(p[k].minutes)} ${percent(100-p[k].usedPercent)}`).join(' · ')}</span></li>`).join('');
  }
  async function loadHistory(fresh=false) {
    controller?.abort();controller=new AbortController();const c=controller,seq=++sequence;
    if(!historyData)for(const id of ['quotaHistoryChart','quotaHistoryLegend','quotaHistoryCaption','quotaHistoryRecent'])$(id).textContent='';
    $('quotaHistoryMessage').hidden=false;$('quotaHistoryMessage').textContent=I18n.t('正在读取额度观测…');
    $('quotaHistoryRefresh').disabled=true;
    const bucket=currentData.quotaStatus?.buckets?.find(q=>q.limitId===historyBucket)||currentData.quota;
    $('quotaDialogTitle').textContent=I18n.tpl`额度变化 · ${bucketName(bucket)}`;
    try {
      const params=new URLSearchParams({bucket:historyBucket,days:String(historyDays)});if(fresh)params.set('fresh','1');
      const response=await fetch(DeskModes.url(`/api/quota/history?${params}`),{cache:'no-store',signal:AbortSignal.any([c.signal,AbortSignal.timeout(10000)])});
      const value=await response.json();if(!response.ok)throw Error(value.error);
      if(seq!==sequence)return;historyData=value;drawHistory();$('quotaHistoryMessage').hidden=true;
    } catch(error) {
      if(!c.signal.aborted&&seq===sequence){$('quotaHistoryMessage').textContent=error.message==='busy'?I18n.t('额度历史正在读取，请稍后刷新。'):I18n.t('额度历史暂时无法读取；额度卡和用量统计仍可使用。');}
    } finally {if(seq===sequence)$('quotaHistoryRefresh').disabled=false;}
  }
  return {render,limitView,windowName,chart};
})();
if(typeof module==='object'&&module.exports)module.exports=DeskQuota;
