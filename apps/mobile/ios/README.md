# Nodex iOS 与 iPadOS

该目录包含 React Native 0.85.3 的 iOS 宿主、原生桥、App Group 共享存储和 Packet Tunnel 扩展。iOS 使用 Network Extension，macOS 独立版使用 utun 和本机助手。

## 构建流程

必须使用装有完整 Xcode 的 Mac。RN 当前 Pod 脚本最低 iOS 版本为 15.1；发布时仍需满足当时的 Apple SDK 提交要求。首次构建在 `Nodex/` 执行：

```sh
pnpm install
bash native/core-adapter/scripts/build-apple.sh
export NODEX_TEAM_ID="你的开发团队标识"
export NODEX_IOS_BUNDLE_ID="你的iOS应用标识"
export NODEX_APP_GROUP="你的共享AppGroup标识"
cd apps/mobile
bundle install
cd ios
bundle exec pod install
```

打开 `Nodex.xcworkspace`，选择 `Nodex` scheme。`configure_apple.rb` 会在安装 Pods 时添加 `NodexBridge`、共享安全存储和 `NodexPacketTunnel`，并嵌入扩展。App Store 组织账号需拥有宿主、扩展、App Group 与共享 Keychain 对应权限。

长按 Nodex 图标可打开扫一扫、连接、断开和更多快捷操作。桌面小组件支持小号和中号，显示所选节点和最近一次上下行速率。iOS 17 及以上点击电源操作会打开 Nodex 并执行连接或断开，iOS 15.1–16 点击组件进入首页。WidgetKit 决定桌面刷新时机。

iOS 18 及以上还可以在控制中心的“添加控制”中搜索 **Nodex 连接**。首次连接由系统请求 VPN 授权。构建需要包含 iOS 18 SDK 的 Xcode，`<宿主 Bundle ID>.ConnectionControl` 扩展复用隧道的 App Group。

Archive 会为本次发布生成版本。与其他平台联发时，在归档环境中将 `NODEX_RELEASE_VERSION` 设为已生成的完整版本（含 `v`）。宿主和扩展共同使用该版本的商店版号和构建号。

归档时 Xcode 在生成版本后重新编译当前 Go 内核，宿主和 Packet Tunnel 扩展都链接 `native/core-adapter/build/NodexCore.xcframework`。常规开发构建使用手动生成的框架；即使先安装 Pods，再构建框架，静态链接引用也会正确保留。

开发 JS 服务可在 `apps/mobile/` 运行 `pnpm start`，再从 Xcode 启动。模拟器不能替代真实 iPhone/iPad 的系统 VPN、后台内存限制、锁屏、切网和恢复测试。

## 已登记设备的签名包

在 Nodex 根目录执行 `bash scripts/build-ios.sh`，或传入 `--reuse vYYYY.MMDD.HHMMSS`。脚本读取 `.release-signing/ios/config.json`，按指纹选择已导入钥匙串的 Apple Distribution 身份，并为宿主、Packet Tunnel、ConnectionControl 分别校验和安装对应的 Ad Hoc 描述文件。Xcode 导出后会再次校验三个目标的实际签名。安装包写入 `output/ios/nodex-ios-adhoc.ipa`。

发布机上可将 `NODEX_SIGNING_DIRECTORY` 设为包含各平台子目录的根目录。源码没有随附签名目录时，默认读取 `~/Library/Application Support/NodexRelease/signing`。更换 Mac 时从 Windows 发布机同步 `ios/` 的正式 PKCS#12、证书、配置和描述文件，再运行一次 `bash scripts/import-apple-signing.sh ios` 并输入这份 PKCS#12 的口令。

## 已写入的边界

Packet Tunnel 使用公开 `packetFlow.readPackets/writePackets`，地址和 MTU 与 Go 包栈一致；DNS 经由包栈 53 端口处理。扩展的启停由系统 VPN 管理器承担，不由 React 组件卸载或心跳超时触发。

配置、账户和令牌不会写入明文 UserDefaults。App Group 内的配置文件以明文 JSON 存储，保留 iOS 文件保护。旧记录先通过共享 Keychain 解密并校验，读取失败保留原文件。VPN 进程间一次性交接和调试证书私钥仍独立保护。

iOS/iPadOS 使用 App Store 更新，不支持外部 IPA、内核或 JS 业务代码自替换。网页购买沿用现有 FBoard 订单页面，浏览器可能需要独立登录；支付成功以服务器订单查询为准。

Ad Hoc IPA 由 Mac 上的 Xcode 签名导出，在描述文件包含的设备上安装。首次使用系统 VPN 时由设备用户授权。
