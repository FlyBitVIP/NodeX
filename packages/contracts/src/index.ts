import {defaultSubscriptionUserAgent} from '../../../native/core-adapter/config/defaults';
import type {LOG_LEVELS, MOBILE_STARTUP_PAGES, PROCESS_MODES, ROUTE_MODES, THEME_OPTIONS, TUN_STACKS} from '../../../native/core-adapter/config/parameters';
import type {CustomRoutingNodeGroup, GlobalRoutingScript, ProxyChain, ProxyChainView, RemoteRuleProvider, RemoteRuleProviderDraft, RoutingPlan, RoutingRule, RoutingRules, RoutingScriptOutput, RoutingScriptOverride, RoutingTraceInput, RoutingTraceResult, RuleSetContentPage} from './routing';
import type {MitmCertificate, MitmRecord, MitmStatus} from './mitm';
import type {ConnectionPage, ConnectionQuery, ConnectionRecord, TrafficStatistics} from './network-records';

/** UI、共享业务与原生宿主共用的协议；网络数据本身不经过 JS。 */
export type ThemePreference = typeof THEME_OPTIONS[number];
export type NodeDisplayMode = 'default' | 'compact';
export type NodeSortMode = 'default' | 'name' | 'delay';
export type AppAccessMode = 'all' | 'allow' | 'deny';

/** Android VpnService 的设备级设置，白名单和黑名单分别保存。 */
export interface AppAccessPolicy {
  mode: AppAccessMode;
  allow: string[];
  deny: string[];
}

export interface AppAccessApp {
  packageName: string;
  name: string;
  icon?: string;
  system: boolean;
}
export type BackgroundFit = 'cover' | 'contain' | 'stretch' | 'repeat';

export interface AppearancePreferences {
  accentColor?: string;
  /** 原生复制到应用私有目录的本地图片 URI，不保存图片 base64。 */
  background?: {uri: string; name?: string};
  /** 背景图片铺设方式，缺省为 cover。 */
  backgroundFit?: BackgroundFit;
  /** 背景图上方组件的底色透明度，与配置和备份中的滑块值对应。 */
  backgroundOpacity: number;
}
export type RouteMode = typeof ROUTE_MODES[number];
export type CoreState = 'stopped' | 'starting' | 'running' | 'stopping' | 'error';
export type NoticeLevel = 'info' | 'warning';
/** 独立的待确认提示队列，不会因其他操作清除 error/notice 而丢失真实错误。 */
export interface ClientAlert {id: number; level: 'error' | 'warning'; message: string; action?: 'openMacExtensionSettings' | 'openMacVpnSettings' | 'retryIosVpnPermission';}

export interface NativeReply<T = unknown> {
  ok: boolean;
  data?: T;
  error?: {code: string; message: string; retryable?: boolean};
}

/** 原生模块统一使用字符串 JSON，避免各宿主版本的 Codegen 类型差异。 */
export interface NativeTransport {
  invoke(method: string, payload: string): Promise<string>;
}

export interface ProxyNode {
  name: string;
  type: string;
  providerName?: string;
  /** 链式出口在实际配置中引用的前置节点或策略组。 */
  dialerProxy?: string;
  /** 前置节点的协议。策略组尚未确定节点时，返回策略组类型。 */
  dialerProtocol?: string;
  delay?: number;
  failed?: boolean;
  error?: string;
  /** 独立测速区分节点网络失败与未执行。缺少依赖或宿主繁忙属于未执行。 */
  delayStatus?: 'success' | 'failed' | 'not_executed';
  /** 原生测速或宿主请求错误码，区分节点超时、测速请求超时和其他故障。 */
  delayErrorCode?: string;
  selected?: boolean;
  group?: string;
  country?: string;
  history?: Array<{time: string; delay: number}>;
}

export {egressSelections} from './egress';
export {builtInProxyType, canSelectProxyGroupMember, supportsProxyGroupSelection} from './proxy-groups';

export interface ProxyGroupMember {
  name: string;
  type: string;
  kind: 'node' | 'group' | 'builtin';
}

export interface ProxyGroup {
  name: string;
  type: string;
  now: string;
  all: string[];
  source?: 'subscription' | 'internal';
  /** 内核或配置提供的直接成员，按 all 的顺序排列。 */
  members?: ProxyGroupMember[];
  selectable?: boolean;
  /** 自动策略组手动指定的成员。空字符串表示由内核自动选择。 */
  fixed?: string;
}

