# 打 Windows x64 运行包（BridgeClient.exe + WebView2 + src + scripts）。
#
# 用法：
#   powershell -NoProfile -File scripts/build-release.ps1                     # 用 package.json 里的版本
#   powershell -NoProfile -File scripts/build-release.ps1 -Product gpt-free   # 打 GPT 版
#   powershell -NoProfile -File scripts/build-release.ps1 -SkipCompile        # 只重打包，复用已有 exe
#
# 产物：
#   dist/gemini-local-bridge-<ver>-win-x64-runtime.zip
#   dist/SHA256SUMS-runtime.txt
#
# 设计要点（都是踩过的坑，别删）：
# - 版本号唯一来源是 package.json。这里生成 BuildInfo.g.cs 供 C# 编译期引用，
#   不再让 expectedVersion / 诊断面板版本号散落在源码里。
# - Workbench.html 由 client/prepare-workbench.py 从 src/console.html 生成，
#   以 EmbeddedResource 名字 "Workbench.html" 嵌进 exe（DesktopWorkbench.cs 里按这个名字取）。
# - 编译走 .NET Framework 的 csc（BridgeClient.exe 本身是 v4.0.30319 托管程序），
#   /target:winexe 才不会弹控制台窗口。
# - 中文路径/文件名必须用 UTF-8 写 zip，否则解压后 workspaces/首测.txt 变乱码。

[CmdletBinding()]
param(
    [ValidateSet('gemini-free', 'gpt-free')]
    [string]$Product = 'gemini-free',
    [string]$Version,
    [switch]$SkipCompile
)

$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8

$root = Split-Path $PSScriptRoot -Parent
$distDir = Join-Path $root 'dist'
$stageDir = Join-Path $distDir 'stage'

function Write-Step([string]$Message) {
    Write-Host ("  " + $Message)
}

function Fail([string]$Message) {
    throw "BUILD_RELEASE: $Message"
}

# ---------- 1. 读版本 ----------

$pkgPath = Join-Path $root 'package.json'
if (!(Test-Path -LiteralPath $pkgPath -PathType Leaf)) { Fail "找不到 package.json" }
$pkg = [IO.File]::ReadAllText($pkgPath, $utf8) | ConvertFrom-Json
if (!$Version) { $Version = $pkg.version }
if (!$Version) { Fail "package.json 里没有 version" }

$productName = if ($Product -eq 'gpt-free') { 'gpt-local-bridge' } else { 'gemini-local-bridge' }
Write-Host ""
Write-Host "打运行包：$productName $Version" -ForegroundColor Cyan
Write-Host ""

# 源码里的 name/version 必须是这次要打的目标，否则 exe 启动自检会拒绝
if ($pkg.name -ne $productName) { Fail "package.json 的 name 是 '$($pkg.name)'，与目标产品 '$productName' 不一致" }
if ($pkg.version -ne $Version) { Fail "package.json 的 version 是 '$($pkg.version)'，与指定版本 '$Version' 不一致" }

# ---------- 2. 准备暂存目录 ----------

if (Test-Path -LiteralPath $stageDir) { Remove-Item -LiteralPath $stageDir -Recurse -Force }
New-Item -ItemType Directory -Path $stageDir -Force | Out-Null

# ---------- 3. 复制运行期文件 ----------

Write-Step "复制运行期文件…"

foreach ($item in @('LICENSE', 'WebView2-LICENSE.txt', 'WebView2-NOTICE.txt',
        'package.json', 'package-lock.json', 'setup.bat', 'start.bat', 'open-console.bat')) {
    $src = Join-Path $root $item
    if (!(Test-Path -LiteralPath $src -PathType Leaf)) { Fail "缺少 $item" }
    Copy-Item -LiteralPath $src -Destination (Join-Path $stageDir $item) -Force
}

foreach ($dir in @('src', 'scripts')) {
    $src = Join-Path $root $dir
    if (!(Test-Path -LiteralPath $src -PathType Container)) { Fail "缺少目录 $dir" }
    Copy-Item -LiteralPath $src -Destination (Join-Path $stageDir $dir) -Recurse -Force
}

# 打包脚本本身是给开发者用的，不进运行包
$buildScript = Join-Path $stageDir 'scripts\build-release.ps1'
if (Test-Path -LiteralPath $buildScript) { Remove-Item -LiteralPath $buildScript -Force }

# 运行包里不带厂商 vendored 之外的多余东西；.state / node_modules 绝不能进包
foreach ($junk in @('.state', 'node_modules', 'dist')) {
    $p = Join-Path $stageDir $junk
    if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force }
}

# 首测工作区
$wsSrc = Join-Path $root 'workspaces'
$wsDst = Join-Path $stageDir 'workspaces'
New-Item -ItemType Directory -Path $wsDst -Force | Out-Null
$seed = Join-Path $wsSrc '首测.txt'
if (Test-Path -LiteralPath $seed -PathType Leaf) {
    Copy-Item -LiteralPath $seed -Destination (Join-Path $wsDst '首测.txt') -Force
} else {
    Fail "缺少 workspaces/首测.txt"
}

