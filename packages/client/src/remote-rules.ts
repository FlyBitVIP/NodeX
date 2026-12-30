import {CLIENT_LIMITS, DEFAULT_REMOTE_RULE_INTERVAL_SECONDS, ROUTING_SERVICE_CATALOG} from '@nodex/contracts';
import type {BuiltInRuleProvider, RemoteRuleProvider} from '@nodex/contracts';
import {ClientError, record} from './native';
import {yamlMap} from './profile-overlay';
import bettboxCatalog from './bettbox-rules.json';

const headerName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const control = /[\x00-\x1f\x7f]/;
const headerControl = /[\x00-\x08\x0a-\x1f\x7f]/;
type Headers = NonNullable<RemoteRuleProvider['headers']>;

export const presetProviderName = (id: string): string => 'nodex-preset-' + id;
const presets = new Map(ROUTING_SERVICE_CATALOG.map(item => [presetProviderName(item.id), item]));
// 投影自 Bettbox 2193159511eb02334697b4533fae5aabf5d25042 的 assets/scripts/routing.json。
// GEOSITE 和 GEOIP 中会出现同一标签，必须分别保留。远端路径与 Bettbox managed.js 一致。
const catalog = new Map<string, RemoteRuleProvider>();
// 目录与每日规则文件异步更新，目录别名映射到可用的上游文件。
const bettSource = 'https://cdn.jsdelivr.net/gh/appshubcc/bett-rules@meta/geo/';
const metaSource = 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/';
const movedSets: Record<string, string> = {
  'geosite/github@ads': bettSource + 'geosite/github@telemetry.mrs',
  'geosite/github-copilot@ads': bettSource + 'geosite/github-copilot@telemetry.mrs',
  'geosite/instagram@ads': metaSource + 'geosite/instagram@ads.mrs',
  'geosite/alibaba@cn': metaSource + 'geosite/alibaba@cn.mrs',
  'geosite/alibabacloud@cn': metaSource + 'geosite/alibabacloud@cn.mrs',
  'geoip/xk': metaSource + 'geoip/xk.mrs',
  // 上游已撤回这两个 WhatsApp 域名（v2fly/domain-list-community#4130），仅保留可显式引用的历史集合。
  'geosite/whatsapp@ads': 'https://raw.githubusercontent.com/appshubcc/bett-rules/804802854a53f7c36dd22fb6af299d51620a8250/geo/geosite/whatsapp@ads.mrs',
};
const catalogLabels = (['geosite', 'geoip'] as const).flatMap(kind => Object.entries(bettboxCatalog[kind]).map(([tag, title]): BuiltInRuleProvider => {
  const name = `nodex-bett-${kind}-${tag}`;
  const path = kind + '/' + tag;
  const behavior = kind === 'geoip' ? 'ipcidr' : 'domain';
  catalog.set(name, {name, url: movedSets[path] ?? bettSource + path + '.mrs',
    behavior, format: 'mrs', interval: DEFAULT_REMOTE_RULE_INTERVAL_SECONDS});
  const category = path === 'geosite/whatsapp@ads' ? '域名 · 上游已撤回，此项为历史快照'
    : kind === 'geoip' ? 'IP 网段' : '域名';
  return {name, title, tag: `${kind.toUpperCase()}:${tag}`, category, behavior, count: 0};
}));

export const builtInRuleProviders: BuiltInRuleProvider[] = [
  ...[...presets].map(([name, item]): BuiltInRuleProvider => ({name, title: item.name, category: item.category, count: item.domains.length,
    behavior: item.id === 'copilot' ? 'classical' : 'domain'})),
  ...catalogLabels,
];

export function catalogRuleProvider(name: string) {return catalog.get(name);}

const metaRuleSetRoot = 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/';
const metaRuleSetNames: Record<string, string> = {gemini: 'google-gemini', npm: 'npmjs'};
type BuiltInRemoteRuleProvider = RemoteRuleProvider & {builtIn: true; fallback: string[]};

/** 内置规则使用上游的独立服务集合，安装包内的短列表用于首次离线启动和恢复。 */
export function builtInRemoteRuleProvider(name: string): BuiltInRemoteRuleProvider | undefined {
  const item = presets.get(name);
  if (!item) return;
  const classical = item.id === 'copilot';
  const url = classical
    ? 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Copilot/Copilot.list'
    : `${metaRuleSetRoot}${metaRuleSetNames[item.id] ?? item.id}.list`;
  return {
    name, url, behavior: classical ? 'classical' : 'domain', format: 'text', interval: 0, builtIn: true,
    fallback: item.domains.map(domain => classical ? 'DOMAIN-SUFFIX,' + domain : '+.' + domain),
  };
}

