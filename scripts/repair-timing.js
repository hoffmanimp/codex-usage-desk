'use strict';
// Explicit maintenance only; never runs at dashboard startup. Usage/charges are
// immutable here. Replaying source logs can change only optional timing fields.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { createZstdDecompress, constants } = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { UsageParser, TIMING_VERSION } = require('../lib/parser');
const { ZstdFrames } = require('../lib/zstd-frames');
const TIMING_FIELDS = ['stream', 'firstDelay', 'streamReason', 'timingVersion'];
const SAME_FIELDS = ['thread', 'at', 'input', 'cached', 'written', 'output', 'reasoning', 'total'];

async function repairTiming({ stateDir, apply = false, onProgress = () => {} }) {
  const db = new DatabaseSync(path.join(stateDir, 'timing.sqlite'), { readOnly: !apply });
  db.exec('PRAGMA busy_timeout=1000');
  const report = { apply, files: 0, reviewed: 0, corrected: 0, mismatched: 0, mismatchFields: {}, failedFiles: 0, failures: {}, remaining: 0, backup: null };
  try {
    const candidates = new Map(db.prepare("SELECT id,data FROM responses WHERE json_extract(data,'$.stream')>0 AND COALESCE(json_extract(data,'$.timingVersion'),0)<?").all(TIMING_VERSION).map(r => [r.id, r]));
    const counts = new Map();
    for (const row of candidates.values()) { row.record = JSON.parse(row.data); counts.set(row.record.thread, (counts.get(row.record.thread) || 0) + 1); }
    const files = db.prepare("SELECT path,json_extract(state,'$.parser.thread') AS thread FROM files ORDER BY path LIKE '%.zst',path").all();
    const update = apply ? db.prepare('UPDATE responses SET data=? WHERE id=? AND data=?') : null;
    for (const file of files) {
      if (!counts.get(file.thread) || !fs.existsSync(file.path)) continue;
      const input = fs.createReadStream(file.path), streams = [input];
      let source = input, lines;
      const patches = new Map();
      try {
        if (file.path.endsWith('.zst')) {
          const frames = new ZstdFrames(), decoder = createZstdDecompress({ params: { [constants.ZSTD_d_windowLogMax]: 24 } });
          input.on('error', error => frames.destroy(error)); frames.on('error', error => decoder.destroy(error));
          source = input.pipe(frames).pipe(decoder); streams.push(frames, decoder);
        }
        lines = readline.createInterface({ input: source, crlfDelay: Infinity });
        const parser = new UsageParser(); let n = 0;
        for await (const line of lines) {
          if (++n % 400 === 0) await new Promise(resolve => setTimeout(resolve, 1));
          if (!/"type"\s*:\s*"(?:session_meta|turn_context|event_msg|response_item|token_usage_record)"/.test(line.slice(0, 300))) continue;
          let row; try { row = JSON.parse(line); } catch { continue; }
          const r = parser.feed(row), previous = r?.kind === 'response' && candidates.get(r.id);
          if (!previous) continue;
          const differences = SAME_FIELDS.filter(key => (previous.record[key] ?? null) !== (r[key] ?? null));
          if (differences.length) { report.mismatched++; for (const key of differences) report.mismatchFields[key] = (report.mismatchFields[key] || 0) + 1; continue; }
          const next = { ...previous.record };
          for (const key of TIMING_FIELDS) next[key] = r[key];
          // Keep the original request boundary and duration. The replay is only
          // evidence for generation timing, not a replacement usage record.
          if (next.stream != null && next.duration > 0 && next.stream > next.duration) {
            next.stream = null; next.streamReason = 'invalid_item_timing';
          }
          next.firstDelay = next.stream != null && next.duration > 0 ? next.duration - next.stream : null;
          patches.set(r.id, { previous, next });
        }
        if (apply && patches.size) {
          if (!report.backup) report.backup = path.join(stateDir, `timing-before-${Date.now()}.jsonl`);
          fs.appendFileSync(report.backup, [...patches].map(([id, { previous }]) => JSON.stringify({ id,
            timing: Object.fromEntries(TIMING_FIELDS.filter(k => Object.hasOwn(previous.record, k)).map(k => [k, previous.record[k]])) })).join('\n') + '\n');
          db.exec('BEGIN');
          try {
            for (const [id, { previous, next }] of patches) {
              if (update.run(JSON.stringify(next), id, previous.data).changes !== 1) throw new Error('Response changed during timing repair');
            }
            db.exec('COMMIT');
          } catch (error) { db.exec('ROLLBACK'); throw error; }
        }
        for (const [id, { previous, next }] of patches) {
          report.reviewed++; if (previous.record.stream !== next.stream) report.corrected++;
          candidates.delete(id); counts.set(previous.record.thread, counts.get(previous.record.thread) - 1);
        }
      } catch (error) { report.failedFiles++; const code = error.code || error.name; report.failures[code] = (report.failures[code] || 0) + 1; }
      finally { lines?.close(); for (const stream of streams) stream.destroy(); }
      report.files++; if (report.files % 40 === 0) onProgress({ ...report, remaining: candidates.size });
    }
    report.remaining = candidates.size;
    return report;
  } finally { db.close(); }
}

if (require.main === module) repairTiming({ stateDir: path.join(__dirname, '..', '.state'), apply: process.argv.includes('--apply'),
  onProgress: value => console.log(JSON.stringify(value)) }).then(value => console.log(JSON.stringify(value))).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { repairTiming };
