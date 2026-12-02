param([switch]$Probe, [switch]$Once)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'scripts\windows-launch.ps1')
$deskRoot = $PSScriptRoot
$deskConfigPath = Join-Path $deskRoot '.state\launch.json'
function Read-DeskWatchConfig {
    try { return Get-Content -LiteralPath $deskConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $null }
}
$deskConfig = Read-DeskWatchConfig
if ($Probe) {
    $deskFound = @(Get-DeskCodexDesktopIds -CustomPath $deskConfig.codexPath)
    [pscustomobject]@{ running = $deskFound.Count -gt 0; processIds = $deskFound } | ConvertTo-Json
    return
}
if ($deskConfig.mode -ne 'codex') { return }
$deskMutex = New-Object Threading.Mutex($false, ('Local\CodexUsageDeskWatch-' + (Get-DeskInstallId $deskRoot)))
$deskAcquired = $false
try {
    try { $deskAcquired = $deskMutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $deskAcquired = $true }
    if (-not $deskAcquired) { return }
    $deskWasRunning = $false
    do {
        $deskConfig = Read-DeskWatchConfig
        if ($deskConfig.mode -ne 'codex') { break }
        $deskRunning = @(Get-DeskCodexDesktopIds -CustomPath $deskConfig.codexPath).Count -gt 0
        if ($deskRunning -and -not $deskWasRunning) {
            # Only a desktop-process transition starts the dashboard. A manual
            # stop is respected until Codex Desktop is opened again.
            $deskStartScript = Join-Path $deskRoot 'start.ps1'
            $deskHelper = Start-Process -FilePath (Get-Command powershell.exe -ErrorAction Stop).Source -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $deskStartScript + '"')) -WindowStyle Hidden -PassThru
            $deskHelper.Dispose()
        }
        $deskWasRunning = $deskRunning
        if (-not $Once) { Start-Sleep -Seconds 5 }
    } while (-not $Once)
} finally {
    if ($deskAcquired) { $deskMutex.ReleaseMutex() }
    $deskMutex.Dispose()
}
