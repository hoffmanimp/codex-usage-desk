'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const quote = value => "'" + value.replace(/'/g, "''") + "'";

function simulateStop(instanceMatches) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stop-test-'));
  try {
    fs.mkdirSync(path.join(dir, '.state'));
    fs.copyFileSync(path.resolve(__dirname, '../stop.ps1'), path.join(dir, 'stop.ps1'));
    fs.writeFileSync(path.join(dir, '.state/server.json'), JSON.stringify({
      pid: 12345, port: 48765, executable: 'C:\\test\\node.exe',
      script: path.join(dir, 'server.js'), instanceId: 'expected-instance'
    }));
    // All process/network operations are mocked in a fresh PowerShell process.
    // No dashboard is launched and no real process can be stopped by this test.
    const script = `
function global:Get-CimInstance {
  param($ClassName, $Filter, $ErrorAction)
  if ($Filter -like 'ParentProcessId*') { return }
  [pscustomobject]@{ ExecutablePath='C:\\test\\node.exe'; CommandLine='node --no-warnings server.js' }
}
function global:Invoke-RestMethod {
  param($Uri, $TimeoutSec)
  [pscustomobject]@{ pid=12345; instanceId='${instanceMatches ? 'expected-instance' : 'different-instance'}' }
}
function global:Stop-Process { param($Id, $ErrorAction); Write-Output "MOCK_STOP:$Id" }
function global:Get-Process { param($Id, $ErrorAction); return }
& ${quote(path.join(dir, 'stop.ps1'))}
`;
    fs.writeFileSync(path.join(dir, 'simulate.ps1'), script);
    return spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'simulate.ps1')], { encoding: 'utf8', windowsHide: true });
  } finally {
    const resolved = fs.realpathSync(dir), temp = fs.realpathSync(os.tmpdir());
    assert.equal(path.dirname(resolved).toLowerCase(), temp.toLowerCase());
    assert.ok(path.basename(resolved).startsWith('codex-stop-test-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}

test('relative launch is accepted only with the matching running instance', { skip: process.platform !== 'win32' }, () => {
  const result = simulateStop(true);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /MOCK_STOP:12345/);
  assert.match(result.stdout, /Codex Usage Desk stopped/);
});

test('reused process id with a different instance is refused', { skip: process.platform !== 'win32' }, () => {
  const result = simulateStop(false);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /MOCK_STOP/);
  assert.match(result.stderr, /Could not verify/);
});