export interface PortSettings {
  mixed: number;
  http: number;
  socks: number;
  redir: number;
  tproxy: number;
}

export interface CoreSnapshot {
  /** 仅轮询携带版本。增量回包的空数组不得覆盖相同运行实例的完整拓扑。 */
  topologyVersion?: string;
  topologyUnchanged?: boolean;
  coreVersion?: string;
  coreCommit?: string;
  dnsListen?: string;
  state: CoreState;
  generation: number;
  /** 原生 Engine 实例的生命周期标识，宿主可省略。 */
  instanceId?: string;
  /** 正在转发的订阅，同版本的两份配置也能区分。 */
  profileId?: string;
  revision?: string;
  mode: RouteMode;
  startedAt?: string;
  systemProxy: boolean;
  tun: boolean;
  allowLan: boolean;
  port: number;
  ports?: PortSettings;
  portFallback?: {requested: number; actual: number};
  localIp?: string;
  up: number;
  down: number;
  uploadTotal: number;
  downloadTotal: number;
  upPeak: number;
  downPeak: number;
  memory: number;
  memorySource?: string;
  sampledAt?: string;
  /** 宿主测量的整个应用内存占用，独立于内核进程读数。 */
  applicationMemory?: number;
  groups: ProxyGroup[];
  nodes: ProxyNode[];
  connections: ConnectionRecord[];
  /** 原生记录总数，不受明细上限、DNS 分类或当前页影响，可缺省。 */
  recordCounts?: {connections: number; tcp: number; udp: number; requests: number; dns: number};
  capabilities: Record<string, boolean>;
  lastError?: string;
}

export interface SubscriptionProfile {
  id: string;
  name: string;
  /** true 表示用户已改名，false 表示跟随订阅响应头，缺省表示名称来源未知。 */
  nameEdited?: boolean;
  kind: 'subscription' | 'file' | 'fboard';
  url?: string;
  config: string;
  /** 原始下载或文件文本。未保存原文时缺省，不使用最终配置代替。 */
  rawContent?: string;
  /** 每份订阅独立保存的用户 YAML，远端刷新只更新订阅内容。 */
  customOverride?: string;
  /** 仅本机、按订阅保存的分流规则。下载时保持该列表。 */
  routingRules?: RoutingRule[];
  /** 迁移用的路由计划，脚本、规则和节点组分别存储。 */
  routingPlan?: RoutingPlan;
  routingScriptOverride?: RoutingScriptOverride;
  routingNodeGroups?: CustomRoutingNodeGroup[];
  routingScriptOutput?: RoutingScriptOutput;
  /** 最终合成层中被关闭的规则标识，保持规则及其原始顺序。 */
  finalRuleDisables?: string[];
  remoteRuleProviders?: RemoteRuleProvider[];
  proxyChains?: ProxyChain[];
  /** 自动更新开关独立于间隔。迁移时将 0 小时视为关闭，响应头不能重新开启。 */
  autoUpdateEnabled?: boolean;
  /** 自动更新间隔，单位小时；新网络订阅默认 1 小时。 */
  autoUpdateHours?: number;
  homepage?: string;
  /** 账号能力由订阅响应头声明，与订阅名称和 kind 字段无关。 */
  apiType?: 'fboard';
  /** 面板声明的客户端通信基础地址，可包含部署前缀，不包含 /api。 */
  apiUrl?: string;
  lastCheckAt?: string;
  revision: string;
  createdAt: string;
  updatedAt?: string;
  error?: string;
  upload?: number;
  download?: number;
  total?: number;
  expire?: number;
}

/** 配置文件的静态预览，不代表核心已经连接；远程 provider 需运行后才能取得实际节点。 */
export interface ProfilePreview {
  profileId: string;
  revision: string;
  nodes: ProxyNode[];
  groups: ProxyGroup[];
  providerPending: boolean;
  /** 停止态展示待应用候选时明确标记，独立测速使用这份相同配置。 */
  pending?: boolean;
  /** 跨订阅链路的内部出站，仅用于从节点列表过滤。 */
  internalProxyNames?: readonly string[];
  /** 本机配置实际编入的链式节点，以便区分同名的订阅节点。 */
  localChainNames?: readonly string[];
}

export interface AccountSession {
  baseUrl: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  user: Record<string, unknown>;
}

