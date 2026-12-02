param([switch]$OpenBrowser)
$ErrorActionPreference = 'Stop'
$deskRoot = $PSScriptRoot
$deskState = if ($env:CODEX_DESK_STATE) { [IO.Path]::GetFullPath($env:CODEX_DESK_STATE) } else { Join-Path $deskRoot '.state' }
$deskPort = if ($env:CODEX_DESK_PORT) { [int]$env:CODEX_DESK_PORT } else { 48765 }
$deskUrl = "http://127.0.0.1:$deskPort"
New-Item -ItemType Directory -Path $deskState -Force | Out-Null
try {
    $deskExisting = Invoke-RestMethod -Uri "$deskUrl/api/health" -TimeoutSec 2
    if (($deskExisting.app -eq 'codex-usage-desk' -or $deskExisting.version -eq '0.1.0') -and $deskExisting.ok) {
        Write-Output $deskUrl
        if ($OpenBrowser) { Start-Process $deskUrl }
        exit 0
    }
} catch {}
$deskNode = (Get-Command node.exe -ErrorAction Stop).Source
if (-not (Test-Path -LiteralPath (Join-Path $deskRoot 'node_modules\ccusage'))) { throw 'Run npm install in this folder first.' }
$deskProcess = Start-Process -FilePath $deskNode -ArgumentList @('--no-warnings', ('"' + (Join-Path $deskRoot 'server.js') + '"')) -WorkingDirectory $deskRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $deskState 'server.log') -RedirectStandardError (Join-Path $deskState 'server-error.log')
for ($deskAttempt=0; $deskAttempt -lt 30; $deskAttempt++) {
    Start-Sleep -Milliseconds 200
    try {
        $deskHealth = Invoke-RestMethod -Uri "$deskUrl/api/health" -TimeoutSec 1
        if ($deskHealth.pid -eq $deskProcess.Id) { Write-Output $deskUrl; if($OpenBrowser){Start-Process $deskUrl}; exit 0 }
    } catch {}
    if ($deskProcess.HasExited) { throw 'Server exited. Check .state/server-error.log or change CODEX_DESK_PORT.' }
}
throw 'The server did not become ready. Check .state/server-error.log.'
