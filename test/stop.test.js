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
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.copyFileSync(path.resolve(__dirname, '../scripts/windows-launch.ps1'), path.join(dir, 'scripts/windows-launch.ps1'));
    const executable = path.join(dir, 'codex-usage-desk.exe');
    fs.writeFileSync(executable, '');
    const instanceId = 'f4903bc4-518b-477b-b073-50917f763807';
    fs.writeFileSync(path.join(dir, '.state/server.json'), JSON.stringify({pid:12345, port:48765, executable, instanceId}));
    const script = `
function global:Get-Process {
  param($Id,$ErrorAction)
  $process = [pscustomobject]@{ Path=${quote(executable)} }
  $process | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { return $true }
  return $process
}
function global:Invoke-RestMethod {
  param($Uri, $TimeoutSec)
  [pscustomobject]@{ app='codex-usage-desk'; pid=12345; instanceId='${instanceMatches ? instanceId : 'different-instance'}' }
}
& ${quote(path.join(dir, 'stop.ps1'))}
`;
    fs.writeFileSync(path.join(dir, 'simulate.ps1'), '\ufeff' + script);
    const result = spawnSync('powershell.exe', ['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(dir,'simulate.ps1')], {encoding:'utf8',windowsHide:true,env:{...process.env,CODEX_DESK_STATE:''}});
    assert.equal(fs.existsSync(path.join(dir,'.state','stop-' + instanceId)), instanceMatches);
    return result;
  } finally {
    const resolved = fs.realpathSync(dir), temp = fs.realpathSync(os.tmpdir());
    assert.equal(path.dirname(resolved).toLowerCase(), temp.toLowerCase());
    assert.ok(path.basename(resolved).startsWith('codex-stop-test-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}

test('shutdown signals only the matching native instance', { skip: process.platform !== 'win32' }, () => {
  const result = simulateStop(true);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Codex Usage Desk stopped/);
});

test('reused process id with a different instance is refused', { skip: process.platform !== 'win32' }, () => {
  const result = simulateStop(false);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Could not verify/);
});