/** 内嵌用户中心的易失状态，不传输或保存网页凭证到共享 JS 状态。 */
export interface AccountPortal {
  session: string;
  profileId: string;
  baseUrl: string;
  url: string;
  title?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: string;
  /** 支付/OAuth 等非用户手势外跳待确认地址；仅存于易失会话。 */
  externalUrl?: string;
  externalKind?: 'browser' | 'import';
}

/** 原生持久化的核心偏好；null 表示沿用订阅，读取状态不能作为写入字段。 */
export interface TunPreferences {
  stack?: typeof TUN_STACKS[number] | null;
  mtu?: number | null;
  autoRoute?: boolean | null;
  autoDetectInterface?: boolean | null;
  strictRoute?: boolean | null;
  dnsHijack?: string[] | null;
}

export type MobileStartupPage = typeof MOBILE_STARTUP_PAGES[number];

export interface ApplicationPreferences {
  testConcurrency: number;
  testUrl: string;
  testTimeout: number;
  logLevel: typeof LOG_LEVELS[number];
  ipv6: boolean | null;
  tcpConcurrent: boolean | null;
  unifiedDelay: boolean | null;
  findProcessMode: typeof PROCESS_MODES[number] | null;
  dns: Record<string, unknown> | null;
  /** 固定白名单的附加覆盖；null 沿用订阅，平台所有权字段不在其中。 */
  overrides: Record<string, unknown> | null;
  ports: PortSettings;
  portsConfigured: boolean;
  subscriptionUserAgent: string;
  subscriptionTimeout: number;
  updateSubscriptionsOnStartup: boolean;
  startupPage: MobileStartupPage;
  autoUpdateApp: boolean;
  /** 仅设置 TUN 参数；启停、设备名、fd、系统地址均由宿主控制。 */
  tun: TunPreferences | null;
}

/** 页面使用本地候选偏好，运行状态仅来自成功的应用前检查，不持久化。 */
export interface CoreSettings extends ApplicationPreferences {
  requiresReconnect?: boolean;
}

export interface ProfileDocument {
  profileId: string;
  kind: 'create' | 'raw' | 'override' | 'final' | 'globalOverride' | 'scriptOverride';
  title?: string;
  sourceRevision?: string;
  content?: string;
  error?: string;
  pending?: boolean;
}

/** 按出口类型和标记分级。信息缺失时保留未知状态。 */
export interface IPQuality {
  ip: string;
  source: 'identMe' | 'ipApiCom' | 'ipQuery' | 'ipLocate' | 'ipApiIs' | 'proxyCheck';
  type?: 'residential' | 'mobile' | 'business' | 'hosting';
  level: 'good' | 'normal' | 'risky';
  organization?: string;
  asn?: number;
  isProxy: boolean;
  isVpn: boolean;
  isTor: boolean;
  isAbuser: boolean;
}

export interface EgressResult {
  quality?: IPQuality;
  organization?: string;
  ipType?: 'hosting' | 'mobile' | 'other';
  /** 数据源提供的原始风险分值，范围为 0～100，缺失时表示未知。 */
  riskScore?: number;
  metadataSource?: 'ipquery';
  status: 'ok' | 'error' | 'selection_required' | 'not_connected';
  ip?: string;
  country?: string;
  countryCode?: string;
  region?: string;
  city?: string;
  chain?: string[];
  group?: string;
  mode: RouteMode;
  kind: 'proxy' | 'direct';
  checkedAt?: string;
  expiresAt?: string;
  error?: string;
  cached: boolean;
}

export interface StartupSettings {
  enabled: boolean;
  supported: boolean;
  requiresApproval?: boolean;
}

/** 订阅下载和内嵌用户中心共用已保存的设置与平台默认值。 */
export function effectiveSubscriptionUserAgent(configured: string | undefined, platform?: string): string {
  return configured || defaultSubscriptionUserAgent(platform);
}

/** User-Agent 仅保留可打印的 ASCII 字符，输入时去掉中文标点等字符。 */
export function sanitizeSubscriptionUserAgent(value: string): string {
  return value.replace(/[^\x20-\x7e]/g, '');
}

/** 来自当前内核/私有资源目录的真实资源，不包含订阅下载凭据。 */
export interface Resource {
  id: string;
  name: string;
  kind: 'proxy' | 'rule' | 'geo';
  vehicleType: string;
  count: number;
  size: number;
  updatedAt?: string;
  updating: boolean;
  canUpdate: boolean;
  /** 资源更新触发内核重载时返回新的运行代次，供客户端刷新快照。 */
  reloadedGeneration?: number;
}