# WebView2 运行时 DLL：从上一版包里取（仓库里没有二进制，也不该有）
$webviewFiles = @('Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll',
    'WebView2Loader.dll')
$webviewSource = $null
foreach ($candidate in @((Join-Path $root 'client'), (Join-Path $root 'vendor'), $root)) {
    if (Test-Path -LiteralPath (Join-Path $candidate 'Microsoft.Web.WebView2.Core.dll')) {
        $webviewSource = $candidate; break
    }
}
if (!$SkipCompile -and !$webviewSource) {
    Fail "找不到 WebView2 DLL。请把上一版运行包里的三个 DLL 放到 client/ 下，或用 -SkipCompile 复用旧包。"
}
if ($webviewSource) {
    foreach ($dll in $webviewFiles) {
        Copy-Item -LiteralPath (Join-Path $webviewSource $dll) -Destination (Join-Path $stageDir $dll) -Force
    }
    Write-Step "WebView2 DLL 来自 $webviewSource"
}

# ---------- 4. 生成 Workbench.html 与 BuildInfo.g.cs ----------

Write-Step "生成 Workbench.html（内嵌工作台页面）…"

$workbenchPath = Join-Path $stageDir 'Workbench.html'
$py = (Get-Command python -ErrorAction SilentlyContinue)
if (!$py) { Fail "需要 python 生成 Workbench.html" }
& python (Join-Path $root 'client/prepare-workbench.py') $workbenchPath
if ($LASTEXITCODE -ne 0) { Fail "prepare-workbench.py 执行失败（退出码 $LASTEXITCODE）" }
if (!(Test-Path -LiteralPath $workbenchPath -PathType Leaf)) { Fail "Workbench.html 未生成" }
if ((Get-Content -LiteralPath $workbenchPath -Raw) -match '__VERSION__') {
    Fail "Workbench.html 里还有未替换的 __VERSION__ 占位符"
}

Write-Step "生成 BuildInfo.g.cs（版本号 $Version）…"

$buildInfo = @"
// 由 scripts/build-release.ps1 自动生成，不要手改，也不要提交。
// 唯一来源是 package.json 的 version。用 partial 续写 BridgeProgram，
// 避免和 DesktopWorkbench.cs 里的同名类撞车（CS0101）。
static partial class BridgeProgram
{
    internal const string BuildVersion = "$Version";
}
"@
$buildInfoPath = Join-Path $stageDir 'BuildInfo.g.cs'
[IO.File]::WriteAllText($buildInfoPath, $buildInfo, $utf8)

# ---------- 5. 编译 BridgeClient.exe ----------

$exePath = Join-Path $stageDir 'BridgeClient.exe'

if ($SkipCompile) {
    if (!(Test-Path -LiteralPath $exePath -PathType Leaf)) { Fail "-SkipCompile 但 stage 里没有 BridgeClient.exe" }
    Write-Step "跳过编译，复用已有 exe"
} else {
    Write-Step "编译 BridgeClient.exe…"

    $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    if (!(Test-Path -LiteralPath $csc -PathType Leaf)) { Fail "找不到 .NET Framework 4.x 编译器：$csc" }

    $sources = @(
        (Join-Path $root 'client/DesktopWorkbench.cs'),
        (Join-Path $root 'client/DesktopSetup.cs'),
        (Join-Path $root 'client/RouteCheck.cs'),
        $buildInfoPath
    )
    foreach ($s in $sources) {
        if (!(Test-Path -LiteralPath $s -PathType Leaf)) { Fail "缺少源文件 $s" }
    }

    # 产品宏：源码里靠 GPT_FREE / GEMINI_FREE 切产品名与自检分支
    $define = if ($Product -eq 'gpt-free') { 'GPT_FREE' } else { 'GEMINI_FREE' }

    $cscArgs = @(
        '/nologo',
        '/target:winexe',                              # 不弹控制台窗口
        '/platform:x64',
        '/optimize+',
        "/define:$define",
        "/out:$exePath",
        "/win32icon:$(Join-Path $root 'client/bridge.ico')",
        "/resource:$workbenchPath,Workbench.html",     # DesktopWorkbench.cs 按这个名字取
        "/reference:System.dll",
        "/reference:System.Core.dll",
        "/reference:System.Drawing.dll",
        "/reference:System.Windows.Forms.dll",
        "/reference:System.Web.Extensions.dll",
        "/reference:System.Net.Http.dll",
        "/reference:$(Join-Path $stageDir 'Microsoft.Web.WebView2.Core.dll')",
        "/reference:$(Join-Path $stageDir 'Microsoft.Web.WebView2.WinForms.dll')"
    ) + $sources

    Write-Step ("csc " + ($cscArgs -join ' '))
    & $csc @cscArgs
    if ($LASTEXITCODE -ne 0) { Fail "csc 编译失败（退出码 $LASTEXITCODE）" }
    if (!(Test-Path -LiteralPath $exePath -PathType Leaf)) { Fail "编译后没有产物 $exePath" }
}

