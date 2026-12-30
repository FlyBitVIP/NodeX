export const ROUTING_RULE_TYPES = [
  'DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-KEYWORD', 'IP-CIDR', 'IP-CIDR6',
  'GEOIP', 'GEOSITE', 'RULE-SET', 'PROCESS-NAME', 'PROCESS-PATH', 'DST-PORT',
  'NETWORK', 'AND', 'OR', 'NOT', 'SUB-RULE',
] as const;

export type RoutingRuleType = typeof ROUTING_RULE_TYPES[number];

export interface RoutingRule {
  id: string;
  type: RoutingRuleType;
  value: string;
  target: string;
  enabled: boolean;
  noResolve?: boolean;
}

export interface ManagedRoutingService {
  id: string;
  name: string;
  target: string;
  enabled: boolean;
  preset?: string;
  providers?: string[];
}

export interface RoutingPlan {
  mode: 'subscription' | 'managed' | 'script';
  managed?: {fallback: string; services: ManagedRoutingService[]};
  script?: {source: string; options: Record<string, boolean>};
}

/** 脚本独立保存。关闭后仍可继续编辑或再次启用。 */
export interface RoutingScriptOverride {
  enabled: boolean;
  source: string;
  options: Record<string, boolean>;
}

export interface GlobalRoutingScript extends RoutingScriptOverride {
  id: string;
  name: string;
}

export interface BuiltInRuleProvider {
  name: string;
  title: string;
  /** 上游标识用于精确搜索，用户看到的名称可以独立翻译。 */
  tag?: string;
  category: string;
  behavior?: RemoteRuleProvider['behavior'];
  count: number;
}

export type RoutingNodeGroupSelectionMode = 'manual' | 'auto';

export interface CustomRoutingNodeGroup {
  id: string;
  name: string;
  nodes: string[];
  /** 缺省时使用手动选择。 */
  selectionMode?: RoutingNodeGroupSelectionMode;
}

export interface RoutingNodeGroup extends Omit<CustomRoutingNodeGroup, 'id'> {
  id?: string;
  source: 'subscription' | 'custom';
  unavailable?: string[];
}

/** 已通过校验的脚本输出，与原始订阅文本分别储存。 */
export interface RoutingScriptOutput {
  groups: Array<Record<string, unknown>>;
  providers: Record<string, unknown>;
  rules: string[];
}

export interface RoutingPlanDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

export interface RoutingPlanPreview {
  groups: RoutingPlanDiff;
  rules: RoutingPlanDiff;
  providers: RoutingPlanDiff;
  finalRules: FinalRoutingRule[];
  notices: string[];
  shadowed?: '全局覆写' | '自定义覆写';
}

/** 服务预设只包含与该服务相关的域名，用户可再附加自己的远程规则集。 */
export const ROUTING_SERVICE_CATALOG: readonly {
  id: string; name: string; category: string; domains: readonly string[];
}[] = [
  {id: 'openai', name: 'OpenAI', category: 'AI', domains: ['openai.com', 'chatgpt.com', 'oaistatic.com', 'oaiusercontent.com']},
  {id: 'anthropic', name: 'Claude', category: 'AI', domains: ['anthropic.com', 'claude.ai', 'claude.com']},
  {id: 'gemini', name: 'Google Gemini', category: 'AI', domains: ['gemini.google.com', 'generativelanguage.googleapis.com', 'aistudio.google.com']},
  {id: 'copilot', name: 'Microsoft Copilot', category: 'AI', domains: ['copilot.microsoft.com']},
  {id: 'youtube', name: 'YouTube', category: '视频与音乐', domains: ['youtube.com', 'youtu.be', 'googlevideo.com', 'ytimg.com']},
  {id: 'netflix', name: 'Netflix', category: '视频与音乐', domains: ['netflix.com', 'nflxvideo.net', 'nflximg.net', 'nflxso.net', 'nflxext.com']},
  {id: 'disney', name: 'Disney+', category: '视频与音乐', domains: ['disneyplus.com', 'bamgrid.com', 'dssott.com']},
  {id: 'primevideo', name: 'Prime Video', category: '视频与音乐', domains: ['primevideo.com', 'aiv-cdn.net', 'aiv-delivery.net']},
  {id: 'spotify', name: 'Spotify', category: '视频与音乐', domains: ['spotify.com', 'scdn.co', 'spotifycdn.com']},
  {id: 'tiktok', name: 'TikTok', category: '视频与音乐', domains: ['tiktok.com', 'tiktokcdn.com', 'tiktokv.com']},
  {id: 'github', name: 'GitHub', category: '开发', domains: ['github.com', 'githubusercontent.com', 'githubassets.com', 'github.io']},
  {id: 'npm', name: 'npm', category: '开发', domains: ['npmjs.com', 'npmjs.org']},
  {id: 'docker', name: 'Docker', category: '开发', domains: ['docker.com', 'docker.io']},
  {id: 'google', name: 'Google', category: '网络服务', domains: ['google.com', 'googleapis.com', 'gstatic.com', 'googleusercontent.com']},
  {id: 'telegram', name: 'Telegram', category: '网络服务', domains: ['telegram.org', 't.me', 'telegra.ph', 'telegram.me']},
  {id: 'discord', name: 'Discord', category: '网络服务', domains: ['discord.com', 'discord.gg', 'discordapp.com', 'discordapp.net']},
  {id: 'bilibili', name: '哔哩哔哩', category: '国内服务', domains: ['bilibili.com', 'bilivideo.com', 'hdslb.com', 'b23.tv']},
  {id: 'china', name: '国内域名', category: '国内服务', domains: ['cn']},
];