/** 使用最终配置允许的加密节点 DNS 独立核对，不能据此推断本次拨号选择了哪个 IP。 */
export interface EntryDnsReference {
  addresses: string[];
  checkedAt: string;
  /** 按应答地址记录实际提供该地址的核对 DNS，来源未知时省略。 */
  upstreams?: Record<string, string>;
}

/** 使用本次诊断的节点解析配置取得的候选地址，可多于连接当时使用的地址。 */
export interface DnsAnswerMetadata {
  /** 对应每个 IP 实际返回它的上游，以及本次读取时的剩余 TTL（秒）。 */
  upstreams?: Record<string, string[]>;
  ttl?: Record<string, number>;
}

export interface EntryDnsResolution extends DnsAnswerMetadata {
  addresses: string[];
  source: 'hosts' | 'resolver';
  domain?: string;
  resolvers?: Array<{upstream: string; answers: Array<{address: string; ttl?: number}>}>;
  failedTypes?: ('A' | 'AAAA')[];
}

/** 原生解析器实际观测，或用户明确发起的诊断查询；与连接列表分开。 */
export interface DnsRecord extends DnsAnswerMetadata {
  domain: string;
  type: string;
  initiator: string;
  upstream?: string;
  cached: boolean;
  answers: string[];
  source?: 'lookup' | 'exchange' | 'upstream' | 'cache' | 'diagnosis';
  reference?: EntryDnsReference;
  /** 节点入口仅保留可用来描述入口的地址。普通 DNS 查询保留原始应答。 */
  entryAddressUnavailable?: boolean;
  addressWarning?: string;
  rcode?: string;
  error?: string;
  delay: number;
  time: string;
  /** 查询用途；cached 独立表示缓存，不能因此丢失节点入口/直连的来源。 */
  category?: DnsCategory;
}

export type DnsCategory = 'direct' | 'proxy' | 'node' | 'cache' | 'other';
export interface DiagnosisEvent {
  /** 仅来自本次拨号上下文，时间为 UTC RFC3339；address 可为 IP 或带端口的对端地址。 */
  at: string;
  status: 'running' | 'ok' | 'error' | 'info';
  message: string;
  delayMs?: number;
  address?: string;
  /** IP 包头中观测到的 TTL 或 IPv6 Hop Limit；与 DNS 记录的缓存秒数无关。 */
  packetTtl?: number;
  packetTtlUnavailable?: boolean;
}

export interface DiagnosisConnectionAttempt {
  /** 真实拨号的端点，或尚未观察到拨号的 DNS 候选地址。 */
  address: string;
  network?: string;
  status: 'running' | 'selected' | 'discarded' | 'failed' | 'protocol_failed' | 'succeeded' | 'unconfirmed' | 'not_observed';
  /** 最先观察到的有效响应，在指定地址族优先时可能不是最终采用的连接。 */
  firstResponse?: boolean;
  delayMs?: number;
  /** 完成本地址拨号或取得响应的实测微秒。 */
  delayUs?: number;
  /** 未完成拨号便结束观测时，本地址已等待的微秒。 */
  waitUs?: number;
  error?: string;
}

export interface NodeDiagnosis {
  requestId?: string;
  name: string;
  type: string;
  status: 'running' | 'success' | 'error';
  startedAt: string;
  finishedAt?: string;
  steps: Array<{
    id: 'entry_dns' | 'entry_connect' | 'chain' | 'node_tls' | 'protocol' | 'authentication' | 'target_tls' | 'url_test';
    status: 'running' | 'ok' | 'error' | 'not_observable' | 'not_applicable' | 'not_executed' | 'proven_by_request';
    message: string;
    events?: DiagnosisEvent[];
    connectionAttempts?: DiagnosisConnectionAttempt[];
    delayMs?: number;
    addresses?: string[];
    actualAddress?: string;
    /** 本次节点握手的套接字对端（IP:端口）。空字符串表示该次握手无法取得可展示的 IP。 */
    handshakeAddress?: string;
    /** 协议连接直接返回的对端，不依赖 DNS 窗口候选；不保证是其他隧道之外的物理公网。 */
    observedAddress?: string;
    resolution?: EntryDnsResolution;
    reference?: EntryDnsReference;
    entryAddressUnavailable?: boolean;
    addressWarning?: string;
    upstreams?: string[];
    source?: 'literal' | 'hosts' | 'resolver' | 'configured_backup';
    primaryUpstreams?: string[];
    primaryError?: string;
    cached?: boolean;
    statusCode?: number;
  }>;
  delay?: number;
  error?: string;
}

