'use strict';
  const I18n = typeof DeskI18n === 'undefined' ? require('./i18n') : DeskI18n;

const $ = id => document.getElementById(id);
let data = null, days = 1, windowSeconds = 300, chartMode = 'tokens', page = 0, timer, sequence = 0;
let overviews = new Map();
let pendingPoll;
function storedChoice(key, values, fallback) {
  try {
    const value = localStorage.getItem(key);
    return values.includes(value) ? value : fallback;
  } catch { return fallback; }
}
function saveChoice(key, value) {
  try { localStorage.setItem(key, value); } catch { /* Keep controls usable without persistent storage. */ }
}
days=Number(storedChoice('desk.days',['1','7','30'],'1'));
windowSeconds=Number(storedChoice('desk.window',['60','300','900'],'300'));
chartMode=storedChoice('desk.chart',['tokens','cost'],'tokens');
$('requestSort').value=storedChoice('desk.requestSort',['newest','oldest','cost','duration','output'],'newest');
let frozenRows=null, frozenAt=null, renderedRequestRows=null, modelOptionsKey=null;
let interval = Number(storedChoice('desk.refresh', ['5000', '10000', '30000'], '5000'));
$('refreshInterval').value = String(interval);
document.documentElement.dataset.theme = storedChoice('desk.theme', ['dark', 'light'], 'dark');
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const numberFormatter = new Intl.NumberFormat('en-US');
const timeFormatter = new Intl.DateTimeFormat(I18n.locale,{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
const shortDateFormatter = new Intl.DateTimeFormat(I18n.locale,{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit'});
const dayFormatter = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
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
const priceReasons={historical_price_unavailable:I18n.t('缺少当时价格'),model_not_listed:I18n.t('模型未列价'),tier_not_listed:I18n.t('档位未列价'),context_rate_not_listed:I18n.t('上下文价格缺失'),cache_write_count_missing:I18n.t('缺少缓存写入数量'),cache_write_ttl_missing:I18n.t('缺少缓存写入保留时长'),cache_rate_not_listed:I18n.t('缓存单价缺失'),invalid_usage:I18n.t('用量字段异常')};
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
    const response = await fetch(`/api/data?days=${days}&window=${windowSeconds}&periods=all`, {
      cache: 'no-store', signal: AbortSignal.any([pendingPoll.signal, AbortSignal.timeout(10000)]),
    });
    if(!response.ok) throw new Error('connection');
    const next=await response.json();if(current!==sequence)return;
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
  $('headerDate').textContent=dayFormatter.format(now);
  $('liveStatus').innerHTML=`<i></i> ${c.error?I18n.t('采集异常'):c.paused?I18n.t('采集已暂停'):c.backlog?I18n.t('回填本机历史'):I18n.t('本地采集中')}`;
  $('liveStatus').classList.toggle('warning',!!c.error||c.paused);
  $('pauseBtn').textContent=c.paused?I18n.t('恢复采集'):I18n.t('暂停采集');
  $('pauseCompact').textContent=c.paused?'▷':'Ⅱ';$('pauseCompact').setAttribute('aria-label',c.paused?I18n.t('恢复采集'):I18n.t('暂停采集'));$('pauseCompact').title=c.paused?I18n.t('恢复采集'):I18n.t('暂停采集');
  $('cpu').textContent=`${r.cpu<.1?'< 0.1':r.cpu.toFixed(1)}%`;$('memory').textContent=`${Math.round(r.memoryMb)} MB`;
  $('snapshotLabel').textContent=hs.preparing?I18n.tpl`后台回填 · 剩余 ${c.backlog||0} 个日志`:hs.running?I18n.t('总览正在更新…'):I18n.tpl`总览更新于 ${ago(hs.capturedAt,now)}${hs.pending?I18n.t(' · 有新记录'):''}`;
  $('snapshotLabel').title=hs.capturedAt?I18n.tpl`${fullTime(hs.capturedAt)}，上次扫描耗时 ${duration(hs.durationMs)}${hs.pending?I18n.tpl`；自动汇总最早于 ${fullTime(hs.nextAutoAfter)}`:''}`:I18n.t('首次扫描完成后显示');
  $('refreshBtn').disabled=hs.running||hs.preparing;$('refreshBtn').innerHTML=hs.preparing?I18n.t('回填中…'):hs.running?I18n.t('汇总中…'):I18n.t('<span aria-hidden="true">↻</span> 更新总览');
  const warnings=[I18n.t(c.error),I18n.t(hs.error)];
  if(c.unresolvedParents)warnings.push(I18n.tpl`${c.unresolvedParents} 个子任务缺少本机继承基线，历史用量覆盖可能不完整。`);
  if(h.incomplete)warnings.push(I18n.t('历史账本仍有待回填记录，当前显示上次快照；实时响应持续采集。'));
  if(c.oversized||c.malformed)warnings.push(I18n.tpl`采集发现 ${c.oversized||0} 条超大行、${c.malformed||0} 条不可解析记录，计时覆盖可能不完整。`);
  $('notice').hidden=!warnings.some(Boolean);$('notice').textContent=warnings.filter(Boolean).join(' ');
  renderOverview();
  renderPricing();
  $('generationTps').textContent=decimal(l.generation);$('effectiveTps').textContent=decimal(l.effective);
  $('throughput').textContent=decimal(l.throughput);
  $('responseCount').textContent=I18n.tpl`${num(l.count)} 次`;$('timedCount').textContent=I18n.tpl`${l.streamCount} / ${l.count} 次`;
  $('medianTps').textContent=l.median==null?'—':I18n.tpl`${decimal(l.median)} Token/秒`;
  drawSpeed();renderQuota();renderResetCredits();renderTable();
}

function renderOverview() {
  const {history:h,collector:c}=data;
  metric('totalTokens',h.available?compact(h.total.tokens):'—',h.available?num(h.total.tokens):'');
  metric('cacheRate',h.available?percent(h.total.cacheRate):'—');
  metric('outputTokens',h.available?compact(h.total.output):'—',num(h.total.output));
  metric('cost',data.versionedCost?.amount!=null?amount(data.versionedCost.amount):'—');
  const vc=data.versionedCost;
  $('versionCostCoverage').textContent=vc?I18n.tpl`${vc.priced} / ${vc.records} 次响应已计价`:I18n.t('等待计价');
  $('legacyCostReference').textContent=offlineCostReference(h);
  $('costCoverageBadge').textContent=vc?.assumed?I18n.t('含档位假设'):vc?.unpriced?I18n.t('部分计价'):'USD';
  $('costCoverageBadge').title=vc?.assumed?I18n.tpl`${vc.assumed} 条档位未知，按 Standard 参考价估算`:I18n.t('API 等价估算，非实际账单');
  $('cacheMeta').textContent=h.available?I18n.tpl`缓存读取 ${compact(h.total.cached)}`:'—';
  $('freshInput').textContent=h.available?I18n.tpl`未缓存输入 ${compact(h.total.input)}${h.total.written?I18n.tpl` · 写入 ${compact(h.total.written)}`:''}`:I18n.t('等待快照');
  $('reasoningMeta').textContent=h.available?I18n.tpl`其中推理 ${compact(h.total.reasoning)} · ${percent(h.total.output?h.total.reasoning/h.total.output:0)}`:I18n.t('等待快照');
  $('cachedTrack').style.width=`${h.total.tokens?100*h.total.cached/h.total.tokens:0}%`;
  drawHistory();renderModels();
  document.dispatchEvent(new CustomEvent('desk:context',{detail:{days:h.days,paused:c.paused}}));
}

function frame(width,height,maxValue,label) {
  const left=43,right=12,top=12,bottom=25,innerW=width-left-right,innerH=height-top-bottom;
  let grid='';for(let i=0;i<4;i++){const y=top+innerH*i/3;grid+=`<line x1="${left}" x2="${width-right}" y1="${y}" y2="${y}" stroke="var(--line-soft)" stroke-dasharray="3 5"/><text x="${left-9}" y="${y+4}" text-anchor="end">${esc(label(maxValue*(1-i/3)))}</text>`;}
  return {left,right,top,bottom,innerW,innerH,grid};
}
function drawSpeed() {
  const exclusions = $('timingExclusions');
  const count = data.live.outlierCount;
  exclusions.hidden = !count;
  exclusions.textContent = count ? I18n.tpl`已过滤异常计时（${num(count)} 次响应）` : '';
  const container=$('speedChart'),width=Math.max(container.clientWidth,250),height=169;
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
function drawHistory(){
  const h=data.history,container=$('historyChart'),width=Math.max(container.clientWidth,260),height=208;
  $('historyRange').textContent=`${h.from} — ${h.through}`;
  $('historyTitle').textContent=chartMode==='cost'?I18n.t('每日估算费用'):I18n.t('每日 Token 用量');
  $('historyLegend').hidden=chartMode==='cost';
  if(!h.available){container.innerHTML=I18n.t('<div class="empty-chart">正在更新账本…</div>');return;}
  const start=Date.parse(`${h.from}T00:00:00+08:00`),map=new Map(h.daily.map(d=>[d.date,d]));
  const costs=new Map((data.versionedCost?.daily||[]).map(d=>[d.date,d]));
  if(chartMode==='cost'&&!data.versionedCost?.priced){container.innerHTML=I18n.t('<div class="empty-chart">暂无已计价响应</div>');return;}
  const series=Array.from({length:h.days},(_,i)=>{const at=start+i*86400000,date=dayFormatter.format(at);return {at,date,...(map.get(date)||{})};});
  const max=Math.max(chartMode==='cost'?.001:1,...series.map(d=>chartMode==='cost'?costs.get(d.date)?.amount||0:d.totalTokens||0))*1.2;
  const f=frame(width,height,max,n=>chartMode==='cost'?`$${n<1?n.toFixed(3):n.toFixed(1)}`:compact(n).replace('.0 ',''));
  const slot=f.innerW/h.days,bw=Math.min(48,slot*.58);let body=f.grid;
  for(let i=0;i<series.length;i++){
    const d=series[i],xx=f.left+slot*(i+.5)-bw/2;let yy=f.top+f.innerH;
    const c=costs.get(d.date),values=chartMode==='cost'?[[c?.amount||0,'var(--amber)']]:[[d.cacheReadTokens||0,'var(--lime)'],[(d.inputTokens||0)+(d.cacheCreationTokens||0),'var(--blue)'],[d.outputTokens||0,'var(--purple)']];
    const tip=chartMode==='cost'?I18n.tpl`${d.date} · 已计价 ${c?.priced||0}/${c?.records||0} 条 · ${c?.priced?amount(c.amount):I18n.t('未定价')}`:I18n.tpl`${d.date} · 总计 ${num(d.totalTokens||0)} · 缓存 ${num(d.cacheReadTokens||0)} · 输出 ${num(d.outputTokens||0)}`;
    if(chartMode==='cost'&&!c?.priced)body+=`<text x="${xx+bw/2}" y="${yy-6}" text-anchor="middle">—</text>`;
    for(const[value,color]of values){const bh=value/max*f.innerH;yy-=bh;body+=`<rect x="${xx}" y="${yy}" width="${bw}" height="${bh}" rx="1" fill="${color}" opacity=".82" data-tip="${esc(tip)}"><title>${esc(tip)}</title></rect>`;}
    if(h.days<=7||i%5===0||i===h.days-1)body+=`<text x="${xx+bw/2}" y="${height-3}" text-anchor="middle">${shortDate(d.at)}</text>`;
  }
  container.innerHTML=I18n.tpl`<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${h.days} 天${chartMode==='cost'?I18n.t('API 等价费用'):I18n.t('Token 用量')}">${body}</svg>`;
}
function renderPricing(){
  const p=data.pricing;if(!p)return;
  $('pricingBadge').textContent=p.blocked?I18n.t('缓存异常'):p.running?I18n.t('后台检查中'):p.error?I18n.t('检查失败'):!p.versionId?I18n.t('等待首次同步'):p.stale?I18n.t('缓存待更新'):I18n.t('已同步');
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
function renderModels(){
  const models=data.history.models;$('modelCount').textContent=models.length;
  $('models').innerHTML=models.length?models.map((m,i)=>{const share=data.history.total.tokens?m.tokens/data.history.total.tokens:0;const retirement=data.pricing?.deprecations?.[m.name];return I18n.tpl`<div class="model"><div class="model-head"><strong title="${esc(m.name)}">${esc(m.name)}${m.fallback?I18n.t(' · 估算'):''}${retirement?I18n.tpl` · 公告下架 ${esc(retirement.shutdownDate)}`:''}</strong><span>${percent(share)}</span></div><div class="model-bar"><i style="width:${share*100}%;background:${['var(--lime)','var(--blue)','var(--purple)'][i%3]}"></i></div><div class="model-meta"><span>${compact(m.tokens)} token</span><span>缓存 ${percent(m.cached/(m.input+m.cached||1))}</span></div></div>`;}).join(''):I18n.t('<div class="empty-cell">暂无模型用量</div>');
}
function renderResetCredits(){
  try { DeskResetCredits.render(data); }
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
async function action(endpoint){if(!data)return;try{const r=await fetch(endpoint,{method:'POST',headers:{'X-Desk-Token':data.nonce}});if(!r.ok)throw new Error();await poll();}catch{toast(I18n.t('操作未完成，请稍后重试。'));}}
$('themeBtn').addEventListener('click',()=>{const theme=document.documentElement.dataset.theme==='dark'?'light':'dark';document.documentElement.dataset.theme=theme;saveChoice('desk.theme',theme);});
$('periods').addEventListener('click', event => {
  const button = event.target.closest('[data-days]');
  if (!button) return;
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
$('pauseCompact').addEventListener('click',()=>{if(data)action(`/api/pause?value=${!data.collector.paused}`);});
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
  const blob=new Blob([DeskRequests.csv(rows)],{type:'text/csv;charset=utf-8'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='codex-response-metrics.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);toast(I18n.tpl`已导出 ${rows.length} 条筛选记录`);
});
for(const id of ['speedChart','historyChart']){
  const container=$(id);container.addEventListener('pointermove',e=>{const target=e.target.closest('[data-tip]');let tip=container.querySelector('.chart-tip');if(!target){tip?.remove();return;}if(!tip){tip=document.createElement('div');tip.className='chart-tip';container.appendChild(tip);}tip.textContent=target.dataset.tip;const box=container.getBoundingClientRect();tip.style.left=`${Math.max(0,Math.min(e.clientX-box.left+10,box.width-tip.offsetWidth))}px`;tip.style.top=`${Math.max(0,e.clientY-box.top-45)}px`;});container.addEventListener('pointerleave',()=>container.querySelector('.chart-tip')?.remove());
}
document.addEventListener('visibilitychange',()=>{clearTimeout(timer);if(!document.hidden)poll();});
let resizeTimer;window.addEventListener('resize',()=>{clearTimeout(resizeTimer);resizeTimer=setTimeout(()=>{if(data){drawSpeed();drawHistory();}},150);});
poll();
