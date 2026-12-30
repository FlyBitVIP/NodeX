import {parseDocument, stringify} from 'yaml';
import {CLIENT_LIMITS, DEFAULT_PROXY_PORTS, DEFAULT_ROUTE_MODE, ROUTE_MODES, type SubscriptionProfile} from '@nodex/contracts';
import {ClientError, record, safeWebUrl, uniqueId} from './native';
import {normalizeClientApiUrl} from './portal';
import type {createHttp} from './http';

export interface ParsedSubscription {config: string; revision: string; warnings: string[];}
export interface SubscriptionMetadata {name?: string; autoUpdateHours?: number; homepage?: string; apiType?: 'fboard'; apiUrl?: string; upload?: number; download?: number; total?: number; expire?: number;}
type Proxy = Record<string, unknown>;
/** 订阅解码与解析阶段均按 UTF-16 代码单元限制文本长度。 */
const MAX_CHARS = CLIENT_LIMITS.documentUnits;

/** FBoard 返回分享链接时可协商 Mihomo 格式，以获取完整的策略组和协议扩展。
 * 协商仅向原订阅地址发送一次请求，不访问响应头中的其他站点。
 * 用户输入的地址、显式格式和 flag 保持不变。 */
export type SubscriptionRequest = (url: string, userAgent: string) => Promise<{text: string; headers: Headers}>;

export function subscriptionHttp(http: ReturnType<typeof createHttp>): SubscriptionRequest {
  return async (address, userAgent) => {
    const result = await http(address, {headers: {
      Accept: 'application/yaml,text/yaml,text/plain,application/octet-stream',
      'User-Agent': userAgent,
      'sec-app-name': 'nodex',
    }}, CLIENT_LIMITS.subscriptionBytes);
    if (!result.response.ok) throw new ClientError(`订阅下载失败（${result.response.status}）`, 'SUBSCRIPTION_HTTP', result.response.status);
    return {text: result.text, headers: result.response.headers};
  };
}

export async function downloadSubscription(request: SubscriptionRequest, url: string, userAgent: string) {
  const original = await request(url, userAgent);
  const raw = decodeSubscriptionSource(original.text);
  const headers = original.headers;
  if (headers.get('api-type')?.trim().toLowerCase() === 'fboard' && isLinkList(raw)) {
    const address = new URL(url), format = address.searchParams.get('format')?.trim().toLowerCase();
    if ((!format || format === 'auto') && !address.searchParams.get('flag')?.trim()) {
      address.searchParams.set('format', 'clash_meta');
      try {
        const negotiated = await request(address.href, userAgent);
        const parsed = parseSubscription(negotiated.text);
        const merged = new Headers(headers);
        negotiated.headers.forEach((value, key) => merged.set(key, value));
        return {raw, parsed, headers: merged};
      } catch (error) {
        if (isSubscriptionDenied(error)) throw error;
        // YAML 协商失败时，仅在原始链接全部可导入的情况下回退到原始订阅。
        const parsed = parseSubscription(raw);
        if (parsed.warnings.length) throw error;
        return {raw, headers, parsed};
      }
    }
  }
  return {raw, headers, parsed: parseSubscription(raw)};
}

export function isSubscriptionDenied(error: unknown): boolean {
  return error instanceof ClientError && (error.status === 401 || error.status === 403);
}

