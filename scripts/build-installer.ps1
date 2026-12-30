param(
    [string]$CompilerPath,
    [string]$RuntimeDirectory,
    [string]$UpdateConfigFile = $env:NODEX_UPDATE_CONFIG_FILE,
    [string]$ManifestSigningKey = $env:NODEX_UPDATE_SIGNING_KEY_FILE,
    [string]$ManifestKeyID = $env:NODEX_UPDATE_KEY_ID,
    [string]$SigningThumbprint = $env:NODEX_WINDOWS_SIGNING_THUMBPRINT,
    [string]$SignToolPath
)
$ErrorActionPreference = 'Stop'
$nodexRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if (!$RuntimeDirectory) { $RuntimeDirectory = Join-Path $nodexRoot '.cache\windows-runtime' }
$RuntimeDirectory = [IO.Path]::GetFullPath($RuntimeDirectory)
if (!$CompilerPath) {
    $localCompiler = Join-Path $nodexRoot '.cache\tools\inno\ISCC.exe'
    if (Test-Path -LiteralPath $localCompiler) { $CompilerPath = $localCompiler }
    else { $CompilerPath = (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source }
}
if (!$CompilerPath -or !(Test-Path -LiteralPath $CompilerPath)) { throw '请安装 Inno Setup 6/7，并通过 -CompilerPath 指定 ISCC.exe。' }
$publish = [bool]($UpdateConfigFile -or $ManifestSigningKey -or $SigningThumbprint)
if ($publish) {
    if (!$UpdateConfigFile -or !$ManifestSigningKey -or $SigningThumbprint -notmatch '^[0-9a-fA-F]{40}$') {
        throw '发布 Windows 安装包需要同时指定更新公钥配置、清单签名密钥和 Authenticode 证书指纹。'
    }
    $UpdateConfigFile = (Resolve-Path -LiteralPath $UpdateConfigFile).Path
    $ManifestSigningKey = (Resolve-Path -LiteralPath $ManifestSigningKey).Path
    $null = & node (Join-Path $PSScriptRoot 'read-update-public-config.mjs') $UpdateConfigFile
    if ($LASTEXITCODE -ne 0) { throw '无法读取发布公钥配置。' }
    if (!$SignToolPath) {
        $sdkBin = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits/10/bin'
        $SignToolPath = Get-ChildItem -LiteralPath $sdkBin -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -match '^10\.\d+\.\d+\.\d+$' } |
            Sort-Object { [version]$_.Name } -Descending |
            ForEach-Object { Join-Path $_.FullName 'x64/signtool.exe' } |
            Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    }
    if (!$SignToolPath -or !(Test-Path -LiteralPath $SignToolPath -PathType Leaf)) { throw '未找到 SignTool。' }
}
$requiredFiles = @(
    'nodex.exe', 'app\nodex.exe', 'app\Microsoft.ReactNative.dll', 'core\nodex-corehost.exe',
    # RNW 的三个 VC++ 转发库和对应的桌面实现必须与宿主位于同一目录。
    'app\msvcp140_app.dll', 'app\vcruntime140_app.dll', 'app\vcruntime140_1_app.dll',
    'app\msvcp140.dll', 'app\vcruntime140.dll', 'app\vcruntime140_1.dll',
    'tools\nodex-installer-helper.exe', 'resources\Bundle\index.windows.bundle', 'resources\release.json',
    # 订阅编辑器按需加载本地页面、独立 worker 和 Schema。
    'resources\editor\index.html', 'resources\editor\editor.js', 'resources\editor\editor.css',
    'resources\editor\editor.worker.js', 'resources\editor\yaml.worker.js', 'resources\editor\meta-json-schema.json',
    'licenses\LICENSE', 'licenses\THIRD_PARTY_NOTICES.md', 'licenses\THIRD_PARTY_LICENSES\service-icons-LICENSE.md'
)
foreach ($required in $requiredFiles) {
    if (!(Test-Path -LiteralPath (Join-Path $RuntimeDirectory $required))) { throw "发布文件缺失：$required；请先构建 Windows。" }
}
$versionFile = Join-Path $RuntimeDirectory 'resources\release.json'
$release = Get-Content -LiteralPath $versionFile -Raw | ConvertFrom-Json
if ($publish -and $release.updateConfigSHA256 -ne (Get-FileHash -LiteralPath $UpdateConfigFile -Algorithm SHA256).Hash) {
    throw '此运行目录未使用当前更新公钥配置编译，请重新构建 Windows。'
}
if ($publish) {
    $updateSigningCertificate = Get-Item -LiteralPath "Cert:\CurrentUser\My\$SigningThumbprint"
    $updateSigningPin = $updateSigningCertificate.GetCertHashString([Security.Cryptography.HashAlgorithmName]::SHA256)
    if ($release.windowsSigningCertificateSha256 -ne $updateSigningPin) {
        throw '此运行目录内置的更新证书与安装包签名证书不一致，请重新构建 Windows。'
    }
}
$appVersion = $release.display
if ($appVersion -notmatch '^v\d{4}\.\d{4}\.\d{6}$' -or $release.windowsVersion -notmatch '^\d+(\.\d+){3}$' -or
    (Get-Item -LiteralPath (Join-Path $RuntimeDirectory 'app\nodex.exe')).VersionInfo.ProductVersion -ne $appVersion -or
    (Get-Item -LiteralPath (Join-Path $RuntimeDirectory 'nodex.exe')).VersionInfo.ProductVersion -ne $appVersion) {
    throw 'Windows 运行目录中的版本记录与可执行文件不一致。'
}
$output = Join-Path $nodexRoot '.cache/windows-packages'
New-Item -ItemType Directory -Path $output -Force | Out-Null
$stageId = '.installer-' + [guid]::NewGuid().ToString('N')
$stage = Join-Path $output $stageId
New-Item -ItemType Directory -Path $stage -ErrorAction Stop | Out-Null
$name = 'nodex-windows-amd64-setup.exe'
$installer = Join-Path $stage $name
function Protect-ReleaseExecutable([string]$File) {
    $fileName = [IO.Path]::GetFileName($File)
    & $SignToolPath sign /s My /sha1 $SigningThumbprint /fd SHA256 $File
    if ($LASTEXITCODE -ne 0) { throw "$fileName 的 Authenticode 签名失败。" }
    $signature = Get-AuthenticodeSignature -LiteralPath $File
    $signer = $signature.SignerCertificate
    # 自签名证书可能不受系统根证书库信任，宿主独立校验文件签名、证书用途和内置指纹。
    if (!$signer -or $signer.GetCertHashString([Security.Cryptography.HashAlgorithmName]::SHA256) -ne $updateSigningPin -or
        ($signature.Status -ne 'Valid' -and
            ($signer.Subject -ne $signer.Issuer -or $signature.Status -notin @('NotTrusted', 'UnknownError')))) {
        throw "$fileName 的签名证书核验失败。"
    }
    # 宿主验签模式同时检测正确和错误的发布者，不启动界面或安装程序。
    foreach ($identity in @($publisher, "$publisher-invalid")) {
        $start = [Diagnostics.ProcessStartInfo]::new((Join-Path $RuntimeDirectory 'app/nodex.exe'))
        $start.UseShellExecute = $false
        $start.ArgumentList.Add('--verify-update-package')
        $start.ArgumentList.Add($File)
        $start.ArgumentList.Add($identity)
        $process = [Diagnostics.Process]::Start($start)
        try {
            if (!$process.WaitForExit(60000) -or $process.ExitCode -ne [int]($identity -ne $publisher)) {
                throw "客户端未通过 $fileName 的签名验收，已停止发布。"
            }
        } finally { $process.Dispose() }
    }
}

