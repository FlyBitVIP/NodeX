# Nodex

Nodex 是一款运行在 Windows、macOS、Linux、Android 和 iOS 上的网络代理客户端。你可以导入自己的订阅或本地配置，在规则、全局和直连模式间切换。Nodex 本身不提供代理节点或订阅服务。

Nodex全程使用OpenAI的Codex开发。

Windows、Linux、Android、iOS 以及 macOS 的跨平台版本共用 TypeScript 业务逻辑和 Mihomo 内核；macOS 另提供一套纯 Swift/AppKit 原生客户端（`apps/macos-native`），直接复用 Go 内核适配层，不加载 TypeScript 界面或 WebKit。界面负责配置和展示，连接、DNS 解析、规则匹配和流量转发由本机内核处理。

## 使用

1. 在「订阅」中添加订阅链接或导入本地配置，选择要使用的订阅。
2. 在「节点」中查看延迟、选择节点。可以在「规则」中设置跨订阅通用规则，也可以单独为当前订阅设置优先级更高的规则。
3. 回到首页选择模式并连接。桌面端可按需选择系统代理或虚拟网卡。手机端首次开启 VPN 需要系统授权。
4. 通过「连接」「统计」和「日志」查看实际路由、流量和错误信息。

macOS 原生客户端也沿用本机的订阅与内核配置，提供菜单栏面板（实时速率、出站模式胶囊、三级节点菜单与快捷添加规则）、原生主窗口（首页、节点、订阅、规则、日志与统计、设置）。其中订阅支持链接、Flybit 账号与本地文件，规则支持最终规则合并、测试与导入，节点支持延迟批量测速与链式节点（最大 128 层嵌套）。原生客户端在设置中实时显示本进程（客户端 + 内核）的物理内存占用，并提供可关闭的自动内存保护。

**隐私提醒**　应用配置以明文 JSON 保存在本机，可能包含订阅链接、节点密码及账户信息。请勿将配置目录、完整日志或未脱敏的截图提交到公开仓库或 Issue。

## 源码结构

| 路径 | 内容 |
| --- | --- |
| `apps/` | 各平台原生工程、桌面宿主、移动端扩展、共享资源和平台测试 |
| `apps/macos-native/` | 纯 Swift/AppKit 原生 macOS 客户端：主窗口与菜单栏面板、订阅与账号、规则、链式节点、节点测速、原生构建资源 |
| `packages/contracts/` | 界面、业务层和原生桥之间的类型约定 |
| `packages/client/` | 订阅、规则、连接控制、测速历史和更新流程 |
| `packages/ui/` | 桌面和移动端界面、主题与本地化 |
| [`native/core-adapter/config/`](native/core-adapter/config/) | [跨端共享配置](native/core-adapter/config/shared.json)与[字段说明](native/core-adapter/config/shared.schema.json)、[客户端默认值](native/core-adapter/config/defaults.ts)、[参数范围与定时周期](native/core-adapter/config/parameters.ts) |
| `native/core-adapter/` | [Go 内核适配层](native/core-adapter/README.md)、Mihomo 补丁、平台桥接和测试 |
| `native/subscription-editor/`、`native/typography/`、`native/android-brand/` | 订阅编辑器、字体及 Android 资源 |
| `patches/` | pnpm 安装依赖时应用的补丁 |
| `scripts/` | 构建、测试、签名、更新清单和发布工具的源码 |
| `THIRD_PARTY_LICENSES/` | GPLv3 全文、第三方许可及必要声明 |

## 本地开发