/** 只展示内置原因和 HTTP 状态码，避免原生错误或服务器正文回显带令牌的链接。 */
export function subscriptionFailureDetail(error: unknown): string {
  if (!(error instanceof ClientError)) return '网络请求失败';
  switch (error.code) {
    case 'SUBSCRIPTION_HTTP':
      switch (error.status) {
        case 401: return '服务器要求授权（HTTP 401）';
        case 403: return '服务器拒绝访问（HTTP 403）';
        case 404: return '服务器找不到订阅（HTTP 404）';
        case 407: return '代理服务器要求认证（HTTP 407）';
        case 429: return '服务器限制请求频率（HTTP 429）';
        default: return typeof error.status === 'number' && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599
          ? `服务器返回 HTTP ${error.status}` : '服务器响应状态无效';
      }
    case 'SUBSCRIPTION_TIMEOUT': case 'TIMEOUT': return '请求超时';
    case 'SUBSCRIPTION_NO_SYSTEM_PROXY': return '该订阅地址没有可用的系统代理';
    case 'SUBSCRIPTION_PROXY_RESOLVE': return '无法读取该订阅地址的系统代理';
    case 'SUBSCRIPTION_NO_NETWORK': return '没有可用的物理网络连接';
    case 'SUBSCRIPTION_NO_DNS': return '物理网络没有提供可用的 DNS 解析结果';
    case 'SUBSCRIPTION_REDIRECT': case 'INVALID_URL': return '订阅跳转地址无效或跳转次数过多';
    case 'SUBSCRIPTION_NETWORK': return ['DNS 解析失败', 'TLS 证书验证失败', 'TLS 握手失败', '连接超时', '连接或协议错误',
      '无法连接订阅服务器', '与订阅服务器的连接已中断', '当前网络不可用', '服务器响应无效'].includes(error.message)
      ? error.message : '网络连接失败';
    case 'NATIVE_TRANSPORT': case 'NATIVE_OPERATION_FAILED': case 'CORE_UNAVAILABLE': case 'HTTP_UNAVAILABLE': return '无法连接本机订阅下载服务';
    case 'CONTENT_TOO_LARGE': return '订阅内容超过 10 MiB';
    case 'SUBSCRIPTION_ENCODING': return '服务器返回的订阅不是有效的 UTF-8 文本';
    case 'INVALID_SUBSCRIPTION': return '服务器返回的订阅配置无法解析';
    case 'EMPTY_SUBSCRIPTION': return '服务器返回的订阅内容为空或没有可导入的节点';
    case 'UNSAFE_SUBSCRIPTION': return '服务器返回的订阅包含不支持的配置';
    default: return '网络请求失败';
  }
}

/** 原文视图和导入共用同一解码规则。已有 YAML / URI 文本逐字保留，包括注释和末尾换行。 */
export function decodeSubscriptionSource(content: string): string {
  if (content.length > MAX_CHARS) throw new ClientError(`订阅超过 ${MAX_CHARS / (1024 * 1024)}MiB 限制`, 'CONTENT_TOO_LARGE');
  const trimmed = content.trim();
  if (!trimmed || !/^[a-z\d+/_=\s-]+$/i.test(trimmed)) return content;
  try {return decode64(trimmed);} catch {return content;}
}

