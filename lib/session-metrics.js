'use strict';

const PARTS = ['fresh', 'cached', 'written', 'output'];
const valid = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const priced = charge => valid(charge?.amount);

function createMetrics() {
  return { count: 0, input: 0, cached: 0, written: 0, writeKnown: 0, output: 0, reasoning: 0,
    priced: 0, assumed: 0, amount: 0, firstAt: null, lastAt: null,
    streamCount: 0, timedCount: 0, streamOutput: 0, timedOutput: 0, streamMs: 0, durationMs: 0 };
}
function addMetrics(target, record, charge) {
  target.count++; target.input += record.input; target.cached += record.cached;
  target.output += record.output; target.reasoning += record.reasoning || 0;
  if (valid(record.written)) { target.written += record.written; target.writeKnown++; }
  if (priced(charge)) { target.priced++; target.amount += charge.amount; if (charge.assumedTier) target.assumed++; }
  if (target.firstAt == null || record.at < target.firstAt) target.firstAt = record.at;
  if (target.lastAt == null || record.at > target.lastAt) target.lastAt = record.at;
  if (record.output > 0 && valid(record.stream) && record.stream > 0) { target.streamCount++; target.streamOutput += record.output; target.streamMs += record.stream; }
  if (record.output > 0 && valid(record.duration) && record.duration > 0) { target.timedCount++; target.timedOutput += record.output; target.durationMs += record.duration; }
}
function finishMetrics(target) {
  const { streamOutput, timedOutput, streamMs, durationMs, ...values } = target;
  return { ...values, tokens: target.input + target.output, amount: target.priced ? target.amount : null,
    unpriced: target.count - target.priced, cacheRate: target.input > 0 ? target.cached / target.input : null,
    generationTps: streamMs > 0 ? streamOutput * 1000 / streamMs : null,
    effectiveTps: durationMs > 0 ? timedOutput * 1000 / durationMs : null };
}

function mergeMetrics(target, source) {
  for (const key of Object.keys(target)) {
    if (key === 'firstAt') { if (source.firstAt != null) target.firstAt = target.firstAt == null ? source.firstAt : Math.min(target.firstAt, source.firstAt); }
    else if (key === 'lastAt') { if (source.lastAt != null) target.lastAt = target.lastAt == null ? source.lastAt : Math.max(target.lastAt, source.lastAt); }
    else target[key] += source[key];
  }
}

// Explain a frozen charge using that charge's version, usage and resolved tier.
// This never re-quotes with today's price or writes back to the billing ledger.
function explainCharge(charge, versions) {
  const unknown = reason => ({ available: false, reason, amount: priced(charge) ? charge.amount : null });
  if (!priced(charge)) return unknown(charge?.reason || 'pricing_pending');
  const version = versions.get(charge.versionId);
  if (!version) return unknown('breakdown_version_missing');
  const rates = version.models?.[charge.model]?.[charge.tier];
  if (!rates || typeof charge.long !== 'boolean') return unknown('breakdown_basis_missing');
  const context = charge.long ? 'long' : 'short', rate = rates[context];
  const u = charge.usage;
  if (!u || ![u.input, u.cached, u.output].every(valid) || !Array.isArray(rate)) return unknown('breakdown_basis_missing');
  const writes = rates.cacheWrites?.[context];
  if (u.written == null && (rate[2] != null || writes)) return unknown('cache_write_count_missing');
  const written = u.written ?? 0;
  let writeRate = rate[2];
  if (written > 0 && writes) {
    const ttl = u.cacheWriteTtl || charge.cacheWriteTtl;
    if (!Object.hasOwn(writes, ttl)) return unknown('cache_write_ttl_missing');
    writeRate = writes[ttl];
  }
  const tokens = [u.input - u.cached - written, u.cached, written, u.output];
  const ratesUsed = [rate[0], rate[1], writeRate, rate[3]];
  if (!tokens.every(valid) || ratesUsed.some((r, i) => r != null && !valid(r) || tokens[i] > 0 && !valid(r))) return unknown('breakdown_basis_missing');
  const parts = PARTS.map((key, i) => ({ key, tokens: i === 2 && u.written == null ? null : tokens[i], rate: ratesUsed[i] ?? null, amount: tokens[i] * (ratesUsed[i] ?? 0) / 1e6 }));
  const sum = parts.reduce((s, p) => s + p.amount, 0);
  if (!Number.isFinite(sum) || Math.abs(sum - charge.amount) > Math.max(1e-10, Math.abs(charge.amount) * 1e-10)) return unknown('breakdown_amount_mismatch');
  return { available: true, amount: charge.amount, versionId: charge.versionId, observedAt: version.observedAt,
    tier: charge.tier, long: charge.long, assumedTier: !!charge.assumedTier, parts };
}

function createFees() {
  return { amount: 0, priced: 0, unpriced: 0, decomposed: 0, unexplained: 0, assumed: 0,
    parts: Object.fromEntries(PARTS.map(key => [key, { key, amount: 0, tokens: 0, unknownTokens: false }])), reasons: new Map(), missingBreakdowns: new Map(), versions: new Map() };
}
function countReason(map, reason) { map.set(reason, (map.get(reason) || 0) + 1); }
function addFees(fees, charge, versions) {
  if (!priced(charge)) { fees.unpriced++; countReason(fees.reasons, charge?.reason || 'pricing_pending'); return; }
  fees.priced++; fees.amount += charge.amount; if (charge.assumedTier) fees.assumed++;
  if (charge.versionId) fees.versions.set(charge.versionId, (fees.versions.get(charge.versionId) || 0) + 1);
  const explanation = explainCharge(charge, versions);
  if (!explanation.available) { fees.unexplained += charge.amount; countReason(fees.missingBreakdowns, explanation.reason); return; }
  fees.decomposed++;
  for (const part of explanation.parts) { fees.parts[part.key].amount += part.amount; fees.parts[part.key].tokens += part.tokens || 0; fees.parts[part.key].unknownTokens ||= part.tokens == null; }
}
function finishFees(fees) {
  const reasons = map => [...map].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count);
  return { amount: fees.priced ? fees.amount : null, priced: fees.priced, unpriced: fees.unpriced, assumed: fees.assumed,
    decomposed: fees.decomposed, unexplained: fees.unexplained,
    parts: Object.values(fees.parts).map(p => ({ key: p.key, amount: fees.decomposed ? p.amount : null, tokens: fees.decomposed && !p.unknownTokens ? p.tokens : null })),
    reasons: reasons(fees.reasons), missingBreakdowns: reasons(fees.missingBreakdowns),
    versions: [...fees.versions].map(([id, count]) => ({ id, count })) };
}

module.exports = { valid, priced, createMetrics, addMetrics, mergeMetrics, finishMetrics, explainCharge, createFees, addFees, finishFees };
