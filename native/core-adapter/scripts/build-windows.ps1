param(
    [ValidateSet('amd64', 'arm64')][string]$Arch = 'amd64',
    [string]$OutputDirectory,
    [string]$UpdateConfigFile,
    [switch]$SkipTests
)
$ErrorActionPreference = 'Stop'
$adapterRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$nodexRoot = [IO.Path]::GetFullPath((Join-Path $adapterRoot '..\..'))
if (!$OutputDirectory) { $OutputDirectory = Join-Path $nodexRoot "dist\windows-$Arch" }
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
$encodedUpdateConfig = ''
if ($UpdateConfigFile) {
    $UpdateConfigFile = [IO.Path]::GetFullPath($UpdateConfigFile)
    $encodedUpdateConfig = & node (Join-Path $nodexRoot 'scripts\read-update-public-config.mjs') $UpdateConfigFile
    if ($LASTEXITCODE -ne 0 -or !$encodedUpdateConfig) { throw '公开更新配置校验失败，停止打包。' }
}
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$previousGOOS = $env:GOOS
$previousGOARCH = $env:GOARCH
$previousCGO = $env:CGO_ENABLED
$previousGOWORK = $env:GOWORK
Push-Location $adapterRoot
try {
    $env:GOOS = ''; $env:GOARCH = ''; $env:CGO_ENABLED = '0'; $env:GOWORK = 'off'
    & node (Join-Path $PSScriptRoot 'prepare-mihomo.mjs')
    if ($LASTEXITCODE -ne 0) { throw 'Mihomo 内核源码准备失败。' }
    if (!$SkipTests) {
        & go test -tags with_gvisor ./...
        if ($LASTEXITCODE -ne 0) { throw 'Go 测试失败，停止打包。' }
    }
    & node (Join-Path $PSScriptRoot 'prepare-geo.mjs')
    if ($LASTEXITCODE -ne 0) { throw '离线地理资源准备失败，停止打包。' }
    $env:GOOS = 'windows'; $env:GOARCH = $Arch; $env:CGO_ENABLED = '0'
    $linkFlags = '-s -w -H=windowsgui'
    if ($encodedUpdateConfig) { $linkFlags += " -X nodex/core-adapter/updater.PublicConfigBase64=$encodedUpdateConfig" }
    & go build -trimpath -tags 'with_gvisor,nodex_geo_bundle' -ldflags $linkFlags -o (Join-Path $OutputDirectory 'nodex-corehost.exe') ./cmd/corehost
    if ($LASTEXITCODE -ne 0) { throw 'Windows corehost 编译失败。' }
    Write-Output (Join-Path $OutputDirectory 'nodex-corehost.exe')
} finally {
    $env:GOOS = $previousGOOS; $env:GOARCH = $previousGOARCH; $env:CGO_ENABLED = $previousCGO; $env:GOWORK = $previousGOWORK
    Pop-Location
}
