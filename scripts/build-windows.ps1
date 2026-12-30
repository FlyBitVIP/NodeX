param(
    [string]$MSBuildPath,
    [string]$WindowsSdkVersion = '10.0.26100.0',
    [string]$UpdateConfigFile = $env:NODEX_UPDATE_CONFIG_FILE,
    [string]$SigningThumbprint = $env:NODEX_WINDOWS_SIGNING_THUMBPRINT,
    [string]$ReleaseVersion,
    [string]$OutputDirectory,
    [switch]$SkipTests,
    [switch]$RuntimeOnly,
    [string]$InstallerCompilerPath
)
$ErrorActionPreference = 'Stop'
$nodexRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$appRoot = Join-Path $nodexRoot 'apps\windows'
$solutionRoot = Join-Path $appRoot 'windows\'
# 每个构建使用独立的 MSBuild 输出目录，隔离不同版本的运行库。
$buildId = [guid]::NewGuid().ToString('N')
$workRoot = Join-Path $nodexRoot ".cache\windows-release-$buildId"
$nativeOutput = Join-Path $workRoot 'native'
$outputRoot = if ($OutputDirectory) { [IO.Path]::GetFullPath($OutputDirectory) } else { Join-Path $nodexRoot '.cache\windows-runtime' }
$runtimeRoot = Join-Path $outputRoot 'app'
$stageRuntime = Join-Path $outputRoot ".app-$buildId"
$previousRuntime = Join-Path $outputRoot ".previous-app-$buildId"
if (Test-Path -LiteralPath $runtimeRoot) {
    # 输出目录校验排除已安装的客户端和非构建目录。
    $uninstaller = @($outputRoot, (Join-Path $outputRoot 'tools')) | Where-Object { Test-Path -LiteralPath $_ } |
        ForEach-Object { Get-ChildItem -LiteralPath $_ -File -Filter 'unins*.exe' }
    if ($uninstaller -or !(Test-Path -LiteralPath (Join-Path $outputRoot 'resources\release.json')) -or
        !(Test-Path -LiteralPath (Join-Path $runtimeRoot 'nodex.exe'))) { throw '请指定空目录或 Nodex 构建输出目录。' }
    $activeHost = Get-Process -Name nodex -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq (Join-Path $runtimeRoot 'nodex.exe') }
    if ($activeHost) { throw '目标运行目录正在使用，请指定其他构建目录。' }
}
if ((Test-Path -LiteralPath (Join-Path $outputRoot 'Microsoft.ReactNative.dll')) -or (Test-Path -LiteralPath (Join-Path $outputRoot 'Bundle'))) {
    throw '目标目录仍为旧版平铺布局，请用 -OutputDirectory 指定新的构建目录；构建不会搬动或清理正在使用的程序目录。'
}
if ($UpdateConfigFile) { $UpdateConfigFile = [IO.Path]::GetFullPath($UpdateConfigFile) }
if (!$MSBuildPath) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (!(Test-Path -LiteralPath $vswhere)) { throw '请安装 Visual Studio C++ 桌面开发工作负载。' }
    $MSBuildPath = & $vswhere -latest -products '*' -requires Microsoft.Component.MSBuild -find 'MSBuild\**\Bin\MSBuild.exe' | Select-Object -First 1
}
if (!$MSBuildPath -or !(Test-Path -LiteralPath $MSBuildPath)) { throw '未找到 MSBuild。' }
function Assert-BuildDirectory([string]$Path, [string]$Parent) {
    # 目标必须是指定根目录的直接子目录，路径中不允许联接或符号链接。
    if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Path)) -ne [IO.Path]::GetFullPath($Parent).TrimEnd('\')) {
        throw "构建目录越界：$Path"
    }
    for ($p = Get-Item -LiteralPath $Path -Force; $p; $p = $p.Parent) {
        if ($p.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "构建路径包含目录链接：$($p.FullName)" }
    }
    if (Get-ChildItem -LiteralPath $Path -Force -Recurse -Attributes ReparsePoint | Select-Object -First 1) {
        throw "构建目录包含重解析点：$Path"
    }
}
function Test-StagedActivation([string]$VcVars) {
    # 运行库激活测试使用宿主 PE 资源中的应用清单。
    $manifest = Join-Path $workRoot 'host.manifest'
    $hostFile = Join-Path $stageRuntime 'nodex.exe'
    $probe = Join-Path $stageRuntime 'nodex-activation-test.exe'
    $source = Join-Path $appRoot 'tests\runtime-activation.cpp'
    $headers = Join-Path $solutionRoot 'Windows\x64\Release\Generated Files'
    $object = Join-Path $workRoot 'activation-test.obj'
    $compile = 'call "' + $VcVars + '" >nul && mt /nologo -inputresource:"' + $hostFile + '";#1 -out:"' + $manifest + '" && ' +
        'cl /nologo /utf-8 /W4 /MT /EHsc /std:c++20 /I"' + $headers + '" "' + $source + '" /Fo:"' + $object +
        '" /Fe:"' + $probe + '" /link runtimeobject.lib ole32.lib oleaut32.lib /MANIFEST:NO && ' +
        'mt /nologo -manifest "' + $manifest + '" -outputresource:"' + $probe + '";#1'
    & $env:ComSpec /d /s /c $compile
    if ($LASTEXITCODE -ne 0) { throw 'Windows 运行库验收程序编译失败。' }
    & $probe $stageRuntime
    if ($LASTEXITCODE -ne 0) { throw "Windows 运行库激活验收失败（退出码 $LASTEXITCODE）。" }
    Remove-Item -LiteralPath $probe
}
function Build-WindowsTools {
    # 安装助手静态链接 CRT，可在程序文件复制前独立运行。
    $vswherePath = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    $vsRoot = & $vswherePath -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath | Select-Object -First 1
    $vcvars = Join-Path $vsRoot 'VC\Auxiliary\Build\vcvars64.bat'
    if (!(Test-Path -LiteralPath $vcvars)) { throw '未找到 C++ x64 编译环境。' }
    $helperSource = Join-Path $nodexRoot 'apps\windows\tools\install-shutdown.cpp'
    $helperCache = Join-Path $nodexRoot '.cache\installer-helper'
    New-Item -ItemType Directory -Path $helperCache -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $outputRoot 'tools') -Force | Out-Null
    $helperExe = Join-Path $outputRoot 'tools\nodex-installer-helper.exe'
    $helperObject = Join-Path $helperCache 'install-shutdown.obj'
    $compile = 'call "' + $vcvars + '" >nul && cl /nologo /utf-8 /std:c++20 /EHsc /MT /W4 /DUNICODE /D_UNICODE "' + $helperSource + '" /Fo:"' + $helperObject + '" /Fe:"' + $helperExe + '" /link /SUBSYSTEM:WINDOWS /ENTRY:wmainCRTStartup user32.lib advapi32.lib'
    & $env:ComSpec /d /s /c $compile
    if ($LASTEXITCODE -ne 0) { throw '安装安全退出辅助程序编译失败。' }
    $launcherSource = Join-Path $nodexRoot 'apps\windows\tools\launcher.cpp'
    $launcherObject = Join-Path $helperCache 'launcher.obj'
    $launcherResource = Join-Path $helperCache 'launcher.res'
    $launcherExe = Join-Path $outputRoot 'nodex.exe'
    $compileLauncher = 'call "' + $vcvars + '" >nul && rc /nologo /fo "' + $launcherResource + '" launcher.rc && cl /nologo /utf-8 /std:c++20 /EHsc /MT /W4 /DUNICODE /D_UNICODE "' + $launcherSource + '" /Fo:"' + $launcherObject + '" /Fe:"' + $launcherExe + '" "' + $launcherResource + '" /link /SUBSYSTEM:WINDOWS /ENTRY:wWinMainCRTStartup user32.lib shell32.lib'
    Push-Location (Split-Path -Parent $launcherSource)
    try { & $env:ComSpec /d /s /c $compileLauncher } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { throw 'Windows 入口程序编译失败。' }
    Test-StagedActivation $vcvars
}
Push-Location $nodexRoot
try {
    & pnpm install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { throw '依赖安装失败。' }
    if (!$SkipTests) {
        & pnpm typecheck
        if ($LASTEXITCODE -ne 0) { throw 'TypeScript 检查失败。' }
        & pnpm test
        if ($LASTEXITCODE -ne 0) { throw '客户端测试失败。' }
    }
    $versionArgs = if ($ReleaseVersion) { @('--reuse', $ReleaseVersion) } else { @() }
    $versionScript = Join-Path $nodexRoot 'scripts/prepare-version.mjs'
    $displayVersion = & node $versionScript @versionArgs
    if ($LASTEXITCODE -ne 0) { throw '无法准备本次 Windows 发布版本。' }
    $metadata = Get-Content -LiteralPath (Join-Path $nodexRoot 'native/core-adapter/release/version.json') -Raw | ConvertFrom-Json -AsHashtable
    if ($UpdateConfigFile) {
        $metadata.updateConfigSHA256 = (Get-FileHash -LiteralPath $UpdateConfigFile -Algorithm SHA256).Hash
    }
    $pinDirectory = Join-Path $workRoot 'update-signing'
    New-Item -ItemType Directory -Path $pinDirectory -Force | Out-Null
    if ($SigningThumbprint) {
        if ($SigningThumbprint -notmatch '^[0-9a-fA-F]{40}$') { throw 'Windows 发布证书指纹格式无效。' }
        # 客户端内置当前用户证书库中安装包签名证书的 SHA-256 指纹。
        $updateSigningCertificate = Get-Item -LiteralPath "Cert:\CurrentUser\My\$SigningThumbprint"
        $updateSigningPin = $updateSigningCertificate.GetCertHashString([Security.Cryptography.HashAlgorithmName]::SHA256)
        $metadata.windowsSigningCertificateSha256 = $updateSigningPin
        @(
            '#pragma once',
            ('inline constexpr wchar_t NodexWindowsUpdateCertificateSha256[] = L"{0}";' -f $updateSigningPin)
        ) | Set-Content -LiteralPath (Join-Path $pinDirectory 'WindowsUpdateSigningPin.h') -Encoding ascii
    }
    & (Join-Path $nodexRoot 'native\core-adapter\scripts\build-windows.ps1') -OutputDirectory (Join-Path $outputRoot 'core') -UpdateConfigFile $UpdateConfigFile -SkipTests:$SkipTests
    $bundleRoot = Join-Path $outputRoot 'resources\Bundle'
    New-Item -ItemType Directory -Path $bundleRoot,$stageRuntime -Force | Out-Null
    Push-Location $appRoot
    try {
        & pnpm exec react-native bundle --platform windows --dev false --entry-file index.js --bundle-output (Join-Path $bundleRoot 'index.windows.bundle') --assets-dest $bundleRoot --max-workers 4
        if ($LASTEXITCODE -ne 0) { throw 'Windows JS bundle 编译失败。' }
        $buildArguments = @(
            'windows\Windows\Windows.vcxproj', '/p:Configuration=Release', '/p:Platform=x64',
            "/p:WindowsTargetPlatformVersion=$WindowsSdkVersion", "/p:SolutionDir=$solutionRoot",
            "/p:SolutionPath=$(Join-Path $solutionRoot 'Windows.sln')", '/p:SolutionFileName=Windows.sln',
            "/p:OutDir=$nativeOutput/", "/p:NodexWindowsUpdatePinDirectory=$pinDirectory",
            '/p:UseBundle=false', '/p:NodexNativeTests=false', '/p:TargetName=nodex', '/m:4', '/v:minimal', '/nologo'
        )
        & $MSBuildPath @buildArguments /t:Restore
        if ($LASTEXITCODE -ne 0) { throw 'Windows NuGet 恢复失败。' }
        & $MSBuildPath @buildArguments
        if ($LASTEXITCODE -ne 0) { throw 'Windows 原生程序编译失败。' }
        Copy-Item -LiteralPath (Join-Path $nativeOutput 'resources\editor') -Destination (Join-Path $outputRoot 'resources') -Force -Recurse
        # 自包含 Windows App SDK 依赖完整的运行时和语言目录。
        & robocopy $nativeOutput $stageRuntime /E /XF *.pdb *.lib *.exp *.ilk *.iobj *.ipdb nodex-native-test.exe /XD sourcemaps Bundle config resources /NFL /NDL /NJH /NJS
        if ($LASTEXITCODE -ge 8) { throw 'Windows 运行目录整理失败。' }
    } finally { Pop-Location }
    Build-WindowsTools
    $licensesRoot = Join-Path $outputRoot 'licenses'
    New-Item -ItemType Directory -Path $licensesRoot -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $nodexRoot 'LICENSE') -Destination $licensesRoot -Force
    Copy-Item -LiteralPath (Join-Path $nodexRoot 'THIRD_PARTY_NOTICES.md') -Destination $licensesRoot -Force
    Copy-Item -LiteralPath (Join-Path $nodexRoot 'THIRD_PARTY_LICENSES') -Destination $licensesRoot -Recurse -Force
    # 服务图标和来源说明一同分发。
    Copy-Item -LiteralPath (Join-Path $nodexRoot 'packages\ui\src\assets\services\LICENSE.md') -Destination (Join-Path $licensesRoot 'THIRD_PARTY_LICENSES\service-icons-LICENSE.md') -Force
    # 暂存运行时的版本必须与工作区的发布版本一致。
    & node $versionScript --reuse $displayVersion
    if ($LASTEXITCODE -ne 0) { throw '构建期间工作区发布版本发生变化，请重新构建。' }
    Assert-BuildDirectory $stageRuntime $outputRoot
    if (Test-Path -LiteralPath $runtimeRoot) {
        Assert-BuildDirectory $runtimeRoot $outputRoot
        [IO.Directory]::Move($runtimeRoot, $previousRuntime)
    }
    try { [IO.Directory]::Move($stageRuntime, $runtimeRoot) } catch {
        if (Test-Path -LiteralPath $previousRuntime) { [IO.Directory]::Move($previousRuntime, $runtimeRoot) }
        throw
    }
    if (Test-Path -LiteralPath $previousRuntime) {
        Assert-BuildDirectory $previousRuntime $outputRoot
        Remove-Item -LiteralPath $previousRuntime -Recurse -Force
    }
    $metadata | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $outputRoot 'resources/release.json') -Encoding utf8NoBOM
    $global:LASTEXITCODE = 0
    Write-Output "构建完成：$(Join-Path $outputRoot 'nodex.exe')"
} finally {
    foreach ($item in @(@($stageRuntime, $outputRoot), @($workRoot, (Join-Path $nodexRoot '.cache')))) {
        if (Test-Path -LiteralPath $item[0]) {
            Assert-BuildDirectory $item[0] $item[1]
            Remove-Item -LiteralPath $item[0] -Recurse -Force
        }
    }
    Pop-Location
}
if (!$RuntimeOnly) {
    & (Join-Path $PSScriptRoot 'build-installer.ps1') -CompilerPath $InstallerCompilerPath -RuntimeDirectory $outputRoot `
        -UpdateConfigFile $UpdateConfigFile -SigningThumbprint $SigningThumbprint
}
