import {parseDocument, stringify} from 'yaml';
import {SHARED_DEFAULTS} from '@nodex/contracts';

export interface DnsField {key: string; title: string; kind: 'boolean' | 'number' | 'text' | 'list' | 'map' | 'choice'; options?: string[]}
/** 对应固定内核的可写 DNS 字段；本机监听仅在 Windows 和 Linux 界面开放，enable 仍由应用管理。 */
export const DNS_FIELDS: DnsField[] = [
  {key: 'listen', title: '本机 DNS 监听地址', kind: 'text'},
  {key: 'nameserver', title: 'DNS 服务器', kind: 'list'},
  {key: 'default-nameserver', title: '基础 DNS 服务器', kind: 'list'},
  {key: 'fallback', title: '备用 DNS 服务器', kind: 'list'},
  {key: 'proxy-server-nameserver', title: '代理节点域名 DNS', kind: 'list'},
  {key: 'direct-nameserver', title: '直连域名 DNS', kind: 'list'},
  {key: 'prefer-h3', title: '优先使用 HTTP/3', kind: 'boolean'},
  {key: 'ipv6', title: 'DNS IPv6 解析', kind: 'boolean'},
  {key: 'use-hosts', title: '使用 Hosts', kind: 'boolean'},
  {key: 'use-system-hosts', title: '使用系统 Hosts', kind: 'boolean'},
  {key: 'respect-rules', title: 'DNS 请求遵循路由规则', kind: 'boolean'},
  {key: 'fallback-lazy-query', title: '备用 DNS 按需查询', kind: 'boolean'},
  {key: 'direct-nameserver-follow-policy', title: '直连 DNS 遵循域名策略', kind: 'boolean'},
  {key: 'enhanced-mode', title: '增强模式', kind: 'choice', options: ['normal', 'fake-ip', 'redir-host']},
  {key: 'fake-ip-filter-mode', title: 'Fake IP 过滤模式', kind: 'choice', options: ['blacklist', 'whitelist', 'rule']},
  {key: 'cache-algorithm', title: '缓存算法', kind: 'choice', options: ['lru', 'arc']},
  {key: 'ipv6-timeout', title: 'IPv6 等待时间（毫秒）', kind: 'number'},
  {key: 'cache-max-size', title: '最大缓存数量', kind: 'number'},
  {key: 'fake-ip-ttl', title: 'Fake IP TTL（秒）', kind: 'number'},
  {key: 'fake-ip-range', title: 'Fake IP IPv4 地址段', kind: 'text'},
  {key: 'fake-ip-range6', title: 'Fake IP IPv6 地址段', kind: 'text'},
  {key: 'fake-ip-filter', title: 'Fake IP 过滤列表', kind: 'list'},
  {key: 'nameserver-policy', title: '域名解析策略', kind: 'map'},
  {key: 'proxy-server-nameserver-policy', title: '代理节点域名策略', kind: 'map'},
  {key: 'fallback-filter', title: '备用 DNS 筛选', kind: 'map'},
];

