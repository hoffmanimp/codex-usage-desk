'use strict';

// Only numeric usage, timing and routing metadata leave this parser.
// Message bodies, reasoning text, tool arguments/results and credentials do not.
const path = require('node:path');
const { quotaEvent } = require('./quota');
const ms = value => typeof value === 'number' ? value : Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const number = value => Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : 0;
const OUTPUT_TYPES = new Set(['reasoning', 'function_call', 'custom_tool_call']);
const OUTPUT_ITEMS = new Set(['Reasoning', 'AgentMessage']);
const TIMING_VERSION = 2;

function serviceTier(value) {
  if (!value || typeof value !== 'object') return undefined;
  const key = Object.hasOwn(value, 'service_tier') ? 'service_tier' : Object.hasOwn(value, 'serviceTier') ? 'serviceTier' : null;
  if (!key) return undefined;
  return typeof value[key] === 'string' && value[key].trim() ? value[key].trim() : 'unknown';
}

function initialState() {
  return { thread: '', project: '', model: '', tier: '', created: null, child: false,
    pending: null, pendingBasis: null, active: null, finalizedItems: [], turn: '', legacy: 0 };
}

class UsageParser {
  constructor(state) {
    this.state = { ...initialState(), ...state };
    if (this.state.active && !Object.hasOwn(this.state.active, 'firstTimingReason')) {
      this.state.active.firstHasTiming = false;
      this.state.active.firstTimingReason = 'unverified_item_timing';
    }
  }

  boundary(time, basis) {
    if (time != null) { this.state.pending = time; this.state.pendingBasis = basis; }
  }

  output(time, id, started = null, completed = null, timingReason = 'missing_item_timing') {
    const s = this.state;
    if (time == null || (id && s.finalizedItems.includes(id))) return;
    if (!s.active) s.active = { start: s.pending, basis: s.pendingBasis, end: time,
      firstId: id || '', firstStart: started, firstHasTiming: started != null && !timingReason,
      firstTimingReason: timingReason, tier: s.tier || 'unknown',
      ids: id ? [id] : [] };
    const a = s.active;
    a.end = Math.max(a.end, completed ?? time);
    if (id && !a.ids.includes(id)) a.ids.push(id);
    // If completion metadata follows the response item, join by item ID.
    if (id && id === a.firstId && started != null) {
      a.firstStart = started; a.firstHasTiming = !timingReason; a.firstTimingReason = timingReason;
    }
  }

  feed(row) {
    const s = this.state, p = row.payload || {}, time = ms(row.timestamp);
    if (row.type === 'session_meta') {
      if (!s.thread) {
        s.thread = p.id || p.thread_id || '';
        s.project = typeof p.cwd === 'string' ? path.win32.basename(p.cwd.replace(/\//g, '\\')) : '';
        s.created = time;
        s.child = !!(p.forked_from_id || p.parent_thread_id || p.source?.subagent);
      }
      return null;
    }
    if ((p.thread_id && p.thread_id !== s.thread) || (s.child && time < s.created)) return null;
    if (row.type === 'turn_context') {
      s.model = p.model || s.model;
      const tier = serviceTier(p); if (tier !== undefined) s.tier = tier;
      return null;
    }
    if (row.type === 'event_msg' && p.type === 'thread_settings_applied') {
      const tier = serviceTier(p.thread_settings);
      // Explicit clearing must not keep the previous Fast tier. A missing field
      // leaves the setting unchanged; null/empty is unknown, not verified Standard.
      if (tier !== undefined) s.tier = tier;
      return null;
    }
    if (row.type === 'event_msg' && p.type === 'task_started') {
      s.turn = p.turn_id || ''; s.active = null;
      this.boundary(time, 'turn_start'); return null;
    }
    if (row.type === 'event_msg' && p.type === 'item_completed') {
      const item = p.item || {};
      if (item.type === 'UserMessage') this.boundary(ms(p.completed_at_ms) ?? time, 'user_message');
      if (OUTPUT_ITEMS.has(item.type)) {
        const start = ms(p.started_at_ms), end = ms(p.completed_at_ms) ?? time;
        // Empty reasoning placeholders and zero-length item lifetimes describe
        // delivery/recording, not generation of the response's output tokens.
        const hiddenReasoning = item.type === 'Reasoning' && Array.isArray(item.summary_text)
          && !item.summary_text.length && Array.isArray(item.raw_content) && !item.raw_content.length;
        const reason = hiddenReasoning ? 'hidden_reasoning_timing'
          : start == null || end == null || end <= start ? 'unmeasured_item_timing' : null;
        this.output(end, item.id, start, end, reason);
      }
      return null;
    }
    if (row.type === 'response_item') {
      if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        this.boundary(time, 'tool_completed');
      } else if (p.type === 'message' && p.role === 'user') {
        this.boundary(time, 'user_message');
      } else if (OUTPUT_TYPES.has(p.type) || (p.type === 'message' && p.role === 'assistant')) {
        this.output(time, p.id);
      }
      return null;
    }
    if (row.type === 'event_msg' && p.type === 'token_count') {
      s.legacy++;
      // UI token_count events are often delayed or replayed. Never add them to
      // response-ledger records. ccusage owns legacy/historical accounting.
      const limits = p.rate_limits;
      if (limits) return quotaEvent(limits, time);
      return null;
    }
    if (row.type !== 'token_usage_record' || !p.response_id || !p.usage || !s.thread) return null;
    const u = p.usage, a = s.active;
    const input = number(u.input_tokens), output = number(u.output_tokens);
    const cached = Math.min(input, number(u.cached_input_tokens));
    const written = u.cache_write_input_tokens == null ? null : Math.min(input - cached, number(u.cache_write_input_tokens));
    // Request end is the last generated item, not the later accounting event or
    // completion of a tool. A response without model items has unknown timing.
    const end = a?.end ?? time;
    const duration = a?.start != null && end > a.start ? end - a.start : null;
    const stream = a?.firstHasTiming && a.firstStart != null && end > a.firstStart
      && (a.start == null || a.firstStart >= a.start)
      ? end - a.firstStart : null;
    const record = { kind: 'response', id: p.response_id, thread: s.thread, turn: p.turn_id || s.turn,
      project: s.project, model: s.model || 'unknown', tier: serviceTier(p) ?? a?.tier ?? (s.tier || 'unknown'), at: end,
      requestedAt: a?.start ?? time,
      input, cached, written, output, reasoning: Math.min(output, number(u.reasoning_output_tokens)),
      total: input + output, duration, stream,
      timingVersion: TIMING_VERSION,
      streamReason: stream != null ? null : a?.firstTimingReason || 'invalid_item_timing',
      firstDelay: stream != null && a?.start != null ? a.firstStart - a.start : null,
      timingBasis: duration != null ? a.basis : 'unavailable' };
    if (a) s.finalizedItems = [...s.finalizedItems, ...a.ids].slice(-96);
    s.active = null;
    if (end != null && (s.pending == null || s.pending < end)) this.boundary(end, 'previous_response');
    return record;
  }
}

module.exports = { UsageParser, initialState, TIMING_VERSION };
