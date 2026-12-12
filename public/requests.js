'use strict';
const DeskRequests = (() => {
  const I18n = typeof DeskI18n === 'undefined' ? require('./i18n') : DeskI18n;

  const values = {
    newest: r => r.at, oldest: r => r.at,
    cost: r => r.pricing?.amount, duration: r => r.duration, output: r => r.output,
  };
  function agentKindLabel(agent) { return agent?.kind === 'subagent' ? I18n.t('子代理') : agent?.kind === 'main' ? I18n.t('主代理') : I18n.t('身份未记录'); }
  function agentLabel(agent) { return agentKindLabel(agent) + (agent?.childCount ? I18n.t(' · 父代理') : ''); }
  // Compact spelling is only for searching. Billing and exports use the exact model ID.
  function matchesModel(model, query) {
    const id = String(model || '').toLowerCase();
    const term = query.trim().toLowerCase();
    if (id.includes(term)) return true;
    const separators = /[\s._\u2010-\u2015-]+/g;
    const compact = term.replace(separators, '');
    return compact.length > 0 && id.replace(separators, '').includes(compact);
  }
  function select(rows, { model = '', query = '', order = 'newest', agent = 'all' } = {}) {
    const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const value = Object.hasOwn(values, order) ? values[order] : values.newest;
    const direction = order === 'oldest' ? 1 : -1;
    return rows.filter(r => {
      if (model && r.model !== model) return false;
      if (agent !== 'all' && (agent === 'parent' ? !r.agent?.childCount : (r.agent?.kind || 'unknown') !== agent)) return false;
      const text = [r.model,r.project,r.thread,r.id,r.sessionTitle,r.agent?.path,r.agent?.nickname,r.agent?.role,r.agent?.parentId,r.agent?.parentTitle,agentLabel(r.agent)].filter(Boolean).join(' ').toLocaleLowerCase();
      return terms.every(term => text.includes(term) || matchesModel(r.model, term));
    }).sort((a,b) => {
      const av = value(a), bv = value(b), aa = Number.isFinite(av), bb = Number.isFinite(bv);
      // Missing price/timing is unknown, not a zero value in ranking.
      if (aa !== bb) return aa ? -1 : 1;
      return (aa ? direction * (av - bv) : 0) || b.at - a.at || String(a.id).localeCompare(String(b.id));
    });
  }
  function csvCell(value) {
    let text = String(value ?? '');
    if (/^\s*[=+@-]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g,'""') + '"';
  }
  function csv(rows) {
    const fields=['response_id','completed_at','model','project','thread','input','cached','cache_write','output','reasoning','generation_tps_estimate','effective_tps_estimate','duration_ms','stream_ms','estimated_usd','price_version','unpriced_reason','assumed_standard_tier','session_title','agent_kind','is_parent','parent_thread_id','parent_title','agent_path','agent_nickname','agent_role'];
    const lines=rows.map(r=>[r.id,new Date(r.at).toISOString(),r.model,r.project,r.thread,r.input,r.cached,r.written,r.output,r.reasoning,r.stream?r.output*1000/r.stream:null,r.duration?r.output*1000/r.duration:null,r.duration,r.stream,r.pricing?.amount,r.pricing?.versionId,r.pricing?.reason,r.pricing?.assumedTier,r.sessionTitle,r.agent?.kind||'unknown',r.agent?.childCount>0,r.agent?.parentId,r.agent?.parentTitle,r.agent?.path,r.agent?.nickname,r.agent?.role]);
    return '\ufeff'+[fields,...lines].map(r=>r.map(csvCell).join(',')).join('\r\n');
  }
  return { select, matchesModel, csvCell, csv, agentLabel, agentKindLabel };
})();
if (typeof module === 'object' && module.exports) module.exports = DeskRequests;
