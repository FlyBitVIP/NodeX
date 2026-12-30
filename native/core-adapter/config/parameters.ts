import type {ApplicationPreferences, PortSettings, RoutingRuleType, TunPreferences} from '@nodex/contracts';
import shared from './shared.json';

/** 内核和客户端采用同一组校验范围，单位随字段名标明。 */
export const SHARED_LIMITS = Object.freeze(shared.limits);
/** 订阅请求允许的最长等待时间，单位为毫秒。 */
export const MAX_SUBSCRIPTION_TIMEOUT = SHARED_LIMITS.maxSubscriptionTimeoutMs;
/** 流量统计可配置的最长保留天数。 */
export const MAX_TRAFFIC_RETENTION_DAYS = SHARED_LIMITS.maxTrafficRetentionDays;

/** 字符串长度按 JavaScript 的 UTF-16 代码单元计算，下载与备份按字节计算。 */
export const CLIENT_LIMITS = {
  /** 订阅名称的长度上限，适用于导入、重命名和备份恢复。 */
  profileNameLength: 200,
  /** 订阅自动更新的最长间隔，单位为小时。输入 0 关闭自动更新。 */
  profileUpdateHours: 365 * 24,
  /** 单份订阅、覆写或编辑器文档的最大文本长度。 */
  documentUnits: 10 * 1024 * 1024,
  /** 编辑器一次查找允许输入的最大文本长度。 */
  editorQueryUnits: 64 * 1024,
  /** DNS 或附加覆写单个分区序列化后的最大文本长度。 */
  settingsSectionUnits: 64 * 1024,
  /** 一次设置变更序列化后的最大文本长度，包含所有提交的分区。 */
  settingsPatchUnits: 128 * 1024,
  /** 单次 HTTP 订阅下载允许接收的最大字节数。 */
  subscriptionBytes: 10 * 1024 * 1024,
  /** 整份备份编码为 UTF-8 后的字节数上限，包含内嵌图片。 */
  backupBytes: 16 * 1024 * 1024,
  /** 备份内背景图片经 Base64 解码后的字节数上限。 */
  backupImageBytes: 10 * 1024 * 1024,
  /** 未指定专用上限时，普通 HTTP 请求可读取的最大响应字节数。 */
  httpResponseBytes: 2 * 1024 * 1024,
  /** Android 和 iOS 上实际同时执行的节点测速任务数上限。 */
  mobileDelayConcurrency: 16,
  /** Windows、macOS 和 Linux 上实际同时执行的节点测速任务数上限。 */
  desktopDelayConcurrency: 32,
  /** 内核未启动时，一批独立测速最多接收的节点数。 */
  previewQueueSize: 1024,
  /** 按用户排序在首页展示的服务检测项目数上限。 */
  homeServiceCount: 4,
  /** 每份订阅最多保存的自定义链式代理条数。 */
  proxyChains: 64,
  /** 每份订阅最多创建的自定义节点组数。 */
  routingGroups: 200,
  /** 一个自定义节点组允许提交的节点数上限，按去重前的列表计数。 */
  routingGroupNodes: 1500,
  /** 每份分流规则列表的条数上限，包含托管服务展开的匹配项。 */
  routingRules: 12_000,
  /** 远程规则集名称的最大长度，也用于截取根据网址生成的建议名称。 */
  remoteRuleNameLength: 128,
  /** 远程规则集下载地址的最大文本长度。 */
  remoteRuleUrlLength: 4096,
  /** 单个远程规则集的请求头文本长度上限，业务层累计各名称和值的长度。 */
  remoteRuleHeaderUnits: 16 * 1024,
  /** 远程规则集自动更新间隔的上限，单位为秒。0 表示只手动更新。 */
  remoteRuleIntervalSeconds: 365 * 24 * 60 * 60,
  /** 单份订阅允许保存的远程规则集数量。 */
  remoteRuleProviders: 128,
  /** 批量刷新内置规则集时同时执行的下载任务数上限。 */
  builtInRuleDownloads: 4,
  /** 内核下载单个远程规则集时允许的最大字节数。 */
  remoteRuleDownloadBytes: 16 * 1024 * 1024,
  /** 分流脚本名称的长度上限，迁移旧脚本时按此长度截取。 */
  scriptNameLength: 120,
  /** 单个分流脚本源码的最大文本长度。 */
  scriptUnits: 128 * 1024,
  /** 复合分流规则中括号表达式的最大文本长度。 */
  compoundRuleLength: 2048,
} as const;

