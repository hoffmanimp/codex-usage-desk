param(
    [ValidateSet('shortcuts', 'codex', 'manual')][string]$Mode,
    [ValidateSet('zh', 'en')][string]$Language,
    [string]$CodexPath,
    [string]$DesktopFolder = [Environment]::GetFolderPath('Desktop'),
    [string]$StartupFolder = [Environment]::GetFolderPath('Startup'),
    [switch]$NoStart
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'scripts\windows-launch.ps1')
if (-not $Language) {
    $deskChoice = Read-Host 'Language: 1 中文 / 2 English [1]'
    $Language = if ($deskChoice -eq '2') { 'en' } else { 'zh' }
}
function Say([string]$Chinese, [string]$English) { if ($Language -eq 'zh') { return $Chinese } else { return $English } }
if (-not $Mode) {
    Write-Host (Say '1 创建桌面快捷方式（黑月亮启动 / 红月亮停止）' '1 Create desktop shortcuts (black moon: start / red moon: stop)')
    Write-Host (Say '2 随 Codex 桌面版在后台启动' '2 Start in the background with Codex Desktop')
    Write-Host (Say '3 仅手动启动 / 关闭跟随启动' '3 Manual only / turn off launch with Codex')
    $deskChoice = Read-Host (Say '请选择 1、2 或 3（留空取消）' 'Choose 1, 2 or 3 (empty cancels)')
    $Mode = @{ '1' = 'shortcuts'; '2' = 'codex'; '3' = 'manual' }[$deskChoice]
    if (-not $Mode) { return }
}
if ($CodexPath) {
    if (-not [IO.Path]::IsPathRooted($CodexPath) -or -not (Test-Path -LiteralPath $CodexPath -PathType Leaf)) { throw (Say 'Codex 主程序路径无效。' 'The Codex desktop executable path is invalid.') }
    $CodexPath = (Resolve-Path -LiteralPath $CodexPath).Path
}
$deskRoot = $PSScriptRoot
$deskPowerShell = (Get-Command powershell.exe -ErrorAction Stop).Source
$deskWatchScript = Join-Path $deskRoot 'watch-codex.ps1'
$deskWatchArgs = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $deskWatchScript + '"'
$deskStartupLink = Join-Path $StartupFolder ('Codex Usage Desk - Follow Codex ' + (Get-DeskInstallId $deskRoot) + '.lnk')
$deskConfigPath = Join-Path $deskRoot '.state\launch.json'
if ($Mode -ne 'manual') {
    $deskNode = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $deskNode) { throw (Say '请先安装 Node.js 24.16 或更高版本。' 'Install Node.js 24.16 or later first.') }
    $deskNodeVersion = & $deskNode.Source -p 'process.versions.node'
    if ([version]$deskNodeVersion -lt [version]'24.16.0') { throw (Say '需要 Node.js 24.16 或更高版本。' 'Node.js 24.16 or later is required.') }
    if (-not (Test-Path -LiteralPath (Join-Path $deskRoot 'node_modules\ccusage'))) { throw (Say '请先在项目目录运行 npm ci 安装依赖。' 'Run npm ci in the project directory first.') }
}
$deskShortcutSpecs = @()
if ($Mode -eq 'shortcuts') {
    foreach ($deskAction in @('start', 'stop')) {
        $deskName = if ($deskAction -eq 'start') { Say 'Codex 用量面板 - 启动.lnk' 'Codex Usage Desk - Start.lnk' } else { Say 'Codex 用量面板 - 停止.lnk' 'Codex Usage Desk - Stop.lnk' }
        $deskIcon = if ($deskAction -eq 'start') { 'logo-start-black.ico' } else { 'logo-stop-red.ico' }
        $deskSpec = @{ Path = (Join-Path $DesktopFolder $deskName); Target = (Join-Path $deskRoot "$deskAction.cmd"); Arguments = ''; WorkingDirectory = $deskRoot; Icon = (Join-Path $deskRoot "public\$deskIcon"); Description = "$deskAction Codex Usage Desk" }
        if ((Test-Path -LiteralPath $deskSpec.Path) -and -not (Test-DeskOwnedShortcut -Path $deskSpec.Path -Target $deskSpec.Target -Arguments '' -WorkingDirectory $deskRoot)) { throw (Say '已有同名但不属于本项目的快捷方式，未修改设置。' 'An unrelated shortcut uses the same name. Settings were not changed.') }
        $deskShortcutSpecs += $deskSpec
    }
}
if ($Mode -eq 'codex') {
    New-Item -ItemType Directory -Path $StartupFolder -Force | Out-Null
    Set-DeskShortcut -Path $deskStartupLink -Target $deskPowerShell -Arguments $deskWatchArgs -WorkingDirectory $deskRoot -Icon (Join-Path $deskRoot 'public\logo-start-black.ico') -Description 'Start Codex Usage Desk when Codex Desktop opens' -WindowStyle 7
} elseif (Test-DeskOwnedShortcut -Path $deskStartupLink -Target $deskPowerShell -Arguments $deskWatchArgs -WorkingDirectory $deskRoot) {
    Remove-Item -LiteralPath $deskStartupLink
}
if ($Mode -eq 'shortcuts') {
    New-Item -ItemType Directory -Path $DesktopFolder -Force | Out-Null
    foreach ($deskSpec in $deskShortcutSpecs) { Set-DeskShortcut @deskSpec }
}
Save-DeskLaunchConfig -Path $deskConfigPath -Config @{ version = 1; mode = $Mode; language = $Language; codexPath = $CodexPath; updatedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
if ($Mode -eq 'codex' -and -not $NoStart) {
    $deskWatch = Start-Process -FilePath $deskPowerShell -ArgumentList $deskWatchArgs -WorkingDirectory $deskRoot -WindowStyle Hidden -PassThru
    $deskWatch.Dispose()
}
Write-Host (Say '设置已保存。已有的桌面快捷方式会保留。' 'Settings saved. Existing desktop shortcuts are kept.')
if ($Mode -eq 'codex') { Write-Host (Say 'Windows 登录后会运行轻量监听器；发现 Codex 桌面版后启动面板，不自动打开浏览器。' 'A lightweight watcher runs after Windows sign-in and starts the dashboard when Codex Desktop opens, without opening a browser.') }
if ($Mode -eq 'manual') { Write-Host (Say '跟随启动已关闭。可继续使用 start.cmd / stop.cmd 或已有快捷方式。' 'Launch with Codex is disabled. Use start.cmd / stop.cmd or existing shortcuts.') }