/** 字段提示仅覆盖内核支持的 DNS 设置，平台管理项不参与覆写。 */
export const DNS_DESCRIPTIONS: Record<string, string> = {
  listen: `Windows 内置 DNS 同时监听 TCP 和 UDP，应用默认 ${SHARED_DEFAULTS.windowsDnsListen}。可填写 IP:端口，IPv6 使用方括号；IP:0 显式禁用。此项是服务器监听地址，TUN 仍劫持 ${SHARED_DEFAULTS.desktopTunDnsHijack}，不应改成劫持 ${SHARED_DEFAULTS.windowsDnsListen.split(':').at(-1)}。`,
  nameserver: '默认上游 DNS。每行一项，可使用 IP 或内核支持的 UDP/TCP/TLS/HTTPS 地址。空白沿用订阅，不自动填入公共 DNS。',
  'default-nameserver': '基础解析器，用于解析 DNS 服务器自身的域名。应使用可直接访问的服务器地址，避免依赖尚未解析的上游域名。',
  fallback: '备用解析器。返回结果是否采用还取决于备用 DNS 筛选，不表示所有失败都会自动改走该服务器。',
  'proxy-server-nameserver': '解析代理服务器入口域名的专用 DNS。该项影响节点入口解析，不等同于所有代理流量的 DNS。',
  'direct-nameserver': '直连域名使用的解析器。留空沿用订阅，是否套用域名策略由直连 DNS 遵循域名策略控制。',
  'prefer-h3': '使用支持 HTTP/3 的 DNS 上游时优先尝试 HTTP/3。仍依赖网络与服务器支持。',
  ipv6: '控制 DNS 是否解析和返回 IPv6 结果，与网络覆写中的 IPv6 连接开关分别配置。',
  'use-hosts': '允许内核 DNS 使用配置中的 Hosts 映射。关闭不会删除 Hosts 内容。',
  'use-system-hosts': '允许读取操作系统 Hosts。是否可读取由当前平台的沙盒和权限决定。',
  'respect-rules': '让 DNS 上游连接遵循路由规则。使用时请准备正确的节点入口 DNS，避免 DNS 与代理入口互相依赖。',
  'fallback-lazy-query': '按需触发备用 DNS 查询，减少无需备用结果时的额外查询。结果仍受备用筛选条件约束。',
  'direct-nameserver-follow-policy': '直连域名解析也匹配 nameserver-policy 的域名策略。关闭时不为直连解析套用这些策略。',
  'enhanced-mode': 'normal 为普通解析，fake-ip 为虚拟 IP 映射，redir-host 使用真实解析结果。具体拦截和路由仍由平台隧道管理。',
  'fake-ip-filter-mode': 'blacklist：匹配过滤列表的域名使用真实 IP；whitelist：仅匹配列表的域名使用 Fake IP；rule：使用内核支持的规则形式。',
  'cache-algorithm': '选择 DNS 缓存淘汰算法 lru 或 arc。缓存内容仍受 DNS TTL 与最大缓存数量控制。',
  'ipv6-timeout': '等待 IPv6 DNS 结果的时间，单位毫秒。填写非负整数，0 的具体行为按当前内核处理。',
  'cache-max-size': 'DNS 缓存的最大数量，填写非负整数。留空保留订阅设置。',
  'fake-ip-ttl': 'Fake IP 记录的 TTL，单位秒，填写非负整数。只在使用 Fake IP 时相关。',
  'fake-ip-range': 'Fake IP 使用的 IPv4 CIDR，例如 198.18.0.1/16。请勿与实际使用的局域网网段冲突。',
  'fake-ip-range6': 'Fake IP 使用的 IPv6 CIDR。仅在平台与所选模式支持 IPv6 Fake IP 时生效。',
  'fake-ip-filter': '逐行添加域名或当前过滤模式支持的匹配项。列表整体替换对应订阅列表，空白沿用订阅。',
  'nameserver-policy': '域名或内核支持的匹配策略 → DNS 地址列表。可使用 +.example.com、geosite:cn 等支持的键；非空映射整体替换该项。',
  'proxy-server-nameserver-policy': '为代理入口域名指定 DNS 地址列表。结构与域名解析策略相同，作用范围仅为节点入口解析。',
  'fallback-filter': '指定何时采用备用 DNS。GeoIP 开关、国家代码以及域名、GeoSite、IP 网段按内核规则共同决定结果；并非一般网络访问黑名单。',
};

