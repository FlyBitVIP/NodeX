# Nodex 内核适配

各平台宿主以 [Mihomo 官方 v1.19.35](https://github.com/MetaCubeX/mihomo/releases/tag/v1.19.35) 为基础。构建脚本从 Go 模块缓存读取源码，按 `go.sum` 校验完整文件树，在 `Nodex/.cache` 生成 `mihomo-v1.19.35-nodex.27`、`sing-tun-v0.4.30-nodex.2` 和 `gvisor-e2cbcd6e7400-nodex.1` 三份副本。`go.mod` 的 `replace` 使桌面和移动端使用相同的上游版本。Wintun 补丁只在 Windows 编译，gVisor 的 TUN 读循环补丁只在 Linux 和 Android 编译。升级上游或变更补丁时，请审核 `prepare-mihomo.mjs` 中的插入点和校验值，并同步递增对应模块在脚本和 `go.mod` 中的缓存目录版本。

### AnyTLS 会话复用

五端共用 `patches/mihomo/transport/anytls/session` 的客户端逻辑。对已协商 v2 的复用流，按流编号处理确认和首个数据帧。3 秒未确认只结束该流。目标明确拒绝时保留底层连接，已交付的业务数据不会被重放。

优先借出健康会话。未确认就取消、读取超时后未恢复、确认后长时间无回包且本地放弃，或空闲至少 15 秒时，在下次借用前验证 v2 心跳。每轮按已测的往返延迟等待 750 至 1500 毫秒，最多两轮，接受同一轮探测迟到的回复。正常热连接、旧协议和禁用复用时不探测，空闲期间不主动重连。

旧会话确实不可用时，在交付流之前只补拨一次。每个客户端独立限制恢复期间的并发建连数为 4，连续失败时随机退避，最长 2 秒。普通请求保留多 IP 入口轮试。可用 `go test -tags with_gvisor -count=1 github.com/metacubex/mihomo/transport/anytls/session ./...` 同时覆盖虚拟时钟、真实 TLS 回程丢包和并发复用测试。

### 运行中切换与停机

AnyTLS 客户端的多次 `Close` 等待同一条流的回收完成，避免刚关闭的会话还没回到空闲池时又建立一条连接。内部关流不等待回收，整条会话终止时会唤醒等待者。可用 `TestAnyTLSConcurrentCloseAndRecycle` 验证正常复用、FIN 写入失败、客户端停机及禁用复用。

运行时补丁由 `scripts/prepare-mihomo.mjs` 加载 `scripts/mihomo-runtime.mjs`。修改任一文件的补丁时，都需要按上面的方式更新缓存版本。

- 热切换订阅沿用内核暂停新业务、校验配置、恢复收包的顺序。入站访问列表、解析器和路由表分别以完整快照更新，保留已经建立的 TCP 连接。暂停期间新请求仍可能被拒绝。
- 完整停机时取消未完成的拨号，登记连接前复核运行实例。旧拨号不能跨越同模式重启。系统收回移动端隧道时先停止业务转发，等最后一个资源任务释放引用后再销毁提供器。
- 手动或定时刷新规则集后，后续 UDP 报文重新判断出口。同出口的普通 UDP 仍复用源端口，依赖域名或嗅探的映射按目标和规则版本隔离。

### IPv6 与系统隧道

全局 `ipv6` 决定直连出口是否允许使用 IPv6。`dns.ipv6` 只控制 DNS 的 AAAA 应答。关闭全局 IPv6 时，DIRECT 对 IPv6 字面量报告地址族不匹配，域名沿用直连解析器查询 IPv4。切换全局开关时通过重连清理旧地址和 UDP 映射。

- Windows 沿用 Mihomo 检查后的地址族。IPv4 模式跳过 Wintun 的 IPv6 地址、DNS 和路由写入，WFP 的两组出站保护继续生效。
- Android 在 IPv4 模式下不向 VpnService 添加 IPv6 地址、DNS 或路由。系统校验通过后才报告 VPN 就绪。
- iOS、macOS 和支持 IPv6 的 Linux 保留 IPv6 接管路由，避免其他应用的缓存地址绕过隧道。系统禁用 IPv6 的 Linux 只写入 IPv4 地址。

规则匹配已解析目标域名且直连使用同一解析器时，首次 DIRECT 拨号沿用本次匹配的完整地址集。结果仅限当前连接、物理网络、订阅与地址族。独立的 `direct-nameserver` 仍执行自己的查询，规则顺序和 `no-resolve` 语义保持不变。

## 构建与检查

在本目录执行：

```powershell
node ./scripts/prepare-mihomo.mjs
go mod verify
go test -count=1 -tags with_gvisor ./...
./scripts/build-windows.ps1
./scripts/build-android.ps1
```

macOS 请先执行 `node scripts/prepare-mihomo.mjs`，再执行 `bash scripts/test-macos.sh`。多入口测试需要同时绑定多个回环地址。脚本仅用 sudo 临时补齐 lo0 上缺少的测试地址，退出时移除本次新增的地址。Go 测试本身使用普通用户运行。隧道托管、DNS 监听及热切换按各平台的实际能力验证。

Windows 输出 `Nodex/dist/windows-amd64/nodex-corehost.exe`。Android 默认输出 `Nodex/apps/mobile/android/app/libs/nodex-core.aar`，包含 arm64-v8a 和 x86_64，使用 NDK 28.2.13676358、API 24。构建脚本不会修改系统的永久环境变量。真实设备的 VPN、IPv6、UDP、DNS、防环路与后台恢复还须由 Android 宿主进行集成测试，AAR 编译通过不能替代该测试。

## Windows 逐行协议

启动：`nodex-corehost.exe --data-dir <应用私有目录>`。默认后台无控制台，不绑定 UI 的进程寿命；关闭 UI 不会发送停止命令。当前用户的 IPC 地址为 `\\.\pipe\nodex-<SID>`，DACL 仅允许当前用户和 LocalSystem，同时拒绝网络登录身份。

请求和响应各为一行 UTF-8 JSON：

```json
{"id":"1","method":"core.snapshot","payload":{}}
{"id":"1","ok":true,"data":{"state":"stopped"}}
```

错误统一为 `{id,ok:false,error:{code,message,retryable}}`。移动库 `Init`、`Invoke` 的响应没有 `id`，其余 envelope 相同。

Windows 完整候选校验在 `--validate` 短命子进程中进行，不在活动内核进程调用有全局副作用的 upstream 解析器。移动库运行中只执行无副作用的 YAML/安全预校验，并明确返回 `level:syntax` 警告；完整解析仅在首次启动或确认断开后执行。此版本没有宣称移动端完整隔离校验已经实现。

## 移动库

Windows 异常退出后，只有新宿主成功取得独占 IPC 才会检查遗留系统代理快照；当前 `ProxyServer` 仍匹配本核心地址时才恢复。无快照不访问注册表，外部更改不覆盖，恢复失败在状态和后续启动命令中明确返回。校验子进程及 `--stdio` 不执行启动恢复。

安装器可运行现有 `nodex-corehost.exe --shutdown`。该命令不初始化新内核，只向本用户的受保护 IPC 发送宿主退出请求；成功恢复系统代理并停止服务后才回送响应、关闭宿主。CLI 等待确切进程退出后返回，失败返回非零，不强杀进程。`host.shutdown` 不属于 Go 库 `Invoke` 方法，也必须被 JS 原生桥白名单拒绝。

生成的 Java 包为 `io.nodex.core.mobile`：

```text
Mobile.init(String dataDir): String
Mobile.invoke(String method, String payload): String
Mobile.setTunFd(int fd, TunHandler handler): String
Mobile.stopTunFd(): String
TunHandler.protect(int fd): boolean throws Exception
```

Android 宿主先建立内核，再由 `VpnService.Builder` 建立系统 VPN。将 `ParcelFileDescriptor.detachFd()` 交给 `setTunFd`；成功和失败都转移描述符所有权，Java 不能再关闭该整数。`TunHandler` 交给 `VpnService.protect(fd)` 并由宿主持有引用。两端地址为 IPv4 `198.18.0.1/30`、IPv6 `fdfe:dcba:9876::1/126`，MTU 1500，DNS 由内核劫持 53 端口。回调异常或保护失败会拒绝该 socket，不允许其进入 VPN 回环。

macOS 独立版通过由 launchd 按需启动的授权助手创建 utun，见 [Mac 宿主说明](../../apps/macos/README.md)。iOS 使用原生 PacketFlow 数据包接口：`StartPacketFlow(writer)`、`PushPacket(packet)`、`StopPacketFlow()`，不读取系统私有 fd。`writer.WritePacket(packet, version)` 的版本为 4 或 6，由原生层映射 AF_INET/AF_INET6。内部使用有限 channel link endpoint 接入真实 gVisor 与 Mihomo，IPv4/IPv6 UDP 和 DNS 原始包往返有主机测试。`scripts/build-apple.sh` 必须在装有 Xcode 的 Mac 运行，输出 `native/core-adapter/build/NodexCore.xcframework`，ObjC 前缀为 `Nodex`。本机 Windows 只验证了 Go 栈及实际 gobind 头文件生成，未完成 Apple SDK 编译、签名或设备联网验收。

## 生命周期边界

- `core.start` 支持 `config/revision/mode/tun/port/confirmReconnect`。未指定端口且默认回环端口被占用时选取空闲端口，成功快照以 `portFallback:{requested,actual}` 明确提示；显式端口不可用会报错，不关闭其他程序。HTTP/SOCKS 的 TCP/UDP 冲突在停旧前预检，失败保留旧实例。Windows 内置 DNS 默认真实监听 `0.0.0.0:1053` 的 TCP/UDP，`settings.dns.listen` 可改地址，端口0明确禁用；空值恢复应用监听默认，订阅不能自行开放端口。实际绑定由应用持有并检查错误，快照 `dnsListen` 上报实际地址，冲突在停旧前拒绝。Android/Apple 的 DNS 仍由平台 TUN/PacketFlow 接管，非零额外监听设置明确不支持。TUN 劫持继续 `any:53`，1053监听和53劫持分别管理。
- 同配置重复启动不会重建。不同配置必须显式 `confirmReconnect:true` 才会停止旧内核；失败尝试恢复成功快照，但明确重连允许短暂中断。
- Android 系统 TUN 的重建和恢复由原生服务负责，Go 只管理其持有的 fd。保护回调、系统授权与前台通知不依赖 JS。
- `core.select` 与 `core.mode` 不清除已有连接。停止命令才关闭现有连接与监听。
- `core.tun` Windows 核心权限不足返回 `PERMISSION_REQUIRED`，保留已有代理；原生界面可在用户明确点击时发起 UAC，不能绕过核心的权限检查。提权子进程使用 `--enable-tun --owner-sid <SID> --ready-event <Local\\nodex-uac-SID-GUID>`，首先检查相同用户/管理员身份及私有 ready/abort 事件，旧服务仍运行时隔离校验，然后经受保护 IPC 在内存中交接原配置与选择。TUN 失败尝试恢复原代理并报告错误，握手在实际接管后完成；合作 abort watchdog 在准备阶段可独立退出，已就绪后拒绝迟到 abort。固定 sing-tun 已按架构内嵌 Wintun 0.14.1，无需另外复制 DLL；本机未自动点击 UAC 或修改真实路由，驱动创建与路由仍须在管理员测试环境验收。
- Windows 系统代理开启前保存旧设置，停止时恢复；如果用户已手动切换代理，不覆盖用户的新设置。
- 统计来自 Mihomo 真实计数。快照为每次运行的累计差值，不向 FBoard 补报计费流量。
- 每个进程内核心实例有独立 `instanceId`，生命周期操作保持该值不变。宿主更换/提权新进程会生成新值，客户端不能因新实例的 `generation` 较小而永久丢弃其状态，也不能将迟到旧实例响应覆盖新实例。
- `diagnostics.get` 对运行中的核心，通过其真实本地 HTTP 代理探测 Google／GitHub／YouTube，三项共享 5 秒截止并限制并发；不使用系统或环境代理。探测不持有生命周期锁，不修改模式、配置或清零统计，产生的实际探测流量正常计入本次流量。
- provider 初始化必须真实完成才报告连接成功；同一 provider 的 `Initial` 被保护为一次，避免重复初始化关闭已有连接。明确重建失败时，先等全部初始化收尾，再恢复旧配置和可恢复的策略组选择。
- `records.get` 支持 `kind:connections` 与 `kind:dns`；请求历史尚未采集，会明确返回 `UNSUPPORTED_CAPABILITY`。

## 测速、资源、DNS 与核心设置

- `core.delay {name,url?,timeout?,expectedRevision?}` 对当前 Mihomo 的实际节点执行 URLTest。测速 URL/超时默认取持久设置；30 秒有界排队与网络请求预算分开，不把排队失败标成节点失败。错误返回实际脱敏原因（DNS、TLS、连接超时等）并写有限日志，配置/节点已变更则返回 `STALE_OPERATION`。可达的 HTTP 响应按官方 Mihomo 的默认 URLTest 语义计为有效延迟，不以假结果替换失败。
- `core.previewDelay {config,name,revision?,url?,timeout?}` 仅在 `stopped` 状态，从传入订阅的静态节点或本地 inline payload 创建临时 Mihomo 出站，叠加当前 desired 应用偏好后独立测速；不启动核心、监听、系统代理或 TUN，不下载 provider。最多 4 个请求并发，超时至多 30 秒，满额立即返回 `PREVIEW_BUSY`。连接开始/停止会取消请求并释放临时 socket，状态/偏好已变则返回 `STALE_OPERATION`；非停止态返回 `PREVIEW_NOT_STOPPED`。临时 HEAD 采用该配置自身的统一延迟设置，不改变全局测速开关、Hook、活动节点健康历史或转发统计。链式代理、hosts、文件证书、额外连接池及尚不能安全隔离的传输/解析依赖返回明确 `PREVIEW_UNSUPPORTED`，不能改走直连后伪报节点结果。literal-IP 入口不执行入口 DNS，完整订阅 DNS 块不影响此类节点的独立探测；域名入口使用私有解析器，不读取停止后残留的 Mihomo 全局 resolver。
- 离线入口解析与固定核心的 `proxy-server-nameserver` 语义一致：该专用解析器不继承全局 `respect-rules`，因此开启普通 DNS 规则分流不会阻止域名节点独立测速，也不会让入口解析绕回尚未启动的节点。普通 `nameserver`、fallback 和目标域名策略不替代已明确的专用入口上游；开启 `respect-rules` 却没有专用上游时与完整核心一致拒绝该配置。专用上游自己的代理组、额外参数或尚不能隔离的 `proxy-server-nameserver-policy` 仍明确未执行，不静默改走其他 DNS。参见[官方 DNS 说明](https://wiki.metacubex.one/config/dns/)和固定 `config/config.go` 的 `parseNameServer(cfg.ProxyServerNameserver, false, ...)`。
- 普通静态 Hysteria2/TUIC 也支持离线测速：先私有解析并遵守ip-version，再以最多两个候选创建真实QUIC会话；保留原server的默认TLS名、显式SNI、证书指纹、鉴权和目标hostname。临时UDP只供出站，应用持有并在超时、取消、开始连接、返回结果时强制关闭，等待候选任务结束，不依赖TUIC无操作的Base.Close。没有新增系统服务或本地代理监听。Realm/STUN、端口跳跃、ECH、链式代理、未加载provider等额外依赖仍明确未执行。真实本机IPv4/IPv6、SNI/证书/鉴权、HTTP204、黑洞超时、开始连接取消和重复会话资源回收分别测试。
- 保留各端原来的缺省上游，Apple 仍默认使用 DoH。显式 `system` 在 Windows 读取活动网卡，在 Android 由宿主提交非 VPN 网络地址和网络标识，在 Apple 平台通过系统解析器接口读取，在 Linux 读取 `/etc/resolv.conf`，缺失时仅尝试本机 systemd-resolved 发布的存根。排除隧道自身和本程序的 DNS 监听地址。
- 物理上游保存在内存里，切网后刷新解析缓存，保留原订阅和分流策略。系统上游不可用时仅按同组及原配置的备用规则继续查询，专用策略失败时保留错误。停核测速和诊断使用独立快照，依赖运行中规则集、地理库或代理拨号且无法等价判断的查询会提示连接后再测。
- 设置页以客户端本地 JSON 记录为唯一主来源，不依赖 `settings.get`。`settings.sync {settings}` 接收完整偏好与 `portsConfigured` 元数据（新增 tun，兼容旧十二项），原子更新待应用镜像，返回 `{settings,requiresReconnect,validationLevel:"structure"}`；不重建或修改当前监听、选择、统计与连接。客户端在校验、连接及明确应用之前同步，失败不得继续用旧镜像启动；旧 get/set 仅保留适配兼容，不能反向覆盖本地主源。
- 可选参数 `null` 表示沿用订阅，`false/0` 保留实际含义。相同订阅版本也根据叠加后的真实配置判断是否需要重连；失败回滚和权限交接始终使用已应用参数，不顺带应用暂存设置。Windows 主程序显式传入安装目录 `config/<SID>/core` 作为 data-dir，配置和状态跟随该目录；Go 不读取或管理主界面本地偏好的权威副本。
- `settings.ports` 是五项整数 `mixed/http/socks/redir/tproxy`，默认 `7890/0/0/0/0`，`0` 关闭该监听；非零端口不能重复。Mixed/HTTP/SOCKS 持有实际监听对象并检查绑定错误，候选新端口在停旧前预检，保存不变更监听。系统代理优先 Mixed，禁用 Mixed 时可使用实际 HTTP 端口，两者全 0 时拒绝设置系统代理；TUN-only 可关闭全部本地端口。默认未配置时仍可避开被其他程序占用的默认端口，用户显式保存后严格使用手动端口；只读 `portsConfigured` 对应私有持久标记 `_portsConfigured`，供原生回放偏好时区分默认状态。
- Redir/TProxy 不是普通 HTTP/SOCKS 代理。TProxy 仅 Linux；Redir 支持 Linux，macOS 必须实际可读 `/dev/pf` 才可用；Windows/Android/iOS 明确拒绝无支持的透明端口。仅监听不代表已自动配置 OS 防火墙/转发规则，本模块不会为这些端口新增系统规则。
- DNS 覆盖初始为空。每个顶层字段为空 `null/''/[]/{}` 时继承订阅；非空数组或映射整体替换该字段，`false/0` 是有效覆盖。仅允许固定核心 RawDNS 已实现的字段，地址使用核心公开纯解析器检查，未知键拒绝；Windows 保存可执行隔离完整校验，移动端只做结构预校验，并通过 `validationLevel` 明确结果，完整解析留在用户确认重连路径。
- `subscriptionUserAgent` 默认 `Nodex/v0.1.0`，是常规设置中的唯一默认 UA 来源：共享客户端订阅请求、Mihomo 下载的 `global-ua` 及地理资源默认请求均使用它；provider 自己显式配置的请求头仍优先，不改变普通代理流量里的客户端 UA。覆写中的旧 `global-ua` 已移除，迁移不把它反写常规字段。`tcpConcurrent/unifiedDelay` 默认为 true，旧未设置/null迁移为true，明确false保留。本轮五项应用默认为 chrome 指纹、ETag关闭、memconservative、Geo自动更新开启/72小时；旧缺键/null补默认，已明确设置的每键值保留，用户清空这五项恢复应用默认，其余覆写空值仍继承订阅。`startup.get/set` 只管理当前用户 Run 值 `Nodex`，新布局指向安装根目录加引号的 `nodex.exe` launcher，旧同层开发布局保留回退；不注册 corehost，不创建服务。
- 策略组快照 `source` 区分订阅定义与核心内部生成的 GLOBAL。规则模式可隐藏内部组，但全局模式真实经 GLOBAL 路由，必须保留它的选择功能；用户自行定义同名 GLOBAL 仍标为订阅组。
- `resources.list` 返回实际代理集合、规则集合及 Geo 文件元信息；不输出订阅 URL、请求头或完整缓存路径。provider 更新继续使用 Mihomo 自身更新；Geo 使用独立下载、独立 Reader/loader 校验及原子保存，禁止调用会加载/关闭旧 mmap singleton 的上游更新函数。冷启动从固定内核默认配置取完整下载地址，不依赖未初始化的全局 ASN URL。所有 Geo 类型互斥，错误保留旧文件；文件真正改变后 `requiresRestart:true` 表示下次启动程序生效，不声称重新连接即热加载，也不重启活动服务。Windows 被 mmap 占用无法原子替换时明确失败保旧。自动 Geo 更新也复用安全路径。下载期间既有转发继续工作；重建/停止仍使用原有 `RESOURCE_BUSY` 保护。
- `dns.query {domain,type?,timeout?}` 使用当前核心解析器发起真实查询；`dns.records` 和 `dns.clear` 读取/清空实际解析 Hook 的内存记录。最多保留 500 条，含查询来源、上游、缓存、应答、响应码、错误和耗时，不创建历史文件。主动查询与 DNS 历史明确分开，不把连接列表当 DNS 记录。

更新清单由同模块 `updater` 独立处理。核心 `Invoke` 只路由 `updates.check/download/prepareInstall`，系统包签名验证与用户安装由 Windows/Android 原生宿主执行。

`settings.sync {settings}` 是 Nodex 应用内部的完整偏好镜像同步，不是 Mihomo 的设置读取或配置应用。完整偏好包含 ports 五项、portsConfigured、subscriptionUserAgent、testUrl、testTimeout、logLevel、ipv6、tcpConcurrent、unifiedDelay、findProcessMode、dns、overrides、tun；旧十二项请求未带 tun 时保留当前 TUN 偏好，新请求用显式 null 取消。拒绝 requiresReconnect 等执行状态及私有字段。同步只更新 desired，不改当前监听、选择、计数或连接；失败回滚与 UAC 继续使用 appliedSettings。

`tun` 为 null 或 Windows 六项可选对象：`stack`（system/gvisor/mixed）、`mtu`（1280～9000）、`autoRoute`、`autoDetectInterface`、`strictRoute`（布尔值）、`dnsHijack`（最多16条 any:port/IP:port，可带 tcp:// 或 udp://）。空值沿用平台默认，false 保留。默认 gvisor/1500/自动路由开启/自动接口开启/严格路由关闭/any:53；固定内核按目标地址处理 DNS 劫持，前缀不单独限制协议。保存只构造禁用状态候选参与 hash，真实 enable/device/fd/地址继续由宿主管理；运行中使用 applied 参数，待应用设置仍需用户确认。Android/Apple 自定义这六项明确不支持，平台 fd/PacketFlow 推荐值独立管理。本轮只测试参数构造、暂存、拒绝与既有转发，未操作真实系统代理注册表、UAC或TUN驱动/路由。

## 出口、逐节点诊断与覆写边界

- 快照的 `up/down` 来自 Mihomo 每秒流量计数，`memory` 为内核进程 RSS（`memorySource:core_process_rss`），不是独立桌面 UI 进程的合计内存；`sampledAt` 为实际采样时刻。`core.egress {force?}` 经固定内核 `tunnel.ResolveRoute` 的当前模式/规则选择真实出站，再通过该实际流查询 `https://one.one.one.one/cdn-cgi/trace`。不要求选组，旧group输入不再绕过规则；返回实际chain，直连明确标记direct，不以系统直连查询冒充代理出口。trace同请求的ip与loc提供IP/国家地区码countryCode，不把colo机房当地区，也不编造未提供的城市。按运行代次、版本、模式及嵌套分组选择缓存60秒，强制刷新最少间隔5秒。查询有界且锁外网络，配置变化丢弃迟到结果；负载均衡结果代表这次查询实际出口。官方说明：https://developers.cloudflare.com/fundamentals/reference/cdn-cgi-endpoint/ 。快照coreVersion/coreCommit给出真实固定核心版本，不以应用版本代替。
- `core.nodeDiagnosis {name,url?,timeout?,expectedRevision?}` 直接使用该实际 Mihomo 节点的独立连接，不调用修改 alive/history 的 URLTest。返回入口 DNS 候选、入口连接、节点 TLS、鉴权和最终 URL 请求五阶段。成功连接可读取当前进程的 RemoteAddr，目标节点公网地址需与可验证的入口证据分别展示；多路复用、QUIC 或协议未公开的握手事件明确 `not_observable`，完整请求证明链路可用时仅标 `proven_by_request`，没有虚构单独 TLS/鉴权耗时。TLS 证书校验保持开启，目标站点 TLS 失败不误归为节点 TLS 失败；失败不清连接、统计或负载均衡健康记录。
- `settings.overrides` 只接受固定 RawConfig 已接入白名单；空值继承、非空顶层整项替换，false/0 保留，保存不应用当前实例。保留指纹、TCP 保活、入站 TFO/MPTCP、局域网鉴权/IP 范围、hosts、Geo、实验参数、嗅探及仅内核时钟 NTP。全局 UA 使用常规设置的唯一字段，控制器不开放；节点/分组/规则/providers 不可覆写，平台地址/fd/路由及任意本机路径由宿主管理。未知键即使为空也报错，完整校验继续使用隔离或用户确认重连路径。
- 不启用 HTTP 控制器；external-controller 及 TLS/Unix/pipe、secret/CORS、external-ui 订阅字段继续剥离，用户覆写不能重新启用。应用所有取数/修改直接经受保护的原生 IPC 调用 Go 方法，不依赖本机 HTTP/WebSocket 控制端口；旧四项公共控制器/UA偏好只在迁移时定向清理。
- 日志继续保留最多300条内存记录，并把同样脱敏文本写入 data-dir/logs/core.log 与一份 core.log.1，各不超过1MiB；文件失败不阻断内存日志/转发，也不递归记录。普通追加不重建已删除的目录/文件。`logs.clear` 清空内存、当前文件及旧轮转文件。`dns.records/clear {category?}` 支持按发起用途及缓存筛选。诊断在协议实际解析时接收官方 Resolver 返回的候选，保留地址族和 hosts/字面量信息。上游连接地址与缓存标志仅出现在官方日志提供了相应证据的记录中。

覆写为空表示“不覆写，应用默认”。普通网络/DNS/hosts 默认继承订阅；五项应用默认及Windows本地DNS监听按上文管理。安全归一化例外继续有效：订阅鉴权/嗅探被剥离，NTP默认关闭，仅显式应用偏好启用；全部 HTTP 控制器、secret/CORS、external-ui、TLS文件、listeners/tunnels/script、interface/routing-mark/iptables 等仍被过滤。TUN与监听由专用接口/宿主管理，未知或已移除参数明确拒绝。自动组 Now 只用于观察和出口缓存；重连只恢复 selector 或真实 fixed，不能把 url-test/fallback 的自动结果固定成用户选择。

离线测速保留节点 `ip-version` 的 dual/ipv4/ipv6/ipv4-prefer/ipv6-prefer，独立拨号器实际筛选/优先相应地址族，并分别遵守全局ipv6和DNS ipv6开关。诊断保留订阅的 server 域名，分别展示解析观测、连接对端、节点 TLS、鉴权与最终请求状态。

首页出口查询明确指定只读观测目标：规则模式使用节点页当前订阅组，全局模式使用内置 GLOBAL，直连模式使用 DIRECT；规则/全局各自选择同一节点时检测该节点，直连检测实际直连出口。仅本次请求使用指定 proxy.DialContext，不临时切模式、不写 selector、不添加业务规则；空 group 的旧调用仍按查询目标实际匹配规则。Cloudflare trace 返回本次请求观察到的出口。组织、网络类型和质量辅助信息向 `https://api.ipquery.io/{明确的出口IP}?format=json` 查询，不用第二次请求的来源IP冒充第一次出口（负载均衡可能选择不同节点）。该服务不要求 API key，字段见 https://ipquery.io/developers/fields 。只保留对应同一个IP的组织、已明确分类和原始 `risk_score`（0～100）；未知不解释为0/优，不把机房直接当恶意，质量不是测速或安全保证（https://ipquery.io/glossary/risk-score）。辅助请求复用同一观测代理目标，限3秒且共享出口查询8秒总截止，最多读取64KiB；失败保留成功IP。相同路由/相同出口元信息缓存30分钟，缺数据缓存5分钟，手动强制刷新可重查；不改活动选择、连接或统计。

## Mihomo DNS 路径核对（2026-11-18）

以当前固定提交 `af0c8cd6fe314e01cad8bb6bfbe3df717262a1a0` 的源码为准，并对照官方 [DNS 配置](https://wiki.metacubex.one/config/dns/)、[解析流程](https://wiki.metacubex.one/config/dns/diagram/) 与 [TUN DNS 劫持](https://wiki.metacubex.one/config/inbound/tun/#dns-hijack)。诊断不重建节点、不改 Resolver、不修改 hosts、TUN、系统代理、健康历史和计费统计。

| 请求目的 | 固定内核实际路径 | FakeIP 与观测边界 |
| --- | --- | --- |
| 应用向内置 DNS Service 查询 | Service 的 hosts / FakeIP 过滤与合成 / 普通 Resolver 中间件 | 此层根据 enhanced-mode、地址族与过滤策略处理客户端看到的映射地址 |
| 节点 server 域名 | Mihomo resolver 包装层的配置 hosts、启用的系统 hosts；随后 ProxyServerHostResolver | 不调用内置 FakeIP Service；原始应答仍可能被外部网络或另一 TUN 改写 |
| 已配置专用节点 DNS | proxy-server-nameserver-policy → proxy-server-nameserver | 不与普通 nameserver/fallback 混用；固定源码将此专用路径 respect-rules 设为 false，显式 #代理/#接口仍按配置生效 |
| 未配置专用节点 DNS | nameserver-policy → nameserver / fallback 与 fallback-filter | 使用默认 Resolver 的实际策略，不自行补一套公共 DNS |
| DNS 服务器自身的域名 | default-nameserver 引导解析 | 不是节点 server 的通用备用 DNS，不能在主入口失败后拿其答案冒充主路径 |
| 规则匹配所需目标 IP | 按需使用 DefaultResolver；no-resolve 等规则语义保持内核原样 | 只在规则实际需要时解析，不把目标网站地址当成节点入口 |
| 直连目标域名 | DirectHostResolver；专用 direct-nameserver 按 direct-nameserver-follow-policy 决定是否跟随普通 policy | 未配置专用直连 DNS 时沿用默认 Resolver；TCP/UDP 行为由固定内核处理 |
| 代理目标域名 | 域名规则命中代理时可将域名交给节点；IP 规则需要时才先本地解析 | 不保证客户端为每个目标产生本地 A/AAAA；不能以没有本地记录认定连接失败 |
| 应用连接 FakeIP | tunnel 恢复对应域名、清除虚拟目标 IP，再执行路由 | 这是应用目标映射恢复，不是为代理 server 分配 FakeIP |

Nodex 在官方 Resolver 的 Lookup 边界收集返回给调用方的地址，保留 A、AAAA 实际候选，单独记录官方 DNS 日志提供的上游答复和缓存命中。节点诊断按入口域名与本次拨号窗口收集节点解析事件；并发连接或复用会话可能共享解析。当前 socket 对端、节点入口解析、同名查询的上游候选各有独立来源。内核未公开的上游或缓存状态保持未知。

出口缓存与迟到核验仅追踪明确目标的相关选择/拨号依赖，不再因无关自动组刷新丢弃有效出口。核心实例、运行代次、配置、模式与相关选择变化仍使观测失效。UI/客户端共享选择链数据指纹；原生额外核验 dialer-proxy、负载均衡成员及代理实例依赖。自动组的普通 DialContext 失败仍可能触发 Mihomo 自身的健康检查；应用不主动调用 URLTest 或重写健康历史来探测出口。

切模式使旧 JS 请求失效时，旧原生查询可能还在结束。EGRESS_BUSY 在同一个15秒界面总预算内每500ms静默补查，等待期间不并发；失效、退出、超时后取消等待，不能留下后台无限重试。国旗复用已有本地 PNG，Windows 不依赖区域旗帜字体；国家与城市显示在网络类型前面。

出口质量按 IP 类型和标记分级。住宅/移动/商业为“优”，机房为“普通”，Tor 或滥用标记为“风险”，没有明确类型和标记为“未知”。旧 riskScore 仅为响应兼容保留，不参与徽章计算。ident.me、ip-api.com、IPQuery 首波并发，IPLocate、ipapi.is、ProxyCheck 依次作为后备；每个响应核验同一已确认出口 IP，最多六源，辅助预算3秒且受原8秒总预算限制。来源失败、429或超时不清除有效出口 IP；组织与地区仍核验同 IP，不能串用其他代理的结果。

## 服务状态辅助检测（2026-11-18，源码）

`core.services {names?,timeout?}` 支持 13 项服务检测，目标网址由原生侧固定定义，返回各服务状态、延迟、地区、实际节点链以及按该节点另行查询的出口 IP。每次 HTTP 新连接按当前 Mihomo mode/rules 选路，不依赖本地 HTTP/Mixed 监听端口；不会调用 URLTest、切选择、重启核心或将辅助字节记入业务统计。服务端按目的地址选择不同物理出口时，辅助 IP 站的结果仍不能宣称是该服务 TCP 连接的源 IP。

最多4个服务并发，单请求默认10秒，整批（含出口查询）最多60秒，Windows/Apple桥等待70秒、客户端65秒。每项未测为“待检测”，限制地区、运营商限制、仅自制内容、超时等按实际响应区分；网络/TLS或最终重定向失败不沿用前一跳出口。切配置/模式/节点后旧结果作废；重新检测同服务取消旧批次，其他 Engine 不受影响。客户端合并重复点击、同路由自动观测缓存60秒；手动重测可绕过缓存。

首页只自动检测已启用顺序的前4项；详情只读缓存，用户明确点击后再检测单项或全部。顺序/启用项通过宿主 storage 保存，不写订阅，不影响路由规则。存储缺字段、坏版本或读取超时不能默认为首次使用；迟到的旧读取不能覆盖成功保存。来源与许可见 `SOURCES.md`。
## 全局模式保留原策略组（2026-11-18）

客户端在规则和全局模式均显示订阅原组。全局模式点击原组仅设置 `GLOBAL → 原组`；选择自动选择/故障转移组本身不会把其 `Now` 固定成节点。手动点节点时沿用原组 `Set` 的显式选择行为；负载均衡没有手动固定节点接口，继续由内核分配。首页与节点页使用同一实际组，恢复会话后经过直连再回全局不会因旧浏览页签换到别的组。没有原组时保留 GLOBAL 原列表，自定义 GLOBAL 仍按订阅定义运行，不创建自引用。

客户端校验成员及组引用，核心操作保留现有串行队列；连续不同组的选择不会被 busy 静默吞掉。仅持久化用户明确选择的 `GLOBAL → 分组`，不展开自动组 `Now`；启动恢复会先检查当前运行组图，不合适的保存项只警告跳过。部分命令失败时读取真实快照，不对自动组做盲目回滚或重建核心。

原生在 `core.select GLOBAL` 的 `Set` 前额外遍历目标全部真实组成员和 `dialer-proxy`。按实际代理对象身份去重，发现依赖绕回 GLOBAL 就拒绝，保留既有服务/选择/连接；不调用 `Now` 或健康测试来完成预检。Mihomo 原有静态组 DAG 检查继续生效，此处补的是组边与节点拨号依赖混合成环的缺口，不改 provider 热更新生命周期或自动组算法。

隔离真实网络回归覆盖 GLOBAL 委托手动组、URLTest 健康失败后自动选择、Fallback 失败切换及恢复、RoundRobin 六个连接各节点三条；自动组 Fixed 为空、已建立回环连接贯穿切组/切模式、实例/运行代次及流量基线保持。前述诊断、出口和忙状态修改随本次 Windows 包一同交付。
