# 来源与固定版本

- [gVisor e2cbcd6e7400](https://github.com/MetaCubeX/gvisor/tree/e2cbcd6e7400) 的补丁位于 `scripts/prepare-mihomo.mjs`。在 Linux 和 Android 的 readv 读循环退出时关闭停止信号 eventfd，并与设备移除时的停止通知互斥。TUN 设备仍由原宿主关闭。

- [sing-tun v0.4.30](https://github.com/MetaCubeX/sing-tun/tree/v0.4.30) 的 Windows 网卡配置补丁位于 `patches/sing-tun`。构建准备脚本核对上游源码及补丁位置，通用模块缓存保持原样。

- Mihomo 上游固定为 [v1.19.35](https://github.com/MetaCubeX/mihomo/releases/tag/v1.19.35)，提交 `af0c8cd6fe314e01cad8bb6bfbe3df717262a1a0`。各端先按 `go.sum` 校验上游源码，再由 [构建准备脚本](scripts/prepare-mihomo.mjs) 接入动态节点入口重试钩子和策略组查询接口。策略组接口保留成员的订阅顺序，并区分实际成员、空组拨号兜底与明确的手动选择。`go.mod` 的 `replace` 指向这份本地构建副本。
- Android TUN 通过 JSON 接口管理描述符、Java 回调和套接字生命周期。测速、DNS 记录和资源管理使用 Mihomo 公开接口。
- 服务检测的上游版本及许可见 [第三方声明](../../THIRD_PARTY_NOTICES.md)。`service_rules.go`、`service_region.go` 和相关测试沿用上游服务响应判定与地区码转换。`service_check.go` 将检测调度改为本机 RPC，按当前规则建立独立连接，最多并发 4 项，整批限时 60 秒。检测不会改变已有连接、策略组选择或节点健康记录。
- `ip_quality.go` 将辅助查询结果与已确认的出口 IP 比对，按类型和标记分级。查询分批执行，超时后取消，信息不足时显示未知。
- Windows 命名管道：`github.com/Microsoft/go-winio v0.6.2`，MIT；在系统 DACL 中限制身份。
- Go mobile：`golang.org/x/mobile v0.0.0-20260908204917-8b95e45f8d3e`，BSD；生成 Java/JNI 绑定。
- PacketFlow 使用 `github.com/metacubex/sing-tun v0.4.30` 与固定 gVisor fork 的公开栈接口，通过有界 channel endpoint 接入，不复制系统私有 UTUN 接口。具体版本及传递依赖以 `go.mod/go.sum` 为准。

应用分发时须携带实际构建所用第三方许可证、对应源码与修改说明，按固定依赖履行其许可证要求。
