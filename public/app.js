'use strict';
  const I18n = typeof DeskI18n === 'undefined' ? require('./i18n') : DeskI18n;

const $ = id => document.getElementById(id);
let data = null, days = 1, windowSeconds = 300, chartMode = 'tokens', page = 0, timer, sequence = 0;
let overviews = new Map();
let pendingPoll;
function storedChoice(key, values, fallback) {
  try {
    const value = localStorage.getItem(DeskModes.key(key));
    return values.includes(value) ? value : fallback;
  } catch { return fallback; }
}
function saveChoice(key, value) {
  try { localStorage.setItem(DeskModes.key(key), value); } catch { /* Keep controls usable without persistent storage. */ }
}
days=Number(storedChoice('desk.days',DeskModes.codex?['1','7','30']:['1','7','30','90'],DeskModes.mode==='agy'?'30':'1'));
windowSeconds=Number(storedChoice('desk.window',['60','300','900'],'300'));
chartMode=storedChoice('desk.chart',['tokens','cost'],'tokens');
$('requestSort').value=storedChoice('desk.requestSort',['newest','oldest','cost','duration','output'],'newest');
let frozenRows=null, frozenAt=null, renderedRequestRows=null, modelOptionsKey=null;
let interval = Number(storedChoice('desk.refresh', ['5000', '10000', '30000'], '5000'));
$('refreshInterval').value = String(interval);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const numberFormatter = new Intl.NumberFormat('en-US');
const timeFormatter = new Intl.DateTimeFormat(I18n.locale,{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
const shortDateFormatter = new Intl.DateTimeFormat(I18n.locale,{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit'});
const dayFormatter = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
const longDate = new Intl.DateTimeFormat(I18n.locale, {
  timeZone:'Asia/Shanghai', year:'numeric', month:'long', day:'numeric', weekday:'long',
});
const num = n => numberFormatter.format(Math.round(n || 0));
const compact = n => Math.abs(n) >= 1e9 ? `${(n/1e9).toFixed(2)} B` : Math.abs(n) >= 1e6 ? `${(n/1e6).toFixed(2)} M` : Math.abs(n) >= 1e3 ? `${(n/1e3).toFixed(1)} K` : num(n);
const amount = n => `$${Number(n).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})}`;
const decimal = n => n == null || !Number.isFinite(n) ? '—' : Number(n).toFixed(1);
const percent = n => n == null ? '—' : `${(n*100).toFixed(1)}%`;
const time = n => timeFormatter.format(n);
const shortDate = n => shortDateFormatter.format(n);
const duration = n => n == null ? '—' : n < 1000 ? `${Math.round(n)} ms` : `${(n/1000).toFixed(1)} s`;
const ago = (at, now) => !at ? I18n.t('尚未更新') : now-at<60000 ? I18n.t('刚刚') : now-at<3600000 ? I18n.tpl`${Math.floor((now-at)/60000)} 分钟前` : I18n.tpl`${Math.floor((now-at)/3600000)} 小时前`;
const fullTime = at => at ? `${dayFormatter.format(at)} ${time(at)}` : '—';
const priceReasons={reported_cost:I18n.t('仅记录了费用合计'),cost_not_recorded:I18n.t('日志未记录费用'),historical_price_unavailable:I18n.t('缺少当时价格'),model_not_listed:I18n.t('模型未列价'),tier_not_listed:I18n.t('档位未列价'),context_rate_not_listed:I18n.t('上下文价格缺失'),cache_write_count_missing:I18n.t('缺少缓存写入数量'),cache_write_ttl_missing:I18n.t('缺少缓存写入保留时长'),cache_rate_not_listed:I18n.t('缓存单价缺失'),invalid_usage:I18n.t('用量字段异常')};
let viewedPriceVersion=null;
function metric(id,value,exact) { $(id).innerHTML=esc(value).replace(/ ([KMB])$/,'<small>$1</small>'); $(id).title=exact || ''; }
function selected(container, key, value) { document.querySelectorAll(`#${container} button`).forEach(b=>{const yes=b.dataset[key]===String(value);b.classList.toggle('selected',yes);b.setAttribute('aria-pressed',yes);}); }
selected('periods','days',days);selected('windows','window',windowSeconds);selected('chartModes','chart',chartMode);
function toast(message) { $('toast').textContent=message;$('toast').hidden=false;clearTimeout(toast.timer);toast.timer=setTimeout(()=>$('toast').hidden=true,3500); }

async function poll() {
  clearTimeout(timer); if (document.hidden) return;
  const current=++sequence;
  pendingPoll?.abort();
  pendingPoll = new AbortController();
  try {
    const response = await fetch(DeskModes.url(`/api/data?days=${days}&window=${windowSeconds}&periods=all`), {
      cache: 'no-store', signal: AbortSignal.any([pendingPoll.signal, AbortSignal.timeout(10000)]),
    });
    if(!response.ok) throw new Error('connection');
    const next=await response.json();if(current!==sequence)return;
    if(next.mode!==DeskModes.mode)throw Error('wrong_mode');
    const firstRender = !data;
    const primary = { history: next.history, versionedCost: next.versionedCost };
    const ranges = new Map([primary, ...(next.otherPeriods || [])].map(view => [view.history.days, view]));
    const selectedRange = ranges.get(days);
    if (!selectedRange) return;
    overviews = ranges;
    data = { ...next, ...selectedRange };
    render();
    if(firstRender)document.dispatchEvent(new Event('desk:ready'));
  } catch {
    if(current!==sequence)return;
    $('liveStatus').innerHTML=I18n.t('<i></i> 连接中断');$('liveStatus').classList.add('warning');
    $('notice').hidden=false;$('notice').textContent=I18n.t('暂时连接不到本地服务。已显示的数据保留，请检查服务是否仍在运行。');
  } finally { if(current===sequence&&!document.hidden)timer=setTimeout(poll,interval); }
}

function offlineCostReference(history) {
  if (!history.available) return I18n.t('离线参考：—');
  const missing = new Set();
  let hasPricedUsage = false;
  for (const day of history.daily) {
    for (const [model, usage] of Object.entries(day.models || {})) {
      if (usage.missingPricing) missing.add(model);
      else if (usage.totalTokens > 0) hasPricedUsage = true;
    }
  }
  if (!missing.size) return I18n.tpl`离线参考 ${amount(history.total.cost)}`;
  const label = hasPricedUsage
    ? I18n.tpl`离线参考（部分模型）${amount(history.total.cost)}`
    : I18n.t('离线参考暂不可用');
  return I18n.tpl`${label} · ccusage 离线价表缺少 ${[...missing].join(I18n.lang === 'en' ? ', ' : '、')} 的单价。`;
}

function render() {
  const {history:h,historyStatus:hs,collector:c,live:l,resources:r,now}=data;
  $('headerDate').textContent=longDate.format(now);
  $('headerDate').dateTime=dayFormatter.format(now);
  $('liveStatus').innerHTML=`<i></i> ${c.error?I18n.t('采集异常'):c.paused?I18n.t('采集已暂停'):c.backlog?I18n.t('回填本机历史'):I18n.t('本地采集中')}`;
  $('liveStatus').classList.toggle('warning',!!c.error||c.paused);
  $('pauseBtn').textContent=c.paused?I18n.t('恢复采集'):I18n.t('暂停采集');
  $('cpu').textContent=`${r.cpu<.1?'< 0.1':r.cpu.toFixed(1)}%`;$('memory').textContent=`${Math.round(r.memoryMb)} MB`;
  $('snapshotLabel').textContent=hs.preparing?I18n.tpl`后台回填 · 剩余 ${c.backlog||0} 个日志`:hs.running?I18n.t('总览正在更新…'):I18n.tpl`更新于 ${ago(hs.capturedAt,now)}${hs.pending?I18n.t(' · 有新记录'):''}`;
  $('snapshotLabel').title=hs.capturedAt?I18n.tpl`${fullTime(hs.capturedAt)}，上次扫描耗时 ${duration(hs.durationMs)}${hs.pending?I18n.tpl`；自动汇总最早于 ${fullTime(hs.nextAutoAfter)}`:''}`:I18n.t('首次扫描完成后显示');
  $('refreshBtn').disabled = hs.running || hs.preparing;
  $('refreshBtn').classList.toggle('updating', !!$('refreshBtn').disabled);
  const warnings=[I18n.t(c.error),I18n.t(hs.error)];
  if(c.unresolvedParents)warnings.push(I18n.tpl`${c.unresolvedParents} 个子任务缺少本机继承基线，历史用量覆盖可能不完整。`);
  if(h.incomplete)warnings.push(I18n.t('历史账本仍有待回填记录，当前显示上次快照；实时响应持续采集。'));
  const timingWarning = c.oversized || c.malformed ? I18n.tpl`采集发现 ${c.oversized||0} 条超大行、${c.malformed||0} 条不可解析记录，计时覆盖可能不完整。` : '';
  for (const id of ['timingNotice','collectionNote']) {
    $(id).hidden = !timingWarning;
    $(id).textContent = timingWarning;
  }
  $('activityButton').classList.toggle('has-note', Boolean(timingWarning));
  $('notice').hidden=!warnings.some(Boolean);$('notice').textContent=warnings.filter(Boolean).join(' ');
  renderOverview();
  if(DeskModes.codex)renderPricing();
  DeskModes.summary(data);
  $('generationTps').textContent=decimal(l.generation);$('effectiveTps').textContent=decimal(l.effective);
  $('throughput').textContent=decimal(l.throughput);
  $('responseCount').textContent=I18n.tpl`${num(l.count)} 次`;$('timedCount').textContent=I18n.tpl`${l.streamCount} / ${l.count} 次`;
  $('medianTps').textContent=l.median==null?'—':I18n.tpl`${decimal(l.median)} Token/秒`;
  drawSpeed();renderQuota();if(DeskModes.codex||DeskModes.mode==='agy')renderResetCredits();renderTable();
}

function renderOverview() {
  const {history:h,collector:c}=data;
  metric('totalTokens',h.available?compact(h.total.tokens):'—',h.available?num(h.total.tokens):'');
  metric('cacheRate',h.available?percent(h.total.cacheRate):'—');
  metric('outputTokens',h.available?compact(h.total.output):'—',num(h.total.output));
  metric('cost',data.versionedCost?.amount!=null?amount(data.versionedCost.amount):'—');
  const vc=data.versionedCost;
  $('versionCostCoverage').textContent=vc?I18n.tpl`${vc.priced} / ${vc.records} 次响应已计价`:I18n.t('等待计价');
  if(DeskModes.codex){
    $('legacyCostReference').textContent=offlineCostReference(h);
    const version=data.historyStatus?.version;
    $('offlineCatalogVersion').textContent=version?' · ccusage '+version:'';
  }
  $('costCoverageBadge').textContent=vc?.assumed?I18n.t('含档位假设'):vc?.unpriced?(vc.priced?I18n.t('部分计价'):I18n.t('未计价')):'USD';
  $('costCoverageBadge').title=!DeskModes.codex?I18n.t('日志估算费用'):vc?.assumed?I18n.tpl`${vc.assumed} 条档位未知，按 Standard 参考价估算`:I18n.t('API 等价估算，非实际账单');
  $('cacheMeta').textContent=h.available?I18n.tpl`缓存读取 ${compact(h.total.cached)}`:'—';
  $('freshInput').textContent=h.available?I18n.tpl`未缓存输入 ${compact(h.total.input)}${h.total.written?I18n.tpl` · 写入 ${compact(h.total.written)}`:''}`:I18n.t('等待快照');
  $('reasoningMeta').textContent=h.available?I18n.tpl`推理 ${compact(h.total.reasoning)} · ${percent(h.total.output?h.total.reasoning/h.total.output:0)}`:I18n.t('等待快照');
  if(DeskModes.mode==='agy'&&h.available&&!h.total.reasoning)$('reasoningMeta').textContent=I18n.t('未单列推理 Token');
  const input = h.total.input + h.total.cached + (h.total.written || 0);
  $('inputMeta').textContent = h.available ? I18n.tpl`输入 ${compact(input)} · 输出 ${compact(h.total.output)}` : '—';
  $('inputMeta').title = h.available ? num(input) + ' + ' + num(h.total.output) : '';
  $('cacheMeta').title = $('freshInput').textContent;
  $('costCoverageBadge').hidden = !vc?.assumed && !vc?.unpriced;
  $('cost').classList.toggle('long-number', $('cost').textContent.length > 10);
  drawHistory();renderModels();
  document.dispatchEvent(new CustomEvent('desk:context',{detail:{days:h.days,paused:c.paused}}));
}

function frame(width,height,maxValue,label) {
  const left=48,right=16,top=12,bottom=25,innerW=width-left-right,innerH=height-top-bottom;
  let grid='';for(let i=0;i<4;i++){const y=top+innerH*i/3;grid+=`<line x1="${left}" x2="${width-right}" y1="${y}" y2="${y}" stroke="var(--line-soft)" stroke-dasharray="3 5"/><text x="${left-9}" y="${y+4}" text-anchor="end">${esc(label(maxValue*(1-i/3)))}</text>`;}
  return {left,right,top,bottom,innerW,innerH,grid};
}
function drawSpeed() {
  const exclusions = $('timingExclusions');
  const count = data.live.outlierCount;
  exclusions.hidden = !count;
  exclusions.textContent = count ? I18n.tpl`已过滤异常计时（${num(count)} 次响应）` : '';
  const container=$('speedChart'),width=Math.max(container.clientWidth,250),height=190;
  const points=data.live.points.slice().sort((a,b)=>a.at-b.at),valid=points.filter(p=>p.generation!=null||p.effective!=null);
  if(!valid.length){container.innerHTML=I18n.t('<div class="empty-chart">暂无计时样本</div>');return;}
  const max=Math.max(10,...valid.flatMap(p=>[p.generation||0,p.effective||0]))*1.18;
  const f=frame(width,height,max,n=>Math.round(n));
  const start=data.now-windowSeconds*1000,x=t=>f.left+(t-start)/(windowSeconds*1000)*f.innerW,y=v=>f.top+(1-v/max)*f.innerH;
  let body=f.grid;
  for(const [field,color]of [['effective','var(--blue)'],['generation','var(--lime)']]){
    let path='',prev=null;
    for(const p of valid){if(p[field]==null){prev=null;continue;}const xx=x(p.at),yy=y(p[field]);path+=`${!prev||p.at-prev>Math.min(120000,windowSeconds*500)?'M':'L'}${xx.toFixed(2)},${yy.toFixed(2)} `;prev=p.at;}
    body+=`<path d="${path}" fill="none" stroke="${color}" stroke-width="1.8" opacity=".65"/>`;
    for(const p of valid){if(p[field]==null)continue;const tip=I18n.tpl`${time(p.at)} · ${field==='generation'?I18n.t('生成速度'):I18n.t('含等待速度')} ${decimal(p[field])} Token/秒 · 输出 ${num(p.output)}`;body+=`<circle cx="${x(p.at)}" cy="${y(p[field])}" r="3.2" fill="${color}" stroke="var(--panel)" stroke-width="1.5" data-tip="${esc(tip)}"><title>${esc(tip)}</title></circle>`;}
  }
  for(let i=0;i<5;i++){const at=start+windowSeconds*1000*i/4;body+=`<text x="${f.left+f.innerW*i/4}" y="${height-3}" text-anchor="${i===0?'start':i===4?'end':'middle'}">${windowSeconds===60?time(at).slice(3):time(at).slice(0,5)}</text>`;}
  container.innerHTML=I18n.tpl`<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="窗口内每次响应的生成速度与含等待速度，单位 Token/秒">${body}</svg>`;
}
const {seriesFor,chartStep,axisLabel} = DeskSeries;
const categories = [...$('historyLegend').querySelectorAll('button')];
$('historyLegend').addEventListener('click', event => {
  const target = event.target.closest('button');
  if (!target || !data) return;
  target.setAttribute('aria-pressed', String(target.getAttribute('aria-pressed') !== 'true'));
  if (!categories.some(b => b.getAttribute('aria-pressed') === 'true')) {
    categories.forEach(b => b.setAttribute('aria-pressed', 'true'));
  }
  drawHistory();
});

function drawHistory() {
  const h = data.history, container = $('historyChart'), money = chartMode === 'cost';
  const {perHour,rows} = seriesFor(h, data.versionedCost, data.hourly, data.now);
  const title = perHour
    ? (money ? I18n.t('每小时估算费用') : I18n.t('每小时 Token 用量'))
    : (money ? I18n.t('每日估算费用') : I18n.t('每日 Token 用量'));
  $('historyTitle').textContent = title;
  $('historyRange').textContent = perHour ? I18n.t('按响应完成时间 · 北京时间') :
    (h.days === 1 ? h.from : `${h.from} — ${h.through}`);
  $('historyLegend').hidden = money;
  container.setAttribute('aria-label',title);
  const enabled = categories.filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.dataset.component);
  const visibleTotal = d => enabled.reduce((sum,k) => sum+d[k],0);
  const peak = Math.max(...rows.map(d => money ? d.cost?.amount ?? 0 : visibleTotal(d)));
  const width = Math.max(container.clientWidth,220), height = window.innerHeight <= 820 ? 178 : width < 500 ? 200 : 234;
  const key = JSON.stringify([perHour,rows,width,chartMode,h.available,enabled,height]);
  if (drawHistory.key === key) return;
  drawHistory.key = key;
  if (!perHour && !money && !h.available) {
    container.innerHTML = I18n.t('<div class="empty-chart">正在更新账本…</div>');
    return;
  }
  if (money && !rows.some(r => r.cost?.priced)) {
    container.innerHTML = I18n.t('<div class="empty-chart">暂无已计价响应</div>');
    return;
  }
  if (!money && !rows.some(d=>d.total)) {
    container.innerHTML = I18n.t('<div class="empty-chart">暂无用量记录</div>');
    return;
  }

  const step = chartStep(peak || 1);
  const labels = Array.from({length:5},(_,i) => axisLabel(i*step,money));
  const left = Math.max(...labels.map(s => s.length))*6.9 + 12, top=11, bottom=height-31;
  const slot = (width-left-6)/rows.length;
  const bw = Math.min(45, slot * (rows.length < 10 ? .56 : .65));
  const stride = Math.max(1, Math.ceil(51/slot));
  let svg = '';
  labels.forEach((label,i) => {
    const y = bottom-(bottom-top)*i/4;
    svg += `<line x1="${left}" x2="${width-4}" y1="${y}" y2="${y}" stroke="var(--line-soft)" stroke-dasharray="${i?'3 4':'none'}"/>
      <text x="${left-11}" y="${y+4}" text-anchor="end">${label}</text>`;
  });
  const offset = (rows.length - 1) % stride;
  rows.forEach((d,i)=>{
    const center = left + (i+.5)*slot, x=center-bw/2;
    const c = d.cost;
    const values = money ? [[c?.amount || 0,'--spend']] :
      enabled.map(k => [d[k], k === 'output' ? '--purple' : '--' + k]);
    const tip = money ? I18n.tpl`${d.date} · 已计价 ${c?.priced||0}/${c?.records||0} 条 · ${c?.priced?amount(c.amount):I18n.t('未定价')}` :
      I18n.tpl`${d.date} · 已选 ${num(visibleTotal(d))} · 缓存 ${num(d.cached)} · 未命中 ${num(d.fresh)} · 输出 ${num(d.output)}`;
    let y=bottom, bars='';
    for (const [value,color] of values) {
      const bh = value/(4*step)*(bottom-top);
      if (!(bh > 0)) continue;
      y -= bh;
      bars += `<rect x="${x}" y="${y}" width="${bw}" height="${bh}" fill="var(${color})"/>`;
    }
    const r = Math.min(7,bw/3,(bottom-y)/2);
    svg += `<g class="plot-bar" data-tip="${esc(tip)}" data-center="${center}">
      <rect class="hit-area" x="${center-slot/2}" y="0" width="${slot}" height="${bottom+4}" rx="8"/>
      <clipPath id="column-${i}"><rect x="${x}" y="${y}" width="${bw}" height="${bottom-y+r}" rx="${r}"/></clipPath>
      <g clip-path="url(#column-${i})">${bars}</g>`;
    if (money && c?.records && !c.priced) svg += `<text x="${center}" y="${bottom-5}" text-anchor="middle">—</text>`;
    if (i % stride === offset) {
      const labelX = Math.min(width - 21,center);
      svg += `<text x="${labelX}" y="${height-6}" text-anchor="middle">${d.label}</text>`;
    }
    svg += '</g>';
  });
  container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${title}">${svg}</svg>`;
}

function renderPricing(){
  const p=data.pricing;if(!p)return;
  $('pricingBadge').textContent=p.blocked?I18n.t('缓存异常'):p.running?I18n.t('后台检查中'):p.error?I18n.t('检查失败'):!p.versionId?I18n.t('等待首次同步'):p.stale?I18n.t('缓存待更新'):I18n.t('已同步');
  $('pricingBadge').dataset.alert = String(Boolean(p.error || p.blocked || p.stale));
  $('priceChecked').textContent=I18n.tpl`更新于 ${ago(p.lastSuccess,data.now)}`;
  $('priceChecked').title=fullTime(p.lastSuccess);
  $('priceNext').textContent=I18n.tpl`下次检查：${fullTime(p.nextCheck)}`;
  $('priceVersion').textContent=I18n.tpl`当前版本：${p.versionId?p.versionId.slice(-8):'—'}`;
  $('priceCheckBtn').disabled=p.blocked||!p.loaded||p.running||data.now<p.manualAvailableAt;
  $('priceCheckBtn').textContent=p.running?I18n.t('检查中…'):data.now<p.manualAvailableAt?I18n.t('稍后可再次检查'):I18n.t('检查价格 ↻');
  $('priceHistoryBtn').disabled=!p.versionCount;
  $('priceMessage').textContent=I18n.t(p.error);
  $('priceMessage').hidden=!p.error;
}
function renderPriceRates(){
  if(!viewedPriceVersion)return;
  const v=viewedPriceVersion,search=$('priceModelSearch').value,context=$('priceLongContext').checked?'long':'short';
  const rows=[];
  for(const [model,tiers]of Object.entries(v.models)){
    if (!DeskRequests.matchesModel(model, search)) continue;
    for(const [tier,rates]of Object.entries(tiers)){
      const lifecycle=v.deprecations[model];
      rows.push(`<tr><td>${esc(model)}${lifecycle?I18n.tpl`<span class="sub">公告下架：${esc(lifecycle.shutdownDate)}</span>`:''}</td><td>${esc(tier)}</td>${rates[context].map((n,i)=>`<td class="numeric">${i===2&&rates.cacheWrites?.[context]?Object.entries(rates.cacheWrites[context]).map(([ttl,value])=>`${esc(ttl)} ${value==null?'—':`$${value}`}`).join('<br>'):n==null?'—':`$${n}`}</td>`).join('')}</tr>`);
    }
  }
  if (!rows.length) {
    $('priceRates').textContent = I18n.t('此版本没有匹配的模型。');
  } else {
    $('priceRates').innerHTML=I18n.t('<table><thead><tr><th>模型</th><th>档位</th><th>输入</th><th>缓存读</th><th>缓存写</th><th>输出</th></tr></thead><tbody>')+rows.join('')+'</tbody></table>';
  }
  $('priceVersionInfo').textContent=I18n.tpl`发现 ${fullTime(v.observedAt)} · 生效时间未确认 · USD / 百万 token · ${context==='long'?'>':'≤'} ${Object.values(v.models)[0]?.standard?.threshold||272000} 输入 token`;
  const kinds={baseline:I18n.t('基线'),added:I18n.t('新增'),missing:I18n.t('不再列价'),changed:I18n.t('调价'),deprecation:I18n.t('下架公告')};
  $('priceChanges').textContent=I18n.t('该版本变更：')+v.changes.map(c=>`${kinds[c.kind]||c.kind} ${c.kind==='baseline'?I18n.t(c.model):c.model}${c.shutdownDate?' ('+c.shutdownDate+')':''}`).join(I18n.lang==='en'?'; ':'；');
}
async function loadPriceVersion(){
  const id=$('priceVersionSelect').value;if(!id)return;
  try{
    const response=await fetch(`/api/pricing/version?id=${encodeURIComponent(id)}`,{signal:AbortSignal.timeout(5000)});
    if(!response.ok)throw Error();const version=await response.json();
    if($('priceVersionSelect').value!==id)return;
    viewedPriceVersion=version;renderPriceRates();
  }catch{$('priceRates').textContent=I18n.t('无法读取这个版本，请重试。');}
}
const modelColors = ['--cached','--fresh','--purple','--spend','--pink','--lime'];
const modelColor = i => `var(${modelColors[i%modelColors.length]})`;
const modelShare = n => n > 0 && n < .001 ? '&lt;0.1%' : percent(n);
function modelLabel(m) {
  if(DeskModes.mode==='agy'&&m.name==='system-checkpoint')return I18n.t('上下文压缩');
  const retirement = data.pricing?.deprecations?.[m.name];
  return esc(m.name) + (m.fallback ? I18n.t(' · 估算') : '') +
    (retirement ? I18n.tpl` · 公告下架 ${esc(retirement.shutdownDate)}` : '');
}
function renderModels() {
  const {models,total} = data.history;
  $('modelCount').textContent = models.length;
  $('modelBreakdown').disabled = !models.length;
  const visible = models.slice(0,3);
  if (models.length > 3) {
    const more = models.slice(3);
    visible.push({
      name:I18n.tpl`其余 ${more.length} 个模型`,
      tokens:more.reduce((sum, m) => sum+m.tokens,0), combined:true,
    });
  }
  let offset = 0;
  const slices = [], entries = visible.map((m,i) => {
    const share = total.tokens ? m.tokens/total.tokens : 0;
    const color = modelColor(i);
    const end = offset + share * 100;
    slices.push(`${color} ${offset}% ${end}%`);
    offset = end;
    const label = modelLabel(m);
    const details = m.combined ? compact(m.tokens) + ' tokens' :
      I18n.tpl`${compact(m.tokens)} token · 缓存 ${percent(m.cached/(m.input+m.cached+(m.written||0)||1))}`;
    return `<li class="model" title="${label} · ${details}">
      <i class="legend-dot" style="background:${color}"></i>
      <strong>${label}</strong><span>${modelShare(share)}</span>
      <small>${details}</small>
    </li>`;
  });
  const fill = total.tokens ? `conic-gradient(${slices.join(',')})` : 'var(--control)';
  const content = entries.length
    ? `<div aria-hidden="true" class="model-wheel" style="background:${fill}"></div>
       <ul class="model-list">${entries.join('')}</ul>`
    : I18n.t('<div class="empty-cell">暂无模型用量</div>');
  if (renderModels.last !== content) {
    $('models').innerHTML = content;
    renderModels.last = content;
  }
  if ($('modelsDialog').open) renderModelBreakdown();
}
function renderModelBreakdown() {
  const {models,total,from,through} = data.history;
  $('modelPeriod').textContent = from === through ? from : `${from} — ${through}`;
  const rows = models.map((m,i) => {
    const share = total.tokens ? m.tokens/total.tokens : 0;
    return `<tr>
      <td><i class="legend-dot" style="background:${modelColor(i)}"></i>${modelLabel(m)}</td>
      <td class="numeric">${modelShare(share)}</td>
      <td class="numeric">${num(m.tokens)}</td><td class="numeric">${num(m.cached)}</td>
      <td class="numeric">${num(m.input+(m.written||0))}</td><td class="numeric">${num(m.output)}</td>
    </tr>`;
  }).join('');
  if (renderModelBreakdown.last !== rows) {
    $('modelBreakdownRows').innerHTML = rows;
    renderModelBreakdown.last = rows;
  }
}
$('modelBreakdown').addEventListener('click', () => {
  if (!data?.history.models.length) return;
  renderModelBreakdown();
  $('modelsDialog').showModal();
});
function renderResetCredits(){
  try { DeskResetCredits.render(data,poll); }
  catch { $('resetCreditsArea').textContent=I18n.t('重置卡显示暂不可用，请刷新页面。'); }
}
function renderQuota(){
  try { DeskQuota.render(data); }
  catch { $('quotaArea').hidden=false;$('quotaArea').textContent=I18n.t('额度显示暂不可用，请刷新页面。'); }
}

function tableSource(){return frozenRows||(data?.recent||[]);}
function filteredRows(){return DeskRequests.select(tableSource(),{model:$('modelFilter').value,query:$('requestSearch').value,order:$('requestSort').value,agent:$('requestAgentFilter').value});}
function requestAgent(r){const a=r.agent||{};return `<span class="request-agent" title="${esc([a.path,a.parentTitle?I18n.tpl`父任务：${a.parentTitle}`:''].filter(Boolean).join(' · '))}"><span class="agent-badge${a.kind==='subagent'?' agent-child':''}">${DeskRequests.agentLabel(a)}</span>${a.nickname?` ${esc(a.nickname)}`:''}</span>`;}
function freezeRequests(value){frozenRows=value?(data?.recent||[]).slice():null;frozenAt=value?data?.now:null;if(!value)page=0;}
function renderTable(){
  const source=tableSource(),old=$('modelFilter').value;
  const models=[...new Set([...source.map(r=>r.model),old].filter(Boolean))].sort();
  const options=I18n.t('<option value="">全部模型</option>')+models.map(m=>`<option value="${esc(m)}">${esc(m)}</option>`).join('');
  const optionKey=models.join('\0');
  if(modelOptionsKey!==optionKey){$('modelFilter').innerHTML=options;$('modelFilter').value=old;modelOptionsKey=optionKey;}
  const rows=filteredRows(),pages=Math.max(1,Math.ceil(rows.length/10));page=Math.min(page,pages-1);
  const html=rows.slice(page*10,page*10+10).map(r=>I18n.tpl`<tr data-response-id="${esc(r.id)}"><td class="time-cell">${time(r.at)}<span class="sub">${shortDate(r.at)}</span></td><td><div class="cell-model" title="${esc(r.model)}">${esc(r.model)}</div><span class="request-task" title="${esc(r.sessionTitle||r.project||I18n.t('本地会话'))} · ${esc(r.thread)}">${esc(r.sessionTitle||r.project||I18n.t('本地会话'))}</span>${requestAgent(r)}</td><td class="numeric" title="${num(r.input)}">${compact(r.input)}</td><td class="numeric" title="缓存读取 ${num(r.cached)} token">${percent(r.input?r.cached/r.input:null)}</td><td class="numeric" title="${num(r.output)}，其中推理 ${num(r.reasoning)}">${compact(r.output)}</td><td class="numeric speed-cell" title="${r.streamReason==='timing_outlier'?I18n.t('异常计时已排除，保留用量与费用'):r.stream?I18n.t('生成阶段本地计时 ')+duration(r.stream):I18n.t('缺少可靠生成计时；用量照常统计')}">${decimal(r.stream?r.output*1000/r.stream:null)}</td><td class="numeric" title="${r.timingBasis==='timing_outlier'?I18n.t('异常计时已排除，保留用量与费用'):esc(r.timingBasis)}">${decimal(r.duration?r.output*1000/r.duration:null)}</td><td class="numeric time-cell">${duration(r.duration)}</td><td class="numeric" title="${esc(r.pricing?.amount!=null ? I18n.tpl`版本 ${r.pricing.versionId}；生效时间待确认${r.pricing.assumedTier ? I18n.t('；档位未知，按 Standard 参考') : ''}` : priceReasons[r.pricing?.reason]||I18n.t('待计价'))}">${r.pricing?.amount!=null ? `$${r.pricing.amount.toFixed(4)}` : '—'}</td></tr>`).join('')||`<tr><td colspan="9" class="empty-cell">${source.length?I18n.t('没有匹配的响应'):I18n.t('暂无响应记录')}</td></tr>`;
  if(html!==renderedRequestRows){$('requestRows').innerHTML=html;renderedRequestRows=html;}
  $('requestScope').textContent=frozenRows?I18n.tpl`已固定 · ${source.length} 条`:I18n.tpl`最近 ${source.length} 条`;
  $('requestBadge').hidden=rows.length===source.length;$('requestBadge').textContent=I18n.tpl`匹配 ${rows.length} 条`;$('pageLabel').textContent=`${page+1} / ${pages}`;
  $('prevPage').disabled=page===0;$('nextPage').disabled=page>=pages-1;
  $('tableCount').textContent=`${rows.length?I18n.tpl`${page*10+1}–${Math.min(rows.length,page*10+10)} / ${rows.length} 条`:I18n.t('0 条')}${frozenRows?I18n.t(' · 已固定'):''}`;
  const frozenIds=new Set((frozenRows||[]).map(r=>r.id));
  const added=frozenRows?(data?.recent||[]).filter(r=>!frozenIds.has(r.id)).length:0;
  $('freezeRequestsBtn').disabled=!source.length;
  $('freezeRequestsBtn').textContent=frozenRows?I18n.tpl`继续更新${added?I18n.tpl` · ${added} 条新记录`:''}`:I18n.t('固定列表');
  $('freezeRequestsBtn').setAttribute('aria-pressed',String(!!frozenRows));
  $('freezeRequestsBtn').title=frozenRows?I18n.tpl`列表固定于 ${fullTime(frozenAt)}；其他统计继续更新`:I18n.t('固定当前请求列表，其他统计继续更新');
  $('clearRequestFilters').hidden=!$('requestSearch').value&&!$('modelFilter').value&&$('requestAgentFilter').value==='all';
  $('exportBtn').disabled=!rows.length;
}
async function action(endpoint){if(!data)return;try{const r=await fetch(DeskModes.url(endpoint),{method:'POST',headers:{'X-Desk-Token':data.nonce}});if(!r.ok)throw new Error();await poll();}catch{toast(I18n.t('操作未完成，请稍后重试。'));}}
// Keep native button activation (Space and Enter) and add direct keyboard travel.
$('periods').addEventListener('keydown', event => {
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  const buttons = [...event.currentTarget.querySelectorAll('[data-days]')];
  const index = buttons.indexOf(event.target);
  if (index < 0) return;
  const next = {ArrowLeft:index - 1, ArrowRight:index + 1, Home:0, End:buttons.length - 1}[event.key];
  if (!Number.isInteger(next)) return;
  event.preventDefault();
  const target = buttons[(next + buttons.length) % buttons.length];
  target.focus({preventScroll:true});
  target.click();
});
$('periods').addEventListener('click', event => {
  const button = event.target.closest('[data-days]');
  if (!button) return;
  $('periods').classList.add('interactive');
  days = Number(button.dataset.days);
  selected('periods', 'days', days);
  saveChoice('desk.days', String(days));
  const view = overviews.get(days);
  if (!view) {
    poll();
    return;
  }
  data = { ...data, ...view };
  renderOverview();
});
$('windows').addEventListener('click',e=>{const b=e.target.closest('[data-window]');if(!b)return;windowSeconds=Number(b.dataset.window);saveChoice('desk.window',String(windowSeconds));selected('windows','window',windowSeconds);poll();});
$('chartModes').addEventListener('click',e=>{const b=e.target.closest('[data-chart]');if(!b)return;chartMode=b.dataset.chart;saveChoice('desk.chart',chartMode);selected('chartModes','chart',chartMode);if(data)drawHistory();});
$('refreshBtn').addEventListener('click',()=>action('/api/refresh'));
$('priceCheckBtn').addEventListener('click',()=>action('/api/pricing/check'));
$('priceHistoryBtn').addEventListener('click',()=>{
  if(!data?.pricing)return;
  $('priceVersionSelect').innerHTML=data.pricing.versions.map(v=>I18n.tpl`<option value="${esc(v.id)}">${fullTime(v.observedAt)} · ${v.modelCount} 模型 · ${v.id.slice(-8)}</option>`).join('');
  $('priceDialog').showModal();loadPriceVersion();
});
$('closePriceDialog').addEventListener('click',()=>$('priceDialog').close());
$('priceVersionSelect').addEventListener('change',loadPriceVersion);
$('priceModelSearch').addEventListener('input',renderPriceRates);
$('priceLongContext').addEventListener('change',renderPriceRates);
$('pauseBtn').addEventListener('click',()=>{if(data)action(`/api/pause?value=${!data.collector.paused}`);});
$('modelFilter').addEventListener('change',()=>{page=0;renderTable();});
$('requestAgentFilter').addEventListener('change',()=>{page=0;renderTable();});
$('requestSearch').addEventListener('input',()=>{page=0;renderTable();});
$('requestSort').addEventListener('change',()=>{saveChoice('desk.requestSort',$('requestSort').value);page=0;renderTable();});
$('clearRequestFilters').addEventListener('click',()=>{$('requestSearch').value='';$('modelFilter').value='';$('requestAgentFilter').value='all';page=0;renderTable();});
$('freezeRequestsBtn').addEventListener('click',()=>{freezeRequests(!frozenRows);renderTable();});
$('prevPage').addEventListener('click',()=>{page--;renderTable();});$('nextPage').addEventListener('click',()=>{if(!frozenRows)freezeRequests(true);page++;renderTable();});
$('refreshInterval').addEventListener('change',()=>{interval=Number($('refreshInterval').value);saveChoice('desk.refresh',interval);poll();});
$('exportBtn').addEventListener('click',()=>{
  const rows=filteredRows();if(!rows.length)return toast(I18n.t('还没有可导出的响应。'));
  const blob=new Blob([DeskRequests.csv(rows)],{type:'text/csv;charset=utf-8'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=DeskModes.mode+'-response-metrics.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);toast(I18n.tpl`已导出 ${rows.length} 条筛选记录`);
});
for (const id of ['speedChart','historyChart']) {
  const container = $(id);
  const reset = () => {
    container.querySelector('.chart-tip')?.remove();
    container.querySelector('.highlight')?.classList.remove('highlight');
  };
  function showTip(target,x,y) {
    if (!target) return reset();
    container.querySelector('.highlight')?.classList.remove('highlight');
    target.classList.add('highlight');
    let tip=container.querySelector('.chart-tip');
    if(!tip) {
      tip=document.createElement('div');
      tip.className='chart-tip';
      tip.setAttribute('role','status');
      container.appendChild(tip);
    }
    if (tip.textContent !== target.dataset.tip) tip.textContent=target.dataset.tip;
    tip.style.left=`${Math.max(0, Math.min(x+10,container.clientWidth-tip.offsetWidth))}px`;
    tip.style.top=`${Math.max(0,y-tip.offsetHeight-12)}px`;
  }
  function inspect(e) {
    const box=container.getBoundingClientRect();
    showTip(e.target.closest('[data-tip]'),e.clientX-box.left,e.clientY-box.top);
  }
  container.addEventListener('pointermove',inspect);
  container.addEventListener('pointerdown',inspect);
  container.addEventListener('pointerleave',e=>{ if(e.pointerType!=='touch') reset(); });
  container.addEventListener('blur',reset);
  document.addEventListener('pointerdown',e=>{ if (!container.contains(e.target)) reset(); });
  container.addEventListener('keydown', e => {
    if (e.key==='Escape') return reset();
    if (!['ArrowLeft','ArrowRight'].includes(e.key)) return;
    const bars = [...container.querySelectorAll('.plot-bar')];
    if (!bars.length) return;
    e.preventDefault();
    let index = bars.findIndex(b=>b.classList.contains('highlight'));
    if (index < 0 && e.key==='ArrowLeft') index=0;
    const bar = bars[(index+bars.length+(e.key==='ArrowLeft'?-1:1))%bars.length];
    showTip(bar,Number(bar.dataset.center),container.clientHeight/2);
  });
}
document.addEventListener('visibilitychange',()=>{clearTimeout(timer);if(!document.hidden)poll();});
DeskUpdates.init(()=>data);
let resizeTimer;window.addEventListener('resize',()=>{clearTimeout(resizeTimer);resizeTimer=setTimeout(()=>{if(data){drawSpeed();drawHistory();}},150);});
poll();
