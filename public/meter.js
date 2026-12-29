'use strict';
// Render the desktop preview and the transparent taskbar surface identically.
const DeskMeter=(()=>{
  const project=typeof quotaProjection==='undefined'?require('./projection'):quotaProjection;
  const icon='<svg viewBox="0 0 36 36" aria-hidden="true"><g transform="rotate(-90 18 18)"></g><path fill="currentColor" d="M20 11A7.3 7.3 0 1 0 25 20A6.7 6.7 0 0 1 20 11Z"/></svg>';
  function duration(ms){
    const n=Math.ceil(ms/60000);
    if(n>=1440)return Math.floor(n/1440)+'d '+Math.floor(n%1440/60)+'h';
    if(n>=60)return Math.floor(n/60)+'h '+String(n%60).padStart(2,'0')+'m';
    return n+'m';
  }
  function describe(w,detail,en,now) {
    const percent=100-w.usedPercent;
    const label=w.minutes===300?'5h':en?'7d':'周';
    const amount=percent>0&&percent<1?'<1%':percent<100&&percent>99?'>99%':Math.round(percent)+'%';
    const p=project(w,w.at,now,w.fit);
    const old=w.carried||now-w.at>=900000;
    let hint='';
    if(detail==='credits'){
      if(w.minutes===10080&&!old&&Number.isFinite(w.remainingCredits)&&w.remainingCredits>=0){
        const n=w.remainingCredits;
        hint='≈ '+(n>=10000?Number((n/1000).toFixed(1))+'k':Math.round(n))+' C';
      }
    }else if(detail!=='balance'&&p?.rate>0){
      if(detail==='rate')hint=(p.rate<.1?'<0.1':Number(p.rate.toFixed(1)))+'%/h';
      else if(p.state==='reset')hint=en?'To reset':'至重置';
      else hint='≈ '+duration(p.remaining);
    }
    return {label,amount,percent,old,hint,short:w.minutes===300};
  }
  function render(host,state,now=Date.now()) {
    host.replaceChildren();
    const readings=[state?.week,state?.short].filter(Boolean);
    if(!readings.length)return false;
    const rows=readings.map(w=>describe(w,state.detail,state.english,now));
    const meter=document.createElement('div');
    meter.className='desk-meter';
    meter.classList.toggle('meter-light',state.light??matchMedia('(prefers-color-scheme:light)').matches);
    meter.innerHTML=icon+'<div class="meter-name"></div><div class="meter-values"></div>';
    const name=meter.querySelector('.meter-name');
    name.textContent=state.name;
    if(state.group){
      const group=document.createElement('span');
      group.className='meter-group-name';
      group.textContent=state.group;
      name.append(group);
    }
    const list=meter.querySelector('.meter-values');
    for(const [i,row] of rows.entries()) {
      const item=document.createElement('div'),caption=document.createElement('span'),value=document.createElement('b');
      item.className='meter-stat';
      item.classList.toggle('meter-short',row.short);
      item.classList.toggle('meter-low',row.percent<15);
      item.classList.toggle('meter-old',!!row.old);
      caption.textContent=row.label;
      value.textContent=row.amount;
      item.append(caption,value);
      if(row.hint){
        const hint=document.createElement('div');
        hint.className='meter-estimate';
        hint.textContent=row.hint;
        item.append(hint);
      }
      list.append(item);
      const radius=i?12:16;
      const arc=document.createElementNS('http://www.w3.org/2000/svg','g');
      arc.classList.toggle('meter-short',row.short);
      arc.classList.toggle('meter-low',row.percent<15);
      arc.classList.toggle('meter-old',!!row.old);
      for (const track of [true,false]) {
        if(!track&&row.percent===0)continue;
        const c=document.createElementNS('http://www.w3.org/2000/svg','circle');
        c.setAttribute('cx',18);c.setAttribute('cy',18);c.setAttribute('r',radius);
        if(!track){
          c.setAttribute('class','meter-arc');c.setAttribute('pathLength',100);
          c.setAttribute('stroke-dasharray',row.percent+' 100');
        }
        arc.append(c);
      }
      meter.querySelector('svg g').append(arc);
    }
    host.append(meter);
    // Measure actual type, including font fallback and fractional DPI. Never
    // clip a digit or abbreviate an agent to squeeze into the remaining gap.
    const forecast=rows.some(r=>r.hint);
    for(const layout of forecast?['full','stack','plain','balance','small']:['balance','small']){
      meter.dataset.layout=layout;
      if(meter.offsetWidth<=host.clientWidth&&meter.offsetHeight<=host.clientHeight)return true;
    }
    host.replaceChildren();
    return false;
  }
  return {render,describe,duration};
})();
if(typeof module==='object'&&module.exports)module.exports=DeskMeter;
