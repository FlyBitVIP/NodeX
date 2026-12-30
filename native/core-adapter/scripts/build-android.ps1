param(
    [string]$SdkDirectory = "$env:LOCALAPPDATA\Android\Sdk",
    [string]$NdkVersion = '28.2.13676358',
    [string]$JavaHome = "$env:LOCALAPPDATA\Programs\Android Studio\jbr",
    [string]$Targets = 'android/arm64,android/amd64',
    [string]$OutputPath,
    [string]$UpdateConfigFile
)
$ErrorActionPreference = 'Stop'
$adapterRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$nodexRoot = [IO.Path]::GetFullPath((Join-Path $adapterRoot '..\..'))
if (!$OutputPath) { $OutputPath = Join-Path $nodexRoot 'apps\mobile\android\app\libs\nodex-core.aar' }
$OutputPath = [IO.Path]::GetFullPath($OutputPath)
$encodedUpdateConfig = ''
if ($UpdateConfigFile) {
    $UpdateConfigFile = [IO.Path]::GetFullPath($UpdateConfigFile)
    $encodedUpdateConfig = & node (Join-Path $nodexRoot 'scripts\read-update-public-config.mjs') $UpdateConfigFile
    if ($LASTEXITCODE -ne 0 -or !$encodedUpdateConfig) { throw '公开更新配置校验失败，停止打包。' }
}
$toolRoot = Join-Path $nodexRoot '.cache\gomobile-bin'
New-Item -ItemType Directory -Path $toolRoot -Force | Out-Null
New-Item -ItemType Directory -Path (Split-Path -Parent $OutputPath) -Force | Out-Null
if (!(Test-Path -LiteralPath (Join-Path $JavaHome 'bin\javac.exe'))) { throw "缺少 JDK：$JavaHome" }
if (!(Test-Path -LiteralPath (Join-Path $SdkDirectory "ndk\$NdkVersion"))) { throw "缺少 NDK $NdkVersion" }
$previousEnvironment = @{}
foreach ($variableName in @('PATH', 'JAVA_HOME', 'JDK_JAVAC_OPTIONS', 'ANDROID_HOME', 'ANDROID_NDK_HOME', 'CGO_ENABLED', 'GOOS', 'GOARCH', 'GOWORK', 'TMP', 'TEMP')) { $previousEnvironment[$variableName] = [Environment]::GetEnvironmentVariable($variableName, 'Process') }
Push-Location $adapterRoot
try {
    $env:GOOS = ''; $env:GOARCH = ''; $env:CGO_ENABLED = '0'; $env:GOWORK = 'off'
    & node (Join-Path $PSScriptRoot 'prepare-mihomo.mjs')
    if ($LASTEXITCODE -ne 0) { throw 'Mihomo 内核源码准备失败。' }
    $bindingTemp = Join-Path $nodexRoot '.cache\gomobile-tmp'
    New-Item -ItemType Directory -Path $bindingTemp -Force | Out-Null
    $env:TMP = $bindingTemp; $env:TEMP = $bindingTemp
    $env:JAVA_HOME = $JavaHome
    # gobind 生成的 Java 源码使用 UTF-8 编码，javac 需使用相同字符集。
    $env:JDK_JAVAC_OPTIONS = ("$env:JDK_JAVAC_OPTIONS -encoding UTF-8").Trim()
    $env:ANDROID_HOME = $SdkDirectory
    $env:ANDROID_NDK_HOME = Join-Path $SdkDirectory "ndk\$NdkVersion"
    $env:CGO_ENABLED = '1'
    $env:PATH = "$toolRoot;$(Join-Path $JavaHome 'bin');$env:PATH"
    & go build -o "$toolRoot\" golang.org/x/mobile/cmd/gomobile golang.org/x/mobile/cmd/gobind
    if ($LASTEXITCODE -ne 0) { throw 'gomobile 工具编译失败。' }
    & node (Join-Path $PSScriptRoot 'prepare-geo.mjs') (Join-Path $adapterRoot 'mobile\assets\geo-seed')
    if ($LASTEXITCODE -ne 0) { throw '离线地理资源准备失败，停止打包。' }
    $linkFlags = '-s -w'
    if ($encodedUpdateConfig) { $linkFlags += " -X nodex/core-adapter/updater.PublicConfigBase64=$encodedUpdateConfig" }
    # cmfa 模式下，VPN 授权、文件描述符和物理网络 DNS 由 Android 宿主提供。
    $bindArguments = @('bind', "-target=$Targets", '-androidapi=24', '-javapkg=io.nodex.core', '-tags=with_gvisor,cmfa', "-ldflags=$linkFlags", '-o', $OutputPath, './mobile')
    & "$toolRoot\gomobile.exe" @bindArguments
    if ($LASTEXITCODE -ne 0) { throw 'Android AAR 编译失败。' }
    Write-Output $OutputPath
} finally {
    foreach ($variableName in $previousEnvironment.Keys) { [Environment]::SetEnvironmentVariable($variableName, $previousEnvironment[$variableName], 'Process') }
    Pop-Location
}