try {
    $coreHostFile = Join-Path $RuntimeDirectory 'core/nodex-corehost.exe'
    if ($publish) {
        $publisher = $updateSigningCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
        # RuntimeDirectory 可能指向已有安装目录，签名仅作用于打包副本。
        $signedCoreHost = Join-Path $stage 'nodex-corehost.exe'
        Copy-Item -LiteralPath $coreHostFile -Destination $signedCoreHost -ErrorAction Stop
        Protect-ReleaseExecutable $signedCoreHost
        $coreHostFile = $signedCoreHost
    }
    & $CompilerPath "/O$stage" "/DAppVersion=$appVersion" "/DNumericVersion=$($release.windowsVersion)" "/DRuntimeDirectory=$RuntimeDirectory" "/DCoreHostFile=$coreHostFile" (Join-Path $PSScriptRoot 'windows-installer.iss')
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $installer -PathType Leaf)) { throw '安装包编译失败。' }
    if ($publish) {
        Protect-ReleaseExecutable $installer
        $keyArguments = if ($ManifestKeyID) { @('--key-id', $ManifestKeyID) } else { @() }
        & node (Join-Path $PSScriptRoot 'write-dist-release.mjs') --platform windows --version-file $versionFile --config $UpdateConfigFile --signing-key $ManifestSigningKey @keyArguments --publisher $publisher --package "amd64=$installer"
        if ($LASTEXITCODE -ne 0) { throw 'Windows 安装包与签名清单发布失败。' }
    } else {
        $localInstaller = Join-Path $output $name
        Move-Item -LiteralPath $installer -Destination $localInstaller -Force
        Write-Output "本地开发安装包：$localInstaller"
    }
} finally {
    $checkedStage = (Resolve-Path -LiteralPath $stage -ErrorAction Stop).Path
    if ($checkedStage -ne [IO.Path]::GetFullPath((Join-Path $output $stageId)) -or
        ((Get-Item -LiteralPath $checkedStage).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw '安装包暂存路径超出预期范围。'
    }
    Remove-Item -LiteralPath $checkedStage -Recurse -Force
}