/** 规则和子规则使用相同的 RULE-SET 标识，包含逻辑表达式中嵌套的引用。 */
export function ruleProviderReferences(rule: string): string[] {
  return [...rule.matchAll(/(?:^|\()\s*RULE-SET\s*,\s*([^,)]+)\s*[,)]/ig)].map(match => match[1].trim());
}

export function compiledBuiltInRuleProviders(rules: readonly string[], profileId: string, declared: Record<string, unknown>) {
  const providers: Record<string, unknown> = Object.create(null);
  for (const name of new Set(rules.flatMap(ruleProviderReferences))) {
    // 仅引用的目录项进入内核。已存在的同名订阅/用户 provider 继续使用原配置。
    const remote = catalog.get(name);
    if (remote && !Object.prototype.hasOwnProperty.call(declared, name)) Object.assign(providers, compiledRemoteRuleProviders([remote], profileId));
    const item = builtInRemoteRuleProvider(name);
    if (item) providers[name] = {
      type: 'inline', behavior: item.behavior, payload: item.fallback,
      'x-nodex-builtin-source': item.url, format: item.format,
    };
  }
  return providers;
}

function invalid(message: string): never {
  throw new ClientError(message, 'INVALID_REMOTE_RULE');
}

function normalizeUrl(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length > CLIENT_LIMITS.remoteRuleUrlLength || !/^https?:\/\/[^\s\\]+$/i.test(text) || control.test(text)) {
    return invalid('请填写有效的 HTTP 或 HTTPS 规则地址');
  }
  try {
    const url = new URL(text);
    // URL 片段不会发送给服务器，不应让同一规则地址重复占用缓存。
    url.hash = '';
    return url.href;
  } catch {
    return invalid('请填写有效的 HTTP 或 HTTPS 规则地址');
  }
}

function normalizeHeaders(value: unknown): Headers | undefined {
  if (value === undefined) return;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return invalid('请求头需为名称与内容组成的映射');
  }
  const entries = Object.entries(record(value));
  if (entries.length > 32) return invalid('每个远程规则最多设置 32 个请求头');
  if (!entries.length) return;
  const result: Headers = Object.create(null);
  let contentLength = 0;
  for (const [key, entry] of entries) {
    const name = key.toLowerCase();
    if (key.length > 128 || !headerName.test(key) || Object.prototype.hasOwnProperty.call(result, name)) {
      return invalid('请求头名称无效或重复');
    }
    const values: unknown[] = Array.isArray(entry) ? entry : [entry];
    if (!values.length || values.length > 16 || !values.every((item): item is string => typeof item === 'string' && !headerControl.test(item))) {
      return invalid('请求头内容需为合法文本或文本列表');
    }
    contentLength += name.length + values.reduce((length, item) => length + item.length, 0);
    if (contentLength > CLIENT_LIMITS.remoteRuleHeaderUnits) return invalid(`请求头内容不能超过 ${CLIENT_LIMITS.remoteRuleHeaderUnits} 个字符`);
    result[name] = Array.isArray(entry) ? [...values] : values[0];
  }
  return result;
}

export function normalizeRemoteRuleProvider(value: unknown): RemoteRuleProvider {
  const input = record(value);
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > CLIENT_LIMITS.remoteRuleNameLength || control.test(name) || name.includes(',')) {
    return invalid('远程规则名称不能为空、过长或包含逗号及控制字符');
  }
  if (presets.has(name)) return invalid('规则集名称已被内置预设使用');
  const url = normalizeUrl(input.url);
  if (input.behavior !== undefined && typeof input.behavior !== 'string') return invalid('规则类型需为文本');
  const behavior = input.behavior?.trim().toLowerCase() ?? 'classical';
  const legacyText = behavior.endsWith('-text');
  const normalized = legacyText ? behavior.slice(0, -5) : behavior;
  const format = input.format === undefined ? (legacyText ? 'text' : 'yaml') : input.format;
  if (normalized !== 'domain' && normalized !== 'ipcidr' && normalized !== 'classical') {
    return invalid('规则类型需为域名、IP 网段或经典规则');
  }
  if ((format !== 'yaml' && format !== 'text' && format !== 'mrs')
    || (legacyText && format !== 'text') || (normalized === 'classical' && format === 'mrs')) {
    return invalid('远程规则的类型与文件格式不兼容，MRS 仅支持域名和 IP 网段');
  }
  const interval = input.interval === undefined ? DEFAULT_REMOTE_RULE_INTERVAL_SECONDS : input.interval;
  if (typeof interval !== 'number' || !Number.isInteger(interval) || interval < 0 || interval > CLIENT_LIMITS.remoteRuleIntervalSeconds) {
    return invalid(`更新间隔需为 0 到 ${CLIENT_LIMITS.remoteRuleIntervalSeconds} 秒的整数`);
  }
  const headers = normalizeHeaders(input.headers);
  return {name, url, behavior: normalized, format, interval, ...(headers ? {headers} : {})};
}

