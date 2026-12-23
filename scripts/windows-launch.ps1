function Get-DeskInstallId {
    param([string]$Root)
    $deskHasher = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($deskHasher.ComputeHash([Text.Encoding]::UTF8.GetBytes([IO.Path]::GetFullPath($Root).ToLowerInvariant())))).Replace('-', '').Substring(0, 12) }
    finally { $deskHasher.Dispose() }
}

function Test-DeskCodexDesktopPath {
    param([string]$ExecutablePath, [string]$CustomPath)
    if (-not $ExecutablePath) { return $false }
    if ($CustomPath -and [string]::Equals($ExecutablePath, $CustomPath, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    return $ExecutablePath -match '\\WindowsApps\\OpenAI\.Codex_[^\\]+\\app\\(?:ChatGPT|Codex)\.exe$'
}

function Get-DeskCodexDesktopIds {
    param([string]$CustomPath)
    $deskNames = @('ChatGPT', 'Codex')
    if ($CustomPath) { $deskNames += [IO.Path]::GetFileNameWithoutExtension($CustomPath) }
    foreach ($deskName in ($deskNames | Select-Object -Unique)) {
        foreach ($deskProcess in [Diagnostics.Process]::GetProcessesByName($deskName)) {
            try {
                if (Test-DeskCodexDesktopPath -ExecutablePath $deskProcess.MainModule.FileName -CustomPath $CustomPath) { $deskProcess.Id }
            } catch {} finally { $deskProcess.Dispose() }
        }
    }
}

function Test-DeskOwnedShortcut {
    param([string]$Path, [string]$Target, [string]$Arguments, [string]$WorkingDirectory, [string]$PreviousTarget)
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    $deskShell = New-Object -ComObject WScript.Shell
    $deskLink = $deskShell.CreateShortcut($Path)
    if ($deskLink.WorkingDirectory -ne $WorkingDirectory) { return $false }
    if ($PreviousTarget -and $deskLink.TargetPath -eq $PreviousTarget -and $deskLink.Arguments -eq '') { return $true }
    return $deskLink.TargetPath -eq $Target -and $deskLink.Arguments -eq $Arguments
}

function Set-DeskShortcut {
    param([string]$Path, [string]$Target, [string]$Arguments = '', [string]$WorkingDirectory, [string]$Icon, [string]$Description, [int]$WindowStyle = 1, [string]$PreviousTarget)
    if ((Test-Path -LiteralPath $Path) -and -not (Test-DeskOwnedShortcut -Path $Path -Target $Target -Arguments $Arguments -WorkingDirectory $WorkingDirectory -PreviousTarget $PreviousTarget)) {
        throw "An unrelated shortcut already exists: $Path"
    }
    $deskShell = New-Object -ComObject WScript.Shell
    $deskLink = $deskShell.CreateShortcut($Path)
    $deskLink.TargetPath = $Target; $deskLink.Arguments = $Arguments
    $deskLink.WorkingDirectory = $WorkingDirectory; $deskLink.IconLocation = "$Icon,0"
    $deskLink.Description = $Description; $deskLink.WindowStyle = $WindowStyle; $deskLink.Save()
}

function Save-DeskLaunchConfig {
    param([string]$Path, [hashtable]$Config)
    $deskFolder = Split-Path -Parent $Path
    New-Item -ItemType Directory -Path $deskFolder -Force | Out-Null
    $deskJson = $Config | ConvertTo-Json -Depth 4
    [IO.File]::WriteAllText("$Path.tmp", $deskJson, (New-Object Text.UTF8Encoding($false)))
    Move-Item -LiteralPath "$Path.tmp" -Destination $Path -Force
}

function Get-DeskProgram {
    param([string]$Root)
    $deskExe = Join-Path $Root 'codex-usage-desk.exe'
    if (-not (Test-Path -LiteralPath $deskExe -PathType Leaf)) {
        $deskExe = Join-Path $Root 'target\release\codex-usage-desk.exe'
    }
    if (Test-Path -LiteralPath $deskExe -PathType Leaf) { return [IO.Path]::GetFullPath($deskExe) }
}

function Test-DeskHelper {
    param([string]$Root)
    return ((Test-Path -LiteralPath (Join-Path $Root 'bin\ccusage.exe') -PathType Leaf) -or
            (Test-Path -LiteralPath (Join-Path $Root 'node_modules\@ccusage\ccusage-win32-x64\bin\ccusage.exe') -PathType Leaf))
}

function Test-DeskInstance {
    param($Record, $Health, [string]$Program)
    if (-not $Program -or -not $Record -or -not $Health) { return $false }
    if ($Record.pid -notmatch '^[1-9]\d{0,9}$' -or $Record.instanceId -notmatch '^[a-f0-9-]{36}$') { return $false }
    if ($Health.app -ne 'codex-usage-desk' -or $Record.pid -ne $Health.pid -or $Record.instanceId -ne $Health.instanceId) { return $false }
    $deskProcess = Get-Process -Id ([int]$Record.pid) -ErrorAction SilentlyContinue
    return ($null -ne $deskProcess -and $deskProcess.Path -eq $Program -and ($Record.executable -replace '^\\\\\?\\', '') -eq $Program)
}
