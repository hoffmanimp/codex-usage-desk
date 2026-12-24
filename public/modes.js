'use strict';
const DeskModes = (() => {
  const I18n=DeskI18n, $=id=>document.getElementById(id);
  const names={codex:'Codex',pi:'Pi',dsh:'DeepSeek Harness',claude:'Claude Code'};
  function read(key,fallback) { try{return localStorage.getItem(key)??fallback;}catch{return fallback;} }
  const saved=read('desk.agent','codex'),mode=Object.hasOwn(names,saved)?saved:'codex';
  const codex=mode==='codex';
  const key=k=>codex?k:mode+'.'+k;
  const url=path=>codex?path:path+(path.includes('?')?'&':'?')+'mode='+mode;
  const root=document.documentElement;
  root.dataset.agent=mode;
  let chosen='',lastMessage='';
  function meter(next=chosen){
    if(!window.ipc?.postMessage)return;
    chosen=next;
    const message=JSON.stringify({enabled:$('meterEnabled').checked,mode,bucket:chosen,
      english:I18n.lang==='en'});
    if(message!==lastMessage){window.ipc.postMessage(message);lastMessage=message;}
  }
  const chooser=$('agentMode'),menu=$('agentMenu');
  const items=[...menu.querySelectorAll('[data-mode]')];
  const selected=items.find(item=>item.dataset.mode===mode);
  $('agentName').textContent=names[mode];
  function toggleMenu(open,restore=false){
    menu.hidden=!open;
    chooser.setAttribute('aria-expanded',String(open));
    if(open)selected.focus({preventScroll:true});
    else if(restore)chooser.focus({preventScroll:true});
  }
  chooser.addEventListener('click',()=>toggleMenu(menu.hidden));
  chooser.addEventListener('keydown',event=>{
    if(!['ArrowDown','ArrowUp'].includes(event.key))return;
    event.preventDefault();
    toggleMenu(true);
  });
  for(const item of items){
    item.setAttribute('aria-checked',String(item===selected));
    item.addEventListener('click',()=>{
      const next=item.dataset.mode;
      toggleMenu(false,true);
      if(next===mode||!Object.hasOwn(names,next))return;
      try{localStorage.setItem('desk.agent',next);}catch{return;}
      // Start a fresh document so old requests, pins and dialogs cannot cross modes.
      location.reload();
    });
  }
  menu.addEventListener('keydown',event=>{
    const i=items.indexOf(document.activeElement),n=items.length;
    const move={ArrowDown:(i+1)%n,ArrowUp:(i+n-1)%n,Home:0,End:n-1};
    if(event.key==='Escape'){
      event.preventDefault();toggleMenu(false,true);
    }else if(Object.hasOwn(move,event.key)){
      event.preventDefault();items[move[event.key]].focus({preventScroll:true});
    }else if(event.key==='Tab'){
      toggleMenu(false,true);
    }else if(!event.ctrlKey&&!event.altKey&&!event.metaKey&&event.key.length===1&&event.key!==' '){
      const match=items.slice(i+1).concat(items.slice(0,i+1)).find(el=>names[el.dataset.mode].toLowerCase().startsWith(event.key.toLowerCase()));
      match?.focus({preventScroll:true});
    }
  });
  function outside(event){
    if(!menu.hidden&&!chooser.parentElement.contains(event.target))toggleMenu(false);
  }
  document.addEventListener('pointerdown',outside);
  document.addEventListener('focusin',outside);
  window.addEventListener('blur',()=>toggleMenu(false));
  if(!codex){
    const extra=document.createElement('button');
    extra.dataset.days='90';extra.textContent=I18n.t('近 90 天');extra.setAttribute('aria-pressed','false');
    $('periods').append(extra);
    $('resetCreditsArea').hidden=true;
    $('sourceInfo').hidden=false;
    document.querySelector('.pricing-panel').hidden=true;
  }
  document.addEventListener('DOMContentLoaded',()=>{
    if(!codex){
      document.title=names[mode]+' · '+I18n.t('用量概览');
      document.querySelector('.cost-card .metric-label span').textContent=I18n.t('日志估算费用');
      const overview=$('meaning-overview'),cost=$('meaning-cost');
      overview.querySelector('dd').textContent=I18n.t('仅统计当前智能体的本机响应记录');
      overview.querySelector('dd:last-child').textContent=I18n.t('总览和任务用量均来自当前模式的本机索引。');
      overview.querySelector('.input-details:not(#freshInput)').hidden=true;
      const lead=cost.querySelector('.meaning-lead');
      lead.textContent=I18n.t('仅汇总日志明确记录的美元费用。未记录费用的响应仍计入用量，不按其他智能体的价格补算。');
      cost.replaceChildren(lead);
      $('meaning-requests').querySelector('dd:last-child').textContent=I18n.t('速度只使用日志提供的计时，费用沿用日志中的美元金额。缺少依据时显示破折号。');
    }
    const option=$('meterOption'),toggle=$('meterEnabled');
    option.hidden=!window.ipc?.postMessage;
    toggle.checked=read('desk.showQuota','on')==='on';
    toggle.addEventListener('change',()=>{
      try{localStorage.setItem('desk.showQuota',toggle.checked?'on':'off');}catch{}
      meter();
    });
    meter();
  });
  function summary(data){
    if(codex)return;
    const c=data.collector,last=c.lastEvent;
    const when=last?new Intl.DateTimeFormat(I18n.locale,{timeZone:'Asia/Shanghai',month:'short',day:'numeric'}).format(last):'';
    $('sourceSummary').textContent=names[mode]+' · '+(!c.discovered?I18n.t('正在读取本机记录'):!last?I18n.t('暂无响应记录'):I18n.tpl`最近响应 ${when}`);
    $('sourceDetail').textContent=last?I18n.tpl`近 90 天共 ${c.records} 次响应。费用和计时来自当前智能体的记录。`
      :mode==='claude'?I18n.t('等待 Claude Code 会话。订阅额度可由状态栏接入。'):I18n.t('等待当前智能体写入新的会话记录。');
    $('snapshotLabel').title=I18n.t('仅统计当前智能体的本机响应记录');
  }
  return {mode,codex,key,url,meter,summary};
})();
