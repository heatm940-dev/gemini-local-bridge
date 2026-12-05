[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$PlanFile,
    [string]$ProjectRoot,
    [switch]$Preview,
    [switch]$ReuseOnly,
    [switch]$Repair,
    [switch]$ChangeConnection
)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8

function Stop-BridgeSetup([string]$Message) {
    [Console]::Error.WriteLine('BRIDGE_SETUP: '+$Message)
    throw $Message
}

function Assert-PlainPath([string]$Path) {
    $piece = [IO.Path]::GetFullPath($Path)
    while ($piece) {
        $entry = Get-Item -LiteralPath $piece -Force -ErrorAction SilentlyContinue
        if ($entry -and ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            Stop-BridgeSetup "请选择普通本机文件夹，此路径包含链接：$piece"
        }
        $piece = [IO.Path]::GetDirectoryName($piece)
    }
}
function App-Path([string]$Name) {
    $cmd = Get-Command -Name $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
}
function Find-Node {
    $exe = App-Path 'node.exe'
    if ($exe) {
        & $exe -e "let [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)"
        if ($LASTEXITCODE -eq 0) { return $exe }
    }
}
function Probe-Python([string]$Exe, [string[]]$Prefix, [bool]$Desktop) {
    if (!$Exe -or $Exe -match '\\WindowsApps\\python[0-9.]*\.exe$') { return }
    $query = 'import sys;print(sys.executable if sys.version_info.major==3 else str())'
    if ($Desktop) { $query = 'import sys;print(sys.executable if (3,12)<=sys.version_info[:2]<=(3,13) else str())' }
    try { $line = @(& $Exe @Prefix -I -c $query 2>$null | Select-Object -Last 1) } catch { return }
    if ($LASTEXITCODE -eq 0 -and $line.Count -and [IO.File]::Exists([string]$line[0])) { return [string]$line[0] }
}
function Find-Python([bool]$Desktop) {
    $exe = App-Path 'python.exe'
    $candidate = Probe-Python $exe @() $Desktop
    if ($candidate) { return $candidate }
    $launcher = App-Path 'py.exe'
    foreach ($flag in @('-3.13','-3.12','-3')) {
        try { $candidate = Probe-Python $launcher @($flag) $Desktop } catch { $candidate = $null }
        if ($candidate) { return $candidate }
    }
    foreach ($base in @("$env:LOCALAPPDATA\Programs\Python","$env:ProgramFiles")) {
        foreach ($folder in @('Python313','Python312')) {
            $exe = Join-Path $base "$folder\python.exe"
            if ([IO.File]::Exists($exe)) {
                $candidate = Probe-Python $exe @() $Desktop
                if ($candidate) { return $candidate }
            }
        }
    }
}
function Find-Desktop {
    $localHint = Join-Path $root '.state\desktop-executable.txt'
    $hintExe = if ([IO.File]::Exists($localHint)) { [IO.File]::ReadAllText($localHint).Trim() }
    $candidates = @($env:WINDOWS_MCP_EXE, (Join-Path $root '.venv\Scripts\windows-mcp.exe'), $hintExe, (App-Path 'windows-mcp.exe'))
    foreach ($exe in $candidates) {
        if (!$exe -or ![IO.File]::Exists($exe)) { continue }
        $scripts = Split-Path -Parent $exe
        foreach ($python in @((Join-Path $scripts 'python.exe'),(Join-Path (Split-Path -Parent $scripts) 'python.exe'))) {
            if (![IO.File]::Exists($python)) { continue }
            try { $version = & $python -I -c "import importlib.metadata as m;print(m.version('windows-mcp'))" 2>$null } catch { continue }
            if ($LASTEXITCODE -eq 0 -and $version -eq '0.8.5') {
                $help = & $exe serve --help | Out-String
                if ($LASTEXITCODE -eq 0 -and $help.Contains('--tools') -and $help.Contains('--config') -and $help.Contains('--transport')) {
                    return [IO.Path]::GetFullPath($exe)
                }
            }
        }
    }
}
function Install-Winget([string]$Id) {
    $winget = App-Path 'winget.exe'
    if (!$winget) { throw "Windows Package Manager is unavailable. Install $Id, then reopen the installer." }
    Write-Host "Installing $Id through Windows Package Manager..."
    & $winget install --source winget --id $Id --exact --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -ne 0) { throw "winget install $Id failed (exit $LASTEXITCODE). Existing components have been retained." }
    $paths = @([Environment]::GetEnvironmentVariable('Path','Machine'),[Environment]::GetEnvironmentVariable('Path','User'),$env:Path)
    $env:Path = $paths -join ';'
}

