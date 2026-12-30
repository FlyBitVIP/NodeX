# Nodex macOS 宿主

该宿主采用 React Native macOS 0.83.0，对应 React Native 0.83.10；Windows、Android 和 iOS 宿主使用 RN 0.85.3。共享 TypeScript 界面、业务和协议位于 `packages/`，各宿主独立解析其 RN 原生运行时。

macOS 原生模板来自 Microsoft 仓库提交 `19f618c`，来源记录在 `模板来源.json`。最低部署版本为 macOS 14.0。Mac 独立版直接使用 utun，iOS 保留自己的 Network Extension。

## 在 Mac 上构建

需要完整 Xcode、CocoaPods、Go（版本见 `native/core-adapter/go.mod`）、Node 和 pnpm。以下命令在 `Nodex/` 下执行。

```sh
pnpm install
NODEX_APPLE_TARGETS=macos NODEX_APPLE_OUTPUT="$PWD/native/core-adapter/build/macos/NodexCore.xcframework" \
  bash native/core-adapter/scripts/build-apple.sh
(cd apps/macos/macos && pod install)
```

打开 `apps/macos/macos/Nodex.xcworkspace`，选择 `Nodex-macOS`。安装 Pods 时由 `configure_macos.rb` 配置主程序、桥接和独立助手，归档时从源码重建内核。Mac 的 XCFramework 单独输出到 `build/macos/`，不会覆盖 iOS 的产物。

## 官网 DMG

使用固定发布证书和 `rcodesign`。发布机保管 `.release-signing/macos/nodex-tun-release.p12`、同名 `.cer` 公钥证书及 `.dpapi` 口令。使用当前 Windows 用户解密口令，在本次构建的 Mac 私有临时目录中提供证书和口令文件，权限设为 0600。将 `NODEX_MACOS_RELEASE_P12_FILE`、`NODEX_MACOS_RELEASE_PASSWORD_FILE` 分别指向这两个文件。构建后删除临时副本。不要把口令写入脚本、包或命令行参数。签名材料缺失或不匹配时中止发布。

```sh
export NODEX_UPDATE_CONFIG_FILE="$PWD/.release-signing/shared/update-config.json"
bash scripts/build-macos.sh --dmg-only
```

即使只在 Mac 打包 DMG，也需要提供上述公开更新配置，跨机构建时只复制公开配置。安装首个包含更新助手的正式版后，「设置 → 常规 → 自动更新」默认开启。启动、从隐藏或最小化恢复以及运行期间每隔 24 小时都会检查新版。关闭开关后仍可从「在线更新」手动检查并一键安装。

客户端验证清单和下载包后，普通用户权限的更新助手会独立复核清单、架构、版本、整包摘要和代码签名。安装目录需要可写，且所在卷需要支持目录原子交换。预检完成后才关闭网络服务、原位替换并重新启动，无需再次拖动应用。若新版在首次内核快照前退出，助手会尝试换回旧版，阻止同一版本反复自动安装。应用之外的配置及系统网络助手不参与目录替换。

默认生成 Intel 和 Apple 芯片两份 DMG，使用固定的独立版自签名证书，无需登录 Apple 账号、安装描述文件或提交公证。支持 `--arch amd64`、`--arch arm64` 和 `--reuse vYYYY.MMDD.HHMMSS`。首次打开下载的安装包时 macOS 仍可能拦截或要求手动确认。旧版本首次迁移加密配置时可能需要授权读取登录钥匙串。`--local-check` 仅作本地检查，不能使用正式版的 TUN 授权。

`--dmg-only` 输出到 `.cache/macos-packages/`。不指定该选项时，仍使用项目的 Ed25519 密钥签署更新清单。若清单密钥保管在 Windows，请把两份 DMG 放到 `output/macos/`，使用同一版本记录执行以下命令。

```powershell
./scripts/with-release-signing.ps1 -Platform macOS -Command {
    node scripts/write-dist-release.mjs --platform macos --version-file native/core-adapter/release/version.json --config $env:NODEX_UPDATE_CONFIG_FILE --signing-key $env:NODEX_UPDATE_SIGNING_KEY_FILE --publisher $env:NODEX_MACOS_PUBLISHER --package-id $env:NODEX_MACOS_BUNDLE_ID --package amd64=output/macos/nodex-macos-amd64.dmg --package arm64=output/macos/nodex-macos-arm64.dmg
}
```

| 架构 | 安装包 | 签名清单 |
| --- | --- | --- |
| Intel | `dist/releases/nodex-macos-amd64.dmg` | `dist/stable/macos-amd64.json` |
| Apple Silicon | `dist/releases/nodex-macos-arm64.dmg` | `dist/stable/macos-arm64.json` |

## 连接与更新边界

- 首页的系统代理和虚拟网卡可以独立预选或在连接时切换。全新安装和首次从单开关版本升级时仅预选系统代理，以后分别记忆。两项都关闭时仍可通过本机代理端口使用内核。手动断开后重开客户端不会自动连接。运行中退出且有系统开关开启时，下次启动按偏好恢复。
- 系统代理对当前网络位置中启用的 Wi-Fi 和以太网服务设置本机 HTTP 与 HTTPS 代理，优先使用 Mixed 端口，其次使用 HTTP 端口。保留原有例外列表。切换到新建的网络位置或新增网卡后需要重新开启系统代理。虚拟网卡单独管理 utun、双栈路由和临时 DNS。
- 首次使用任一系统开关时，通过系统授权安装仅由 root 管理的网络助手。launchd 按需启动，空闲时退出。助手通过本地套接字核对用户及系统提供的审计令牌，逐次验证宿主签名。之后仅接受同一用户、应用标识和固定证书签名的宿主。普通更新保持系统服务和助手不变。更换用户、换签或助手损坏时需要重新授权。宿主使用自己的用户权限运行 Mihomo，订阅、节点密码、调试密钥都不传给助手。
- `native/core-adapter/internal/mactun/signer.sha1` 固定签名证书指纹。助手版本记录在同目录的 `revision`，与应用发布序号分开。更新助手代码或相关依赖时递增此数字，保持握手协议兼容。旧助手在没有活动隧道时接收候选文件，验证签名、版本和架构后原子替换自身，由 launchd 启动新版。不会执行客户端提供的命令或写入客户端指定的路径。
- 隐藏窗口时继续转发。断开、退出或宿主异常结束后，两个控制套接字分别关闭，助手释放 DNS 和网卡，按网络服务恢复仍由 Nodex 接管的代理字段。系统代理备份位于 `/var/db/app.nodex.client.macos.mactun-proxy.json`，恢复成功后移除。助手异常结束时，在下次启动时重试恢复。
- 状态以仅当前用户可读写的明文 JSON 保存在 `~/Library/Application Support/Nodex Local Check/EncryptedState`。旧版文件解密并验证后原子替换，配置迁移后无需钥匙串。旧系统扩展版的 App Group 与受签名保护的钥匙串不共用。升级前请先在旧版导出备份、断开旧 VPN，再用独立版导入。
- 本机 HTTPS 调试仅在手动启用后监听回环地址，调试 CA 使用独立派生密钥。用户自行管理公开证书的信任。

## 移除独立助手

先断开并退出 Nodex。在终端执行以下命令，只移除网络服务和助手，不处理订阅或用户数据。

```sh
sudo launchctl bootout system/app.nodex.client.macos.mactun
sudo rm -f /Library/LaunchDaemons/app.nodex.client.macos.mactun.plist /Library/PrivilegedHelperTools/app.nodex.client.macos.mactun
```
