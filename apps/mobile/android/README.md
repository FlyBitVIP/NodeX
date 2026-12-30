# Android 构建与验证

本工程使用 React Native 0.85.3、React 19.2.3、Hermes 和独立 Go/Mihomo AAR。当前最低 Android API 24，目标 API 36；通用 APK 包含 `arm64-v8a` 与 `x86_64`。模拟器编译和真机协议验收是不同阶段。

## 工具链

- Node.js 22.13 或以上、pnpm 11，先在 `nodex` 根目录执行 `pnpm install`。
- **JDK 17**，将 `JAVA_HOME` 指向实际 JDK 17 目录。本机 Android Studio 的 JBR 是较新版本，不能据此省略版本检查。
- Android SDK、Build Tools 36.0.0、NDK **28.2.13676358**；`ANDROID_HOME` 指向 SDK。
- 使用仓库的 Gradle Wrapper **8.14**。RN Gradle 插件当前依赖的工具链插件与 Gradle 9 不兼容，不自行升级 Wrapper。
- Go 与 Android 绑定工具版本以 `native/core-adapter` 的脚本和模块为准。

首次下载依赖需要访问官方 Maven、Google 和 React Native 依赖仓库；使用代理时仅给本次 Gradle 命令传入本机实际代理参数，不修改全局代理或关闭 TLS 校验。

## 构建离线开发验证包

以下命令会使用本机调试签名。仓库不包含 `apps/mobile/android/app/debug.keystore`，首次构建前请自行生成调试密钥库，或将 Android Studio 生成的标准调试密钥库复制到该位置。请勿使用正式发布密钥作调试签名。

在 Nodex 根目录执行以下命令，依次构建内核及包含离线 JS 的 Release APK。

```powershell
./native/core-adapter/scripts/build-android.ps1 -SdkDirectory $env:ANDROID_HOME -JavaHome $env:JAVA_HOME
Set-Location apps/mobile/android
./gradlew.bat :app:assembleRelease -PnodexUseDebugSigning=true '-PreactNativeArchitectures=arm64-v8a,x86_64' --max-workers=2 --no-daemon
```

AAR 输出为 `app/libs/nodex-core.aar`；APK 输出为 `app/build/outputs/apk/release/app-release.apk`。该 APK 自带 Hermes JS bundle，启动不依赖 Metro。`nodexUseDebugSigning=true` **只用于本地开发验证**，显式使用工程调试密钥；默认 Release 不套用调试签名。正式发布必须接入专用发布密钥和可信更新清单，不应将此验证包作为官网正式升级包。

`app/build.gradle` 将共享 `packages` 与 `apps/shared` 源码加入 bundle 输入，避免只修改工作区业务/UI 时增量构建错误复用旧 JS。Windows 下 CMake/Ninja 的对象目录自动放入系统临时目录 `nx-cxx-<工程路径哈希>`，用于避免深层工作树路径超过工具限制；不修改全局长路径策略，不更改源码位置。

仅调试 x86_64 模拟器时，可运行 `:app:assembleDebug -PreactNativeArchitectures=x86_64`，并另外启动移动端 Metro。最终离线验收使用上述 Release 包。

## 模拟器与原生测试

安装并启动离线包：

```powershell
adb -s emulator-5554 install -r app/build/outputs/apk/release/app-release.apk
adb -s emulator-5554 shell am start -n com.nodex/.MainActivity
```

首次连接需经过系统 VPN 授权；通知权限使用系统授权流程。VPN 在独立前台服务中运行，界面重载、关闭或更换主题不会主动停止服务。Android 物理 DNS 在明确连接前从非 VPN 网络读取，不把本应用的劫持地址回填为上游；运行中不会因此自动重建。

TUN 出现后还会通过默认网络回调确认本 UID 的 VPN、DNS 和双栈路由已就绪，再返回连接成功；等待期间 UI 显示正在连接。等待上限 8 秒，回调始终注销，超时返回明确错误，不用固定延时伪装成功。当前未宣称支持 always-on 或无人值守恢复。

仪器测试使用独立模拟器，并要求测试前没有活动连接。测试会实际建立系统 VPN，因此不要针对正在承载用户流量的设备执行：

```powershell
./gradlew.bat :app:assembleRelease :app:assembleReleaseAndroidTest -PnodexTestBuildType=release -PnodexUseDebugSigning=true '-PreactNativeArchitectures=arm64-v8a,x86_64' --max-workers=2 --no-daemon
adb -s emulator-5554 install -r app/build/outputs/apk/release/app-release.apk
adb -s emulator-5554 install -r app/build/outputs/apk/androidTest/release/app-release-androidTest.apk
adb -s emulator-5554 shell appops set com.nodex ACTIVATE_VPN allow
adb -s emulator-5554 shell pm grant com.nodex android.permission.POST_NOTIFICATIONS
adb -s emulator-5554 shell am instrument -w -r com.nodex.test/androidx.test.runner.AndroidJUnitRunner
```

仪器验收默认推荐上述离线 Release 目标；Debug 目标启动 React Activity 时需要 Metro，否则异步 JS 加载错误会干扰原生测试。

原生测试覆盖配置存储、系统 TUN 建立、DNS 和路由接管、模式切换及停止后的资源释放。向仪器命令传入 `-e probePort <宿主临时HTTP端口>` 后，测试专用域名会解析到模拟器宿主 `10.0.2.2`，可在本地核实 DNS、TUN 转发、HTTP 响应和流量统计。

完整 TUN 回归仅在隔离模拟器运行。先授予上述 VPN、通知权限，并执行 `adb -s emulator-5554 shell appwidget grantbind --package com.nodex --user 0`。Go 内核目录在进程中只初始化一次，证书回环测试必须单独启动仪器进程。以下两条命令分别检查证书隔离和系统 VPN，第二条包含一次预热、20 次启停及句柄回收检查。已有 ASN 库只在显式指定 `geoVpn` 时暂存，并在测试结束后恢复。

```powershell
$isolated = 'com.nodex.NodexNativeTest#mitmCertificateAndLoopbackLifecycle'
$runner = 'com.nodex.test/androidx.test.runner.AndroidJUnitRunner'
adb -s emulator-5554 shell am instrument -w -r -e class $isolated -e isolatedMitm true $runner
adb -s emulator-5554 shell am instrument -w -r -e class com.nodex.NodexNativeTest -e notClass $isolated -e appAccessVpn true -e ipv6Vpn true -e widgetVpn true -e geoVpn true -e fdVpn true $runner
```