/** 只描述当前下载线路的字节数。切换线路重新下载时，进度允许回退。 */
export interface AppUpdateDownloadProgress {
  receivedBytes: number;
  totalBytes: number;
  route?: 'proxy' | 'direct' | 'system';
}

/** 批量下载随客户端继续运行，切换页面不影响本次结果。 */
export interface BuiltInRuleUpdate {
  profileId: string;
  total: number;
  failed: number;
  running: boolean;
  results: ReadonlyMap<string, Resource | string>;
}

export interface ClientState {
  routingScripts?: GlobalRoutingScript[];
  ready: boolean;
  /** 本地状态尚未读取或备份成功，禁止写入和启动后台任务。 */
  storageLoadError?: string;
  theme: ThemePreference;
  nodeDisplayMode?: NodeDisplayMode;
  nodeSortMode?: NodeSortMode;
  appearance?: AppearancePreferences;
  profiles: SubscriptionProfile[];
  activeProfileId?: string;
  /** 用户刚选中的目标用于界面回显，只有内核确认的订阅与策略组会持久化。 */
  requestedProfileId?: string;
  requestedProxySelections?: readonly {profileId: string; group: string; member: string}[];
  profilePreview?: ProfilePreview;
  core: CoreSnapshot;
  /** 桌面连接的开关预选，独立于系统代理和虚拟网卡的实时状态。 */
  desktopNetworkPreferences?: Pick<CoreSnapshot, 'systemProxy' | 'tun'>;
  coreLoading?: boolean;
  coreObserved?: boolean;
  coreError?: string;
  busy: Record<string, boolean>;
  appAccessPolicy?: AppAccessPolicy;
  appAccessApps?: AppAccessApp[];
  appAccessError?: string;
  /** 仅当前测速请求尚未完成的节点名；不持久化，也不改写节点的已有成绩。 */
  delayTesting?: string[];
  error?: string;
  notice?: string;
  noticeLevel?: NoticeLevel;
  alerts?: ClientAlert[];
  session?: AccountSession;
  authChallenge?: {token: string};
  guestConfig?: Record<string, unknown>;
  captcha?: Record<string, unknown>;
  account?: Record<string, unknown>;
  accountPortal?: AccountPortal;
  plans: Array<Record<string, unknown>>;
  orders: Array<Record<string, unknown>>;
  announcements: Array<Record<string, unknown>>;
  tutorials: Array<Record<string, unknown>>;
  tickets: Array<Record<string, unknown>>;
  ticketDetail?: Record<string, unknown>;
  quote?: Record<string, unknown>;
  update?: Record<string, unknown> & {downloadProgress?: AppUpdateDownloadProgress};
  diagnostics?: Record<string, unknown>;
  pendingActivation?: {profileId: string; reason: string; automatic?: boolean};
  /** 按订阅和规则集名跟踪后台操作，离开页面后仍能显示准确进度。 */
  remoteRuleDownloads?: Record<string, readonly string[]>;
  builtInRuleUpdate?: BuiltInRuleUpdate;
  profileDocument?: ProfileDocument;
  profileValidation?: {profileId: string; valid: boolean; error?: string; validationLevel?: 'structure' | 'full'};
  /** 原生全页编辑器的易失会话；不写入磁盘或日志。 */
  editor?: {session: string; version: number; content: string; shortcut?: {id: number; kind: 'find' | 'replace'};
    found?: boolean; wrapped?: boolean; replaced?: number; selection?: {start: number; end: number}};
  contentDetail?: Record<string, unknown>;
  records?: Record<string, unknown>[];
  settings?: CoreSettings;
  /** 专属读取/保存错误，不被窗口状态、自启动等并行操作清除。 */
  settingsError?: string;
  settingsLoading?: boolean;
  settingsSyncState?: 'unsynced' | 'syncing' | 'synced';
  settingsSyncError?: string;
  settingsRequiresReconnect?: boolean;
  settingsValidationLevel?: 'structure' | 'full';
  startup?: StartupSettings;
  resources: Resource[];
  resourceUpdateFailure?: {id: string; message: string};
  dnsRecords: DnsRecord[];
  /** 首页始终查看全部 DNS；与设置页的分类及异步读取分别维护。 */
  homeDnsRecords?: DnsRecord[];
  dnsResult?: DnsRecord;
  dnsCategory?: DnsCategory | 'all';
  nodeDiagnosis?: NodeDiagnosis;
  nodeDiagnosisTarget?: string;
  nodeDiagnosisProfileId?: string;
  nodeDiagnosisLoading?: boolean;
  nodeDiagnosisError?: string;
  nodeDiagnosisErrorCode?: string;
  nodeDiagnosisStorageError?: string;
  egress?: EgressResult;
  egressLoading?: boolean;
  egressError?: string;
  egressErrorCode?: string;
  /** 当前运行实例明确不支持出口查询；实例更换后重新检测，不影响连接功能。 */
  egressUnsupported?: boolean;
  /** 辅助服务观测只在本次路由下有效，不参与节点健康判断。 */
  serviceChecks?: import('./services').ServiceCheck[];
  serviceChecking?: import('./services').ServiceID[];
  serviceSettings?: import('./services').ServiceSettings;
  serviceCheckError?: string;
  windowMaximized?: boolean;
  logs: Array<{id?: number; time: string; level: string; message: string}>;
}

