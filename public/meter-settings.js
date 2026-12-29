'use strict';
const DeskMeterSettings=(()=>{
  const I18n=typeof DeskI18n==='undefined'?require('./i18n'):DeskI18n;
  const $=id=>document.getElementById(id);
  const ranges={week:[15,30,60,120,180,360,720,1440],short:[15,30,60,120,300]};
  const period={week:10080,short:300};
  const valid=(list,n,fallback)=>list.includes(n)?n:fallback;
  function preferences(v) {
    return {scope:valid(['all','week','short'],v?.scope,'all'),
      detail:valid(['time','rate','balance','credits'],v?.detail,'time'),
      week:valid(ranges.week,v?.week,0),short:valid(ranges.short,v?.short,0)};
  }
  function resolve(prefs,week,short){
    return {scope:prefs.scope,detail:prefs.detail,
      weekRange:prefs.week||valid(ranges.week,week,60),
      shortRange:prefs.short||valid(ranges.short,short,120)};
  }
  function reading(q,minutes,range,now) {
    if(!q)return null;
    const w=[q.primary,q.secondary].find(w=>w?.minutes===minutes);
    if(!w)return null;
    const at=w.observedAt??q.time;
    if(at>now||now-at>=minutes*60000||(w.resetAt>0&&w.resetAt*1000<=now))return null;
    return {...w,at,carried:!!w.observedAt,fit:w.forecasts?.find(f=>f.minutes===range)};
  }
  let key='',prefs=preferences(),current=null,agent='',persisted=true;
  function save(change) {
    prefs=preferences(change);
    try{localStorage.setItem(key,JSON.stringify(prefs));persisted=true;}catch{persisted=false;}
    DeskModes.meter();
  }
  function update(bucket,q) {
    if(q!==undefined)current=q;
    const storage=DeskModes.key('desk.meter.'+(bucket||DeskModes.mode));
    if(storage!==key){
      key=storage;
      try{prefs=preferences(JSON.parse(localStorage.getItem(key)));}catch{prefs=preferences();}
      persisted=true;
    }
    const week=DeskForecast.selection(bucket,10080),short=DeskForecast.selection(bucket,300);
    const settings=resolve(prefs,week,short);
    if($('meterDialog').open)paint(settings);
    return settings;
  }
  function paint(settings) {
    const now=Date.now(),scope=settings.scope,detail=settings.detail;
    for(const [id,choice] of [['meterScope',scope],['meterDetail',detail]]) {
      for(const b of $(id).querySelectorAll('button')){
        const selected=b.dataset.value===choice;
        b.classList.toggle('selected',selected);
        b.setAttribute('aria-pressed',String(selected));
      }
    }
    const state={name:agent,english:I18n.lang==='en',light:document.documentElement.dataset.theme==='light',detail};
    if(DeskModes.mode==='agy')state.group=current?.limitName;
    for(const k of ['week','short']){
      const select=$(k+'Row').querySelector('select'),range=settings[k+'Range'];
      const visible=scope==='all'||scope===k;
      state[k]=visible?reading(current,period[k],range,now):null;
      $(k+'Row').hidden=detail==='balance'||detail==='credits'||!state[k];
      const active=valid(ranges[k],DeskForecast.selection(current?.limitId,period[k]),DeskForecast.defaults[period[k]]);
      select.options[0].textContent=I18n.tpl`跟随面板 · ${DeskForecast.label(active)}`;
      select.value=String(prefs[k]);
    }
    const available=DeskMeter.render($('meterPreview'),state,now);
    $('meterUnavailable').hidden=available;
    $('meterUnavailable').textContent=I18n.t('所选额度暂无读数，任务栏将隐藏');
    const hints=[];
    if(!$('meterEnabled').checked)hints.push(I18n.t('任务栏显示已关闭。'));
    if(detail==='time')hints.push(I18n.t('≈ 表示预计还能使用的时间。若预计不会提前用尽，则显示“至重置”。'));
    if(detail==='rate')hints.push(I18n.t('消耗速度按每小时占总额度的百分比显示。'));
    if(detail==='credits')hints.push(I18n.t('根据本机记录估算周剩余点数。缺少可靠估值时只显示百分比。'));
    if(detail!=='balance')hints.push(I18n.t('观测不足或空间较窄时只显示余额。'));
    if(!persisted)hints.push(I18n.t('此次设置仅在当前窗口有效。'));
    $('meterHelp').textContent=hints.join(' ');
  }
  function init(name) {
    agent=name;
    $('meterCredits').hidden=!DeskModes.codex;
    for(const [id,field] of [['meterScope','scope'],['meterDetail','detail']]){
      for(const b of $(id).querySelectorAll('button')){
        b.addEventListener('click',()=>save({...prefs,[field]:b.dataset.value}));
      }
    }
    for(const k of ['week','short']){
      const select=$(k+'Row').querySelector('select');
      select.add(new Option('','0'));
      for(const n of ranges[k])select.add(new Option(DeskForecast.label(n),String(n)));
      select.addEventListener('change',()=>save({...prefs,[k]:Number(select.value)}));
    }
    const dialog=$('meterDialog');
    $('meterConfigure').addEventListener('click',()=>{
      $('activityButton').focus({preventScroll:true});
      dialog.showModal();
      DeskModes.meter();
    });
    $('meterDefaults').addEventListener('click',()=>save({}));
    for(const id of ['closeMeter','meterDone'])$(id).addEventListener('click',()=>dialog.close());
  }
  return {init,update,preferences,resolve,reading};
})();
if(typeof module==='object'&&module.exports)module.exports=DeskMeterSettings;
