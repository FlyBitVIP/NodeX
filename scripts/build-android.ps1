param(
    [string]$ReleaseVersion,
    [string]$SdkDirectory = "$env:LOCALAPPDATA\Android\Sdk",
    [string]$JavaHome,
    [string]$UpdateConfigFile = $env:NODEX_UPDATE_CONFIG_FILE,
    [string]$ManifestSigningKey = $env:NODEX_UPDATE_SIGNING_KEY_FILE,
    [string]$ManifestKeyID = $env:NODEX_UPDATE_KEY_ID,
    [string]$SigningKeystore = $env:NODEX_ANDROID_SIGNING_KEYSTORE,
    [string]$SigningKeyAlias = $env:NODEX_ANDROID_SIGNING_KEY_ALIAS,
    [string[]]$GradleArguments = @(),
    [switch]$UseDebugSigning
)
# ReleaseVersion 指定跨平台共用的版本，未指定时生成新版本。
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$android = Join-Path $root 'apps/mobile/android'

function Find-AndroidJavaHome {
    param([string]$Requested, [string]$AndroidDirectory)
    if (!$Requested) { $Requested = $env:NODEX_ANDROID_JAVA_HOME }
    $candidates = if ($Requested) { @($Requested) } else {
        @(
            $env:JAVA_HOME
            Get-ChildItem -LiteralPath (Join-Path $AndroidDirectory '.gradle/nodex-tools') -Directory -Filter 'jdk-*' -ErrorAction SilentlyContinue |
                Sort-Object LastWriteTime -Descending | Select-Object -ExpandProperty FullName
            Join-Path $env:LOCALAPPDATA 'Programs/Android Studio/jbr'
            Join-Path $env:ProgramFiles 'Android/Android Studio/jbr'
        )
    }
    foreach ($candidate in $candidates) {
        if (!$candidate) { continue }
        $fullPath = [IO.Path]::GetFullPath($candidate)
        $javaPath = Join-Path $fullPath 'bin/java.exe'
        if (!(Test-Path -LiteralPath $javaPath -PathType Leaf) -or
            !(Test-Path -LiteralPath (Join-Path $fullPath 'bin/javac.exe') -PathType Leaf)) { continue }
        # Gradle 8.14 与 Android 插件共同支持 JDK 17–24。
        $version = & $javaPath -version 2>&1 | Out-String
        if ($LASTEXITCODE -eq 0 -and $version -match '(?m)^(?:openjdk|java) version "(\d+)' -and
            [int]$Matches[1] -in (17..24)) { return $fullPath }
    }
    throw '未找到兼容的 Android 构建 JDK。请安装 JDK 17，并用 -JavaHome 或 NODEX_ANDROID_JAVA_HOME 指向它。当前 Gradle 8.14 不兼容 Android Studio 的 JDK 25。'
}

$JavaHome = Find-AndroidJavaHome -Requested $JavaHome -AndroidDirectory $android
if (!$UpdateConfigFile) {
    $localConfig = Join-Path $PSScriptRoot 'update-config.local.json'
    if (Test-Path -LiteralPath $localConfig -PathType Leaf) { $UpdateConfigFile = $localConfig }
}
if ($UpdateConfigFile) {
    $UpdateConfigFile = [IO.Path]::GetFullPath($UpdateConfigFile)
    if (!(Test-Path -LiteralPath $UpdateConfigFile -PathType Leaf)) { throw 'Android 更新公钥配置文件不存在。' }
}