使用 Node.js 22.13 或更高版本，pnpm 版本见 [package.json](package.json)，Go 版本见 [go.mod](native/core-adapter/go.mod)。请从仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
```

共享层测试可独立运行。首次构建 Go 内核时需要联网下载固定版本的上游依赖。[准备脚本](native/core-adapter/scripts/prepare-mihomo.mjs) 会检查上游源码并应用项目补丁。单独运行内核测试时可执行以下命令。

```sh
cd native/core-adapter
node scripts/prepare-mihomo.mjs
go test -count=1 -tags with_gvisor ./...
```

### 各平台构建入口

下表中的路径和命令均相对于仓库根目录。运行 TUN、系统代理或 VPN 集成测试前，请使用允许改变网络设置的测试环境。

| 平台 | 构建与运行 |
| --- | --- |
| Windows | 安装 Visual Studio C++、Windows SDK 和 Windows App SDK。在 PowerShell 中执行 `./scripts/build-windows.ps1 -RuntimeOnly` 构建运行目录，使用 `./scripts/test-windows-native.ps1` 运行原生测试。 |
| Android | 配置 JDK 17、Android SDK 和 NDK 后运行 `./scripts/build-android.ps1`。本地安装需要自己的签名。[Android 构建与测试](apps/mobile/android/README.md) |
| Linux | 在支持 Electron 的图形会话中运行 `pnpm linux`。[Linux 运行和打包](apps/linux/README.md) |
| macOS | 在 Mac 上安装 Xcode 和 CocoaPods。独立版使用 utun 和本机助手。[macOS 构建与授权](apps/macos/README.md) |
| macOS 原生客户端 | 推荐使用云 CI：优先使用 Codemagic（从触发到打包五分钟结束）运行根目录 `codemagic.yaml` 中的 `macos-native-unsigned` 工作流并下载 DMG artifact；也可以使用 GitHub Actions（可选，排队半小时、打包一小时），手动运行「构建 macOS 原生客户端」工作流并选择 `arch`（默认 `arm64`，可选 `amd64`）后下载 `nodex-native-macos-<arch>-unsigned` artifact，或推送 `native-*` tag 自动构建 arm64。 |
| iOS / iPadOS | 在 Mac 上构建宿主和 Packet Tunnel 扩展。真机安装需要匹配的签名和描述文件。[iOS 构建与签名](apps/mobile/ios/README.md) |

Windows 用户中心的 Vue 集成测试另需 FBoard 前端构建产物，可以用 `NODEX_FBOARD_DIST` 指向对应目录。日常开发和共享层测试无需把 FBoard 源码放入本仓库。

#### macOS 原生客户端

原生客户端使用 `apps/macos-native` 的 Swift/AppKit 源码与独立构建脚本，不经过 CocoaPods，也不修改现有 macOS 工程的 Xcode 项目。推荐通过云 CI 构建，不需要在本地准备完整 Go/Swift 工具链：

- **Codemagic（推荐，从触发到打包五分钟结束）**：将仓库接入 Codemagic 后使用根目录 [codemagic.yaml](codemagic.yaml) 的 `macos-native-unsigned` 工作流，构建完成后在产物中下载 DMG。
- **GitHub Actions（可选，排队时间长、编译时间也长：约排队半小时、打包一小时）**：在 Actions 中手动运行「构建 macOS 原生客户端」工作流，选择 `arch`（默认 `arm64`，可选 `amd64`）；完成后在该次运行页面下载 `nodex-native-macos-<arch>-unsigned` artifact（内含 `nodex-native-macos-<arch>-unsigned.dmg`）。推送 `native-*` tag 会自动构建 arm64。工作流定义在 [构建 macOS 原生客户端](.github/workflows/build-macos-native.yml)。

云 CI 会在 macOS runner 上缓存 Go/Mihomo 内核产物，执行 `scripts/build-macos-native.sh --arch <arch> --unsigned` 生成 `.app` 与 DMG；脚本会先构建并与 `NodexCore.xcframework` 链接。上述流水线产出的是 ad-hoc 签名的测试包，系统代理与 TUN 依赖签名助手，在未签名测试包中不可用；需要系统级接管时请使用正式签名并授权的构建。

如需本地排查构建问题，可在 macOS 14 或更高版本安装 Xcode 命令行工具、Node.js 与 Go（版本见 `native/core-adapter/go.mod`），执行 `bash scripts/build-macos-native.sh --arch arm64 --unsigned`，产物位于 `.cache/macos-packages/nodex-native-macos-arm64-unsigned.dmg`；`--skip-core-build` 可复用已有内核框架产物，`--arch amd64` 可构建 Intel 版本。

原生客户端仍由本机 Go 内核执行转发与规则匹配；应用内展示的内存是主进程 footprint（包含静态链接的内核），不包含将来独立运行的签名助手进程。

## 签名打包与 R2 发布

[更新配置示例](scripts/update-config.example.json) 仅展示公开配置的结构。自建更新渠道时，请替换更新地址和公钥，私钥及 R2 凭据只交给授权的构建环境。签名不是运行共享层测试的前置条件。

多平台联发时只运行一次 `node scripts/prepare-version.mjs` 生成版本。Windows 和 Android 使用 `-ReleaseVersion`，Linux、macOS 和 iOS 使用 `--reuse` 复用该版本。签名脚本入口为 [with-release-signing.ps1](scripts/with-release-signing.ps1)，Apple 端的环境要求见上方平台指南。

Windows、Android、Linux 和 macOS 的正式安装文件位于 `dist/releases/`，对应签名清单位于 `dist/stable/`。发布前先运行 `./dist/nodex-r2-publish.exe --dry-run` 做本地核对。实际发布时先上传安装文件，再更新清单。iOS 通过 Apple 的分发流程更新。

## 授权与来源

- 可独立使用的 Nodex 原创代码、工具和文档采用 [MITNC-1.0（No Claude）](LICENSE)，包括原创文档和独立的 [R2 发布工具](scripts/r2publish/)。该许可对 Anthropic 及其关联方等设有限制，允许其他用户按条款商用。适用该限制的部分属于源码可用许可，不符合 [OSI 开源定义第 5 条](https://opensource.org/osd)。
- 包含 Mihomo 等 GPL 组件的完整客户端按 [GPL-3.0-only](THIRD_PARTY_LICENSES/GPL-3.0-only.txt) 分发。构成该客户端及其对应源码的自有部分也可独立选择 GPLv3 授权。走 GPL 授权时，不附加 No Claude 限制。分发二进制时请按 GPLv3 提供对应版本的完整源码、修改和必要构建脚本。
- 第三方代码、规则目录、字体和图标各自保留原许可。详见 [第三方声明](THIRD_PARTY_NOTICES.md) 和 [内核来源说明](native/core-adapter/SOURCES.md)。