function mapText(value: string, title: string): Record<string, unknown> {
  if (!value.trim()) return {};
  const document = parseDocument(value, {schema: 'core', uniqueKeys: true});
  if (document.errors.length) throw new Error(`${title} YAML 格式不正确：${document.errors[0].message}`);
  const parsed = document.toJS({maxAliasCount: 50});
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${title}必须是 YAML 映射。`);
  return parsed;
}

export interface DnsPolicyRow {domain: string; servers: string[]; scalar?: boolean}
/** 保留已有单地址/地址数组结构；行编辑仅改变用户确实编辑的值。 */
export function dnsPolicyRows(value: string): DnsPolicyRow[] {
  return Object.entries(mapText(value, '域名策略')).map(([domain, raw]) => {
    if (typeof raw !== 'string' && (!Array.isArray(raw) || raw.some(item => typeof item !== 'string'))) throw new Error(`域名策略“${domain}”的 DNS 必须为地址或地址数组。`);
    return {domain, servers: typeof raw === 'string' ? [raw] : raw as string[], scalar: typeof raw === 'string'};
  });
}
export function dnsPolicyText(rows: readonly DnsPolicyRow[]): string {
  // 用逐项序列化保留编辑中的重复键，保存时明确报错，不能被对象赋值静默覆盖。
  return rows.filter(row => row.domain.trim() || row.servers.some(server => server.trim())).map(row => `${JSON.stringify(row.domain)}: ${JSON.stringify(row.scalar && row.servers.length === 1 ? row.servers[0] : row.servers)}`).join('\n');
}
export function dnsFallback(value: string): Record<string, unknown> {
  const result = mapText(value, '备用 DNS 筛选');
  for (const [key, item] of Object.entries(result)) {
    if (key === 'geoip') {if (typeof item !== 'boolean') throw new Error('备用 DNS 的 GeoIP 必须为开关。');}
    else if (key === 'geoip-code') {if (typeof item !== 'string') throw new Error('备用 DNS 的国家代码必须为文本。');}
    else if (['domain', 'geosite', 'ipcidr'].includes(key)) {if (!Array.isArray(item) || item.some(value => typeof value !== 'string')) throw new Error(`备用 DNS 的 ${key} 必须为文本数组。`);}
    else throw new Error(`备用 DNS 筛选不支持字段 ${key}。`);
  }
  return result;
}
export function dnsFallbackText(value: Record<string, unknown>): string {return Object.keys(value).length ? stringify(value).trimEnd() : '';}

/** 表单仅读取已保存的 DNS 覆写，不以订阅值填充默认项。 */
export function dnsForm(value: Record<string, unknown> | null): Record<string, string> {
  return Object.fromEntries(DNS_FIELDS.map(field => {
    const raw = value?.[field.key];
    const text = raw === null || raw === undefined ? '' : field.kind === 'list' ? Array.isArray(raw) ? raw.join('\n') : ''
      : field.kind === 'map' ? stringify(raw).trimEnd() : String(raw);
    return [field.key, text];
  }));
}

/** 空值删除覆盖；false 和 0 必须保留。映射整体替换，不与订阅的旧映射合并。 */
export function parseDnsForm(form: Record<string, string>): Record<string, unknown> | null {
  const result: Record<string, unknown> = {};
  for (const field of DNS_FIELDS) {
    const value = (form[field.key] ?? '').trim();
    if (!value) continue;
    if (field.kind === 'boolean') {
      if (value !== 'true' && value !== 'false') throw new Error(`${field.title}请选择开启、关闭或沿用订阅。`);
      result[field.key] = value === 'true';
    } else if (field.kind === 'number') {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`${field.title}请输入大于或等于 0 的整数。`);
      result[field.key] = Number(value);
    } else if (field.kind === 'list') {
      const list = value.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
      if (list.length) result[field.key] = list;
    } else if (field.kind === 'map') {
      const parsed = field.key === 'fallback-filter' ? dnsFallback(value) : mapText(value, field.title);
      if (field.key !== 'fallback-filter') {
        for (const row of dnsPolicyRows(value)) {
          if (!row.domain.trim()) throw new Error(`${field.title}请输入域名或策略。`);
          if (!row.servers.length || row.servers.some(server => !server.trim())) throw new Error(`${field.title}“${row.domain}”请填写 DNS 地址。`);
        }
      }
      if (Object.keys(parsed).length) result[field.key] = parsed;
    } else {
      if (field.options && !field.options.includes(value)) throw new Error(`${field.title}的选项无效。`);
      result[field.key] = value;
    }
  }
  return Object.keys(result).length ? result : null;
}
