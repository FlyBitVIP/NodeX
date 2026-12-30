param([string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
$nodexRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$taskOutput = if ($OutputDirectory) { [IO.Path]::GetFullPath($OutputDirectory) } else { Join-Path $nodexRoot '.cache\windows-layout-tests' }
New-Item -ItemType Directory -Path $taskOutput -Force | Out-Null
$vswherePath = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$vsRoot = & $vswherePath -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath | Select-Object -First 1
$vcvars = Join-Path $vsRoot 'VC\Auxiliary\Build\vcvars64.bat'
if (!(Test-Path -LiteralPath $vcvars)) { throw '未找到 C++ x64 编译环境。' }
$toolRoot = Join-Path $nodexRoot 'apps\windows\tools'
$launcher = Join-Path $taskOutput 'nodex.exe'
$helper = Join-Path $taskOutput 'nodex-installer-helper.exe'
$test = Join-Path $taskOutput 'runtime-layout-test.exe'
$compile = 'call "' + $vcvars + '" >nul && rc /nologo /fo "' + (Join-Path $taskOutput 'launcher.res') + '" launcher.rc && ' +
  'cl /nologo /utf-8 /std:c++20 /EHsc /MT /W4 /DUNICODE /D_UNICODE launcher.cpp /Fo:"' + (Join-Path $taskOutput 'launcher.obj') + '" /Fe:"' + $launcher + '" "' + (Join-Path $taskOutput 'launcher.res') + '" /link /SUBSYSTEM:WINDOWS /ENTRY:wWinMainCRTStartup user32.lib shell32.lib && ' +
  'cl /nologo /utf-8 /std:c++20 /EHsc /MT /W4 /DUNICODE /D_UNICODE install-shutdown.cpp /Fo:"' + (Join-Path $taskOutput 'helper.obj') + '" /Fe:"' + $helper + '" /link /SUBSYSTEM:WINDOWS /ENTRY:wmainCRTStartup user32.lib advapi32.lib && ' +
  'cl /nologo /utf-8 /std:c++20 /EHsc /MT /W4 /DUNICODE /D_UNICODE "' + (Join-Path $nodexRoot 'apps\windows\tests\runtime-layout.cpp') + '" /Fo:"' + (Join-Path $taskOutput 'test.obj') + '" /Fe:"' + $test + '" /link advapi32.lib user32.lib && ' +
  'link /nologo /SUBSYSTEM:WINDOWS /ENTRY:wmainCRTStartup /OUT:"' + (Join-Path $taskOutput 'fixture-ui.exe') + '" "' + (Join-Path $taskOutput 'test.obj') + '" advapi32.lib user32.lib'
Push-Location $toolRoot
try { & $env:ComSpec /d /s /c $compile } finally { Pop-Location }
if ($LASTEXITCODE -ne 0) { throw 'Windows 布局/安装夹具编译失败。' }
& $test $launcher $helper
if ($LASTEXITCODE -ne 0) { throw 'Windows 布局/安装夹具测试失败。' }
