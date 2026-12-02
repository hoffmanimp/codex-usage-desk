'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { dayKey, dayStart } = require('./metrics');
const { HISTORY_SOURCE_VERSION } = require('./history-source');

function shouldRefreshHistory({ now, lastVisible, lastChanged, status, collector }) {
  if (!lastVisible || now - lastVisible > 45000 || collector.paused || !collector.sourceReady || status.running) return false;
  if (now < status.nextAutoAfter) return false;
  // Continuous model output must not postpone summaries indefinitely. The
  // collector's published-ready boundary replaces the old 30-second quiet wait.
  return !status.capturedAt || dayKey(status.capturedAt) !== dayKey(now)
    || lastChanged > (status.sourceCapturedAt || status.capturedAt);
}

class History {
  constructor(home, stateDir) {
    this.home = home; this.file = path.join(stateDir, 'history.json');
    this.sourceReady = false; this.refreshRequested = false;
    this.snapshot = null; this.child = null; this.error = null; this.startedAt = null; this.completedAt = null;
    try { this.snapshot = JSON.parse(fs.readFileSync(this.file, 'utf8')); this.completedAt = this.snapshot.capturedAt; } catch {}
  }
  status() { return { running: !!this.child, preparing: !this.sourceReady, error: this.error, startedAt: this.startedAt,
    capturedAt: this.snapshot?.capturedAt || null, durationMs: this.snapshot?.durationMs || null,
    sourceCapturedAt: this.snapshot?.sourceCapturedAt || this.snapshot?.capturedAt || null,
    version: '20.0.30', nextAutoAfter: (this.completedAt || 0) + 15 * 60000 }; }
  refresh() {
    if (this.child) return false;
    if (!this.sourceReady) { this.refreshRequested = true; return false; }
    this.refreshRequested = false;
    let binary;
    try { binary = require.resolve(`@ccusage/ccusage-${process.platform}-${process.arch}/bin/ccusage${process.platform === 'win32' ? '.exe' : ''}`); }
    catch { this.error = '找不到 ccusage，请在项目目录运行 npm install。'; this.completedAt = Date.now(); return false; }
    this.error = null; this.startedAt = Date.now();
    const args = ['codex', 'daily', '--since', dayKey(dayStart(Date.now()) - 29 * 86400000),
      '--until', dayKey(Date.now()), '--timezone', 'Asia/Shanghai', '--json', '--offline'];
    const child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CODEX_HOME: this.home, NO_COLOR: '1', RAYON_NUM_THREADS: '1' } });
    this.child = child; this.cancelled = false;
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch {}
    let out = '', bytes = 0, timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; child.kill(); }, 90000);
    child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > 4 * 1024 * 1024) child.kill(); else out += chunk; });
    child.stderr.resume();
    child.on('error', () => { this.error = 'ccusage 启动失败，请检查本地依赖。'; });
    child.on('close', code => {
      clearTimeout(timeout); this.child = null; this.completedAt = Date.now();
      if (code !== 0) { if (!this.cancelled) this.error ||= timedOut ? '历史汇总超过 90 秒，已停止；旧快照继续可用。' : '历史汇总未完成；旧快照继续可用。'; return; }
      try {
        const data = JSON.parse(out);
        if (!Array.isArray(data.daily)) throw new Error('Invalid ccusage JSON');
        this.snapshot = { daily: data.daily, capturedAt: Date.now(), sourceCapturedAt: this.startedAt, durationMs: Date.now() - this.startedAt,
          version: '20.0.30', timezone: 'Asia/Shanghai', offline: true, sourceVersion: HISTORY_SOURCE_VERSION };
        fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.snapshot));
        fs.renameSync(`${this.file}.tmp`, this.file);
      } catch { this.error = '历史数据格式异常；请保留旧快照并检查 ccusage 版本。'; }
    });
    return true;
  }
  setSourceReady() {
    if (this.sourceReady) return;
    this.sourceReady = true;
    if (this.refreshRequested || this.snapshot?.sourceVersion !== HISTORY_SOURCE_VERSION) this.refresh();
  }
  stop() { this.cancelled = true; if (this.child) this.child.kill(); }
}
module.exports = { History, shouldRefreshHistory };