/** command 名称在业务实现中集中分发，组件不直接调用内核或拼接 API。 */
export interface ClientController {
  readConnections?(query: ConnectionQuery): Promise<ConnectionPage>;
  closeConnection?(instanceId: string, id: string): Promise<void>;
  readTrafficStatistics?(profileIds: readonly string[], options?: {days: number; page: number}): Promise<TrafficStatistics>;
  clearTrafficStatistics?(profileIds: readonly string[]): Promise<TrafficStatistics>;
  setTrafficRetention?(retentionDays: number): Promise<TrafficStatistics>;
  readRoutingRules?(profileId: string): Promise<RoutingRules>;
  traceRouting?(profileId: string, input: RoutingTraceInput): Promise<RoutingTraceResult>;
  readRoutingRuleHits?(profileId: string, revision: string, count: number): Promise<import('./routing').RoutingRuleHit[] | undefined>;
  setFinalRuleEnabled?(profileId: string, ruleId: string, enabled: boolean): Promise<RoutingRules>;
  saveRoutingRules?(profileId: string, rules: readonly RoutingRule[], confirmReconnect?: boolean): Promise<RoutingRules>;
  saveGlobalRoutingScript?(script: GlobalRoutingScript): Promise<void>;
  deleteGlobalRoutingScript?(id: string): Promise<void>;
  saveRoutingNodeGroups?(profileId: string, groups: readonly CustomRoutingNodeGroup[]): Promise<RoutingRules>;
  saveRemoteRuleProviders?(profileId: string, providers: readonly RemoteRuleProviderDraft[], options?: boolean | {addRule: {providerName: string; target: string}}): Promise<RoutingRules>;
  refreshRemoteRuleProvider?(profileId: string, name: string): Promise<Resource>;
  refreshAllBuiltInRuleProviders?(profileId: string): Promise<void>;
  readRemoteRuleResources?(profileId: string, names?: readonly string[]): Promise<Resource[]>;
  readRuleSetContent?(profileId: string, name: string, offset?: number): Promise<RuleSetContentPage>;
  readProxyChains?(profileId: string): Promise<ProxyChainView>;
  saveProxyChains?(profileId: string, chains: readonly ProxyChain[], confirmReconnect?: boolean, editingChainId?: string): Promise<RoutingRules>;
  readMitm?(): Promise<MitmStatus>;
  configureMitm?(hosts: readonly string[]): Promise<MitmStatus>;
  setMitmEnabled?(enabled: boolean): Promise<MitmStatus>;
  readMitmCertificate?(renew?: boolean): Promise<MitmCertificate>;
  exportMitmCertificate?(): Promise<boolean>;
  readMitmRecords?(): Promise<MitmRecord[]>;
  clearMitmRecords?(): Promise<void>;
  copyText?(text: string): Promise<void>;
  /** 系统选择器只返回用户所选文件，取消时返回 undefined；正文由导入页在退出时释放。 */
  pickProfileFile(kind?: 'script' | 'resumeProfile', draftName?: string): Promise<{name: string; content: string} | undefined>;
  getState(): ClientState;
  subscribe(listener: () => void): () => void;
  initialize(): Promise<void>;
  command(name: string, payload?: Record<string, unknown>): Promise<void>;
}

export * from '../../../native/core-adapter/config/defaults';
export * from '../../../native/core-adapter/config/parameters';

export * from './services';
export * from './routing';
export * from './mitm';
export * from './network-records';

