'use strict';
const DeskWeekly=(()=>{
  const i=typeof DeskI18n==='undefined'?require('./i18n'):DeskI18n;
  const t=s=>i.t(s), $=id=>document.getElementById(id);
  const method=k=>({shared:t('共享估算'),local:t('本机估算'),manual:t('时段校准'),segment:t('分段估算'),history:t('历史参考')})[k]||t('待校准');
  const status=k=>({used:t('已纳入'),models:t('模型混合'),incomplete:t('记录不全'),split:t('分段周期'),short:t('不足 30%'),active:t('当前周期')})[k]||t('待校准');
  const number=(v,n=0)=>Number.isFinite(v)?v.toLocaleString(i.locale,{maximumFractionDigits:n}):'—';
  const dollars=n=>'$'+n.toLocaleString(i.locale,{minimumFractionDigits:2,maximumFractionDigits:2});
  const date=v=>new Date(v).toLocaleString(i.locale,{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const timeField=t=>{const d=new Date(t);return new Date(t-d.getTimezoneOffset()*60000).toISOString().slice(0,16);};
  function amount(row,key,usd) {
    if(!usd)return row[key];
    if(!Number.isFinite(row.baseUsd)||!(row.baseUsdCount>0))return null;
    if(key==='credits')return row.baseUsd;
    if(!Number.isFinite(row[key])||!(row.credits>0)||row.baseUsdCount!==row.requests||row.unpriced||!(row.baseUsd>0))return null;
    return row[key]*row.baseUsd/row.credits;
  }
  function format(row,key,usd){
    const n=amount(row,key,usd);
    return n==null?'—':(usd?dollars(n):number(n,n<100?1:0)+' C');
  }
  function interval(a,b,now=Date.now()) {
    const start=Date.parse(a),end=Date.parse(b);
    return start>0&&end>start&&end<=now&&end-start<=30*86400000?[start,end]:null;
  }
  function workValue(gap,confirmed){
    if(!gap||!Number.isFinite(gap.net)||!(gap.high>=gap.net&&gap.net>=gap.low))return null;
    return {onlyWork:confirmed,amount:gap.low>0?gap.net:null,low:gap.low,high:gap.high};
  }
  function element(tag,text,css){
    const el=document.createElement(tag);if(css)el.className=css;
    if(text!=null)el.textContent=text;
    return el;
  }
  // Account readings may be more recent than the local usage replay.
  // A different reset means the old estimate belongs to another cycle.
  function weeklyReading(data,now){
    const q=(data?.quotaStatus?.buckets||[]).find(b=>b.limitId==='codex')||
      (data?.quota?.limitId==='codex'?data.quota:null);
    if(!q)return null;
    const w=[q.primary,q.secondary].find(v=>v?.minutes===10080&&v.resetAt*1000>now&&
      Number.isFinite(v.usedPercent)&&v.usedPercent>=0&&v.usedPercent<=100);
    return w?{end:w.resetAt*1000,at:w.observedAt??q.time,used:w.usedPercent}:null;
  }
  function cycleSummary(snapshot,data,now=Date.now()){
    const reading=weeklyReading(data,now);
    const current=snapshot?.result?.current;
    const same=current?.active&&current.start<=now&&current.end>now&&
      (!reading||Math.abs(current.end-reading.end)<=180000);
    const row=same?current:null;
    const newer=reading&&(!row||reading.at>row.observedAt);
    const used=newer?reading.used:row?.usedPercent;
    const observedAt=newer?reading.at:row?.observedAt;
    const stale=observedAt>0&&now-observedAt>=900000;
    const partial=!!row&&(!!row.unpriced||row.baseUsdCount!==row.requests);
    const total=row&&!row.incomplete?amount(row,'full',true):null;
    const spent=row?amount(row,'credits',true):null;
    let left=total==null?null:amount(row,'remaining',true);
    if(total!=null&&newer&&reading.used!==row.usedPercent){
      // A fresh account observation supersedes the previous percentage.
      // If local spend has continued past it we cannot align the two.
      left=reading.used===100?0:reading.at>=snapshot.result.at?total*(100-reading.used)/100:null;
    }
    const pending=!snapshot||snapshot.running;
    const state=total!=null?null:partial?t('计价不全'):row?.incomplete?t('记录不全'):
      row?t('待校准'):snapshot?.error?t('读取失败'):pending?t('计算中…'):t('等待读数');
    return {row,total,spent,left,used,partial,stale,state,end:row?.end??reading?.end};
  }
  function paintSummary(view){
    const {row,total,spent,left,used,partial,stale,state,end}=view;
    const totalEl=$('weeklyTotal');
    totalEl.textContent=state||'≈ '+dollars(total);
    totalEl.classList.toggle('is-pending',!!state);
    $('weeklyUsedLabel').textContent=partial?t('本机已用小计'):t('本机已用');
    $('weeklyUsed').textContent=spent==null?'—':dollars(spent);
    $('weeklyLeft').textContent=left==null?'—':'≈ '+dollars(left);
    $('weeklyGauge').setAttribute('stroke-dasharray',(used??0)+' 100');
    $('weeklyProgress').textContent=Number.isFinite(used)?t('周额度已用')+' '+number(used,1)+'%':t('周额度估算');
    const shortDate=ms=>new Date(ms).toLocaleDateString(i.locale,{month:'2-digit',day:'2-digit'});
    const range=end?shortDate(row?.start??(end-604800000))+' – '+shortDate(end):'';
    const basis=stale?t('读数已过期'):row?method(row.method):'';
    $('weeklyDates').textContent=[range,basis].filter(Boolean).join(' · ');
    $('weeklyDates').title=row?date(row.start)+' – '+date(row.end):'';
  }
  function explanation(row,usd){
    const group=element('div',null,'week-explanation');
    if(!usd)group.append(element('strong',[['full',t('估算满额')],['credits',t('本机已用')],['remaining',t('估算剩余')]].map(([key,title])=>title+' '+format(row,key,false)).join(' · ')));
    const lines=[];
    if(Date.now()-row.observedAt>=900000)lines.push(t('读数已过期，以下为最后一次观测。'));
    if(row.usedPercent>=100)lines.push(t('可用百分比已耗尽，本期剩余按零计。'));
    if(row.full==null)lines.push(row.incomplete?t('缺少可靠的账号、套餐或计价记录，暂不估算满额。'):
      row.calibrating?t('校准时段不满足条件，请调整时间或恢复自动。'):t('跳档样本不足或估值不稳定，暂不推算满额。'));
    if(row.split!=null)lines.push(t('按后段估算，整期不纳入历史。'));
    if(row.unpriced||usd&&row.baseUsdCount<row.requests)lines.push(t('部分请求缺少费率，仅显示已知小计。'));
    if(row.assumed)lines.push(t('存在缺失或冲突的速度标签，部分请求暂按标准档计算。'));
    if(row.references)lines.push(number(row.references)+' '+t('有效周期'));
    for(const l of lines)group.append(element('p',l,'week-warning'));
    group.append(element('p',usd?t('按本期模型和速度档的基础价折算，不计长上下文加价。金额仅供比较。'):t('点数按模型与速度档位估算，不计长上下文加价。实际用量以账户读数为准。')));
    const info=element('div'),dl=element('dl');
    const count=usd?row.baseUsdCount:row.requests-row.unpriced;
    for(const [label,value] of [[t('本期起点'),date(row.start)],[t('跳档样本'),number(row.steps)],[t('单档中位对照'),format(row,'median',usd)],[t('计价覆盖'),number(count)+' / '+number(row.requests)]]){
      const part=element('div');part.append(element('dt',label),element('dd',value));dl.append(part);
    }
    info.append(dl,element('p',t('中位数只供对照，不参与满额拟合。')));
    if(row.activity)info.append(element('p',t('发现同账号的 Chat 或 Work 活动时间，无法从本机记录确定逐笔消耗。')));
    info.append(element('p',t('仅使用本机记录，最近一次观测')+' '+date(row.observedAt)));
    group.append(info);return group;
  }
  function work(row,confirmed,setConfirmed){
    const block=element('section',null,'week-shared');
    const v=workValue(row.shared,confirmed);
    const main=element('div',null,'week-top');
    main.append(element('strong',v?.onlyWork?t('Work 用量估算'):t('Work 与其他共享用量')));
    if(!v){
      block.append(main,element('p',t('尚无可核对的共享差额。需要同段有效满额估值和至少 5 个百分点的变化。')));
      return block;
    }
    const val=n=>number(n,n<100?1:0)+' C';
    main.append(element('b',v.amount==null?t('低于分辨率'):'≈ '+val(v.amount)));
    block.append(main);
    const g=row.shared;
    const breakdown=element('div',null,'week-math');
    breakdown.append(element('span',t('总消耗')+' '+val(g.total)),element('span','−'),element('span',t('同期本机 Codex')+' '+val(g.local)),element('span','='),element('strong',t('差额')+' '+val(g.net)));
    block.append(breakdown,element('p',date(g.from)+' – '+date(g.to)+' · '+t('百分比取整范围')+' '+val(v.low)+' – '+val(v.high)));
    const label=element('label'),box=element('input');box.type='checkbox';box.checked=confirmed;
    label.append(box,element('span',t('这段时间我只用了本机 Codex 和 Work')));
    box.addEventListener('change',()=>setConfirmed(box.checked));
    block.append(label,element('p',v.onlyWork?t('按你的选择将差额归入 Work。范围只反映百分比取整，未包含满额估算误差。'):t('差额可能包含 Work、Chat、其他设备及上报延迟。仅凭本机日志无法拆分。')));
    return block;
  }
  function history(rows,usd){
    const box=element('section',null,'week-history'),table=element('table'),head=table.createTHead().insertRow();
    for(const label of ['周期起点','已用','本机已用','估算满额','估算方式','历史样本'])head.append(element('th',t(label)));
    const body=table.createTBody();
    for(const row of rows){
      const tr=body.insertRow();
      if(row.active)tr.className='current';
      const first=tr.insertCell();first.textContent=date(row.start);
      if(row.early)first.append(element('small',t('提前重置')));
      tr.insertCell().textContent=number(row.usedPercent,1)+'%';
      const used=tr.insertCell();used.textContent=format(row,'credits',usd);
      const covered=usd?row.baseUsdCount:row.requests-row.unpriced;
      if(covered>0&&covered<row.requests)used.append(element('small',t('计价覆盖')+' '+number(covered)+' / '+number(row.requests)));
      for(const v of [format(row,'full',usd),method(row.method),status(row.history)])tr.insertCell().textContent=v;
      tr.title=[row.model,row.plan==='unknown'?'':row.plan,date(row.start)+' – '+date(row.end),t('跳档样本')+' '+row.steps].filter(Boolean).join(' · ');
    }
    const wrap=element('div',null,'week-table');wrap.append(table);
    box.append(element('h3',t('周期记录')),wrap);return box;
  }
  function init(read){
    if(!DeskModes.codex)return;
    const panel=$('weeklyPanel'),area=$('weeklyContent'),notice=$('weeklyStatus'),note=$('weeklyNote');
    let latest=null,timer,usd=true,pending=false,workPeriod=null,ready=false,dirty=false;
    panel.hidden=false;
    function paint(){
      const data=latest?.result, view=cycleSummary(latest,read()), row=view.row;
      paintSummary(view);
      $('weeklyReload').disabled=pending||!!latest?.running;
      $('weeklyClear').disabled=pending||!latest?.calibration;
      if(!panel.open)return;
      $('weeklyC').setAttribute('aria-pressed',String(!usd));
      $('weeklyUSD').setAttribute('aria-pressed',String(usd));
      $('weeklyScope').textContent=['Codex',row?.plan==='unknown'?'':row?.plan,t('本机时间')].filter(Boolean).join(' · ');
      notice.textContent=latest?.error?t('读取失败，请重试。'):!latest||latest.running?(data?t('正在核对最新记录…'):t('正在读取本机日志，首次回放可能需要几十秒…')):
        !data?.cycles?.length?t('暂无可用的周额度记录'):!row?t('当前周期还没有读数，以下为往期记录。'):'';
      notice.classList.toggle('busy',!latest||!!latest.running);
      const scroll=area.querySelector('.week-table')?.scrollTop||0;
      const focused=area.querySelector('.week-shared input:focus');
      const parts=[];
      if(row){
        const span=row.shared&&String(row.start)+'/'+row.shared.from+'/'+row.shared.to;
        const grid=element('div',null,'week-analysis');
        grid.append(explanation(row,usd),work(row,!!span&&span===workPeriod,checked=>{
          workPeriod=checked?span:null;paint();
        }));
        parts.push(grid);
      }
      const cycles=data?.cycles?.filter(r=>!r.active||row);
      if(cycles?.length)parts.push(history(cycles,usd));
      area.replaceChildren(...parts);
      if(scroll&&area.querySelector('.week-table'))area.querySelector('.week-table').scrollTop=scroll;
      if(focused)area.querySelector('.week-shared input')?.focus({preventScroll:true});
      const cal=latest?.calibration;
      note.textContent=cal?t('已选校准时段')+' · '+date(cal[0])+' – '+date(cal[1]):'';
      if(!dirty){
        const end=Date.now();
        $('weeklyFrom').value=timeField(cal?.[0]??end-3600000);
        $('weeklyTo').value=timeField(cal?.[1]??end);
      }
    }
    async function load(query=''){
      clearTimeout(timer);
      if(pending||!ready||(!query&&document.hidden))return;
      pending=true;
      $('weeklyReload').disabled=true;
      const manual=query.startsWith('?from=')||query==='?clear=1';
      try{
        const res=await fetch('/api/quota/weekly'+query,{method:'POST',headers:{'x-desk-token':read().nonce},signal:AbortSignal.timeout(6000)});
        if(!res.ok)throw Error('replay');
        latest=await res.json();
        if(manual)dirty=false;
      }catch{latest={error:true};}
      finally{pending=false;}
      paint();
      if(!document.hidden)timer=setTimeout(load,latest?.running?900:30000);
    }
    // The summary always follows the account week, independently of the
    // overview range or the units selected inside the disclosure.
    document.addEventListener('desk:ready',()=>{ready=true;paint();load()},{once:true});
    document.addEventListener('visibilitychange',()=>{if(document.hidden)clearTimeout(timer);else load()});
    document.addEventListener('desk:context',()=>{
      if(!ready)return;
      const view=cycleSummary(latest,read());
      if(!view.row&&latest?.result?.current&&panel.open)paint();
      else paintSummary(view);
    });
    panel.addEventListener('toggle',()=>{if(panel.open)paint()});
    $('weeklyReload').addEventListener('click',()=>load('?refresh=1'));
    $('weeklyForm').addEventListener('input',()=>{dirty=true});
    $('weeklyForm').addEventListener('submit',e=>{
      e.preventDefault();
      const dates=interval($('weeklyFrom').value,$('weeklyTo').value);
      if(!dates){note.textContent=t('请选已结束的有效时段，最长 30 天。');return;}
      load('?from='+dates[0]+'&to='+dates[1]);
    });
    $('weeklyClear').addEventListener('click',()=>load('?clear=1'));
    for(const key of ['C','USD'])$('weekly'+key).addEventListener('click',()=>{usd=key==='USD';paint()});
  }
  return {init,amount,interval,format,workValue,cycleSummary};
})();
if(typeof module==='object')module.exports=DeskWeekly;
