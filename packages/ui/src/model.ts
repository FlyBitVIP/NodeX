import {builtInProxyType, type ClientState, type ConnectionRecord, type CoreState, type EgressResult, type NodeSortMode, type PortSettings,
  type ProxyGroup, type ProxyGroupMember, type ProxyNode, type RouteMode, type SubscriptionProfile} from '@nodex/contracts';
export {date, recordTime} from './device-time';

/** 仅在同一订阅下回显还在应用的选择，同名组不能继承其他订阅的操作。 */
export function requestedProxyChoice(state: Pick<ClientState, 'activeProfileId' | 'requestedProxySelections'>, group: string) {
  return state.requestedProxySelections?.find(choice => choice.profileId === state.activeProfileId && choice.group === group);
}

/** 只读取已知展示字段；不将任意 API 对象序列化到界面，避免暴露凭据。 */
export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export function rows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.map(record) : [];
}

export function text(value: unknown, fallback = '—'): string {
  return typeof value === 'string' && value.trim() ? value
    : typeof value === 'number' && Number.isFinite(value) ? String(value) : fallback;
}

export function numeric(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const result = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(result) ? result : undefined;
}

export function first(source: Record<string, unknown>, names: string[], fallback = '—'): string {
  for (const name of names) {
    const value = text(source[name], '');
    if (value) return value;
  }
  return fallback;
}

