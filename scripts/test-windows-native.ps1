param(
    [string]$MSBuildPath,
    [string]$WindowsSdkVersion = '10.0.26100.0',
    [ValidatePattern('^[a-zA-Z0-9_-]+\.json$')][string]$ReportName = 'native-host-smoke.json'
)
$ErrorActionPreference = 'Stop'
$nodexRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$appRoot = Join-Path $nodexRoot 'apps\windows'
$solutionRoot = Join-Path $appRoot 'windows\'
$reportDirectory = Join-Path $nodexRoot '.cache\tests'
New-Item -ItemType Directory -Path $reportDirectory -Force | Out-Null
$reportPath = Join-Path $reportDirectory $ReportName
if (!$MSBuildPath) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (!(Test-Path -LiteralPath $vswhere)) { throw '请安装 Visual Studio C++ 桌面开发工作负载。' }
    $MSBuildPath = & $vswhere -latest -products '*' -requires Microsoft.Component.MSBuild -find 'MSBuild\**\Bin\MSBuild.exe' | Select-Object -First 1
}
if (!$MSBuildPath -or !(Test-Path -LiteralPath $MSBuildPath)) { throw '未找到 MSBuild。' }
Push-Location $appRoot
$fixtureProcess = $null
$previousFixture = $env:NODEX_PORTAL_FIXTURE
try {
    # 原生测试使用独立入口和隐藏窗口，不加载 React、Go 内核或用户订阅。
    & $MSBuildPath 'windows\Windows\Windows.vcxproj' /p:Configuration=Release /p:Platform=x64 `
        "/p:WindowsTargetPlatformVersion=$WindowsSdkVersion" "/p:SolutionDir=$solutionRoot" `
        "/p:SolutionPath=$(Join-Path $solutionRoot 'Windows.sln')" /p:SolutionFileName=Windows.sln `
        /p:UseBundle=false /p:NodexNativeTests=true /p:TargetName=nodex-native-test /m:4 /v:minimal /nologo
    if ($LASTEXITCODE -ne 0) { throw '原生测试程序编译失败。' }
    if (Test-Path -LiteralPath $reportPath) { Remove-Item -LiteralPath $reportPath -Force }
    # WebView2 仅访问回环 HTTP 服务，浏览数据与用户配置隔离。
    $fixtureReady = Join-Path $reportDirectory ('portal-fixture-' + [guid]::NewGuid().ToString('N') + '.json')
    $fixtureScript = Join-Path $appRoot 'tests\portal-fixture.mjs'
    $fixtureProcess = Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList @(('"' + $fixtureScript + '"'), ('"' + $fixtureReady + '"')) -WindowStyle Hidden -PassThru
    $fixtureDeadline = [DateTime]::UtcNow.AddSeconds(10)
    while (!(Test-Path -LiteralPath $fixtureReady)) {
        if ($fixtureProcess.HasExited -or [DateTime]::UtcNow -ge $fixtureDeadline) { throw '本地 WebView2 HTTP 夹具启动失败。' }
        Start-Sleep -Milliseconds 40
    }
    $env:NODEX_PORTAL_FIXTURE = (Get-Content -LiteralPath $fixtureReady -Raw | ConvertFrom-Json).url
    $testPath = Join-Path $solutionRoot 'x64\Release\nodex-native-test.exe'
    $process = Start-Process -FilePath $testPath -ArgumentList @('--native-test', ('"' + $reportPath + '"')) -WindowStyle Hidden -PassThru
    # 超时清理仅针对测试进程的句柄。
    if (!$process.WaitForExit(70000)) { $process.Kill(); throw '原生测试超时，测试进程已结束。' }
    if (!(Test-Path -LiteralPath $reportPath)) { throw "原生测试未生成报告（退出码 $($process.ExitCode)）。" }
    $report = Get-Content -LiteralPath $reportPath -Raw | ConvertFrom-Json
    $report.cases | Select-Object name, passed, elapsedMs | Format-Table -AutoSize
    if (!$report.ok -or $process.ExitCode -ne 0) { throw "原生测试失败，报告：$reportPath" }
    Write-Output "原生测试通过：$($report.cases.Count) 项；报告：$reportPath"
} finally {
    $env:NODEX_PORTAL_FIXTURE = $previousFixture
    if ($fixtureProcess -and !$fixtureProcess.HasExited) { $fixtureProcess.Kill(); $fixtureProcess.WaitForExit(5000) | Out-Null }
    if ($fixtureReady -and (Test-Path -LiteralPath $fixtureReady)) { Remove-Item -LiteralPath $fixtureReady -Force }
    Pop-Location
}
