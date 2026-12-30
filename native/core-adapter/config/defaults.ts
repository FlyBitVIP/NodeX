import type {
  AppearancePreferences, ApplicationPreferences, BackgroundFit, CoreSnapshot, MobileStartupPage,
  NodeDisplayMode, NodeSortMode, PortSettings, RouteMode, ThemePreference,
} from '@nodex/contracts';
import release from '../release/version.json';
import shared from './shared.json';
import {DNS_QUERY_TYPES, LOG_LEVELS, ROUTE_MODES} from './parameters';

/** JSON 中的枚举值在进入客户端前按协议选项校验。 */
function option<T extends string>(value: string, choices: readonly T[]): T {
  const match = choices.find(choice => choice === value);
  if (match === undefined) throw new Error(`默认配置值无效：${value}`);
  return match;
}

/** 五端界面和内核共用的内置默认值，字段说明由 shared.schema.json 提供。 */
export const SHARED_DEFAULTS = Object.freeze(shared.defaults);
/** 各类代理的初始监听端口。端口为 0 时关闭对应监听。 */
export const DEFAULT_PROXY_PORTS: Readonly<PortSettings> = Object.freeze(SHARED_DEFAULTS.ports);
/** 应用管理的覆写项。清空其中某一项时恢复对应的内置值。 */
export const APPLICATION_OVERRIDE_DEFAULTS = Object.freeze(SHARED_DEFAULTS.overrides);
/** 尚未收到内核快照或订阅缺少有效模式时采用的代理模式。 */
export const DEFAULT_ROUTE_MODE: RouteMode = option(SHARED_DEFAULTS.mode, ROUTE_MODES);
/** 测速网址留空时实际请求的探测地址。 */
export const DEFAULT_TEST_URL = SHARED_DEFAULTS.testUrl;
/** 节点测速默认等待时间，单位为毫秒。 */
export const DEFAULT_TEST_TIMEOUT = SHARED_DEFAULTS.testTimeoutMs;
/** 单次订阅下载的默认超时，单位为毫秒。 */
export const DEFAULT_SUBSCRIPTION_TIMEOUT = SHARED_DEFAULTS.subscriptionTimeoutMs;
/** 本地流量统计默认保留天数，包含当天。 */
export const DEFAULT_TRAFFIC_RETENTION_DAYS = SHARED_DEFAULTS.trafficRetentionDays;
/** DNS 工具未指定查询类型时使用的记录类型。 */
export const DEFAULT_DNS_QUERY_TYPE = option(SHARED_DEFAULTS.dnsQueryType, DNS_QUERY_TYPES);
/** 首次启动时内核采集日志的最低等级。 */
const defaultLogLevel = option(SHARED_DEFAULTS.logLevel, LOG_LEVELS);

/** 首次启动和配置恢复时的配色方案，system 表示跟随系统。 */
export const DEFAULT_THEME: ThemePreference = 'system';
/** 未保存外观偏好时使用的初始设置。 */
export const DEFAULT_APPEARANCE: Readonly<AppearancePreferences> = Object.freeze({
  /** 背景图上方组件的底色透明度，范围为 0～1。 */
  backgroundOpacity: .2,
});
/** 背景图片未指定铺设方式时等比缩放并裁剪至铺满可用区域。 */
export const DEFAULT_BACKGROUND_FIT: BackgroundFit = 'cover';
/** 移动端未设置启动页时首次显示的页面。 */
export const DEFAULT_MOBILE_STARTUP_PAGE: MobileStartupPage = 'home';
/** 未保存节点显示偏好时使用的卡片布局。 */
export const DEFAULT_NODE_DISPLAY_MODE: NodeDisplayMode = 'default';
/** 节点列表未指定排序方式时使用订阅中的原始顺序。 */
export const DEFAULT_NODE_SORT_MODE: NodeSortMode = 'default';
/** 订阅未提供更新间隔时采用的小时数，自动更新开关独立保存。 */
export const DEFAULT_PROFILE_UPDATE_HOURS = 1;
/** 新建远程规则集及内置动态规则集的更新间隔，单位为秒。 */
export const DEFAULT_REMOTE_RULE_INTERVAL_SECONDS = 24 * 60 * 60;
/** 自定义节点组的初始选择方式，manual 表示由用户选择成员。 */
export const DEFAULT_ROUTING_GROUP_MODE = 'manual';
/** 自动选择节点的分组定期探测成员延迟的间隔，单位为秒。 */
export const DEFAULT_GROUP_TEST_INTERVAL_SECONDS = 300;