function isLinkList(content: string): boolean {
  // BOM、CRLF 和订阅说明可出现在第一条分享链接之前。
  const first = /^[^\S\r\n]*([^#\s][^\r\n]*)/m.exec(content);
  return /^[a-z][a-z\d+.-]*:\/\//i.test(first?.[1] || '');
}

const SUPPORTED = new Set(['ss', 'vmess', 'vless', 'trojan', 'hysteria', 'hysteria2', 'hy2', 'tuic', 'anytls', 'socks', 'socks5', 'http', 'https']);
// 协议字段取自 Mihomo 各协议 Option 的 proxy 标签，VMess 和 VLESS 使用 servername。
const SNI_PROTOCOLS = new Set(['anytls', 'trojan', 'hysteria', 'hysteria2', 'tuic', 'http']);

function serverNameField(proxy: Proxy): 'sni' | 'servername' {
  return SNI_PROTOCOLS.has(String(proxy.type).toLowerCase()) ? 'sni' : 'servername';
}

/** 明确存在的 sni（包括空值）代表用户原意。VMess/VLESS 可以直接使用 servername。 */
function legacyTLSNodes(config: Record<string, unknown>): Proxy[] {
  const proxies = Array.isArray(config.proxies) ? [...config.proxies] : [];
  for (const value of Object.values(record(config['proxy-providers']))) {
    const provider = record(value);
    if (Array.isArray(provider.payload)) for (const proxy of provider.payload) proxies.push(proxy);
  }
  return proxies.map(record).filter(proxy => SNI_PROTOCOLS.has(String(proxy.type).toLowerCase()) &&
    !Object.prototype.hasOwnProperty.call(proxy, 'sni') && typeof proxy.servername === 'string' && proxy.servername.trim() !== '');
}

function normalizeTLSAliases(config: Record<string, unknown>): boolean {
  const nodes = legacyTLSNodes(config);
  for (const proxy of nodes) {
    proxy.sni = proxy.servername;
    delete proxy.servername;
  }
  return nodes.length > 0;
}

// 预览已经解析了订阅原文。只记住无需 TLS 迁移的正文，不保留语法树；
// 订阅切换后缓存可回收，正文编辑后原结论失效。TLS 迁移判断独立于内核配置校验。
const compatibleTLS = new WeakMap<SubscriptionProfile, string>();
export function notePreviewTLS(profile: SubscriptionProfile, original: Record<string, unknown>) {
  if (profile.config.includes('servername') && !legacyTLSNodes(original).length) compatibleTLS.set(profile, profile.config);
}

/** 供已保存配置在用户明确启动/应用之前惰性兼容；无变更时逐字保留原文。 */
export function normalizeLegacyTLSConfig(content: string, profile?: SubscriptionProfile): {config: string; changed: boolean} {
  if (!content.includes('servername')) return {config: content, changed: false};
  if (content.length > MAX_CHARS) throw new ClientError(`订阅超过 ${MAX_CHARS / (1024 * 1024)}MiB 限制`, 'CONTENT_TOO_LARGE');
  if (profile && compatibleTLS.get(profile) === content) return {config: content, changed: false};
  let config: Record<string, unknown>;
  try {
    const doc = parseDocument(content, {uniqueKeys: true});
    if (doc.errors.length) throw new Error('invalid yaml');
    config = record(doc.toJS({maxAliasCount: 40}));
  } catch {throw new ClientError('已保存配置的 YAML 无效，继续保留原配置', 'INVALID_SUBSCRIPTION');}
  const changed = normalizeTLSAliases(config);
  return {config: changed ? stringify(config, {lineWidth: 0}) : content, changed};
}

function decode64(input: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const source = input.replace(/-/g, '+').replace(/_/g, '/').replace(/\s/g, '').replace(/=+$/, '');
  if (!source || /[^A-Za-z0-9+/]/.test(source) || source.length % 4 === 1) throw new Error('invalid base64');
  let bits = 0, value = 0, escaped = '';
  const chunks: string[] = [];
  // Hermes 无需 Buffer 或 atob。按 UTF-8 字符边界分块，避免大型订阅生成几十 MiB 的转义字符串。
  for (let i = 0; i < source.length; i++) {
    value = (value << 6) | alphabet.indexOf(source[i]);
    bits += 6;
    if (bits < 8) continue;
    bits -= 8;
    const byte = (value >> bits) & 255;
    if (escaped.length >= 12288 && (byte & 0xc0) !== 0x80) {
      chunks.push(decodeURIComponent(escaped));
      escaped = '';
    }
    escaped += '%' + byte.toString(16).padStart(2, '0');
  }
  chunks.push(decodeURIComponent(escaped));
  return chunks.join('');
}

function urlText(value: string): string {try {return decodeURIComponent(value);} catch {throw new Error('invalid encoding');}}
function port(url: URL): number {
  const result = Number(url.port || (['https:', 'hy2:', 'hysteria2:'].includes(url.protocol) ? 443 : url.protocol === 'http:' ? 80 : 0));
  if (!Number.isInteger(result) || result <= 0 || result > 65535) throw new Error('invalid port');
  return result;
}

function tls(proxy: Proxy, url: URL, required = false) {
  const q = url.searchParams;
  const security = q.get('security') || q.get('tls');
  if (required || security === 'tls' || security === 'reality' || security === '1') proxy.tls = true;
  const servername = q.get('sni') || q.get('servername') || q.get('peer');
  if (servername) proxy[serverNameField(proxy)] = servername;
  const fingerprint = q.get('fp') || q.get('fingerprint');
  if (fingerprint) proxy['client-fingerprint'] = fingerprint;
  const alpn = q.get('alpn');
  if (alpn) proxy.alpn = alpn.split(',');
  if (security === 'reality') {
    if (!q.get('pbk')) throw new Error('Reality missing public key');
    proxy['reality-opts'] = {'public-key': q.get('pbk'), 'short-id': q.get('sid') || ''};
  }
  const networkType = q.get('type') || q.get('network');
  const network = networkType === 'splithttp' ? 'xhttp' : networkType;
  if (network && !['tcp', 'none', 'raw'].includes(network)) {
    if (!['ws', 'grpc', 'http', 'h2', 'xhttp'].includes(network) || network === 'xhttp' && proxy.type !== 'vless') throw new Error('unsupported transport');
    proxy.network = network;
    if (network === 'ws') proxy['ws-opts'] = {path: q.get('path') || '/', ...(q.get('host') ? {headers: {Host: q.get('host')}} : {})};
    if (network === 'grpc') proxy['grpc-opts'] = {'grpc-service-name': q.get('serviceName') || q.get('path') || ''};
    if (network === 'h2' || network === 'http') proxy[`${network}-opts`] = {path: q.get('path') || '/', ...(q.get('host') ? {host: q.get('host')!.split(',')} : {})};
    if (network === 'xhttp') {
      // 不丢弃复杂 Xray extra 子配置；无法逐项等价转换的链接继续提示导入完整 YAML。
      const extra = q.get('extra');
      if (extra && JSON.stringify(JSON.parse(extra)) !== '{}') throw new Error('extended XHTTP options require YAML');
      proxy['xhttp-opts'] = Object.fromEntries(['path', 'host', 'mode'].filter(key => q.get(key)).map(key => [key, q.get(key)]));
    }
  }
  // 不因导入链接中的 insecure 参数全局关闭证书校验。
  if (['allowInsecure', 'insecure'].some(key => /^(1|true)$/i.test(q.get(key) || ''))) proxy['skip-cert-verify'] = true;
}

/** Shadowrocket 的 SOCKS 分享链接把完整认证和地址做 Base64，不能当成普通 URL 的主机名。 */
function shadowrocketSocksUrl(line: string): URL | undefined {
  const encoded = /^socks:\/\/([a-z\d+/_-]+={0,2})(?=[?#]|$)/i.exec(line);
  if (!encoded) return;
  const authority = decode64(encoded[1]);
  const destination = authority.lastIndexOf('@');
  const credentialSeparator = authority.indexOf(':');
  if (credentialSeparator < 1 || destination <= credentialSeparator + 1) throw new Error('invalid SOCKS credentials');
  const endpoint = authority.slice(destination + 1);
  if (!endpoint || /[\s/?#\\@]/.test(endpoint)) throw new Error('invalid SOCKS endpoint');
  const user = encodeURIComponent(authority.slice(0, credentialSeparator));
  const password = encodeURIComponent(authority.slice(credentialSeparator + 1, destination));
  return new URL(`socks5://${user}:${password}@${endpoint}${line.slice(encoded[0].length)}`);
}

function uriProxy(line: string, index: number): Proxy {
  const scheme = line.slice(0, line.indexOf('://')).toLowerCase();
  if (!SUPPORTED.has(scheme)) throw new Error('unsupported scheme');
  if (scheme === 'vmess') {
    const body = record(JSON.parse(decode64(line.slice(8).split('#')[0])));
    if (!body.add || !body.id || !Number(body.port)) throw new Error('invalid vmess');
    const proxy: Proxy = {name: String(body.ps || `VMess ${index}`), type: 'vmess', server: String(body.add), port: Number(body.port), uuid: String(body.id), alterId: Number(body.aid || 0), cipher: String(body.scy || 'auto'), udp: true};
    const u = new URL(`vmess://host:${proxy.port}`);
    for (const [key, val] of Object.entries({security: body.tls, type: body.net, sni: body.sni, host: body.host, path: body.path, fp: body.fp})) if (val) u.searchParams.set(key, String(val));
    tls(proxy, u);
    return proxy;
  }
  if (scheme === 'ss' && !line.slice(5).split('#')[0].includes('@')) {
    const [encoded, fragment] = line.slice(5).split('#');
    return uriProxy(`ss://${decode64(encoded)}${fragment ? '#' + fragment : ''}`, index);
  }
  // WHATWG URL 仅接受一个数字端口；Hysteria2 的跳跃端口属于协议本身，先拆分再构造 URL。
  const hop = (scheme === 'hysteria2' || scheme === 'hy2') ? /^([^/?#]+:\/\/[^/?#]*:)(\d+(?:[,-]\d+)+)(?=[/?#]|$)/i.exec(line) : null;
  const socksShare = scheme === 'socks' ? shadowrocketSocksUrl(line) : undefined;
  const url = socksShare ?? new URL(hop ? hop[1] + hop[2].split(/[,-]/)[0] + line.slice(hop[0].length) : line);
  if (!url.hostname) throw new Error('missing server');
  const name = (url.hash ? urlText(url.hash.slice(1)) : socksShare?.searchParams.get('remarks')) || `${scheme.toUpperCase()} ${index}`;
  const proxy: Proxy = {name, type: scheme, server: url.hostname.replace(/^\[|\]$/g, ''), port: port(url), udp: true};
  const username = urlText(url.username), password = urlText(url.password);
  if (scheme === 'ss') {
    const secret = password ? `${username}:${password}` : decode64(username);
    const separator = secret.indexOf(':');
    if (separator < 1) throw new Error('invalid shadowsocks secret');
    Object.assign(proxy, {cipher: secret.slice(0, separator), password: secret.slice(separator + 1)});
    const plugin = url.searchParams.get('plugin');
    if (plugin) throw new Error('plugin URI requires YAML import');
  } else if (scheme === 'vless') {
    if (!username) throw new Error('missing UUID');
    proxy.uuid = username;
    if (url.searchParams.get('flow')) proxy.flow = url.searchParams.get('flow');
    tls(proxy, url);
  } else if (scheme === 'trojan' || scheme === 'anytls') {
    if (!username && !password) throw new Error('missing password');
    proxy.password = password ? `${username}:${password}` : username;
    tls(proxy, url, true);
  } else if (['hysteria2', 'hy2', 'hysteria'].includes(scheme)) {
    if (scheme === 'hysteria') throw new Error('Hysteria v1 URI requires YAML import');
    proxy.type = 'hysteria2';
    proxy.password = password ? `${username}:${password}` : username;
    if (!proxy.password) throw new Error('missing password');
    const ports = hop?.[2] || url.searchParams.get('mport');
    if (ports) proxy.ports = ports;
    const interval = url.searchParams.get('hop-interval');
    if (interval) proxy['hop-interval'] = interval.replace(/^(\d+)s$/, '$1');
    const pin = url.searchParams.get('pinSHA256');
    if (pin) proxy.fingerprint = pin;
    const obfs = url.searchParams.get('obfs');
    if (obfs) {proxy.obfs = obfs; proxy['obfs-password'] = url.searchParams.get('obfs-password') || '';}
    tls(proxy, url, true);
  } else if (scheme === 'tuic') {
    if (!username || !password) throw new Error('missing TUIC credentials');
    proxy.uuid = username; proxy.password = password;
    proxy['congestion-controller'] = url.searchParams.get('congestion_control') || 'cubic';
    tls(proxy, url, true);
  } else {
    proxy.type = scheme === 'socks' || scheme === 'socks5' ? 'socks5' : 'http';
    if (username) proxy.username = username;
    if (password) proxy.password = password;
    if (scheme === 'https') proxy.tls = true;
    if (proxy.type === 'http') {
      const servername = url.searchParams.get('sni') || url.searchParams.get('servername') || url.searchParams.get('peer');
      if (servername) proxy.sni = servername;
    }
  }
  return proxy;
}

/** 保护本地控制面与文件边界；平台具体端口、权限和 TUN 参数由原生再次覆盖。 */
function safeConfig(value: unknown): Record<string, unknown> {
  const config = record(value);
  if (!Object.keys(config).length) throw new ClientError('订阅不是有效的 YAML 配置', 'INVALID_SUBSCRIPTION');
  let visited = 0;
  const ancestors = new Set<object>();
  function inspect(node: unknown, depth: number) {
    if (++visited > 200_000 || depth > 40) throw new ClientError('订阅结构过于复杂', 'INVALID_SUBSCRIPTION');
    if (!node || typeof node !== 'object') return;
    if (ancestors.has(node)) throw new ClientError('订阅不能包含循环引用', 'INVALID_SUBSCRIPTION');
    ancestors.add(node);
    for (const [key, child] of Object.entries(node)) {
      if (['__proto__', 'prototype', 'constructor', 'script'].includes(key)) throw new ClientError('订阅包含不允许的脚本或对象字段', 'UNSAFE_SUBSCRIPTION');
      inspect(child, depth + 1);
    }
    ancestors.delete(node);
  }
  inspect(config, 0);
  normalizeTLSAliases(config);
  if (!Array.isArray(config.proxies) && !Object.keys(record(config['proxy-providers'])).length) throw new ClientError('订阅没有可用节点或节点提供者', 'EMPTY_SUBSCRIPTION');
  if (Array.isArray(config.proxies) && !config.proxies.length && !Object.keys(record(config['proxy-providers'])).length) throw new ClientError('订阅没有可用节点', 'EMPTY_SUBSCRIPTION');
  for (const key of ['external-controller', 'external-controller-tls', 'external-controller-unix', 'external-controller-pipe', 'external-ui', 'external-ui-url', 'external-ui-name', 'secret', 'listeners', 'tunnels', 'interface-name', 'routing-mark', 'authentication', 'port', 'socks-port', 'redir-port', 'tproxy-port']) delete config[key];
  config['mixed-port'] = DEFAULT_PROXY_PORTS.mixed;
  config['allow-lan'] = false;
  config['bind-address'] = '127.0.0.1';
  config.tun = {enable: false};
  if (!ROUTE_MODES.some(mode => mode === String(config.mode))) config.mode = DEFAULT_ROUTE_MODE;
  for (const category of ['proxy-providers', 'rule-providers']) {
    let index = 0;
    for (const provider of Object.values(record(config[category]))) {
      const item = record(provider);
      if (item.type === 'file') throw new ClientError('文件型 provider 不能引用应用外部文件，请使用内联或 HTTPS provider', 'UNSAFE_SUBSCRIPTION');
      if (item.url) item.url = safeWebUrl(item.url);
      if (item.type === 'http' && !item.url) throw new ClientError('HTTP provider 缺少下载地址', 'INVALID_SUBSCRIPTION');
      if (item.path || item.type === 'http') item.path = `./providers/nodex-${category}-${index++}.yaml`;
    }
  }
  const geodata = record(config['geox-url']);
  for (const key of Object.keys(geodata)) geodata[key] = safeWebUrl(geodata[key]);
  return config;
}

export function parseSubscription(content: string): ParsedSubscription {
  if (!content.trim()) throw new ClientError('订阅内容为空，继续保留当前配置', 'EMPTY_SUBSCRIPTION');
  if (content.length > MAX_CHARS) throw new ClientError(`订阅超过 ${MAX_CHARS / (1024 * 1024)}MiB 限制`, 'CONTENT_TOO_LARGE');
  const source = decodeSubscriptionSource(content).trim();
  const warnings: string[] = [];
  let config: Record<string, unknown>;
  if (isLinkList(source)) {
    const nodes: Proxy[] = [];
    const used = new Set<string>();
    const rejected: string[] = [];
    for (const [index, line] of source.split(/\r\n?|\n/).entries()) {
      if (!line.trim() || line.trim().startsWith('#')) continue;
      try {
        const node = uriProxy(line.trim(), index + 1);
        let name = String(node.name), suffix = 2;
        while (used.has(name)) name = `${node.name} (${suffix++})`;
        node.name = name; used.add(name); nodes.push(node);
      } catch {rejected.push(String(index + 1));}
    }
    if (!nodes.length) throw new ClientError('没有可导入的节点；协议、插件或链接字段不受支持', 'EMPTY_SUBSCRIPTION');
    if (rejected.length) warnings.push(`已导入 ${nodes.length} 个节点。第 ${rejected.slice(0, 12).join('、')}${rejected.length > 12 ? ' 等' : ''} 行链接格式或协议不受支持。`);
    config = {proxies: nodes, 'proxy-groups': [{name: 'PROXY', type: 'select', proxies: nodes.map(node => node.name)}], rules: ['MATCH,PROXY'], mode: DEFAULT_ROUTE_MODE};
  } else {
    try {
      const doc = parseDocument(source, {uniqueKeys: true});
      if (doc.errors.length) throw new Error('invalid yaml');
      config = record(doc.toJS({maxAliasCount: 40}));
    } catch {throw new ClientError('YAML 解析失败，请检查内容；当前配置未被替换', 'INVALID_SUBSCRIPTION');}
  }
  const normalized = stringify(safeConfig(config), {lineWidth: 0});
  // revision 是本地并发标识，不承担密码学校验或发布签名作用。
  return {config: normalized, revision: uniqueId('revision'), warnings};
}

/** 标题只用于展示，不把服务器返回的路径、控制字符当作本地文件名。 */
function metadataName(value: string, filename = false): string | undefined {
  const source = filename ? value.split(/[\\/]/).pop() || '' : value;
  const name = source.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, CLIENT_LIMITS.profileNameLength);
  return name && name !== '.' && name !== '..' ? name : undefined;
}

/** 只把明确的代理分享地址导入本地配置，普通 HTTPS 订阅仍按原地址下载。 */
export function proxyShareProfileInput(value: unknown): {content: string; name: string} | undefined {
  if (typeof value !== 'string') return;
  const content = value.trim();
  const socks = /^socks5?:\/\//i.test(content);
  const authenticatedWeb = /^https?:\/\/[^/?#]*@/i.test(content);
  if (!socks && !authenticatedWeb) return;
  try {
    if (content.length > 16384 || /[\u0000-\u001f\u007f]/.test(content)) throw new Error('invalid proxy share');
    const node = uriProxy(content, 1);
    if (authenticatedWeb && (new URL(content).pathname !== '/' || !node.username || !node.password)) {
      throw new Error('invalid authenticated HTTP proxy endpoint');
    }
    return {content, name: metadataName(String(node.name)) || '代理节点'};
  } catch {
    throw new ClientError('代理链接无效，请检查格式、地址和端口', 'INVALID_PROXY_LINK');
  }
}

function dispositionName(header: string): string | undefined {
  // filename*=UTF-8''... 比 filename 优先；无效编码不影响已验证的配置。
  const utf8 = /(?:^|;)\s*filename\*\s*=\s*(?:"([^"\r\n]*)"|([^;\r\n]*))/i.exec(header);
  if (utf8) {
    const value = (utf8[1] ?? utf8[2]).trim(), match = /^UTF-8'[^']*'(.*)$/i.exec(value);
    if (match) {try {const name = metadataName(decodeURIComponent(match[1]), true); if (name) return name;} catch {/* 回退到普通名称。 */}}
  }
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\r\n]*))/i.exec(header);
  return plain ? metadataName((plain[1] ?? plain[2]).replace(/\\(["\\])/g, '$1'), true) : undefined;
}

export function subscriptionMetadata(headers: Headers): SubscriptionMetadata {
  const result: SubscriptionMetadata = {};
  const userinfo = headers.get('subscription-userinfo') || '';
  for (const fragment of userinfo.split(';')) {
    const [rawKey, rawValue] = fragment.split('=');
    const key = rawKey.trim();
    const value = Number(rawValue);
    if (['upload', 'download', 'total', 'expire'].includes(key) && Number.isFinite(value) && value >= 0 && rawValue?.trim()) (result as Record<string, unknown>)[key] = value;
  }
  result.name = dispositionName(headers.get('content-disposition') || '');
  const title = headers.get('profile-title');
  if (!result.name && title) {
    try {result.name = metadataName(title.startsWith('base64:') ? decode64(title.slice(7)) : title);} catch {/* 名称损坏不影响已验证的节点配置。 */}
  }
  if (!result.name) delete result.name;
  const interval = headers.get('profile-update-interval')?.trim();
  if (interval && /^\d+$/.test(interval) && Number(interval) > 0 && Number(interval) <= CLIENT_LIMITS.profileUpdateHours) result.autoUpdateHours = Number(interval);
  const homepage = headers.get('profile-web-page-url');
  if (homepage) {try {result.homepage = safeWebUrl(homepage, true);} catch {/* 无效首页不能变成任意外部指令。 */}}
  if (headers.get('api-type')?.trim().toLowerCase() === 'fboard') {
    result.apiType = 'fboard';
    try {result.apiUrl = normalizeClientApiUrl(headers.get('api-url'));} catch {/* 保留能力声明以显示可操作的地址错误；不推测或退回订阅域名。 */}
  }
  return result;
}
