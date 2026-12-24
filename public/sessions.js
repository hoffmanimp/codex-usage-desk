'use strict';
(() => {
  const I18n = typeof DeskI18n === 'undefined' ? require('./i18n') : DeskI18n;

  const $ = id => document.getElementById(id), panel = $('sessions');
  if (!panel) return;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const num = n => Number(n || 0).toLocaleString('en-US',{maximumFractionDigits:0});
  const compact = n => n>=1e9?`${(n/1e9).toFixed(2)} B`:n>=1e6?`${(n/1e6).toFixed(2)} M`:n>=1e3?`${(n/1e3).toFixed(1)} K`:num(n);
  const money = n => n==null?'—':`$${n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:n>0&&n<.01?6:4})}`;
  const pct = n => n==null?'—':`${(n*100).toFixed(1)}%`;
  const tps = n => n==null?'—':n.toFixed(1);
  const shortTime = n => new Date(n).toLocaleString(I18n.locale,{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
  const fullTime = n => new Date(n).toLocaleString(I18n.locale,{timeZone:'Asia/Shanghai',hour12:false});
  const shortId = id => id.length>14?`${id.slice(0,8)}…${id.slice(-4)}`:id;
  const agentBadge = agent => `<span class="agent-badge${agent?.kind==='subagent'?' agent-child':''}">${DeskRequests.agentKindLabel(agent)}</span>`;
  function agentCell(s) {
    const a=s.agent||{};
    if(s.agentCount!=null)return `<span class="agent-badge">${I18n.tpl`${s.agentCount} 个代理有响应`}</span>${s.ownershipIncomplete?I18n.t('<span class="agent-children">归属信息不完整</span>'):''}`;
    return `${agentBadge(a)}${a.nickname?`<span class="agent-name">${esc(a.nickname)}</span>`:''}
      ${a.childCount?I18n.tpl`<span class="agent-children">父代理 · ${a.childCount} 个子任务</span>`:''}`;
  }
  const partNames = {fresh:I18n.t('未缓存输入'),cached:I18n.t('缓存读取'),written:I18n.t('缓存写入'),output:I18n.t('输出')};
  const tierNames = {standard:'Standard',default:'Standard',fast:'Fast',priority:'Fast',flex:'Flex',ultrafast:'Ultrafast',unknown:I18n.t('未记录'),auto:I18n.t('未记录')};
  const tierName = tier => Object.hasOwn(tierNames,tier)?tierNames[tier]:String(tier||I18n.t('未记录'));
  const reasons = {reported_cost:I18n.t('仅记录了费用合计'),cost_not_recorded:I18n.t('日志未记录费用'),historical_price_unavailable:I18n.t('缺少当时价格'),model_not_listed:I18n.t('模型未列价'),tier_not_listed:I18n.t('档位未列价'),context_rate_not_listed:I18n.t('上下文价格缺失'),cache_write_count_missing:I18n.t('缺少缓存写入数量'),cache_write_ttl_missing:I18n.t('缺少缓存写入保留时长'),cache_rate_not_listed:I18n.t('缓存单价缺失'),invalid_usage:I18n.t('用量字段异常'),pricing_pending:I18n.t('等待计价'),breakdown_version_missing:I18n.t('原价格版本不可用'),breakdown_basis_missing:I18n.t('拆解依据缺失'),breakdown_amount_mismatch:I18n.t('拆解与冻结金额不一致')};
  const errors = {not_found:I18n.t('这个日期范围内没有该会话的响应。'),expired:I18n.t('快照已过期，请点击刷新。'),busy:I18n.t('统计查询较多，请稍后重试。'),query_budget:I18n.t('本次汇总超过读取预算，请稍后重试或缩短日期范围。'),detail_too_large:I18n.t('当前范围超过 20,000 条响应，请缩短日期范围后查看。'),invalid_query:I18n.t('查询条件无效。'),unavailable:I18n.t('采集进程暂不可用，请重启面板。')};
  let days=1,paused=false,inView=false,list=null,listPage=0,listView=null,listSequence=0,listController=null,timer=null,searchTimer=null,listHtml=null,listAttempted=false;
  let selectedId=null,detailScope='conversation',detailDays=1,detail=null,detailPage=0,detailView=null,detailSequence=0,detailController=null,detailTab='overview',expandedBill=null;
  const dialog=$('sessionDialog');

  function renderScope(scope) {
    const combined=scope==='conversation';
    $('sessionAgentFilter').hidden=combined;
    $('sessionTaskLabel').textContent=combined?I18n.t('主会话'):I18n.t('代理任务');
    $('sessionAgentLabel').textContent=combined?I18n.t('会话内代理'):I18n.t('执行代理');
    $('sessionTokenLabel').textContent=combined?I18n.t('合计 Token'):I18n.t('自身 Token');
    $('sessionCostLabel').textContent=combined?I18n.t('合计费用（估算）'):I18n.t('自身费用（估算）');
    for(const id of ['sessionTokenLabel','sessionCostLabel'])$(id).title=combined?I18n.t('包含主会话及各级子代理，每条响应只计一次'):I18n.t('只计当前代理自身');
    $('sessionSort').options[0].textContent=combined?I18n.t('合计 Token 最多'):I18n.t('自身 Token 最多');
    $('sessionSort').options[1].textContent=combined?I18n.t('合计费用最高'):I18n.t('自身费用最高');
  }
  renderScope('conversation');

  async function request(url, controller) {
    const response=await fetch(DeskModes.url(url),{cache:'no-store',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10000)])});
    const value=await response.json();
    if(!response.ok){const error=new Error(value.error||'unavailable');error.code=value.error;throw error;}
    return value;
  }
  function message(id,text) { $(id).hidden=!text;$(id).textContent=text||''; }
  function schedule() {
    if(document.hidden||!inView||paused||dialog.open){clearTimeout(timer);timer=null;return;}
    if(timer!==null)return;
    timer=setTimeout(()=>{
      timer=null;
      if(listPage===0&&!panel.contains(document.activeElement))loadList({renew:true});else schedule();
    },15000);
  }
  function renderList() {
    if(!list)return;
    renderScope(list.scope);
    $('sessionCount').textContent=I18n.tpl`${list.matched} 项`;
    $('sessionCaption').textContent=days===1?I18n.t('今天'):I18n.tpl`近 ${days} 天`;
    $('sessionCaption').title=I18n.tpl`${list.from} 至 ${list.through}；数据快照 ${fullTime(list.capturedAt)}。仅含可逐响应核对的本机记录。`;
    const html=list.rows.map((s,i)=>I18n.tpl`<tr><td><button class="session-open" data-session="${esc(s.id)}" title="${esc(s.title)} · ${esc(s.project)} · ${esc(s.agent?.path||s.id)}"><span class="session-rank">${list.page*list.pageSize+i+1}</span><span>${esc(s.title)}</span></button>${s.agent?.parentId?I18n.tpl`<span class="session-parent" title="${esc(s.agent.parentId)}">父任务：${esc(s.agent.parentTitle||shortId(s.agent.parentId))}</span>`:s.agent?.kind==='subagent'?I18n.t('<span class="session-parent">父任务未记录</span>'):''}</td><td class="agent-cell">${agentCell(s)}</td><td class="numeric">${num(s.count)}</td><td class="numeric" title="输入 ${num(s.input)} · 输出 ${num(s.output)}">${compact(s.tokens)}</td><td class="numeric">${pct(s.cacheRate)}</td><td class="numeric" title="${s.priced}/${s.count} 条已计价${s.assumed?I18n.tpl`，${s.assumed} 条档位假设`:''}">${money(s.amount)}${s.priced<s.count?`<span class="coverage-partial">${s.priced?I18n.t('部分计价'):I18n.t('未计价')}</span>`:''}</td><td class="time-cell">${shortTime(s.lastAt)}</td></tr>`).join('')||I18n.t('<tr><td colspan="7" class="empty-cell">没有匹配的任务</td></tr>');
    if(html!==listHtml){$('sessionRows').innerHTML=html;listHtml=html;}
    const unit=list.scope==='conversation'?I18n.t('个会话'):I18n.t('个代理');
    $('sessionTableCount').textContent=list.matched!==list.total?I18n.tpl`匹配 ${list.matched} / ${list.total} ${unit}`:I18n.tpl`${list.total} ${unit}${list.scope==='conversation'?I18n.tpl` · ${list.agents} 个代理`:''} · ${num(list.records)} 次响应`;
    $('sessionPage').textContent=`${list.page+1} / ${list.pages}`;
    $('sessionPrev').disabled=list.page===0;$('sessionNext').disabled=list.page>=list.pages-1;
    const warning=list.source?.backlog?I18n.t('本机历史正在回填，排行会随已索引记录更新。'):list.source?.failedFiles||list.source?.unresolvedParents||list.invalid?I18n.t('部分源记录尚无法完整核对，当前仅显示已索引部分。'):null;
    message('sessionMessage',warning);
  }
  async function loadList({renew=false,fresh=false,retry=true}={}) {
    clearTimeout(timer);timer=null;listAttempted=true;listController?.abort();listController=new AbortController();const controller=listController,seq=++listSequence;
    if(renew)listView=null;
    const params=new URLSearchParams({days:String(days),scope:$('sessionScope').value,sort:$('sessionSort').value,agent:$('sessionAgentFilter').value,q:$('sessionSearch').value,page:String(listPage)});
    if(listView)params.set('view',listView);if(fresh)params.set('fresh','1');
    $('sessionsRefresh').disabled=true;$('sessionsRefresh').textContent=I18n.t('读取中…');
    $('sessionPrev').disabled=true;$('sessionNext').disabled=true;
    try {
      const next=await request(`/api/sessions?${params}`,controller);if(seq!==listSequence)return;
      list=next;listPage=next.page;listView=next.view;renderList();
    } catch(error) {
      if(controller.signal.aborted||seq!==listSequence)return;
      if(error.code==='expired'&&retry){listPage=0;return loadList({renew:true,retry:false});}
      listPage=list?.page||0;
      message('sessionMessage',errors[error.code]||I18n.t('会话排行暂时无法读取，已有结果保留。'));
    } finally {if(seq===listSequence){$('sessionsRefresh').disabled=false;$('sessionsRefresh').textContent=I18n.t('刷新 ↻');$('sessionPrev').disabled=!list||list.page===0;$('sessionNext').disabled=!list||list.page>=list.pages-1;schedule();}}
  }

  function renderDetail() {
    if(!detail)return;
    const s=detail.session,f=detail.fees;
    const combined=detail.scope==='conversation';
    $('sessionDialogTitle').textContent=s.title;
    $('sessionIdentity').textContent=`${combined?I18n.t('主会话合计'):DeskRequests.agentKindLabel(s.agent)}${s.agent?.nickname?` · ${s.agent.nickname}`:''} · ${detail.from} — ${detail.through}`;
    $('sessionDetailScopeTitle').textContent=combined?I18n.t('当前会话合计'):I18n.t('当前代理自身用量');
    $('sessionDetailScopeNote').textContent=combined?I18n.tpl`含各级子代理 · ${s.agentCount} 个代理有响应`:I18n.t('不含子代理');
    $('sessionTabs').querySelector('[data-session-tab="responses"]').textContent=combined?I18n.t('会话内响应'):I18n.t('本代理响应');
    $('sessionIdentity').title=I18n.tpl`会话 ${s.id}；快照 ${fullTime(detail.capturedAt)}`;
    $('sessionMetrics').innerHTML=[
      [I18n.t('Token 总量'),compact(s.tokens),I18n.tpl`输入 ${compact(s.input)} · 输出 ${compact(s.output)}`],
      [I18n.t('缓存命中'),pct(s.cacheRate),I18n.tpl`缓存读取 ${compact(s.cached)}`],
      [I18n.t('生成速度'),tps(s.generationTps),I18n.tpl`Token/秒 · ${s.streamCount} 次有计时`],
      [DeskModes.codex?I18n.t('API 估算费用'):I18n.t('日志估算费用'),money(s.amount),I18n.tpl`已计价 ${s.priced} / ${s.count} 次`],
    ].map(([label,value,sub])=>`<div class="session-stat"><span>${label}</span><strong>${value}</strong><small>${sub}</small></div>`).join('');
    $('sessionFeeCoverage').textContent=I18n.tpl`${f.decomposed} 次有费用明细${f.assumed?I18n.tpl` · ${f.assumed} 次档位假设`:''}`;
    const total=f.amount||0;
    $('sessionFeeTrack').innerHTML=f.parts.map(p=>`<i class="fee-${p.key}" style="width:${total&&p.amount?Math.max(0,Math.min(100,p.amount/total*100)):0}%" title="${partNames[p.key]} ${money(p.amount)}"></i>`).join('')+(f.unexplained>0?I18n.tpl`<i class="fee-unknown" style="width:${Math.min(100,f.unexplained/total*100)}%" title="未拆解 ${money(f.unexplained)}"></i>`:'');
    $('sessionFeeParts').innerHTML=f.parts.map(p=>`<div><span><i class="fee-dot fee-${p.key}"></i>${partNames[p.key]}</span><b title="${p.amount==null?I18n.t('缺少依据'):`USD ${p.amount.toFixed(8)}`}">${money(p.amount)}</b><small>${p.tokens==null?'—':`${compact(p.tokens)} token`}</small></div>`).join('');
    const notes=[];
    if(f.unpriced)notes.push(I18n.tpl`<details><summary>${f.unpriced} 条未计价</summary><ul>${f.reasons.map(r=>`<li>${esc(reasons[r.reason]||r.reason)} <b>${r.count}</b></li>`).join('')}</ul></details>`);
    if(f.decomposed<f.priced)notes.push(I18n.tpl`<details><summary>未拆解 ${money(f.unexplained)}</summary><ul>${f.missingBreakdowns.map(r=>`<li>${esc(reasons[r.reason]||r.reason)} <b>${r.count}</b></li>`).join('')}</ul></details>`);
    $('sessionFeeNotes').innerHTML=notes.join('');
    $('sessionModels').innerHTML=I18n.t('<table><thead><tr><th>模型</th><th class="numeric">Token</th><th class="numeric">缓存命中率</th><th class="numeric">估算费用</th></tr></thead><tbody>')+detail.models.map(m=>I18n.tpl`<tr><td>${esc(m.name)}<span class="sub">${m.count} 次响应</span></td><td class="numeric">${compact(m.tokens)}</td><td class="numeric">${pct(m.cacheRate)}</td><td class="numeric" title="${m.priced}/${m.count} 条已计价">${money(m.amount)}</td></tr>`).join('')+'</tbody></table>';
    renderRelations();renderResponses();renderTab();
    $('sessionDetailContent').hidden=false;message('sessionDetailMessage',detail.invalid?I18n.t('存在不可解析的索引记录，仅显示可核对部分。'):s.ownershipIncomplete?I18n.t('父子归属信息不完整，仅按已记录的关系汇总。'):null);
  }
  function renderRelations() {
    const s=detail.session,a=s.agent||{},relations=detail.relations||{children:[]};
    const relatedRow=r=>`<li><div class="relation-task">${r.available?`<button class="relation-link" data-session="${esc(r.id)}" data-session-scope="agent" title="${esc(r.agent?.path||r.id)}">${esc(r.title)}</button>`:`<span title="${esc(r.agent?.path||r.id)}">${esc(r.title)}</span>`}<small>${esc(DeskRequests.agentKindLabel(r.agent))}</small></div><span class="relation-metrics">${r.available?`${compact(r.tokens)} Token · ${money(r.amount)}`:I18n.t('所选范围无响应')}</span></li>`;
    const metadata=[[I18n.t('代理身份'),DeskRequests.agentLabel(a)],[I18n.t('代理名称'),a.nickname],[I18n.t('代理角色'),a.role],[I18n.t('任务路径'),a.path],[I18n.t('项目'),s.project],[I18n.t('会话 ID'),s.id],[I18n.t('父会话 ID'),a.parentId]];
    const combined=detail.scope==='conversation';
    const body=combined?I18n.tpl`<div class="session-subheading"><h3>代理明细</h3><span>自身用量 · 已计入上方合计</span></div><ul class="relation-list">${relations.members.map(relatedRow).join('')}</ul>`:
      I18n.tpl`<div class="session-subheading"><h3>关联任务</h3><span>各自用量 · 不计入上方</span></div>
      ${relations.conversation?I18n.tpl`<p><button class="relation-link" data-session="${esc(relations.conversation.id)}" data-session-scope="conversation">查看主会话合计</button></p>`:''}
      ${relations.parent?I18n.tpl`<h4 class="relation-group-title">来自父任务</h4><ul class="relation-list">${relatedRow(relations.parent)}</ul>`:a.kind==='subagent'?I18n.t('<p class="relation-empty">父任务未记录</p>'):''}
      ${relations.children.length?I18n.tpl`<h4 class="relation-group-title">派生的子任务 · ${relations.children.length} 项</h4><ul class="relation-list">${relations.children.map(relatedRow).join('')}</ul>`:I18n.t('<p class="relation-empty">没有已识别的子任务</p>')}`;
    $('sessionRelations').innerHTML=I18n.tpl`${body}
      <details class="task-metadata"><summary>代理与会话信息</summary><dl>${metadata.filter(([,value])=>value).map(([label,value])=>`<dt>${label}</dt><dd>${esc(value)}</dd>`).join('')}</dl></details>`;
  }
  function billRow(r) {
    const b=r.breakdown;
    if(!b?.available)return `<tr class="session-bill"><td colspan="8">${esc(reasons[b?.reason]||I18n.t('暂时没有拆解依据'))}${r.pricing?.amount!=null?I18n.tpl`；已冻结费用 ${money(r.pricing.amount)} 保留。`:''}</td></tr>`;
    return I18n.tpl`<tr class="session-bill"><td colspan="8"><div class="bill-basis">价表记录于 ${shortTime(b.observedAt)} · 日志档位 ${esc(tierName(b.tier))} · ${b.long?I18n.t('长'):I18n.t('短')}上下文${b.assumedTier?I18n.t(' · 档位按 Standard 假设'):''}</div><div class="bill-parts">${b.parts.map(p=>`<div><span>${partNames[p.key]}</span><b>${money(p.amount)}</b><small>${p.tokens==null?I18n.t('当时未单列写入数量'):p.tokens===0&&p.rate==null?I18n.t('本次无该项计费用量'):I18n.tpl`${num(p.tokens)} × $${p.rate} / 百万 token`}</small></div>`).join('')}</div></td></tr>`;
  }
  function renderResponses() {
    if(!detail)return;
    $('sessionResponseRows').innerHTML=detail.rows.map(r=>I18n.tpl`<tr data-response-id="${esc(r.id)}"><td class="time-cell" title="${fullTime(r.at)}">${shortTime(r.at)}</td><td>${esc(r.model)}${detail.scope==='conversation'?`<span class="sub" title="${esc(r.thread)}">${esc(r.sessionTitle||shortId(r.thread))}</span>`:''}<span class="sub">${esc(tierName(r.pricing?.tier||r.tier))}${r.pricing?.assumedTier?I18n.t('（假设）'):''}</span></td><td class="numeric">${compact(r.input)}</td><td class="numeric">${pct(r.input?r.cached/r.input:null)}</td><td class="numeric" title="推理 ${num(r.reasoning)}">${compact(r.output)}</td><td class="numeric" title="${r.streamReason==='timing_outlier'?I18n.t('异常计时已排除，保留用量与费用'):r.stream>0?I18n.t('输出 Token ÷ 有依据的生成用时'):I18n.t('缺少可靠生成计时；用量照常统计')}">${tps(r.stream>0?r.output*1000/r.stream:null)}</td><td class="numeric" title="${r.timingBasis==='timing_outlier'?I18n.t('异常计时已排除，保留用量与费用'):''}">${tps(r.duration>0?r.output*1000/r.duration:null)}</td><td class="numeric"><button class="response-cost" data-bill="${esc(r.id)}" aria-expanded="${expandedBill===r.id}" title="查看此响应费用组成">${money(r.pricing?.amount)} <span aria-hidden="true">${expandedBill===r.id?'▴':'▾'}</span></button></td></tr>${expandedBill===r.id?billRow(r):''}`).join('');
    $('sessionResponseCount').textContent=I18n.tpl`${detail.page*detail.pageSize+1}–${Math.min(detail.session.count,(detail.page+1)*detail.pageSize)} / ${detail.session.count} 条`;
    $('sessionResponsePage').textContent=`${detail.page+1} / ${detail.pages}`;
    $('sessionResponsePrev').disabled=detail.page===0;$('sessionResponseNext').disabled=detail.page>=detail.pages-1;
  }
  function renderTab() {
    $('sessionOverview').hidden=detailTab!=='overview';$('sessionResponses').hidden=detailTab!=='responses';
    for(const button of $('sessionTabs').querySelectorAll('button')){const active=button.dataset.sessionTab===detailTab;button.classList.toggle('selected',active);button.setAttribute('aria-pressed',String(active));}
  }
  async function loadDetail({fresh=false}={}) {
    detailController?.abort();detailController=new AbortController();const controller=detailController,seq=++detailSequence;
    const params=new URLSearchParams({id:selectedId,scope:detailScope,days:String(detailDays),page:String(detailPage)});
    if(detailView&&!fresh)params.set('view',detailView);if(fresh)params.set('fresh','1');
    $('sessionDetailRefresh').disabled=true;$('sessionDetailRefresh').textContent=I18n.t('读取中…');
    $('sessionResponsePrev').disabled=true;$('sessionResponseNext').disabled=true;
    if(!detail)message('sessionDetailMessage',I18n.t('正在读取会话…'));
    try {
      const next=await request(`/api/sessions/detail?${params}`,controller);if(seq!==detailSequence||!dialog.open)return;
      detail=next;detailView=next.view;detailPage=next.page;expandedBill=null;renderDetail();
    } catch(error) {if(!controller.signal.aborted&&seq===detailSequence){detailPage=detail?.page||0;message('sessionDetailMessage',errors[error.code]||I18n.t('详情暂时无法读取，请点击刷新重试。'));}}
    finally {if(seq===detailSequence){$('sessionDetailRefresh').disabled=false;$('sessionDetailRefresh').textContent=I18n.t('刷新 ↻');$('sessionResponsePrev').disabled=!detail||detail.page===0;$('sessionResponseNext').disabled=!detail||detail.page>=detail.pages-1;}}
  }
  function openDetail(id,scope=$('sessionScope').value) {
    detailScope=scope;
    selectedId=id;if(!dialog.open)detailDays=days;detail=null;detailPage=0;detailView=null;detailTab='overview';expandedBill=null;clearTimeout(timer);timer=null;
    $('sessionDialogTitle').textContent=list?.rows.find(r=>r.id===id)?.title||I18n.t('会话详情');$('sessionIdentity').textContent='';
    $('sessionDetailContent').hidden=true;renderTab();if(!dialog.open)dialog.showModal();dialog.scrollTop=0;$('closeSessionDialog').focus({preventScroll:true});loadDetail();
  }

  $('sessionRows').addEventListener('click',event=>{const target=event.target.closest('[data-session]');if(target)openDetail(target.dataset.session);});
  $('sessionRelations').addEventListener('click',event=>{const target=event.target.closest('[data-session]');if(target)openDetail(target.dataset.session,target.dataset.sessionScope);});
  $('sessionSearch').addEventListener('input',()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>{listPage=0;loadList();},180);});
  $('sessionSort').addEventListener('change',()=>{listPage=0;loadList();});
  $('sessionAgentFilter').addEventListener('change',()=>{listPage=0;loadList();});
  $('sessionScope').addEventListener('change',()=>{listPage=0;list=null;listHtml=null;renderScope($('sessionScope').value);$('sessionRows').innerHTML=I18n.t('<tr><td colspan="7" class="empty-cell">正在读取…</td></tr>');loadList({renew:true});});
  $('sessionsRefresh').addEventListener('click',()=>{listPage=0;loadList({renew:true,fresh:true});});
  $('sessionPrev').addEventListener('click',()=>{listPage--;loadList();});$('sessionNext').addEventListener('click',()=>{listPage++;loadList();});
  $('closeSessionDialog').addEventListener('click',()=>dialog.close());
  dialog.addEventListener('close',()=>{detailController?.abort();detailSequence++;schedule();});
  $('sessionDetailRefresh').addEventListener('click',()=>{detailPage=0;detailView=null;loadDetail({fresh:true});});
  $('sessionTabs').addEventListener('click',event=>{const button=event.target.closest('[data-session-tab]');if(button){detailTab=button.dataset.sessionTab;renderTab();}});
  $('sessionResponsePrev').addEventListener('click',()=>{detailPage--;loadDetail();});$('sessionResponseNext').addEventListener('click',()=>{detailPage++;loadDetail();});
  $('sessionResponseRows').addEventListener('click',event=>{const button=event.target.closest('[data-bill]');if(button){const id=button.dataset.bill;expandedBill=expandedBill===id?null:id;renderResponses();[...$('sessionResponseRows').querySelectorAll('[data-bill]')].find(b=>b.dataset.bill===id)?.focus({preventScroll:true});}});
  document.addEventListener('desk:context',event=>{
    const next=event.detail;if(!next)return;
    const changed=days!==next.days;days=next.days;paused=next.paused;
    if (changed) {
      // A request for the previous range may finish while the table is offscreen.
      listController?.abort();
      listSequence++;
      clearTimeout(searchTimer);
      listPage = 0;
      listView = list = listHtml = null;
      listAttempted = false;
      $('sessionCaption').textContent = days === 1 ? I18n.t('今天') : I18n.tpl`近 ${days} 天`;
      $('sessionCaption').removeAttribute('title');
      $('sessionCount').textContent = $('sessionTableCount').textContent = $('sessionPage').textContent = '—';
      $('sessionPrev').disabled = $('sessionNext').disabled = true;
      $('sessionsRefresh').disabled = false;
      $('sessionsRefresh').textContent = I18n.t('刷新 ↻');
      $('sessionRows').innerHTML = I18n.t('<tr><td colspan="7" class="empty-cell">正在读取…</td></tr>');
      message('sessionMessage', '');
    }
    if(inView&&!document.hidden&&!dialog.open&&(changed||!listAttempted))loadList({renew:changed});else schedule();
  });
  document.addEventListener('visibilitychange',()=>{clearTimeout(timer);timer=null;if(!document.hidden&&inView&&!dialog.open)loadList({renew:listPage===0});});
  new IntersectionObserver(entries=>{
    inView=entries[0].isIntersecting;
    if(inView&&!document.hidden&&!dialog.open&&!listAttempted)loadList();else schedule();
  },{rootMargin:'100px 0px',threshold:0}).observe(panel);
})();