/** 轮询周期和超时均以毫秒计。测速回包宽限时间不计入实际网络耗时。 */
export const CLIENT_TIMING = {
  /** 前台刷新内核快照和读取外部链接的默认周期，单位为毫秒。 */
  snapshotPollMs: 1000,
  /** 窗口隐藏时的最短轮询周期，单位为毫秒。前台周期更长时沿用前台值。 */
  backgroundPollMinMs: 5000,
  /** 等待订阅路由或新设置在宿主生效的最长时间，单位为毫秒。 */
  applyTimeoutMs: 12_000,
  /** 等待隧道启动、恢复或设置生效时读取状态的间隔，单位为毫秒。 */
  applyPollMs: 250,
  /** 启动请求超时后继续核对候选订阅运行状态的时长，单位为毫秒。 */
  activationRecheckMs: 30_000,
  /** 检查订阅是否到期的周期，单位为毫秒。每份订阅单独计算更新时间。 */
  profileUpdatePollMs: 60_000,
  /** 自动检查客户端新版本的周期，单位为毫秒。 */
  appUpdateCheckMs: 24 * 60 * 60 * 1000,
  /** 下载更新包时读取进度的间隔，单位为毫秒。 */
  appUpdateProgressMs: 250,
  /** 节点测速结果的有效期，单位为毫秒。超过此时间后，重新进入或恢复节点页会触发测速。 */
  delayRefreshMs: 15 * 60 * 1000,
  /** 测速或诊断结束后额外等待原生回包的时间，单位为毫秒。 */
  probeResponseGraceMs: 5000,
  /** 普通 HTTP 请求未指定超时时的等待时间，单位为毫秒。 */
  httpTimeoutMs: 20_000,
  /** 出口未变时服务检测结果可复用的时间，单位为毫秒。手动强制检测跳过缓存。 */
  serviceCacheMs: 60_000,
  /** 读取服务检测排序和禁用设置的最长等待时间，单位为毫秒。 */
  serviceSettingsTimeoutMs: 10_000,
  /** 等待原生服务检测返回结果的最长时间，单位为毫秒。 */
  serviceResponseTimeoutMs: 65_000,
  /** 等待出口信息查询返回结果的最长时间，单位为毫秒。 */
  egressResponseTimeoutMs: 15_000,
} as const;

/** 代理端口设置的有效键名，顺序与共享端口配置一致。 */
export const PROXY_PORT_KEYS = Object.freeze(Object.keys(shared.defaults.ports) as (keyof PortSettings)[]);
/** 代理模式，分别按规则分流、使用全局出口或直接连接。 */
export const ROUTE_MODES = ['rule', 'global', 'direct'] as const;
/** 主题偏好，分别为跟随系统、浅色、深色。 */
export const THEME_OPTIONS = ['system', 'light', 'dark'] as const;
/** 内核日志最低级别选项，按调试至静默的顺序排列。 */
export const LOG_LEVELS = ['debug', 'info', 'warning', 'error', 'silent'] as const;
/** 进程识别策略，依次为关闭、按规则需要识别、始终识别。 */
export const PROCESS_MODES = ['off', 'strict', 'always'] as const;
/** 移动端可选的启动页，依次为首页、节点、订阅和设置。 */
export const MOBILE_STARTUP_PAGES = ['home', 'nodes', 'profiles', 'settings'] as const;
/** DNS 查询工具可请求的记录类型。 */
export const DNS_QUERY_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS'] as const;
/** 可手动选择的虚拟网卡协议栈，留空时采用宿主默认值。 */
export const TUN_STACKS = ['system', 'gvisor', 'mixed'] as const;
/** 使用布尔值表示的 TUN 选项，分别控制自动路由、出口网卡检测和严格路由。 */
export const TUN_BOOLEAN_FIELDS = ['autoRoute', 'autoDetectInterface', 'strictRoute'] as const;
/** 允许通过设置页覆写的 TUN 参数，设备名和文件描述符由宿主管理。 */
export const TUN_FIELDS = ['stack', 'mtu', ...TUN_BOOLEAN_FIELDS, 'dnsHijack'] as const satisfies readonly (keyof TunPreferences)[];

/** 界面可提交的偏好字段。端口配置标记 portsConfigured 仅由存储层维护。 */
export const SETTINGS_KEYS = [
  'testUrl', 'testTimeout', 'testConcurrency', 'logLevel', 'ipv6', 'tcpConcurrent', 'unifiedDelay',
  'findProcessMode', 'dns', 'overrides', 'ports', 'subscriptionUserAgent', 'subscriptionTimeout',
  'updateSubscriptionsOnStartup', 'startupPage', 'autoUpdateApp', 'tun',
] as const satisfies readonly Exclude<keyof ApplicationPreferences, 'portsConfigured'>[];

/** 支持 no-resolve 的规则类型，匹配时可跳过额外的域名解析。 */
export const NO_RESOLVE_RULE_TYPES: ReadonlySet<string> =
  new Set<RoutingRuleType>(['IP-CIDR', 'IP-CIDR6', 'GEOIP', 'RULE-SET']);
/** 以括号表达式为条件的复合规则类型，表达式内部允许逗号。 */
export const COMPOUND_RULE_TYPES: ReadonlySet<string> =
  new Set<RoutingRuleType>(['AND', 'OR', 'NOT', 'SUB-RULE']);
