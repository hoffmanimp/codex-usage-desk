param([switch]$Desktop, [switch]$OpenBrowser)
$ErrorActionPreference = 'Stop'
$deskRoot = $PSScriptRoot
$deskState = if ($env:CODEX_DESK_STATE) { [IO.Path]::GetFullPath($env:CODEX_DESK_STATE) } else { Join-Path $deskRoot '.state' }
$deskPort = if ($env:CODEX_DESK_PORT) { [int]$env:CODEX_DESK_PORT } else { 48765 }
$deskUrl = "http://127.0.0.1:$deskPort"
. (Join-Path $deskRoot 'scripts\windows-launch.ps1')
$deskProgram = Get-DeskProgram $deskRoot
if (-not $deskProgram -or -not (Test-DeskHelper $deskRoot)) {
    throw 'Extract the full Windows package, or run npm ci and cargo build --release --locked from source.'
}
$env:CODEX_DESK_STATE = $deskState
if ($Desktop) {
    # The GUI executable owns the window, service and single-instance check.
    Start-Process -FilePath $deskProgram -ArgumentList '--desktop' -WorkingDirectory $deskRoot
    return
}
New-Item -ItemType Directory -Path $deskState -Force | Out-Null
$deskPidFile = Join-Path $deskState 'server.json'
function Read-DeskHealth {
    try { return Invoke-RestMethod -Uri "$deskUrl/api/health" -TimeoutSec 2 } catch { return $null }
}
function Show-DeskAddress {
    Write-Output $deskUrl
    if ($OpenBrowser) { Start-Process $deskUrl }
}
$deskExisting = Read-DeskHealth
if ($deskExisting) {
    if (Test-Path -LiteralPath $deskPidFile -PathType Leaf) {
        $deskRecord = Get-Content -LiteralPath $deskPidFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($deskExisting.ok -and (Test-DeskInstance $deskRecord $deskExisting $deskProgram)) {
            Show-DeskAddress
            exit 0
        }
    }
    throw 'Another service is using this port. Stop it or change CODEX_DESK_PORT.'
}
$deskProcess = Start-Process -FilePath $deskProgram -ArgumentList '--server' -WorkingDirectory $deskRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $deskState 'server.log') -RedirectStandardError (Join-Path $deskState 'server-error.log')
for ($deskAttempt = 0; $deskAttempt -lt 50; $deskAttempt++) {
    Start-Sleep -Milliseconds 200
    if ($deskProcess.HasExited) { throw 'Server exited. Check .state/server-error.log or change CODEX_DESK_PORT.' }
    $deskHealth = Read-DeskHealth
    if ($deskHealth.ok -and $deskHealth.pid -eq $deskProcess.Id) {
        Show-DeskAddress
        exit 0
    }
}
throw 'The server did not become ready. Check .state/server-error.log.'
