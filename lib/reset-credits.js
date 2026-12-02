'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const error = code => Object.assign(new Error(code), { code });
const validCount = value => Number.isSafeInteger(value) && value >= 0;

function parseResetCount(result) {
  const credits = result?.rateLimitResetCredits;
  if (credits == null) return null;
  if (typeof credits !== 'object' || Array.isArray(credits)) throw error('invalid_response');
  if (credits.availableCount == null) return null;
  if (!validCount(credits.availableCount)) throw error('invalid_response');
  // availableCount is authoritative; the detail array may be absent or capped.
  return credits.availableCount;
}

function resolveCodex(env = process.env) {
  const isFile = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };
  if (env.CODEX_DESK_CODEX_BIN) {
    const file = env.CODEX_DESK_CODEX_BIN;
    if (!path.isAbsolute(file) || !isFile(file)) throw error('client_missing');
    return file;
  }
  const windows = process.platform === 'win32', name = windows ? 'codex.exe' : 'codex';
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean).map(p => p.replace(/^"|"$/g, ''));
  const platforms = { win32: ['win32', 'pc-windows-msvc'], linux: ['linux', 'unknown-linux-musl'], darwin: ['darwin', 'apple-darwin'] };
  const target = platforms[process.platform], cpu = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
  if (!target || !cpu) throw error('client_missing');
  const packageName = `@openai/codex-${target[0]}-${process.arch}`, triple = `${cpu}-${target[1]}`;
  if (env.APPDATA) dirs.push(path.join(env.APPDATA, 'npm'));
  // Respect PATH order for npm shims as well as native binaries. Searching all
  // .exe files first can select an obsolete desktop binary after a newer shim.
  for (const dir of new Set(dirs)) {
    if (isFile(path.join(dir, name))) return path.join(dir, name);
    const root = path.join(dir, 'node_modules', '@openai', 'codex');
    let vendor;
    try { vendor = path.join(path.dirname(require.resolve(`${packageName}/package.json`, { paths: [root] })), 'vendor'); }
    catch { vendor = path.join(root, 'vendor'); }
    const file = path.join(vendor, triple, 'bin', name);
    if (isFile(file)) return file;
  }
  throw error('client_missing');
}

function readResetCredits({ home, signal, timeoutMs = 15000, resolve = resolveCodex, spawnChild = spawn } = {}) {
  return new Promise((accept, reject) => {
    if (signal?.aborted) return reject(error('cancelled'));
    let child, settled = false, phase = 'initialize', buffer = '', bytes = 0, timer;
    const abort = () => finish(error('cancelled'));
    function finish(problem, value) {
      if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (child) { child.stdin.end(); child.kill(); }
      if (problem) reject(problem); else accept(value);
    }
    function send(message) { if (!settled) child.stdin.write(JSON.stringify(message) + '\n'); }
    try {
      // Discovery and the short-lived process happen only after manual refresh.
      child = spawnChild(resolve(), ['app-server', '--listen', 'stdio://'], {
        windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...(home ? { CODEX_HOME: home } : {}) },
      });
    } catch { return finish(error('client_missing')); }
    timer = setTimeout(() => finish(error('timeout')), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    child.on('error', () => finish(error('client_unavailable')));
    child.on('close', () => finish(error('client_unavailable')));
    child.stdin.on('error', () => finish(error('client_unavailable')));
    child.stderr.on('data', () => {}); // Drain diagnostics without storing credentials or account details.
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (settled) return;
      bytes += Buffer.byteLength(chunk); buffer += chunk;
      if (bytes > 4 * 1024 * 1024 || buffer.length > 1024 * 1024) return finish(error('invalid_response'));
      let end;
      while (!settled && (end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        let message; try { message = JSON.parse(line); } catch { return finish(error('invalid_response')); }
        if (message?.method) continue;
        const expected = phase === 'initialize' ? 'desk-init' : 'desk-limits';
        if (message?.id !== expected) continue;
        if (message.error) return finish(error(/not.*(?:log|auth)|sign.?in|unauthenticated/i.test(message.error.message || '') ? 'not_signed_in' : 'query_failed'));
        if (!Object.hasOwn(message, 'result')) return finish(error('invalid_response'));
        if (phase === 'initialize') {
          phase = 'read';
          send({ method: 'initialized', params: {} });
          // This is the only account operation this client can send. No generic
          // RPC forwarding, thread creation, reset consumption or credit IDs.
          send({ method: 'account/rateLimits/read', id: 'desk-limits' });
        } else {
          try { finish(null, parseResetCount(message.result)); } catch (e) { finish(e); }
        }
      }
    });
    send({ method: 'initialize', id: 'desk-init', params: {
      clientInfo: { name: 'codex_usage_desk', title: 'Codex Usage Desk', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    } });
  });
}

class ResetCredits {
  constructor(stateDir, options = {}) {
    this.file = path.join(stateDir, 'reset-credits.json'); this.home = options.home;
    this.read = options.read || readResetCredits; this.now = options.now || Date.now;
    this.snapshot = null; this.running = false; this.loaded = false; this.lastAttemptAt = null; this.error = null; this.closed = false;
    this.ready = this.load();
  }
  async load() {
    try {
      if ((await fsp.stat(this.file)).size > 4096) throw error('cache_unavailable');
      const data = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      if (data.version !== 1 || data.count !== null && !validCount(data.count)
        || !Number.isFinite(data.updatedAt) || data.updatedAt <= 0 || data.updatedAt > this.now() + 60000) throw error('cache_unavailable');
      this.snapshot = { count: data.count, updatedAt: data.updatedAt }; this.lastAttemptAt = data.updatedAt;
    } catch (e) { if (e.code !== 'ENOENT') this.error = 'cache_unavailable'; }
    finally { this.loaded = true; }
  }
  status() { return { count: this.snapshot?.count ?? null, updatedAt: this.snapshot?.updatedAt ?? null,
    running: this.running, loaded: this.loaded, error: this.error, observedAt: this.now(),
    manualAvailableAt: this.lastAttemptAt ? this.lastAttemptAt + 30000 : 0 }; }
  refresh() {
    if (this.closed || this.running || this.lastAttemptAt && this.now() < this.lastAttemptAt + 30000) return null;
    this.running = true; this.error = null; this.controller = new AbortController();
    const signal = this.controller.signal;
    return (async () => {
      await this.ready; this.lastAttemptAt = this.now();
      try {
        const count = await this.read({ home: this.home, signal });
        if (this.closed) return;
        if (count !== null && !validCount(count)) throw error('invalid_response');
        this.snapshot = { count, updatedAt: this.now() };
        try {
          await fsp.writeFile(this.file + '.tmp', JSON.stringify({ version: 1, ...this.snapshot }), 'utf8');
          await fsp.rename(this.file + '.tmp', this.file);
        } catch { this.error = 'cache_write_failed'; await fsp.unlink(this.file + '.tmp').catch(() => {}); }
      } catch (e) {
        if (!this.closed) this.error = ['client_missing','client_unavailable','timeout','not_signed_in','invalid_response'].includes(e.code) ? e.code : 'query_failed';
      } finally { this.running = false; this.controller = null; }
    })();
  }
  close() { this.closed = true; this.controller?.abort(); }
}
module.exports = { ResetCredits, readResetCredits, parseResetCount, resolveCodex };
