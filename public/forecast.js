'use strict';
const DeskForecast = (() => {
  const I18n=typeof DeskI18n==='undefined'?require('./i18n'):DeskI18n;
  const project=typeof quotaProjection==='undefined'?require('./projection'):quotaProjection;
  const defaults={300:120,10080:60};
  const minute=60000;
  const when=at=>new Date(at).toLocaleString(I18n.locale,{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const pct=n=>n>0 && n<.1?'<0.1%':Number(n.toFixed(1))+'%';
  function duration(ms) {
    const n=Math.ceil(ms/minute);
    if(n>=1440)return I18n.tpl`${Math.floor(n/1440)} 天 ${Math.floor(n%1440/60)} 小时`;
    if(n>=60 && n%60)return I18n.tpl`${Math.floor(n/60)} 小时 ${n%60} 分钟`;
    return n>=60?I18n.tpl`${n/60} 小时`:I18n.tpl`${n} 分钟`;
  }
  const label=n=>n<60?I18n.tpl`近 ${n} 分钟`:I18n.tpl`近 ${n/60} 小时`;

  // Extrapolate from the reading, not from the time of this screen refresh.
  function view(limit, at, now, fit) {
    const p=project(limit,at,now,fit);
    if(!p)return null;
    if(p.state==='stale')return {summary:I18n.t('等待读数更新')};
    if(p.state==='empty')return {summary:I18n.t('额度已用尽')};
    if(p.state==='pending')
      return {summary:fit?.adjusted?I18n.t('额度突变，重新观测'):I18n.t('正在积累观测'),detail:I18n.t('至少需要 10 分钟、3 次观测')};
    const coverage=I18n.tpl`实际观测跨度 ${duration(fit.spanMs)}`;
    if(p.state==='flat')return {summary:I18n.t('未见净消耗'),detail:coverage};
    if(p.state==='elapsed')return {summary:I18n.t('预测已到期，等待读数')};
    const pace=I18n.tpl`${pct(p.rate)} / 小时`;
    const hint=I18n.t('按近期平均速度估算，包含空闲时间。实际消耗随任务而变。');
    const forecast={pace,tip:coverage+' · '+hint,
      adjustment:fit.adjusted?I18n.tpl`趋势变化，按最近 ${duration(fit.spanMs)} 估算`:''};
    if(p.state==='reset') {
      return {...forecast,summary:I18n.tpl`重置时预计剩余 ${pct(p.balance)}`,detail:I18n.t('预计可用至重置')};
    }
    const early=I18n.tpl`早于重置 ${duration(p.earlyBy)}`;
    return {...forecast,early:true,summary:I18n.tpl`预计还可用 ${duration(p.remaining)}`,
      detail:I18n.tpl`约 ${when(p.finish)} 用尽`,tip:early+' · '+forecast.tip};
  }

  const pickers=new Map(), choices=new Map();
  function picker(limit) {
    const minutes=limit.minutes;
    if(pickers.has(minutes))return pickers.get(minutes);
    const panel=document.createElement('div');
    panel.className='quota-forecast';
    panel.innerHTML='<div class="forecast-top"><span></span><button type="button" aria-haspopup="menu" aria-expanded="false"><span></span><svg viewBox="0 0 24 24" class="glyph" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button></div><div class="forecast-line"><strong></strong><span></span></div><p></p>';
    panel.querySelector('.forecast-top span').textContent=I18n.t('消耗预测');
    const button=panel.querySelector('button'),menu=document.createElement('div');
    menu.className='agent-menu quota-menu forecast-menu';
    menu.id='forecastMenu'+minutes;
    menu.hidden=true;
    menu.setAttribute('role','menu');
    const heading=document.createElement('div');
    heading.className='forecast-heading';
    heading.id=menu.id+'Label';
    heading.textContent=minutes===300?I18n.t('五小时额度 · 拟合范围'):I18n.t('周额度 · 拟合范围');
    menu.setAttribute('aria-labelledby',heading.id);
    menu.append(heading);
    button.setAttribute('aria-controls',menu.id);
    for(const {minutes:n} of limit.forecasts) {
      const item=document.createElement('button');
      item.type='button';
      item.tabIndex=-1;
      item.setAttribute('role','menuitemradio');
      item.dataset.range=String(n);
      item.textContent=label(n)+(n===defaults[minutes]?I18n.t('（默认）'):'');
      menu.append(item);
    }
    document.body.append(menu);
    const controls={panel,menu,button,heading};
    DeskModes.quotaMenu(button,menu,item=>{
      const n=Number(item.dataset.range);
      choices.set(controls.key,n);
      try{localStorage.setItem(controls.key,String(n));}catch{}
      paint(controls);
      DeskModes.meter();
    });
    pickers.set(minutes,controls);
    return controls;
  }

  function selection(bucket,minutes) {
    const key=DeskModes.key('desk.forecast.'+bucket+'.'+minutes);
    if(choices.has(key))return choices.get(key);
    try{return Number(localStorage.getItem(key))||defaults[minutes];}catch{return defaults[minutes];}
  }
  function paint({panel,button,menu,heading,key,limit,at,now}) {
    if(!choices.has(key)) {
      let n;
      try{n=Number(localStorage.getItem(key));}catch{}
      choices.set(key,limit.forecasts.some(f=>f.minutes===n)?n:defaults[limit.minutes]);
    }
    const range=choices.get(key),fit=limit.forecasts.find(f=>f.minutes===range);
    const v=view(limit,at,now,fit);
    panel.hidden=!v;
    if(!v)return;
    button.querySelector('span').textContent=label(range);
    button.setAttribute('aria-label',heading.textContent+' · '+label(range));
    for(const option of menu.querySelectorAll('[data-range]'))
      option.setAttribute('aria-checked',String(Number(option.dataset.range)===range));
    panel.classList.toggle('forecast-early',!!v.early);
    panel.title=v.tip||'';
    panel.querySelector('strong').textContent=v.summary;
    panel.querySelector('.forecast-line span').textContent=v.pace||'';
    panel.querySelector('p').textContent=[v.detail,v.adjustment].filter(Boolean).join(' · ');
  }

  function render(root, q, limits, now) {
    const active=new Set();
    for(const [i,limit] of limits.entries()) {
      if(!defaults[limit.minutes] || !limit.forecasts?.length || active.has(limit.minutes))continue;
      const control=picker(limit);
      active.add(limit.minutes);
      const container=root.children[i];
      if(control.panel.parentNode!==container)container.append(control.panel);
      const key=DeskModes.key('desk.forecast.'+q.limitId+'.'+limit.minutes);
      Object.assign(control,{key,limit,at:limit.observedAt??q.time,now});
      paint(control);
    }
    for(const [minutes,{panel,menu,button}] of pickers) {
      if(active.has(minutes))continue;
      panel.remove();
      menu.hidden=true;
      button.setAttribute('aria-expanded','false');
    }
  }
  return {render,view,defaults,selection,label};
})();
if(typeof module==='object'&&module.exports)module.exports=DeskForecast;