export interface RemoteRuleProvider {
  name: string;
  url: string;
  behavior: 'domain' | 'ipcidr' | 'classical';
  format: 'yaml' | 'text' | 'mrs';
  /** 更新间隔（秒），0 表示只手动更新。 */
  interval: number;
  headers?: Record<string, string | string[]>;
}

export interface RemoteRuleProviderDraft extends RemoteRuleProvider {
  /** 保存前从远端实际内容识别格式和类型，成功后仅保存解析出的具体值。 */
  detect?: boolean;
}

export interface RuleSetContentPage {
  name: string;
  behavior: RemoteRuleProvider['behavior'];
  format: RemoteRuleProvider['format'];
  source: 'bundle' | 'cache';
  entries: string[];
  count: number;
  offset: number;
  updatedAt?: string;
}

export interface ProxyChain {
  id: string;
  name: string;
  firstHop: string;
  /** 省略时沿用保存该链式节点的订阅。 */
  firstHopProfileId?: string;
  /** 手动前置的 firstHop 为空，不引用订阅节点或策略组。 */
  customFirstHop?: ProxyChainCustomHop;
  exit: string;
  exitProfileId?: string;
  /** 手动出口的 exit 为空，不绑定任何订阅。 */
  customExit?: ProxyChainCustomExit;
  enabled: boolean;
}

/** 手动前置与出口使用相同的配置，分别保存各自的认证信息。 */
export interface ProxyChainCustomHop {
  type: 'http' | 'socks5';
  server: string;
  port: number;
  username?: string;
  password?: string;
}

export type ProxyChainCustomExit = ProxyChainCustomHop;

export interface ProxyChainProfileCatalog {
  id: string;
  name: string;
  nodes: string[];
  entries?: string[];
}

export interface ProxyChainView {
  chains: ProxyChain[];
  /** 订阅提供的链路只供展示，与可保存的本地链路分开。 */
  subscriptionChains?: SubscriptionProxyChain[];
  profiles: ProxyChainProfileCatalog[];
  targets?: string[];
  unavailable?: Record<string, string>;
}

export interface SubscriptionProxyChain {
  name: string;
  firstHop: string;
}

export interface ProxyChainSources {
  firstHops: string[];
  exitNodes: string[];
}

export interface FinalRoutingRule {
  id: string;
  raw: string;
  source: '本地' | '全局规则' | '订阅' | '全局覆写' | '自定义覆写' | '链式代理' | '托管' | '脚本' | '共享';
  enabled: boolean;
  /** 托管服务和本地规则以创建时的标识区分，即使内容相同也可独立操作。 */
  originId?: string;
}

/** 只用于规则编辑器选取全局作用域，不作为真实订阅保存或激活。 */
export const GLOBAL_ROUTING_ID = '@global-rules';

export interface RoutingRuleHit {
  index: number;
  disabled: boolean;
  /** 内核原始无符号计数的十进制字符串。 */
  hits: string;
}

export interface RoutingTraceInput {
  host: string;
  port?: number;
  network?: 'tcp' | 'udp';
  inbound?: 'http' | 'https' | 'socks4' | 'socks5' | 'tun' | 'redir' | 'tproxy' | 'inner';
  process?: string;
  processPath?: string;
  sourceIp?: string;
  sourcePort?: number;
  inboundPort?: number;
  inboundName?: string;
  destinationIp?: string;
}

export interface RoutingTraceRule {
  index: number;
  type: string;
  payload: string;
  adapter: string;
  subRule?: string;
}

export interface RoutingTraceResult {
  mode: 'rule' | 'global' | 'direct';
  revision: string;
  profileId: string;
  instanceId: string;
  host: string;
  port: number;
  network: 'tcp' | 'udp';
  resolvedIp?: string;
  dnsAttempted?: boolean;
  dnsError?: string;
  outbound: string;
  chain: string[];
  matchedRule?: RoutingTraceRule;
  steps: Array<RoutingTraceRule & {status: 'disabled' | 'miss' | 'pass' | 'unavailable' | 'udp-unsupported' | 'matched' | 'rematch'}>;
  omittedSteps?: number;
}

export interface RoutingRules {
  rules: RoutingRule[];
  targets: string[];
  /** 新建规则只列内置出口和策略组。targets 仍用于校验已存在的规则。 */
  policyTargets?: string[];
  subRuleTargets?: string[];
  nodeGroups?: RoutingNodeGroup[];
  nodeGroupCandidates?: string[];
  builtInProviders?: BuiltInRuleProvider[];
  providers: string[];
  subscriptionRules: string[];
  preview?: RoutingPlanPreview;
  revision?: string;
  finalRules?: FinalRoutingRule[];
  remoteProviders?: RemoteRuleProvider[];
  providerReferences?: Record<string, number>;
  chains?: ProxyChain[];
  chainEntries?: string[];
  chainExits?: string[];
}
