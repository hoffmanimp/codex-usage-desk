$ErrorActionPreference = 'Stop'
$deskState = if ($env:CODEX_DESK_STATE) { [IO.Path]::GetFullPath($env:CODEX_DESK_STATE) } else { Join-Path $PSScriptRoot '.state' }
$deskPidFile = Join-Path $deskState 'server.json'
if (-not (Test-Path -LiteralPath $deskPidFile)) { Write-Output 'Already stopped.'; exit 0 }
$deskRecord = Get-Content -LiteralPath $deskPidFile -Raw | ConvertFrom-Json
$deskProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $($deskRecord.pid)" -ErrorAction SilentlyContinue
$deskScript = Join-Path $PSScriptRoot 'server.js'
if (-not $deskProcess) { Write-Output 'Codex Usage Desk is already stopped.'; exit 0 }
$deskMatchesCommand = $deskProcess.CommandLine -and $deskProcess.CommandLine.Contains($deskScript)
$deskMatchesInstance = $false
if ($deskRecord.instanceId -and $deskRecord.script -eq $deskScript -and $deskRecord.port -ge 1 -and $deskRecord.port -le 65535) {
    try {
        $deskHealth = Invoke-RestMethod -Uri "http://127.0.0.1:$($deskRecord.port)/api/health" -TimeoutSec 2
        $deskMatchesInstance = $deskHealth.pid -eq $deskRecord.pid -and $deskHealth.instanceId -eq $deskRecord.instanceId
    } catch {}
}
if ($deskProcess.ExecutablePath -eq $deskRecord.executable -and ($deskMatchesCommand -or $deskMatchesInstance)) {
    # Only terminate the verified dashboard process and its own ccusage child.
    $deskChildren = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($deskRecord.pid)"
    foreach ($deskChild in $deskChildren) {
        if ($deskChild.ExecutablePath -and $deskChild.ExecutablePath.StartsWith((Join-Path $PSScriptRoot 'node_modules\@ccusage\'), [System.StringComparison]::OrdinalIgnoreCase)) { Stop-Process -Id $deskChild.ProcessId -ErrorAction SilentlyContinue }
    }
    Stop-Process -Id $deskRecord.pid -ErrorAction Stop
    for ($deskAttempt = 0; $deskAttempt -lt 30; $deskAttempt++) {
        if (-not (Get-Process -Id $deskRecord.pid -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 100
    }
    if (Get-Process -Id $deskRecord.pid -ErrorAction SilentlyContinue) { throw 'The dashboard process did not exit. Please retry.' }
    Write-Output 'Codex Usage Desk stopped.'
} else { Write-Error 'Could not verify the dashboard process. No process was stopped.'; exit 1 }
