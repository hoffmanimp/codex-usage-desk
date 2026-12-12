'use strict';

// A few buffered deliveries can be orders of magnitude faster than the rest.
// Learn separate upper fences for each model, service tier and clock. A fast
// model or a sustained speed increase therefore also raises its own fence.
const groupKey = r => JSON.stringify([r.model, r.tier]);
const measured = ms => Number.isFinite(ms) && ms > 0;
const SAMPLE_LIMIT = 512;
const BURST_TOKENS_PER_MS = 1;

function upperFence(rates) {
  if (rates.length < 8) return Infinity;
  const sorted = rates.toSorted((a, b) => a - b);
  const q3 = sorted[Math.floor((sorted.length - 1) * .75)];
  return 4 * q3;
}

function timingLimits(records, groups = new Map()) {
  for (const r of records) {
    if (!Number.isFinite(r?.output) || r.output <= 0) continue;
    const key = groupKey(r);
    if (!groups.has(key)) groups.set(key, { stream: [], duration: [] });
    const group = groups.get(key);
    if (measured(r.stream)) group.stream.push(r.output / r.stream);
    if (measured(r.duration)) group.duration.push(r.output / r.duration);
  }
  const limits = new Map();
  for (const [key, group] of groups) {
    // Retain the most recently indexed samples in insertion order, never in
    // speed order. Each live view gets a separate immutable set of bounds.
    if (group.stream.length > SAMPLE_LIMIT) group.stream = group.stream.slice(-SAMPLE_LIMIT);
    if (group.duration.length > SAMPLE_LIMIT) group.duration = group.duration.slice(-SAMPLE_LIMIT);
    limits.set(key, { stream: upperFence(group.stream), duration: upperFence(group.duration) });
  }
  return limits;
}

// Return a display/aggregation view. Keep the original timings in the ledger.
function screenTiming(record, limits) {
  const { output, stream, duration } = record;
  const fence = limits.get(groupKey(record)) ?? { stream: Infinity, duration: Infinity };
  const hasDuration = measured(duration);
  const hasStream = measured(stream);
  // With sparse history, require corroborating clock evidence, not just high
  // TPS: a near-instant round trip, or a burst in the last 5% of a long wait.
  const instant = hasDuration && duration < 50 && output / duration > BURST_TOKENS_PER_MS && fence.duration === Infinity;
  const badDuration = duration != null && (!hasDuration || instant || output / duration > fence.duration);
  const burst = hasStream && hasDuration && stream < 500 && (duration > 20 * stream || badDuration)
    && output / stream > BURST_TOKENS_PER_MS && fence.stream === Infinity;
  const badStream = stream != null && (!hasStream || burst ||
    (hasDuration && stream > duration) || output / stream > fence.stream);
  if (!badDuration && !badStream) return record;
  const result = { ...record, firstDelay: null };
  if (badStream) {
    result.stream = null;
    result.streamReason = 'timing_outlier';
  }
  if (badDuration) {
    result.duration = null;
    result.timingBasis = 'timing_outlier';
  }
  return result;
}

module.exports = { timingLimits, screenTiming };