/** 读取已保存的远程规则时执行完整校验，未配置时返回空列表。 */
export function readStoredRemoteRuleProviders(value: unknown): RemoteRuleProvider[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > CLIENT_LIMITS.remoteRuleProviders) {
    return invalid(`每份订阅最多保存 ${CLIENT_LIMITS.remoteRuleProviders} 个远程规则集`);
  }
  const names = new Set<string>();
  return value.map(item => {
    const rule = normalizeRemoteRuleProvider(item);
    if (names.has(rule.name)) return invalid('远程规则名称不能重复');
    names.add(rule.name);
    return rule;
  });
}

/** 网络下载独立于提交队列，合并时只覆盖表单已修改的项，防止覆盖并发更新。 */
export function mergeRemoteRuleEdits(before: readonly RemoteRuleProvider[], submitted: readonly RemoteRuleProvider[],
  current: readonly RemoteRuleProvider[]): RemoteRuleProvider[] {
  if (JSON.stringify(before) === JSON.stringify(current)) return [...submitted];
  const original = new Map(before.map(provider => [provider.name, provider]));
  const desired = new Map(submitted.map(provider => [provider.name, provider]));
  const next = new Map(current.map(provider => [provider.name, provider]));
  const conflict = () => new ClientError('下载期间同一规则集已变化，请重新打开后保存', 'PROFILE_CHANGED');
  const retained = before.filter(provider => desired.has(provider.name)).map(provider => provider.name);
  if (submitted.filter(provider => original.has(provider.name)).some((provider, i) => provider.name !== retained[i])) throw conflict();
  for (const name of new Set([...original.keys(), ...desired.keys()])) {
    const wanted = desired.get(name);
    const previous = JSON.stringify(original.get(name));
    const updated = JSON.stringify(wanted);
    if (updated === previous) continue;
    const latest = JSON.stringify(next.get(name));
    if (latest !== previous && latest !== updated) throw conflict();
    if (wanted) next.set(name, wanted);
    else next.delete(name);
  }
  // 并发新增可能合计超过订阅限额，在提交最终集合时再校验一次。
  return readStoredRemoteRuleProviders([...next.values()]);
}

/** 原生统一根据 provider 配置生成缓存文件名，客户端只提供 Mihomo 下载参数。 */
export function compiledRemoteRuleProviders(items: readonly RemoteRuleProvider[], profileId?: string): Record<string, unknown> {
  const providers: Record<string, unknown> = Object.create(null);
  for (const item of items) {
    const headers = Object.fromEntries(Object.entries(item.headers ?? {}).map(([key, value]) => [key,
      typeof value === 'string' ? [value] : [...value]]));
    providers[item.name] = {
      type: 'http', url: item.url, behavior: item.behavior, format: item.format, interval: item.interval, 'x-nodex-managed': true,
      ...(profileId && {'x-nodex-rule-scope': profileId}),
      'size-limit': CLIENT_LIMITS.remoteRuleDownloadBytes,
      ...(Object.keys(headers).length ? {header: headers} : {}),
    };
  }
  return providers;
}

/** 允许粘贴 Stash 配置的 rule-providers 段，只取可通过 URL 更新的规则。 */
export function importStashRemoteRuleProviders(text: string): RemoteRuleProvider[] {
  if (typeof text !== 'string' || text.length > 1024 * 1024) return invalid('规则集 YAML 不能超过 1 MiB');
  let data: Record<string, unknown>;
  try {data = yamlMap(text, true).data;}
  catch {return invalid('规则集 YAML 格式无效');}
  const declarations = record(data['rule-providers']);
  const items = Object.entries(declarations).flatMap(([name, value]) => {
    const entry = record(value);
    if (entry.type === 'file' || entry.type === 'inline' || (entry.url === undefined && entry.type === undefined)) return [];
    if (entry.type !== undefined && entry.type !== 'http') return invalid('仅支持 HTTP 或 HTTPS 远程规则集');
    return [{name, url: entry.url, behavior: entry.behavior, format: entry.format, interval: entry.interval,
      headers: entry.headers ?? entry.header}];
  });
  if (!items.length) return invalid('配置中没有包含 URL 的远程规则集');
  return readStoredRemoteRuleProviders(items);
}
