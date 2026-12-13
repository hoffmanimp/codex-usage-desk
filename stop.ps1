$ErrorActionPreference = 'Stop'
$deskState = if ($env:CODEX_DESK_STATE) { [IO.Path]::GetFullPath($env:CODEX_DESK_STATE) } else { Join-Path $PSScriptRoot '.state' }
$deskPidFile = Join-Path $deskState 'server.json'
if (-not (Test-Path -LiteralPath $deskPidFile)) { Write-Output 'Already stopped.'; exit 0 }
. (Join-Path $PSScriptRoot 'scripts\windows-launch.ps1')
$deskRecord = Get-Content -LiteralPath $deskPidFile -Raw -Encoding UTF8 | ConvertFrom-Json
if ($deskRecord.pid -notmatch '^[1-9]\d{0,9}$' -or $deskRecord.port -notmatch '^[1-9]\d{0,4}$' -or [int]$deskRecord.port -gt 65535) {
    throw 'Could not verify the dashboard process. No process was stopped.'
}
$deskProcess = Get-Process -Id ([int]$deskRecord.pid) -ErrorAction SilentlyContinue
if (-not $deskProcess) { Write-Output 'Codex Usage Desk is already stopped.'; exit 0 }
$deskHealth = $null
try {
    $deskHealth = Invoke-RestMethod -Uri "http://127.0.0.1:$($deskRecord.port)/api/health" -TimeoutSec 2
} catch {}
if (-not (Test-DeskInstance $deskRecord $deskHealth (Get-DeskProgram $PSScriptRoot))) {
    throw 'Could not verify the dashboard process. No process was stopped.'
}
# A unique signal lets the collector complete its current transaction.
$deskSignal = Join-Path $deskState ("stop-" + $deskRecord.instanceId)
New-Item -ItemType File -Path $deskSignal -ErrorAction Stop | Out-Null
if (-not $deskProcess.WaitForExit(20000)) { throw 'Shutdown is still pending. Please wait for the collector to finish.' }
Write-Output 'Codex Usage Desk stopped.'