/** 服务检测的初始顺序。首页依次展示已启用的服务，检测网址由内核定义。 */
export const SERVICE_IDS = [
  'google', 'github', 'youtube', 'chatgpt', 'claude', 'gemini', 'netflix',
  'disney-plus', 'prime-video', 'spotify', 'tiktok', 'discord', 'bilibili',
] as const;

/** macOS 首次预选系统代理，实际连接状态由宿主快照决定。 */
export const DEFAULT_MAC_NETWORK = {
  /** 首次连接时预选系统代理。 */
  systemProxy: true,
  /** 虚拟网卡需单独启用。 */
  tun: false,
} as const;
/** 移动端或平台未知时的默认并发测速任务数。 */
export const DEFAULT_DELAY_CONCURRENCY = 8;
/** Windows、macOS 和 Linux 的默认并发测速任务数。 */
const desktopDelayConcurrency = 16;

/** 按宿主平台选择默认测速并发数，实际调度仍受平台上限约束。 */
export function defaultDelayConcurrency(platform?: string): number {
  return platform === 'windows' || platform === 'macos' || platform === 'linux'
    ? desktopDelayConcurrency : DEFAULT_DELAY_CONCURRENCY;
}

/** 空网址和空 User-Agent 表示跟随应用默认值。每份设置独立持有可编辑的端口和覆写。 */
export function initialPreferences(platform?: string): ApplicationPreferences {
  return {
    /** 自定义测速网址，空字符串在下发内核时解析为默认网址。 */
    testUrl: '',
    /** 单次节点测速超时，单位为毫秒。 */
    testTimeout: DEFAULT_TEST_TIMEOUT,
    /** 同一时间可执行的节点测速任务数。 */
    testConcurrency: defaultDelayConcurrency(platform),
    /** 内核采集日志的最低等级。 */
    logLevel: defaultLogLevel,
    /** 是否允许 IPv6，null 表示沿用订阅。 */
    ipv6: null,
    /** 是否并发连接同一域名的多个候选地址。 */
    tcpConcurrent: SHARED_DEFAULTS.tcpConcurrent,
    /** 是否使用统一延迟测试，降低协议握手差异对测速的影响。 */
    unifiedDelay: SHARED_DEFAULTS.unifiedDelay,
    /** 进程识别策略，null 表示沿用订阅。 */
    findProcessMode: null,
    /** 应用级 DNS 覆写，null 表示没有自定义 DNS 参数。 */
    dns: null,
    /** 应用级附加覆写，初始值包含资源加载和更新策略。 */
    overrides: {...APPLICATION_OVERRIDE_DEFAULTS},
    /** 虚拟网卡参数覆写，null 表示采用宿主默认值，开关独立保存。 */
    tun: null,
    /** 各代理监听端口，0 表示禁用对应监听。 */
    ports: {...DEFAULT_PROXY_PORTS},
    /** 记录用户是否显式设置过监听端口。 */
    portsConfigured: false,
    /** 自定义订阅请求头，留空时使用当前平台与版本生成的 User-Agent。 */
    subscriptionUserAgent: '',
    /** 单次订阅下载超时，单位为毫秒。 */
    subscriptionTimeout: DEFAULT_SUBSCRIPTION_TIMEOUT,
    /** 打开应用时是否刷新可下载的订阅。 */
    updateSubscriptionsOnStartup: true,
    /** 移动端打开应用时首先显示的页面。 */
    startupPage: DEFAULT_MOBILE_STARTUP_PAGE,
    /** 在支持客户端自动更新的平台启用自动更新。 */
    autoUpdateApp: true,
  };
}