if (!$ProjectRoot) { $ProjectRoot = Split-Path -Parent $PSScriptRoot }
$root = [IO.Path]::GetFullPath($ProjectRoot).TrimEnd('\')
Assert-PlainPath $root
$package = [IO.File]::ReadAllText((Join-Path $root 'package.json')) | ConvertFrom-Json
$p = [IO.File]::ReadAllText([IO.Path]::GetFullPath($PlanFile)) | ConvertFrom-Json
$keys = @('version','product','workspace','write','commands','python','desktop','connection','origin','autostart')
if (!$p -or (Compare-Object $keys @($p.PSObject.Properties.Name))) { Stop-BridgeSetup '安装方案字段不匹配，请从当前安装包重新生成方案。' }
if (($p.version -isnot [int] -and $p.version -isnot [long]) -or $p.version -ne 1 -or
    $p.product -cnotin @('gpt-local-bridge','gemini-local-bridge') -or $p.product -cne $package.name) { Stop-BridgeSetup '方案与当前产品或版本不匹配，请打开对应的安装包。' }
foreach ($key in @('write','commands','python','desktop','autostart')) {
    if ($p.$key -isnot [bool]) { Stop-BridgeSetup "安装方案选项无效：$key。请从客户端重新生成方案。" }
}
if (($p.commands -and !$p.write) -or (($p.python -or $p.desktop) -and !$p.commands)) { Stop-BridgeSetup '命令功能需要启用写入，Python 和桌面控制需要启用命令，请核对勾选项。' }
if ($p.connection -cnotin @('local','existing','quick') -or $p.origin -isnot [string]) { Stop-BridgeSetup '请选择本机、临时 HTTPS 或已有 HTTPS 接入方式。' }
if ($p.connection -eq 'existing') {
    $uri = $null
    if (![Uri]::TryCreate($p.origin,[UriKind]::Absolute,[ref]$uri) -or $uri.Scheme -ne 'https' -or $uri.UserInfo -or
        $uri.Query -or $uri.Fragment -or $uri.AbsolutePath -ne '/' -or $p.origin.TrimEnd('/') -cne $uri.GetLeftPart([UriPartial]::Authority)) { Stop-BridgeSetup '已有 HTTPS 只填写 HTTPS 域名及可选端口，不填写 /mcp 或其它路径。' }
} elseif ($p.origin -ne '') { Stop-BridgeSetup '固定地址只用于「已有 HTTPS」。使用本机或临时通道时请清空固定地址。' }
if ($p.workspace -isnot [string] -or $p.workspace -notmatch '^[a-zA-Z]:[\\/]' -or $p.workspace.Substring(2) -match '[:*?"<>|\x00-\x1f]' -or $p.workspace -match '(^|[\\/])\.\.?(?:[\\/]|$)') { Stop-BridgeSetup '请选择本机文件夹，或填写带盘符的完整文件夹路径。' }
$workspace = [IO.Path]::GetFullPath($p.workspace).TrimEnd('\')
if ($workspace.Length -le 3 -or [IO.File]::Exists($workspace)) { Stop-BridgeSetup '请选择项目文件夹。盘符根目录和单个文件不能作为工作区。' }
$comparison = [StringComparison]::OrdinalIgnoreCase
$defaultWork = Join-Path $root 'workspaces'
if ($root.Equals($workspace,$comparison) -or $root.StartsWith($workspace+'\',$comparison) -or
    ($workspace.StartsWith($root+'\',$comparison) -and !$workspace.Equals($defaultWork,$comparison) -and !$workspace.StartsWith($defaultWork+'\',$comparison))) { Stop-BridgeSetup '请选择独立项目文件夹，或使用安装目录下的 workspaces 文件夹。' }
Assert-PlainPath $workspace
if (!$workspace.Equals($defaultWork,$comparison) -and ![IO.Directory]::Exists($workspace)) {
    Stop-BridgeSetup "找不到工作区文件夹：$workspace。请选择已有项目文件夹，或使用默认 workspaces。"
}
$state = Join-Path $root '.state'
$settingsPath = Join-Path $state 'settings.json'
$modules = Join-Path $root 'node_modules'
$lockPath = Join-Path $root '.setup-install.lock'
$venv = Join-Path $root '.venv'
foreach ($path in @($state,$settingsPath,$modules,$venv,$lockPath,(Join-Path $root 'package-lock.json'))) { Assert-PlainPath $path }
if (!$Preview -and !$Repair -and [IO.File]::Exists($settingsPath)) { throw 'This installation already has settings. Open its existing workbench or extract a fresh copy.' }
[string]$node = Find-Node
[string]$python = if ($p.python) { Find-Python $false }
[string]$desktop = if ($p.desktop) { Find-Desktop }
[string]$desktopPython = if ($p.desktop -and !$desktop) { Find-Python $true }
[string]$cloud = if ($p.connection -eq 'quick') { App-Path 'cloudflared.exe' }
$launcherScript = Join-Path $root 'scripts\start-configured.ps1'
if (($p.autostart -or $p.connection -eq 'quick') -and ![IO.File]::Exists($launcherScript)) { throw 'Configured startup launcher is missing from this package.' }
$startupLink = Join-Path ([Environment]::GetFolderPath('Startup')) ($p.product+'.lnk')
if ($p.autostart -and [IO.File]::Exists($startupLink)) { throw "A startup shortcut already exists at $startupLink. Existing entries are preserved." }
if ($p.desktop -and !$desktop -and (Test-Path -LiteralPath $venv) -and ![IO.File]::Exists((Join-Path $venv '.bridge-installer-owned'))) { throw 'An unmanaged .venv already exists. Extract a clean copy of the product.' }
$sha = [Security.Cryptography.SHA256]::Create()
try { $lockDigest = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes((Join-Path $root 'package-lock.json')))).Replace('-','') } finally { $sha.Dispose() }
$ownershipMarker = Join-Path $modules '.bridge-installer-lock'
if ((Test-Path -LiteralPath $modules) -and
    (![IO.Directory]::Exists($modules) -or ![IO.File]::Exists($ownershipMarker) -or [IO.File]::ReadAllText($ownershipMarker) -ne $lockDigest)) {
    Stop-BridgeSetup '当前目录的依赖与此版本不匹配。请将完整 ZIP 解压到新目录，保留原安装和数据。'
}
function Test-CoreImport([string]$Executable, [string]$Root) {
    if (!$Executable) { return $false }
    Push-Location -LiteralPath $Root
    try {
        $ErrorActionPreference = 'Continue'
        & $Executable --input-type=module -e "import('./src/server.mjs')" 2>$null | Out-Null
        return ($LASTEXITCODE -eq 0)
    } finally { Pop-Location }
}
$corePresent = [IO.Directory]::Exists($modules) -and (Test-CoreImport $node $root)
if ($ReuseOnly -and (!$node -or !$corePresent -or $p.write -or $p.commands -or $p.python -or $p.desktop -or $p.autostart -or $p.connection -ne 'local')) {
    throw 'The ready-only path requires a complete existing core and the default local plan.'
}
if ($Preview) {
    [ordered]@{product=$p.product;workspace=$workspace;node=$node;python=$python;desktop=$desktop;desktopPython=$desktopPython;cloudflared=$cloud;existingDependencies=$corePresent;plan=$p} | ConvertTo-Json -Depth 5
    return
}

$installLock = [IO.File]::Open($lockPath,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::Write,[IO.FileShare]::None)
$pendingSettings = $null
$createdLink = $false
try {
    if (!$Repair -and [IO.File]::Exists($settingsPath)) { throw 'Another installation has already completed.' }
    if ($ChangeConnection -and !$Repair) { throw 'Connection changes require an existing installation.' }
    if ($Repair -and (![IO.File]::Exists($settingsPath) -or $p.autostart -or (!$ChangeConnection -and $p.connection -ne 'local'))) {
        throw 'Component repair requires an existing installation and cannot change startup or connection settings.'
    }
    if ($Repair) {
        try { $original = [IO.File]::ReadAllText($settingsPath) | ConvertFrom-Json }
        catch { Stop-BridgeSetup '原设置无法读取。请在安装与配置中先恢复设置。' }
        if (!$original -or $original -isnot [PSCustomObject]) { Stop-BridgeSetup '原设置格式无效。请先恢复设置。' }
    }
    if (!$node) {
        Install-Winget 'OpenJS.NodeJS.LTS'
        [string]$node = Find-Node
        if (!$node) { throw 'Node.js >= 22.13 is still unavailable. Reopen the installer after installation.' }
    }
    $npm = Join-Path (Split-Path -Parent $node) 'node_modules\npm\bin\npm-cli.js'
    $npmPrefix = @($npm)
    $npmRunner = $node
    if (![IO.File]::Exists($npm)) {
        $npmRunner = App-Path 'npm.exe'
        if (!$npmRunner) { $npmRunner = App-Path 'npm.cmd' }
        if (!$npmRunner) { throw 'Could not find npm. Install Node.js with npm and retry.' }
        $npmPrefix = @()
    }
    if ($corePresent) {
        # Reuse a valid dependency tree. Never run npm ci against an existing directory.
        Push-Location -LiteralPath $root
        try {
            & $npmRunner @npmPrefix ls --all --omit=dev --silent *> $null
            if ($LASTEXITCODE -ne 0) { throw 'Existing node_modules is incomplete or incompatible. Extract the ZIP into a new folder.' }
        } finally { Pop-Location }
    } else {
        $stage = Join-Path $root ('.tmp-setup-' + [guid]::NewGuid().ToString('N'))
        [void][IO.Directory]::CreateDirectory($stage)
        foreach ($file in @('package.json','package-lock.json')) { [IO.File]::Copy((Join-Path $root $file),(Join-Path $stage $file)) }
        Push-Location -LiteralPath $stage
        try {
            & $npmRunner @npmPrefix ci --omit=dev --ignore-scripts --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) { throw "npm ci failed. Diagnostic staging folder: $stage" }
        } finally { Pop-Location }
        [IO.File]::WriteAllText((Join-Path $stage 'node_modules\.bridge-installer-lock'),$lockDigest,$utf8)
        $previousModules = $null
        if ([IO.Directory]::Exists($modules)) {
            $previousModules = Join-Path $root ('node_modules-before-repair-'+[guid]::NewGuid().ToString('N'))
            [IO.Directory]::Move($modules,$previousModules)
        }
        try {
            [IO.Directory]::Move((Join-Path $stage 'node_modules'),$modules)
            if (!(Test-CoreImport $node $root)) { throw 'Rebuilt core could not load.' }
        } catch {
            if ([IO.Directory]::Exists($modules)) { [IO.Directory]::Move($modules,(Join-Path $stage 'node_modules-failed')) }
            if ($previousModules) { [IO.Directory]::Move($previousModules,$modules) }
            Stop-BridgeSetup '补齐后的基础组件未通过验证，已尽量恢复原组件。请核对磁盘和安装目录后重试。'
        }
        foreach ($file in @('package.json','package-lock.json')) { [IO.File]::Delete((Join-Path $stage $file)) }
        [IO.Directory]::Delete($stage)
    }
    if (($p.python -and !$python) -or ($p.desktop -and !$desktop -and !$desktopPython)) {
        Install-Winget 'Python.Python.3.13'
        if ($p.python) { $python = Find-Python $false }
        if ($p.desktop -and !$desktop) { $desktopPython = Find-Python $true }
    }
    if ($p.python -and !$python) { throw 'Python installation could not be verified. Reopen the installer.' }
    if ($p.desktop -and !$desktop) {
        if (!$desktopPython) { throw 'Python 3.12 or 3.13 is required for the pinned Windows desktop component.' }
        [void][IO.Directory]::CreateDirectory($venv)
        [IO.File]::WriteAllText((Join-Path $venv '.bridge-installer-owned'),'windows-mcp==0.8.5',$utf8)
        & $desktopPython -I -m venv $venv
        if ($LASTEXITCODE -ne 0) { throw 'Desktop Python environment setup failed.' }
        $venvPython = Join-Path $venv 'Scripts\python.exe'
        & $venvPython -I -m pip install --isolated --disable-pip-version-check --index-url https://pypi.org/simple windows-mcp==0.8.5
        if ($LASTEXITCODE -ne 0) { throw 'Installing windows-mcp 0.8.5 failed.' }
        $desktop = Find-Desktop
        if (!$desktop) { throw 'windows-mcp CLI did not pass the pinned desktop compatibility check.' }
    }
    if ($p.connection -eq 'quick' -and !$cloud) {
        Install-Winget 'Cloudflare.cloudflared'
        $cloud = App-Path 'cloudflared.exe'
        if (!$cloud) { throw 'cloudflared could not be located. Reopen the installer after installation.' }
    }
    if ($cloud) {
        & $cloud --version
        if ($LASTEXITCODE -ne 0) { throw 'cloudflared version check failed.' }
    }
    Assert-PlainPath $workspace
    if (!$Repair -and !$workspace.Equals($defaultWork,$comparison) -and ![IO.Directory]::Exists($workspace)) {
        Stop-BridgeSetup "工作区文件夹已不可用：$workspace。请接回原磁盘，或重新选择文件夹。"
    }
    if (!$Repair -and $workspace.Equals($defaultWork,$comparison)) {
        [void][IO.Directory]::CreateDirectory($workspace)
    }
    [void][IO.Directory]::CreateDirectory($state)
    $mode = if ($p.desktop) { 'full' } elseif ($p.write) { 'workspace' } else { 'readonly' }
    $approval = if ($p.commands) { 'auto' } else { 'prompt' }
    $settings = [ordered]@{workspace=$workspace;permissionMode=$mode;approvalMode=$approval;publicOrigin=$p.origin.TrimEnd('/');
        installerNodeExe=$node;desktopEnabled=$p.desktop;installerConnection=$p.connection;installerAutostart=$p.autostart;installerPythonExe=$python;installerDesktopExe=$desktop;installerCloudflaredExe=$cloud}
    if (!$Repair -and ($workspace.Equals($defaultWork,$comparison) -or $workspace.StartsWith($defaultWork+'\',$comparison))) {
        $settings['workspaceInstallRoot'] = $root
    }
    if ($Repair) {
        $changes = @{ installerNodeExe = $node }
        if ($ChangeConnection) {
            $changes.installerConnection = $p.connection
            $changes.publicOrigin = $p.origin.TrimEnd('/')
            if ($p.connection -eq 'quick') { $changes.installerCloudflaredExe = $cloud }
        }
        if ($p.python) { $changes.installerPythonExe = $python }
        if ($p.desktop) {
            $changes.installerDesktopExe = $desktop
            $changes.desktopEnabled = $true
        }
        foreach ($name in $changes.Keys) {
            $original | Add-Member -NotePropertyName $name -NotePropertyValue $changes[$name] -Force
        }
        $settings = $original
    }
    $pendingSettings = Join-Path $state ([guid]::NewGuid().ToString('N')+'.json')
    [IO.File]::WriteAllText($pendingSettings,($settings | ConvertTo-Json),$utf8)
    if (!$Repair -and $p.autostart) {
        # Build outside Startup; only the completed shortcut is moved into place.
        $tempLink = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N')+'.lnk')
        try {
            $ws = New-Object -ComObject WScript.Shell
            $link = $ws.CreateShortcut($tempLink)
            $link.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
            $link.Arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+$launcherScript+'"'
            $link.WorkingDirectory = $root
            $link.WindowStyle = 7
            $link.Save()
            [IO.File]::Move($tempLink,$startupLink)
            $createdLink = $true
        } finally { if ([IO.File]::Exists($tempLink)) { [IO.File]::Delete($tempLink) } }
    }
    if ($Repair) {
        $backup = Join-Path $state ('settings-before-components-'+[guid]::NewGuid().ToString('N')+'.bak')
        [IO.File]::Replace($pendingSettings,$settingsPath,$backup)
    } else {
        [IO.File]::Move($pendingSettings,$settingsPath)
    }
    $pendingSettings = $null
    Write-Host "Installed $($p.product). Open start.bat to launch."
} catch {
    if ($createdLink -and [IO.File]::Exists($startupLink)) { [IO.File]::Delete($startupLink) }
    throw
} finally {
    if ($pendingSettings -and [IO.File]::Exists($pendingSettings)) { [IO.File]::Delete($pendingSettings) }
    $installLock.Dispose()
}