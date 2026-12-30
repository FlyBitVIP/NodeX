param(
    [Parameter(Mandatory)][ValidateSet('Windows', 'Android', 'Linux', 'macOS', 'iOS')][string]$Platform,
    [Parameter(Mandatory)][scriptblock]$Command,
    [string]$SigningDirectory = (Join-Path $PSScriptRoot '../.release-signing')
)

$ErrorActionPreference = 'Stop'
$directory = (Resolve-Path -LiteralPath $SigningDirectory).Path
$shared = Join-Path $directory 'shared'
$platformDirectory = Join-Path $directory $Platform.ToLowerInvariant()
# 仅在共享目录和平台目录都不存在时使用平铺布局。
if (!(Test-Path -LiteralPath $shared) -and !(Test-Path -LiteralPath $platformDirectory)) {
    $shared = $directory
    $platformDirectory = $directory
}
function Read-SigningValue([string]$Name) {
    (Get-Content -LiteralPath (Join-Path $platformDirectory $Name) -Raw).Trim()
}
function Read-SigningPassword([string]$Name) {
    $secret = Read-SigningValue $Name | ConvertTo-SecureString
    [Net.NetworkCredential]::new('', $secret).Password
}

# 签名参数仅在构建进程中生效，口令由当前 Windows 用户解密。
$variables = @{
    NODEX_UPDATE_CONFIG_FILE = (Get-Item -LiteralPath (Join-Path $shared 'update-config.json')).FullName
    NODEX_UPDATE_SIGNING_KEY_FILE = (Get-Item -LiteralPath (Join-Path $shared 'nodex-manifest-ed25519.key')).FullName
}
switch ($Platform) {
    'Windows' {
        $thumbprint = Read-SigningValue 'windows-thumbprint.txt'
        $certificate = Join-Path $platformDirectory 'nodex-windows.cer'
        if (Test-Path -LiteralPath $certificate) {
            $public = [Security.Cryptography.X509Certificates.X509Certificate2]::new($certificate)
            if ($public.Thumbprint -ne $thumbprint) { throw 'Windows 证书和发布指纹不一致。' }
        }
        $current = Get-Item -LiteralPath "Cert:\CurrentUser\My\$thumbprint" -ErrorAction SilentlyContinue
        if (!$current -or !$current.HasPrivateKey) {
            $pfx = Join-Path $platformDirectory 'nodex-windows.pfx'
            $password = Read-SigningValue 'windows-password.dpapi' | ConvertTo-SecureString
            $probe = [Security.Cryptography.X509Certificates.X509Certificate2]::new(
                $pfx, $password, [Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet)
            try {
                if (!$probe.HasPrivateKey -or $probe.Thumbprint -ne $thumbprint) { throw 'Windows PFX 与发布指纹不一致。' }
                Import-PfxCertificate -FilePath $pfx -Password $password -CertStoreLocation 'Cert:\CurrentUser\My' | Out-Null
            } finally { $probe.Dispose() }
        }
        $variables.NODEX_WINDOWS_SIGNING_THUMBPRINT = $thumbprint
    }
    'Android' {
        $variables.NODEX_ANDROID_SIGNING_KEYSTORE = (Get-Item -LiteralPath (Join-Path $platformDirectory 'nodex-android.p12')).FullName
        $variables.NODEX_ANDROID_SIGNING_KEY_ALIAS = 'nodex'
        $variables.NODEX_ANDROID_STORE_PASSWORD = Read-SigningPassword 'android-password.dpapi'
        $variables.NODEX_ANDROID_KEY_PASSWORD = $variables.NODEX_ANDROID_STORE_PASSWORD
    }
    'Linux' {
        $variables.NODEX_LINUX_SIGNING_KEY = Read-SigningValue 'linux-fingerprint.txt'
        $variables.NODEX_LINUX_GPG_PASSPHRASE = Read-SigningPassword 'linux-password.dpapi'
        $keyring = (Get-Item -LiteralPath (Join-Path $platformDirectory 'linux-gnupg')).FullName
        $gitGpg = 'C:/Program Files/Git/usr/bin/gpg.exe'
        if (Test-Path -LiteralPath $gitGpg) {
            # Git for Windows 自带的 GnuPG 使用 POSIX 路径。
            $variables.NODEX_LINUX_GPG = $gitGpg
            $variables.NODEX_LINUX_GPG_HOME = '/' + $keyring.Substring(0, 1).ToLowerInvariant() + ($keyring.Substring(2) -replace '\\', '/')
        } else {
            $variables.NODEX_LINUX_GPG_HOME = $keyring
        }
        # linux-passphrase-crlf 标记表示末尾的 CR 属于口令。
        if (Test-Path -LiteralPath (Join-Path $platformDirectory 'linux-passphrase-crlf')) {
            $variables.NODEX_LINUX_GPG_PASSPHRASE += "`r"
        }
    }
    'macOS' {
        $variables.NODEX_MACOS_BUNDLE_ID = 'app.nodex.client.macos'
        if (Test-Path -LiteralPath (Join-Path $platformDirectory 'config.json')) {
            $config = Read-SigningValue 'config.json' | ConvertFrom-Json
            if ($config.bundleId) { $variables.NODEX_MACOS_BUNDLE_ID = $config.bundleId }
        }
        $variables.NODEX_MACOS_PUBLISHER = 'nodex-standalone'
    }
    'iOS' {
        $config = Read-SigningValue 'config.json' | ConvertFrom-Json
        $variables.NODEX_SIGNING_DIRECTORY = $directory
        $variables.NODEX_TEAM_ID = $config.teamId
        $prefix = 'NODEX_' + $Platform.ToUpperInvariant()
        $variables[$prefix + '_BUNDLE_ID'] = $config.bundleId
        $variables[$prefix + '_CERTIFICATE_SHA1'] = $config.certificateSHA1
    }
}

$previous = @{}
try {
    foreach ($name in $variables.Keys) {
        $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        [Environment]::SetEnvironmentVariable($name, $variables[$name], 'Process')
    }
    $global:LASTEXITCODE = 0
    & $Command
    if ($LASTEXITCODE -ne 0) { throw "Nodex $Platform 发布命令失败，退出码 $LASTEXITCODE。" }
} finally {
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
}
