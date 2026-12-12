'use strict';
const { timingLimits, screenTiming } = require('./timing');
const ZONE = 'Asia/Shanghai';
const dateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
function dayKey(time) { return dateFormatter.format(time); }
function dayStart(time) { return Date.parse(`${dayKey(time)}T00:00:00+08:00`); }
function ratio(n, d) { return d > 0 ? n / d : null; }
function percentile(values, p) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) * p)];
}
function summarizeSpeed(rows, now, seconds, limits) {
  const windowRows = rows.filter(r => r.at > now - seconds * 1000 && r.at <= now);
  const bounds = limits ?? timingLimits(windowRows);
  const samples = windowRows.map(r => screenTiming(r, bounds));
  const outlierCount = samples.filter(r => r.streamReason === 'timing_outlier' || r.timingBasis === 'timing_outlier').length;
  const timed = samples.filter(r => r.duration > 0 && r.output > 0);
  const streaming = samples.filter(r => r.stream > 0 && r.output > 0);
  const weighted = (list, field) => ratio(list.reduce((n, r) => n + r.output, 0), list.reduce((n, r) => n + r[field] / 1000, 0));
  return { seconds, count: samples.length, timedCount: timed.length, streamCount: streaming.length, outlierCount,
    effective: weighted(timed, 'duration'), generation: weighted(streaming, 'stream'),
    median: percentile(streaming.map(r => r.output * 1000 / r.stream), .5),
    throughput: samples.reduce((n, r) => n + r.output, 0) / seconds,
    tokens: samples.reduce((n, r) => n + r.output, 0),
    points: samples.map(r => ({ at: r.at, effective: r.duration > 0 ? r.output * 1000 / r.duration : null,
      generation: r.stream > 0 ? r.output * 1000 / r.stream : null, output: r.output })) };
}
function summarizeHistory(snapshot, period, now) {
  const days = [1,7,30].includes(period) ? period : 1;
  const from = dayKey(dayStart(now) - (days - 1) * 86400000), through = dayKey(now);
  const daily = (snapshot?.daily || []).filter(d => d.date >= from && d.date <= through);
  const total = { input: 0, cached: 0, written: 0, output: 0, reasoning: 0, tokens: 0, cost: 0 };
  const models = new Map();
  for (const d of daily) {
    total.input += d.inputTokens || 0; total.cached += d.cacheReadTokens || 0; total.written += d.cacheCreationTokens || 0;
    total.output += d.outputTokens || 0; total.reasoning += d.reasoningOutputTokens || 0;
    total.tokens += d.totalTokens || 0; total.cost += d.costUSD || 0;
    for (const [name, u] of Object.entries(d.models || {})) {
      const m = models.get(name) || { name, input: 0, cached: 0, output: 0, tokens: 0, fallback: false };
      m.input += u.inputTokens || 0; m.cached += u.cacheReadTokens || 0; m.output += u.outputTokens || 0;
      m.tokens += u.totalTokens || 0; m.fallback ||= !!u.isFallback; models.set(name, m);
    }
  }
  // ccusage inputTokens is uncached input. Cache read/write are disjoint here.
  total.cacheRate = ratio(total.cached, total.input + total.cached + total.written);
  const coveredThrough=snapshot?.capturedAt?dayKey(snapshot.capturedAt):through;
  return { days, from, through, available: !!snapshot&&coveredThrough>=from, incomplete:!!snapshot&&coveredThrough<through, total, daily,
    models: [...models.values()].sort((a,b) => b.tokens - a.tokens) };
}
module.exports = { dayKey, dayStart, summarizeSpeed, summarizeHistory };
