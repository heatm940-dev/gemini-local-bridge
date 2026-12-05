param([switch]$OpenConsole)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$root = Split-Path $PSScriptRoot -Parent
Set-Location -LiteralPath $root
$state = if ($env:OMNI_STATE_DIR) { $env:OMNI_STATE_DIR } else { Join-Path $root '.state' }
if (!(Test-Path -LiteralPath (Join-Path $state 'settings.json') -PathType Leaf)) { throw 'Run setup.bat and apply your choices first.' }
if (!(Test-Path -LiteralPath (Join-Path $root 'node_modules/@modelcontextprotocol/sdk/package.json'))) { throw 'Core dependencies missing. Check the installation result.' }
$argsForNode = @((Join-Path $root 'src/server.mjs'))
if ($OpenConsole) { $argsForNode += '--open-console' }
$settings = Get-Content -LiteralPath (Join-Path $state 'settings.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$nodeExe = $settings.installerNodeExe
if (!$nodeExe -or !(Test-Path -LiteralPath $nodeExe -PathType Leaf)) { $nodeExe = 'node.exe' }
& $nodeExe @argsForNode
exit $LASTEXITCODE