$exeSize = (Get-Item -LiteralPath $exePath).Length
Write-Step ("BridgeClient.exe = {0:N0} bytes" -f $exeSize)
if ($exeSize -lt 20000) { Fail "exe 体积异常（$exeSize bytes），可能没把 Workbench.html 嵌进去" }

# 编译用的中间文件不进包
foreach ($tmp in @('BuildInfo.g.cs', 'Workbench.html')) {
    $p = Join-Path $stageDir $tmp
    if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force }
}

# ---------- 6. 打 zip ----------

Write-Step "打包 zip…"

$zipName = "$productName-$Version-win-x64-runtime.zip"
$zipPath = Join-Path $distDir $zipName
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$zip = [IO.Compression.ZipFile]::Open($zipPath, [IO.Compression.ZipArchiveMode]::Create)
try {
    $prefixLen = $stageDir.Length + 1
    $files = Get-ChildItem -LiteralPath $stageDir -Recurse -File | Sort-Object FullName
    foreach ($f in $files) {
        $entryName = $f.FullName.Substring($prefixLen).Replace('\', '/')
        # 直接把文件流写进 entry。不能用 CreateEntryFromFile：它写完就封口，
        # 之后再赋 LastWriteTime 会抛“无法在创建模式中修改条目”。
        $entry = $zip.CreateEntry($entryName, [IO.Compression.CompressionLevel]::Optimal)
        $entry.LastWriteTime = [DateTimeOffset]::new(2026, 12, 5, 0, 0, 0, [TimeSpan]::Zero)
        $entryStream = $entry.Open()
        try {
            $fileStream = [IO.File]::OpenRead($f.FullName)
            try { $fileStream.CopyTo($entryStream) } finally { $fileStream.Dispose() }
        } finally {
            $entryStream.Dispose()
        }
    }
} finally {
    $zip.Dispose()
}

$zipSize = (Get-Item -LiteralPath $zipPath).Length
Write-Step ("{0} = {1:N0} bytes ({2:N1} KB)" -f $zipName, $zipSize, ($zipSize / 1KB))

# ---------- 7. 校验单 ----------

$hash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
$sumPath = Join-Path $distDir 'SHA256SUMS-runtime.txt'
[IO.File]::WriteAllText($sumPath, "$hash  $zipName`n", $utf8)
Write-Step "SHA256SUMS-runtime.txt = $hash"

# ---------- 8. 自检：解包后核对结构 ----------

Write-Step "自检：解包核对…"

$verifyDir = Join-Path $distDir 'verify'
if (Test-Path -LiteralPath $verifyDir) { Remove-Item -LiteralPath $verifyDir -Recurse -Force }
[IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $verifyDir)

$required = @('BridgeClient.exe', 'package.json', 'package-lock.json', 'WebView2Loader.dll',
    'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll',
    'scripts/installer.ps1', 'scripts/start-configured.ps1', 'src/server.mjs',
    'src/snapshots.mjs', 'src/memory.mjs', 'src/preview.mjs', 'src/redact.mjs',
    'src/version.mjs', 'src/console.html')
foreach ($r in $required) {
    $p = Join-Path $verifyDir ($r.Replace('/', '\'))
    if (!(Test-Path -LiteralPath $p)) { Fail "包内缺少 $r" }
}

# 中文文件名不能被写成乱码
if (!(Test-Path -LiteralPath (Join-Path $verifyDir 'workspaces\首测.txt'))) {
    Fail "包内 workspaces/首测.txt 文件名损坏"
}

# 清单版本必须与包名一致，否则 exe 自检会拒绝启动
$vpkg = [IO.File]::ReadAllText((Join-Path $verifyDir 'package.json'), $utf8) | ConvertFrom-Json
if ($vpkg.version -ne $Version) { Fail "包内 package.json 版本是 $($vpkg.version)，应为 $Version" }

# 关键：新能力文件必须在包里，否则等于打回旧版
$serverSrc = [IO.File]::ReadAllText((Join-Path $verifyDir 'src\server.mjs'), $utf8)
foreach ($needle in @('memory.mjs', 'snapshots.mjs', 'preview.mjs')) {
    if ($serverSrc.IndexOf($needle, [StringComparison]::Ordinal) -lt 0) {
        Fail "src/server.mjs 里没有引用 $needle，说明打包用的是旧源码"
    }
}

$fileCount = (Get-ChildItem -LiteralPath $verifyDir -Recurse -File).Count
Write-Step "解包核对通过：$fileCount 个文件"

Remove-Item -LiteralPath $verifyDir -Recurse -Force

Write-Host ""
Write-Host "完成" -ForegroundColor Green
Write-Host "  包   $zipPath"
Write-Host "  校验 $sumPath"
Write-Host "  大小 $([math]::Round($zipSize/1KB,1)) KB"
Write-Host ""