# 正式发布分别使用 APK 签名证书和 Ed25519 清单密钥。
# 调试包和未签名包的输出目录与正式发布目录隔离。
$publish = !$UseDebugSigning -and [bool]($ManifestSigningKey -or $SigningKeystore -or $SigningKeyAlias)
if ($publish) {
    if (!$UpdateConfigFile -or !$ManifestSigningKey -or !$SigningKeystore -or !$SigningKeyAlias -or
        !$env:NODEX_ANDROID_STORE_PASSWORD -or !$env:NODEX_ANDROID_KEY_PASSWORD) {
        throw '正式 Android 发布需要更新公钥配置、清单签名私钥、APK 签名密钥库、别名及两项签名密码。'
    }
    $ManifestSigningKey = [IO.Path]::GetFullPath($ManifestSigningKey)
    $SigningKeystore = [IO.Path]::GetFullPath($SigningKeystore)
    foreach ($signingFile in @($ManifestSigningKey, $SigningKeystore)) {
        if (!(Test-Path -LiteralPath $signingFile -PathType Leaf)) { throw 'Android 发布签名文件不存在。' }
    }
    if ($SigningKeystore -eq (Join-Path $android 'app/debug.keystore')) { throw '正式发布不能使用内置调试密钥库。' }
    $java = Join-Path $JavaHome 'bin/java.exe'
    $configHash = (Get-FileHash -LiteralPath $UpdateConfigFile -Algorithm SHA256).Hash
    $buildTools = Get-ChildItem -LiteralPath (Join-Path $SdkDirectory 'build-tools') -Directory |
        Where-Object { $_.Name -match '^\d+\.\d+\.\d+$' -and (Test-Path -LiteralPath (Join-Path $_.FullName 'lib/apksigner.jar') -PathType Leaf) } |
        Sort-Object { [version]$_.Name } -Descending |
        Select-Object -First 1
    if (!(Test-Path -LiteralPath $java -PathType Leaf) -or !$buildTools) { throw 'Android 发布签名需要 JDK 和 Android SDK Build Tools 中的 apksigner。' }
    $apkSigner = Join-Path $buildTools.FullName 'lib/apksigner.jar'
}
$script = Join-Path $PSScriptRoot 'prepare-version.mjs'
$versionArgs = if ($ReleaseVersion) { @('--reuse', $ReleaseVersion) } else { @() }
$display = & node $script @versionArgs
if ($LASTEXITCODE -ne 0) { throw '无法准备本次 Android 发布版本。' }
& (Join-Path $root 'native/core-adapter/scripts/build-android.ps1') -SdkDirectory $SdkDirectory -JavaHome $JavaHome -UpdateConfigFile $UpdateConfigFile
$oldJava = $env:JAVA_HOME
$oldSdk = $env:ANDROID_HOME
Push-Location $android
try {
    $env:JAVA_HOME = $JavaHome
    $env:ANDROID_HOME = $SdkDirectory
    $arguments = @(':app:assembleRelease', '-PnodexReleaseApks=true')
    if ($UseDebugSigning) { $arguments += '-PnodexUseDebugSigning=true' }
    & ./gradlew.bat @arguments @GradleArguments
    if ($LASTEXITCODE -ne 0) { throw 'Android APK 编译失败。' }
} finally {
    Pop-Location
    $env:JAVA_HOME = $oldJava
    $env:ANDROID_HOME = $oldSdk
}
& node $script --reuse $display
if ($LASTEXITCODE -ne 0) { throw '构建期间工作区发布版本发生变化，请重新构建。' }
$gradleOutput = Join-Path $android 'app/build/outputs/apk/release'
$outputMetadata = Get-Content -LiteralPath (Join-Path $gradleOutput 'output-metadata.json') -Raw | ConvertFrom-Json
$releaseJSON = Get-Content -LiteralPath (Join-Path $root 'native/core-adapter/release/version.json') -Raw
$release = $releaseJSON | ConvertFrom-Json
if ($release.display -ne $display -or $outputMetadata.applicationId -ne 'com.nodex') {
    throw 'APK 版本或应用 ID 与当前发布配置不一致。'
}
$geoSeed = Get-Content -LiteralPath (Join-Path $root 'native/core-adapter/geo-seed/source.json') -Raw | ConvertFrom-Json
$architectures = @('arm64-v8a', 'x86_64', 'arm64-x86_64')
$releaseArchs = @{ 'arm64-v8a' = 'arm64'; 'x86_64' = 'amd64'; 'arm64-x86_64' = 'universal' }
$sources = @{}
foreach ($apk in $outputMetadata.elements) {
    if ($apk.versionCode -ne $release.build -or $apk.versionName -ne $display) { throw 'APK 版本与当前发布版本不一致。' }
    if ($apk.outputFile -notmatch '^[a-zA-Z0-9_.-]+\.apk$') { throw 'Gradle 生成的 APK 文件名无效。' }
    $filters = @($apk.filters)
    if ($filters.Count -eq 0) {
        $abi = 'arm64-x86_64'
    } elseif ($filters.Count -eq 1 -and $filters[0].filterType -eq 'ABI' -and $filters[0].value -in @('arm64-v8a', 'x86_64')) {
        $abi = $filters[0].value
    } else {
        throw "APK 架构异常：$($apk.outputFile)"
    }
    if ($sources.ContainsKey($abi)) { throw "APK 架构重复：$abi" }
    $sources[$abi] = (Get-Item -LiteralPath (Join-Path $gradleOutput $apk.outputFile)).FullName
    # 通用 APK 中每个 ABI 都必须包含对应的内核库，否则应用安装后无法启动。
    $expectedAbis = if ($abi -eq 'arm64-x86_64') { @('arm64-v8a', 'x86_64') } else { @($abi) }
    $archive = [IO.Compression.ZipFile]::OpenRead($sources[$abi])
    try {
        $packagedAbis = @($archive.Entries | ForEach-Object { if ($_.FullName -match '^lib/([^/]+)/[^/]+\.so$') { $Matches[1] } } | Sort-Object -Unique)
        if (Compare-Object -ReferenceObject @($expectedAbis) -DifferenceObject $packagedAbis) { throw "APK 内的原生架构不匹配：$abi" }
        foreach ($expectedAbi in $expectedAbis) {
            foreach ($library in @('libgojni.so', 'libreactnative.so')) {
                if (!$archive.GetEntry("lib/$expectedAbi/$library")) { throw "APK 缺少原生库：$expectedAbi/$library" }
            }
        }
        foreach ($file in $geoSeed.files) {
            if (!$archive.GetEntry("assets/geo-seed/$($file.name).seed")) { throw "APK 缺少离线地理资源：$($file.name)" }
        }
    } finally {
        $archive.Dispose()
    }
}
if ($sources.Count -ne $architectures.Count) { throw '构建未完整生成 ARM64、x86-64 和通用 APK。' }
if (!$publish) {
    $directory = New-Item -ItemType Directory -Path (Join-Path $root '.cache/android-packages') -Force
    $suffix = if ($UseDebugSigning) { '-local-test' } else { '-unsigned' }
    Write-Warning '本地 Android 构建，输出到 .cache/android-packages；正式发布需要 APK 签名及更新清单签名配置。'
    foreach ($abi in $architectures) {
        $name = "nodex-android-$($releaseArchs[$abi])$suffix.apk"
        $path = Join-Path $directory.FullName $name
        Copy-Item -LiteralPath $sources[$abi] -Destination $path -Force
        $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
        "$hash  $name" | Set-Content -LiteralPath "$path.sha256" -Encoding utf8NoBOM
        Write-Output $path
    }
    return
}