/** 首次收到宿主快照前的本地展示状态，不触发网络操作。 */
export const INITIAL_CORE: CoreSnapshot = {
  state: 'stopped', // 内核运行状态。
  generation: 0, // 内核运行代次，0 表示尚未观测到启动。
  mode: DEFAULT_ROUTE_MODE, // 当前代理模式。
  systemProxy: false, // 系统代理是否生效。
  tun: false, // 虚拟网卡是否生效。
  allowLan: false, // 代理监听是否允许局域网访问。
  port: DEFAULT_PROXY_PORTS.mixed, // 混合代理的监听端口。
  up: 0, // 当前上传速率，字节每秒。
  down: 0, // 当前下载速率，字节每秒。
  uploadTotal: 0, // 累计上传字节数。
  downloadTotal: 0, // 累计下载字节数。
  upPeak: 0, // 峰值上传速率，字节每秒。
  downPeak: 0, // 峰值下载速率，字节每秒。
  memory: 0, // 内核内存占用，单位为字节。
  groups: [], // 可用策略组。
  nodes: [], // 当前配置的代理节点。
  connections: [], // 当前连接明细。
  capabilities: {}, // 宿主声明的可用功能。
};

/** 当前发布版本的显示字符串，同时用于构造默认订阅请求头。 */
export const NODEX_VERSION = release.display;
/** prefix 为产品前缀，suffix 为兼容性标识，platforms 映射各宿主的系统名称。 */
const {prefix, suffix, platforms} = shared.subscriptionUserAgent;
/** 无法识别平台名称时使用的订阅 User-Agent，只包含产品标识、版本和兼容性标识。 */
export const DEFAULT_SUBSCRIPTION_USER_AGENT = `${prefix}${NODEX_VERSION}${suffix}`;

/** 根据宿主系统名和当前版本生成默认订阅 User-Agent。 */
export function defaultSubscriptionUserAgent(platform?: string): string {
  const name = platform && Object.hasOwn(platforms, platform) ? platforms[platform as keyof typeof platforms] : undefined;
  return name ? `${prefix}${name}/${NODEX_VERSION}${suffix}` : DEFAULT_SUBSCRIPTION_USER_AGENT;
}

/** DNS 缺省值仅供表单提示，不写回订阅。 */
export const DNS_INPUT_DEFAULTS: Readonly<Record<string, string>> = {
  /** 等待 IPv6 解析结果的额外时间，单位为毫秒。 */
  'ipv6-timeout': '100',
  /** DNS 缓存最多保存的条目数。 */
  'cache-max-size': '4096',
  /** 虚拟 IP 应答的生存时间，单位为秒。 */
  'fake-ip-ttl': '1',
  /** 分配虚拟 IPv4 地址的 CIDR 网段。 */
  'fake-ip-range': '198.18.0.1/16',
};
/** 地理资源编辑器显示的内核默认下载地址，留空时不生成自定义下载地址。 */
export const GEO_RESOURCE_DEFAULTS: Readonly<Record<string, string>> = {
  /** 按 IP 网段匹配地区规则的 GeoIP 数据库。 */
  geoip: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip.dat',
  /** MMDB 格式的 IP 地区数据库。 */
  mmdb: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip.metadb',
  /** 查询 IP 所属自治系统编号的数据库。 */
  asn: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/GeoLite2-ASN.mmdb',
  /** 按地区或服务分类的域名规则数据库。 */
  geosite: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geosite.dat',
};

/** 启用 NTP 后，仅补齐没有显式值的字段。 */
export const NTP_DEFAULTS = {
  /** 提供网络时间的服务器域名。 */
  server: 'time.apple.com',
  /** NTP 服务器的 UDP 端口。 */
  port: 123,
  /** 两次网络时间同步之间的间隔，单位为分钟。 */
  interval: 30,
} as const;