export function bytes(value: unknown, suffix = '', maximumFractionDigits = 2): string {
  const amount = numeric(value);
  if (amount === undefined || amount < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const level = amount > 0 ? Math.min(4, Math.floor(Math.log(amount) / Math.log(1024))) : 0;
  const number = amount / 1024 ** level;
  return `${number.toLocaleString(undefined, {maximumFractionDigits: level ? maximumFractionDigits : 0})} ${units[level]}${suffix}`;
}

/** 仅使用当前连接上报的目的地。已知域名但没有目标 IP 时也保留域名和可用的端口。 */
export function connectionDestination({destination, destinationHost, destinationAddress}: Pick<ConnectionRecord, 'destination' | 'destinationHost' | 'destinationAddress'>): string {
  if (!destinationHost) return destinationAddress || destination || '—';
  const port = /:\d+$/.exec(destinationAddress || destination)?.[0] ?? '';
  const target = destinationHost + port;
  return destinationAddress ? `${target} （${destinationAddress}）` : target;
}

/** 筛选还覆盖平时折叠的字段。只展开命中的字段，区分目标地址与策略等连接信息。 */
export function connectionMatchContext(row: ConnectionRecord, terms: readonly string[]) {
  if (!terms.length) return [];
  const fields = [
    ['策略链', row.outbound && row.chain !== row.outbound ? row.chain : undefined],
    ['规则', row.rule],
    ['进程', row.source ? row.process : undefined],
  ] as const;
  return fields.flatMap(([label, value]) => {
    if (!value) return [];
    const folded = value.toLowerCase();
    return terms.some(term => folded.includes(term)) ? [{label, value}] : [];
  });
}

export function money(value: unknown): string {
  const amount = numeric(value);
  return amount === undefined ? '—' : `¥ ${(amount / 100).toFixed(2)}`;
}

export function duration(startedAt: string | undefined, now: number): string {
  if (!startedAt) return '—';
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return '—';
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(part => String(part).padStart(2, '0')).join(':');
}

export const CORE_LABELS: Record<CoreState, string> = {
  stopped: '未连接', starting: '正在连接', running: '已连接', stopping: '正在断开', error: '连接异常',
};

/** 独立核心可能在界面恢复配置之前已运行；即使本地来源缺失，也必须能主动断开。 */
export function connectionAction(state: CoreState, hasProfile: boolean, observed = true): 'stop' | 'start' | 'profiles' | 'refreshSnapshot' {
  if (!observed) return 'refreshSnapshot';
  return state === 'running' ? 'stop' : hasProfile ? 'start' : 'profiles';
}

/** 本地恢复完成不等于已观察到原生状态；占位 stopped 不能当成实际断开。 */
export function coreObservationLabel(observed: boolean | undefined, loading: boolean | undefined, error?: string): string | undefined {
  return observed ? undefined : loading ? '正在读取连接状态' : error ? '连接状态读取失败' : '连接状态尚未确认';
}

/** 本地偏好编辑不依赖 Go 已启动；重定向端口需另有真实平台实现才可开放。 */
export function canEditLocalPort(platform: string, port: keyof PortSettings): boolean {
  return ['windows', 'macos', 'linux', 'android', 'ios'].includes(platform) && ['mixed', 'http', 'socks'].includes(port);
}

/** 出口观测失败不等于连接断开；当前服务已明确缺接口时不自动反复查询。 */
export function canQueryEgress(coreState: CoreState, mode: RouteMode, group: string | undefined, unsupported = false): boolean {
  // 实际模式与规则路径由当前内核确定，mode 和 group 参数仅用于接口兼容。
  return coreState === 'running' && !unsupported;
}

/** 地区仅来自同一次出口响应，Intl 不可用时显示国家码。 */
export function egressLocation(result: Pick<EgressResult, 'country' | 'countryCode' | 'region' | 'city'> | undefined, countryName?: (code: string) => string | undefined): string {
  if (!result) return '';
  const string = (value: unknown) => typeof value === 'string' ? value.trim() : '';
  let country = string(result.country);
  if (!country && string(result.countryCode)) {
    const code = string(result.countryCode).toUpperCase();
    try {country = countryName ? countryName(code) ?? code : typeof Intl === 'object' && typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(['zh-CN'], {type: 'region'}).of(code) ?? code : code;}
    catch {country = code;}
    country ||= code;
  }
  return [...new Set([country, string(result.region), string(result.city)].filter(Boolean))].join(' · ');
}

/** 独立测速只在已确认停止且预览属于当前订阅时开放，不通过测速隐式启动连接。 */
export function nodeDelayAccess(core: {state: CoreState; observed?: boolean; error?: string; changing?: boolean; activeProfileId?: string; previewProfileId?: string}): {enabled: boolean; independent: boolean; reason?: string} {
  if (!core.observed) return {enabled: false, independent: false, reason: '连接状态尚未确认，暂不能测速。'};
  if (core.state === 'starting' || core.state === 'stopping') return {enabled: false, independent: false, reason: core.state === 'starting' ? '连接正在启动，暂不能测速。' : '连接正在停止，暂不能测速。'};
  if (core.state === 'running') return {enabled: true, independent: false};
  if (core.state !== 'stopped') return {enabled: false, independent: false, reason: '请先确认连接已停止，再进行独立测速。'};
  if (core.error) return {enabled: false, independent: true, reason: '连接状态读取失败，暂不能进行独立测速。'};
  if (core.changing) return {enabled: false, independent: true, reason: '连接配置正在变更，暂不能进行独立测速。'};
  if (!core.activeProfileId) return {enabled: false, independent: true, reason: '请先选择要测速的订阅。'};
  if (core.previewProfileId !== core.activeProfileId) return {enabled: false, independent: true, reason: '当前订阅的节点预览尚未就绪。'};
  return {enabled: true, independent: true};
}

export function remaining(profile: SubscriptionProfile | undefined): number | undefined {
  if (profile?.total === undefined || profile.upload === undefined || profile.download === undefined) return undefined;
  return Math.max(0, profile.total - profile.upload - profile.download);
}

/** 首页展示订阅报告的累计用量。缺少任一方向时保留未知，超额时仅限制进度条的宽度。 */
export function subscriptionUsage(profile: Pick<SubscriptionProfile, 'upload' | 'download' | 'total'>) {
  const {upload, download, total} = profile;
  const used = upload !== undefined && download !== undefined && upload >= 0 && download >= 0
    && Number.isFinite(upload + download) ? upload + download : undefined;
  const percent = used !== undefined && total !== undefined && Number.isFinite(total) && total > 0
    ? Math.min(1, used / total) * 100 : undefined;
  return {used, percent};
}

export const DESKTOP_FONT_OFFSET = 2;
export const NODE_GRID_COLUMN_GAP = 12;
const DESKTOP_NODE_MIN_WIDTH = 248;
const MOBILE_NODE_MIN_WIDTH = 120;

/** 手机默认双列，紧凑模式及放不下两张卡片的分屏使用单列。 */
export function nodeColumns(width: number, desktop: boolean, compact = false): number {
  if (!desktop) return !compact && width >= 2 * MOBILE_NODE_MIN_WIDTH + NODE_GRID_COLUMN_GAP ? 2 : 1;
  const columns = Math.floor((width + NODE_GRID_COLUMN_GAP) / (DESKTOP_NODE_MIN_WIDTH + NODE_GRID_COLUMN_GAP));
  return Math.max(1, Math.min(8, columns));
}

/** 按实际容器计算卡片尺寸，保证最大化后的网格仍铺满，窄窗不产生横向溢出。 */
export function nodeGrid(width: number, desktop: boolean, compact = false): {columns: number; cardWidth: number} {
  const available = Math.max(1, Number.isFinite(width) ? width : 1);
  const columns = nodeColumns(available, desktop, compact);
  return {columns, cardWidth: Math.max(1, Math.floor((available - NODE_GRID_COLUMN_GAP * (columns - 1)) / columns))};
}

/** DNS 表单仅覆盖可见项目；保留订阅外用户已保存的其他键，空字段删除该项覆盖。 */
export function dnsOverride(current: Record<string, unknown> | null, fields: Record<string, string>): Record<string, unknown> | null {
  const result = {...(current ?? {})};
  for (const [key, value] of Object.entries(fields)) {
    const addresses = value.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
    if (addresses.length > 32) throw new Error('每组 DNS 服务器最多填写 32 个。');
    if (addresses.length) result[key] = addresses;
    else delete result[key];
  }
  return Object.keys(result).length ? result : null;
}

export function filterNodes(nodes: ProxyNode[], query: string, group: string, members?: string[]): ProxyNode[] {
  const needle = query.trim().toLocaleLowerCase();
  const groupMembers = group && members ? new Set(members) : undefined;
  return nodes.filter(node => (!group || (groupMembers ? groupMembers.has(node.name) : node.group === group))
    && (!needle || `${node.name} ${node.type} ${node.country ?? ''}`.toLocaleLowerCase().includes(needle)));
}

export type NodePageMember = (ProxyNode & {kind: 'node'}) | (ProxyGroupMember & {kind: 'group' | 'builtin'});

// 快照使用不可变节点。复用未变化的卡片参数，单次测速只刷新对应节点。
const nodeCards = new WeakMap<ProxyNode, NodePageMember>();
function asNodeCard(node: ProxyNode): NodePageMember {
  let card = nodeCards.get(node);
  if (!card) {
    card = {...node, kind: 'node'};
    nodeCards.set(node, card);
  }
  return card;
}

/** 仅读取当前组的直接成员，缺少类型时根据同一快照中的组和节点信息补齐。 */
export function nodePageMembers(nodes: readonly ProxyNode[], groups: readonly ProxyGroup[], group?: ProxyGroup): NodePageMember[] {
  if (!group) return nodes.map(asNodeCard);
  const byNode = new Map(nodes.map(node => [node.name, node]));
  const byGroup = new Map(groups.map(item => [item.name, item]));
  const typed = new Map(group.members?.map(member => [member.name, member]));
  const members: NodePageMember[] = [];
  for (const name of new Set(group.all)) {
    const member = typed.get(name);
    const child = byGroup.get(name);
    const node = byNode.get(name);
    if (member && member.kind !== 'node') members.push({name, kind: member.kind, type: member.type});
    else if (!member && child) members.push({name, kind: 'group', type: child.type});
    else if (node) members.push(asNodeCard(node));
    else if (!member) {
      const type = builtInProxyType(name);
      if (type) members.push({name, kind: 'builtin', type});
    }
  }
  return members;
}

/** 单击沿当前排序的 next 切换，图标表示此刻正在使用的顺序。 */
export const NODE_SORT_MODES = {
  default: {label: '订阅原始顺序', icon: 'sortOrder', next: 'name'},
  name: {label: '名称顺序', icon: 'sortName', next: 'delay'},
  delay: {label: '延迟升序', icon: 'sortDelay', next: 'default'},
} as const satisfies Record<NodeSortMode, {label: string; icon: string; next: NodeSortMode}>;

/** 测速区分未执行与失败，只有 failed 字段的记录按该字段判定。 */
export function nodeDelayFailed(node: ProxyNode): boolean {
  return node.delayStatus !== undefined ? node.delayStatus === 'failed' : node.failed === true;
}

/** 提交过的测速按用户看到的结果显示。宿主繁忙等操作错误仍与节点本身的健康状态分开。 */
export function nodeDelayDisplay(node: ProxyNode): {text: string; tone: 'negative' | 'positive' | 'warning' | 'muted'} {
  if (node.delayStatus === 'not_executed' || nodeDelayFailed(node)) {
    // 优先采用内核错误码，防止节点名称中含有“超时”而误判证书、鉴权等失败。
    const timeout = node.delayErrorCode ? /(?:^|_)TIMEOUT$/.test(node.delayErrorCode)
      : /timeout|timed out|deadline|超时/i.test(node.error ?? '');
    return {text: timeout ? '超时' : '错误', tone: 'negative'};
  }
  return typeof node.delay === 'number' && Number.isFinite(node.delay) && node.delay >= 0
    ? {text: `${node.delay} ms`, tone: node.delay < 300 ? 'positive' : 'warning'}
    : {text: '未测速', tone: 'muted'};
}

/** 链式节点优先显示；排序只影响列表，组成员和内核选路保持原顺序。 */
export function sortNodes<T extends ProxyNode>(nodes: readonly T[], order: NodeSortMode, members?: readonly string[],
  chains?: ReadonlyMap<string, string>): T[] {
  const result = [...nodes];
  if (order === 'default' && members?.length) {
    const positions = new Map<string, number>();
    members.forEach((name, index) => {if (!positions.has(name)) positions.set(name, index);});
    result.sort((first, second) =>
      (positions.get(first.name) ?? Number.MAX_SAFE_INTEGER) - (positions.get(second.name) ?? Number.MAX_SAFE_INTEGER));
  } else if (order === 'name') {
    result.sort((first, second) => first.name.localeCompare(second.name, undefined, {numeric: true, sensitivity: 'base'}));
  } else if (order === 'delay') {
    const delayRank = (node: ProxyNode) => nodeDelayFailed(node) ? 2
      : node.delayStatus !== 'not_executed' && typeof node.delay === 'number' && Number.isFinite(node.delay) && node.delay >= 0 ? 0 : 1;
    result.sort((first, second) => {
      const firstRank = delayRank(first), secondRank = delayRank(second);
      return firstRank - secondRank || (firstRank === 0 ? first.delay! - second.delay! : 0);
    });
  }
  // 稳定地置顶，同一区段仍遵循用户当前选择的订阅、名称或延迟排序。
  if (chains?.size) result.sort((first, second) => Number(chains.has(second.name)) - Number(chains.has(first.name)));
  return result;
}

/** 内部 GLOBAL 只供全局模式使用；订阅真实声明的同名组必须保留。 */
export function subscriptionGroups(groups: ProxyGroup[]): ProxyGroup[] {
  return groups.filter(group => group.source !== 'internal' && (group.name !== 'GLOBAL' || group.source === 'subscription'));
}

/** 分组筛选仅选择真实订阅组；失效的页面选择回退第一组，不改变核心出口。 */
export function selectedSubscriptionGroup(groups: ProxyGroup[], requested?: string): ProxyGroup | undefined {
  const available = subscriptionGroups(groups);
  return available.find(group => group.name === requested) ?? available[0];
}

/** 全局模式优先显示 GLOBAL 实际指向的订阅组，找不到对应组时显示 GLOBAL 的节点列表。
 * 订阅自定义的 GLOBAL 可单独浏览。
 */
export function nodePageGroup(groups: ProxyGroup[], requested?: string, globalMode = false): ProxyGroup | undefined {
  const available = subscriptionGroups(groups);
  if (!globalMode) return selectedSubscriptionGroup(groups, requested);
  const global = groups.find(group => group.name === 'GLOBAL');
  const customRoot = available.find(group => group.name === 'GLOBAL');
  if (requested === 'GLOBAL' && customRoot) return customRoot;
  return available.find(group => group.name !== 'GLOBAL' && group.name === global?.now)
    ?? selectedSubscriptionGroup(groups, requested) ?? global;
}

/** Windows 的区域旗帜缺字只在显示层处理，完整名称和其他 emoji 均原样保留。 */
export function nodeNameParts(name: string): Array<{text: string; code?: string}> {
  return name.split(/([\u{1F1E6}-\u{1F1FF}]{2})/gu).filter(Boolean).map(text => {
    const points = Array.from(text);
    return points.length === 2 && points.every(point => point.codePointAt(0)! >= 0x1F1E6 && point.codePointAt(0)! <= 0x1F1FF)
      ? {text, code: points.map(point => String.fromCharCode(point.codePointAt(0)! - 0x1F1E6 + 65)).join('')} : {text};
  });
}

/** 订阅卡按容器宽度自然增加列数，最多六列，手机保持单列。 */
export function profileGrid(width: number, desktop: boolean): {columns: number; cardWidth: number} {
  const available = Math.max(1, width);
  const gap = 12;
  const desktopMinWidth = 300;
  const columns = desktop ? Math.max(1, Math.min(6, Math.floor((available + gap) / (desktopMinWidth + gap)))) : 1;
  return {columns, cardWidth: Math.max(1, Math.floor((available - gap * (columns - 1)) / columns))};
}

/** 优先读取核心实际监听端口，不能用已禁用的 mixed 端口代替 HTTP/SOCKS。 */
export function proxyPortSubtitle(kind: 'systemProxy' | 'lan', ports: PortSettings | undefined, legacyPort: number): string {
  if (!ports) return `端口 ${legacyPort}`;
  if (kind === 'systemProxy') {
    if (ports.mixed > 0) return `Mixed ${ports.mixed}`;
    if (ports.http > 0) return `HTTP ${ports.http}`;
    return '未启用 HTTP 代理端口';
  }
  return ([['Mixed', ports.mixed], ['HTTP', ports.http], ['SOCKS', ports.socks]] as const)
    .filter(([, port]) => port > 0).map(([name, port]) => `${name} ${port}`).join(' · ') || '未启用代理监听端口';
}

/** 内容按纯文本呈现，不执行公告或知识库中的 HTML/脚本。 */
export function plainContent(value: unknown): string {
  return text(value, '').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<\/(?:p|div|h[1-6]|li)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
}

export const PERIODS: Record<string, string> = {
  monthly: '月付', quarterly: '季付', half_yearly: '半年付', yearly: '年付',
  two_yearly: '两年付', three_yearly: '三年付', onetime: '一次性', reset_traffic: '重置流量',
};

export function planPeriods(plan: Record<string, unknown>): Array<{key: string; label: string; price: number}> {
  const prices = record(plan.prices);
  return Object.keys(PERIODS).flatMap(key => {
    const price = numeric(prices[key]);
    return price !== undefined && price >= 0 ? [{key, label: PERIODS[key], price}] : [];
  });
}

/** FBoard 订单状态中，“开通中”和“已完成”对应不同的状态码。 */
export function orderStatus(value: unknown): string {
  const labels: Record<string, string> = {'0': '待支付', '1': '开通中', '2': '已取消', '3': '已完成'};
  return labels[String(value)] || `状态 ${text(value)}`;
}

export function ticketStatus(value: unknown): string {
  const labels: Record<string, string> = {'0': '等待客服回复', '1': '等待客户回复', '2': '已关闭'};
  return labels[String(value)] || `状态 ${text(value)}`;
}

export function canReadRecords(kind: string, capabilities: Record<string, boolean>): boolean {
  if (kind === 'dns') return capabilities.dnsRecords === true || capabilities.dnsHistory === true;
  return kind === 'connections' || (kind === 'requests' && capabilities.requestHistory === true);
}
