import {SERVICE_IDS, type ServiceCheck, type ServiceID, type ServiceSettings} from '@nodex/contracts';

/** 服务标识对应的显示名称，首页和排序界面共用。 */
export const SERVICE_LABELS: Readonly<Record<ServiceID, string>> = {
  google: 'Google', github: 'GitHub', youtube: 'YouTube', chatgpt: 'ChatGPT',
  claude: 'Claude', gemini: 'Gemini', netflix: 'Netflix', 'disney-plus': 'Disney+',
  'prime-video': 'Prime Video', spotify: 'Spotify', tiktok: 'TikTok', discord: 'Discord', bilibili: 'Bilibili',
};
export const SERVICE_TARGETS: ReadonlyArray<{id: ServiceID; label: string}> =
  SERVICE_IDS.map(id => ({id, label: SERVICE_LABELS[id]}));
const KNOWN = new Set<string>(SERVICE_IDS);

/** 历史设置缺项会补到末尾；未知和重复项不能产生重复检测/重复行。 */
export function normalizeServiceSettings(value?: ServiceSettings): ServiceSettings {
  const order = [...new Set([...(value?.order ?? []), ...SERVICE_IDS])].filter(id => KNOWN.has(id));
  const disabled = [...new Set(value?.disabled ?? [])].filter(id => KNOWN.has(id));
  // 至少启用一项服务。若保存的配置禁用了全部服务，恢复列表首项。
  return {order, disabled: disabled.length === order.length ? disabled.filter(id => id !== order[0]) : disabled};
}

export function enabledServices(value?: ServiceSettings): ServiceID[] {
  const settings = normalizeServiceSettings(value);
  return settings.order.filter(id => !settings.disabled.includes(id));
}

export function moveService(order: ServiceID[], id: ServiceID, direction: -1 | 1): ServiceID[] {
  const index = order.indexOf(id);
  const next = index + direction;
  if (index < 0 || next < 0 || next >= order.length) return order;
  const result = [...order];
  [result[index], result[next]] = [result[next], result[index]];
  return result;
}

export type ServiceTone = 'positive' | 'warning' | 'negative' | 'muted';
export function serviceStatus(check?: ServiceCheck, checking = false): {label: string; tone: ServiceTone} {
  if (checking) return {label: '检测中', tone: 'muted'};
  if (!check) return {label: '待检测', tone: 'muted'};
  if (check.status === 'available') return {label: typeof check.delay === 'number' ? `${check.delay} ms` : '可用', tone: 'positive'};
  const statuses: Record<Exclude<ServiceCheck['status'], 'available'>, {label: string; tone: ServiceTone}> = {
    unavailable: {label: '不可用', tone: 'negative'}, restricted: {label: '受限', tone: 'warning'},
    'disallowed-isp': {label: '运营商受限', tone: 'warning'}, blocked: {label: '被屏蔽', tone: 'warning'},
    'unsupported-region': {label: '地区不支持', tone: 'warning'}, 'originals-only': {label: '仅自制内容', tone: 'warning'},
    'coming-soon': {label: '即将上线', tone: 'warning'}, timeout: {label: '超时', tone: 'negative'}, failed: {label: '检测失败', tone: 'negative'},
  };
  return statuses[check.status] ?? {label: '检测失败', tone: 'negative'};
}

/** 首页汇总仅统计当前展示的服务，未测项不计为可用。 */
export function serviceSummary(names: ServiceID[], checks: ServiceCheck[], checking: string[]): {label: string; tone: ServiceTone} | undefined {
  if (names.some(name => checking.includes(name))) return {label: '检测中', tone: 'muted'};
  const shown = names.map(name => checks.find(check => check.name === name));
  const abnormal = shown.filter(check => check && check.status !== 'available').length;
  if (abnormal) return {label: `${abnormal} 项异常`, tone: 'warning'};
  if (shown.length && shown.every(check => check?.status === 'available')) return {label: '全部可用', tone: 'positive'};
  return undefined;
}