function Get-ApkSignerDigest {
    param([string]$Path)
    $certificates = & $java -jar $apkSigner verify --print-certs $Path
    if ($LASTEXITCODE -ne 0) { throw 'APK 签名验证失败。' }
    # 同一证书可能出现在多种签名方案中，按指纹去重。
    $signers = @($certificates |
        Select-String -Pattern '^(?:Signer #\d+|V\d+(?:\.\d+)? Signer(?: #\d+)?:) certificate SHA-256 digest: ([a-fA-F0-9]{64})\s*$' |
        ForEach-Object { $_.Matches[0].Groups[1].Value.ToLowerInvariant() } |
        Sort-Object -Unique)
    if ($signers.Count -ne 1) { throw 'APK 必须有且仅有一个有效发布证书。' }
    return $signers[0]
}

# 所有架构的安装包验签通过后才更新发布目录。
$stage = Join-Path $root ('.cache/android-release-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null
try {
    $versionSnapshot = Join-Path $stage 'version.json'
    [IO.File]::WriteAllText($versionSnapshot, $releaseJSON)
    $publisher = ''
    $packageArguments = @()
    foreach ($abi in $architectures) {
        $arch = $releaseArchs[$abi]
        $path = Join-Path $stage "nodex-android-$arch.apk"
        # apksigner 从环境变量读取口令。
        & $java -jar $apkSigner sign --ks $SigningKeystore --ks-key-alias $SigningKeyAlias `
            --ks-pass env:NODEX_ANDROID_STORE_PASSWORD --key-pass env:NODEX_ANDROID_KEY_PASSWORD --out $path $sources[$abi]
        if ($LASTEXITCODE -ne 0) { throw "APK 签名失败：$arch" }
        $digest = Get-ApkSignerDigest $path
        if ($publisher -and $publisher -ne $digest) { throw '双架构与通用 APK 使用的发布证书不一致。' }
        $publisher = $digest
        $packageArguments += '--package', "$arch=$path"
    }
    $previousAPK = Join-Path $root 'dist/releases/nodex-android-arm64.apk'
    if ((Test-Path -LiteralPath $previousAPK -PathType Leaf) -and (Get-ApkSignerDigest $previousAPK) -ne $publisher) {
        throw 'APK 证书与上一次发布不一致，已安装用户无法覆盖更新。'
    }
    if ((Get-FileHash -LiteralPath $UpdateConfigFile -Algorithm SHA256).Hash -ne $configHash) {
        throw '构建期间更新公钥配置发生变化，请重新构建。'
    }
    $releaseArguments = @('--platform', 'android', '--version-file', $versionSnapshot, '--config',
        $UpdateConfigFile, '--signing-key', $ManifestSigningKey, '--publisher', $publisher)
    if ($ManifestKeyID) { $releaseArguments += '--key-id', $ManifestKeyID }
    & node (Join-Path $PSScriptRoot 'write-dist-release.mjs') @releaseArguments @packageArguments
    if ($LASTEXITCODE -ne 0) { throw 'Android 发布目录更新失败。' }
} finally {
    $resolved = (Resolve-Path -LiteralPath $stage).Path
    if ($resolved -ne $stage -or $resolved -notlike "$root\.cache\android-release-*" -or
        ((Get-Item -LiteralPath $resolved -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Android 签名暂存目录超出预期范围，停止清理。'
    }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
