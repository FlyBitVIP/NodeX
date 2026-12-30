import {parseDocument, stringify} from 'yaml';
import {
  APPLICATION_OVERRIDE_DEFAULTS, SHARED_LIMITS, TUN_BOOLEAN_FIELDS, TUN_FIELDS, TUN_STACKS, type TunPreferences,
} from '@nodex/contracts';
import {NTP_DEFAULTS, validateStructuredOverride} from './structured-overrides';
export interface OverrideField {key: string; title: string; description: string; kind: 'text' | 'number' | 'boolean' | 'list' | 'map' | 'choice'; tab: 'basic' | 'network' | 'lan'; options?: string[]; coreDefault?: string}
/** 仅展示内核支持的覆写项，代理节点、策略组、规则和 providers 由各自的配置入口管理。 */
export const OVERRIDE_FIELDS: OverrideField[] = [
  {key: 'etag-support', title: 'HTTP ETag', description: `应用默认${APPLICATION_OVERRIDE_DEFAULTS['etag-support'] ? '开启' : '关闭'}。开启允许资源下载使用 ETag 条件请求，资源未变化时可减少重复下载。服务器也必须支持 ETag。`, kind: 'boolean', tab: 'basic'},
  {key: 'geodata-mode', title: 'GeoData 模式', description: '开启时使用 GeoIP 数据格式；关闭时使用 MMDB 格式。请同时准备对应资源，切换模式不会自动补齐缺失文件。', kind: 'boolean', tab: 'basic'},
  {key: 'geodata-loader', title: 'GeoData 加载器', description: `应用默认 ${APPLICATION_OVERRIDE_DEFAULTS['geodata-loader']}。standard 使用标准加载器；memconservative 优先减少内存使用。影响 GeoData 的加载方式，不改变规则顺序。`, kind: 'choice', tab: 'basic', options: ['standard', 'memconservative']},
  {key: 'geosite-matcher', title: 'GeoSite 匹配器', description: '选择 GeoSite 域名匹配实现：succinct 或 mph。两者用于执行 GeoSite 规则，资源格式仍需与内核兼容。', kind: 'choice', tab: 'basic', options: ['succinct', 'mph']},
  {key: 'geox-url', title: '地理资源地址', description: '分别设置 GeoIP、MMDB、ASN、GeoSite 的 HTTP/HTTPS 下载地址。留空使用订阅或内核默认地址；仅填写需要覆写的项目。', kind: 'map', tab: 'basic'},
  {key: 'geo-auto-update', title: '自动更新地理资源', description: `应用默认${APPLICATION_OVERRIDE_DEFAULTS['geo-auto-update'] ? '开启' : '关闭'}，每 ${APPLICATION_OVERRIDE_DEFAULTS['geo-update-interval']} 小时检查地理资源。更新后的文件可能需要完全退出并重新打开程序才能使用，不主动中断当前连接。`, kind: 'boolean', tab: 'basic'},
  {key: 'geo-update-interval', title: '地理资源更新间隔（小时）', description: `应用默认 ${APPLICATION_OVERRIDE_DEFAULTS['geo-update-interval']} 小时，可取 1～8760 小时。仅在自动更新已启用时执行。`, kind: 'number', tab: 'basic'},
  {key: 'keep-alive-idle', title: 'Keep Alive 空闲时间（秒）', description: 'TCP 连接空闲多久后开始保活探测，范围 0～86400 秒。0 采用平台的缺省时间。', kind: 'number', tab: 'network', coreDefault: '0'},
  {key: 'keep-alive-interval', title: 'Keep Alive 间隔（秒）', description: 'TCP 保活探测间隔，范围 0～86400 秒。0 采用平台的缺省间隔。', kind: 'number', tab: 'network', coreDefault: '0'},
  {key: 'disable-keep-alive', title: '禁用 Keep Alive', description: '开启此项表示禁用 TCP 保活。通常应保留默认；禁用后空闲连接可能更容易被中间网络设备回收。', kind: 'boolean', tab: 'network'},
  {key: 'inbound-tfo', title: '入站 TCP Fast Open', description: '为支持的平台启用入站 TCP Fast Open。客户端和操作系统也需支持；开启不保证所有连接都使用 TFO。', kind: 'boolean', tab: 'network'},
  {key: 'inbound-mptcp', title: '入站多路径 TCP', description: '允许支持的平台使用入站 MPTCP。依赖操作系统和对端支持，不会自动合并所有网卡或提高带宽。', kind: 'boolean', tab: 'network'},
  {key: 'hosts', title: 'Hosts', description: '逐项设置域名对应的 IP、其他域名或地址数组。用于内核域名解析；是否使用此映射还受 DNS 的使用 Hosts 选项影响。', kind: 'map', tab: 'network'},
  {key: 'experimental', title: '实验网络选项', description: '仅支持 fingerprints、quic-go-disable-gso、quic-go-disable-ecn、dialer-ip4p-convert。除 fingerprints 为字符串数组外，其余为布尔值；不确定时保持空白。', kind: 'map', tab: 'network'},
  {key: 'sniffer', title: '域名嗅探', description: '设置域名识别、目标覆盖、分协议端口与域名/网段筛选。只对内核支持的 HTTP/TLS/QUIC 嗅探生效；不能解密 HTTPS 正文。留空保持应用默认。', kind: 'map', tab: 'network'},
  {key: 'ntp', title: 'NTP', description: '设置 NTP 服务器、端口、同步间隔和出口。启用后可留空使用内核默认值；不允许修改系统时间。', kind: 'map', tab: 'network'},
  {key: 'authentication', title: '代理认证（每行 用户名:密码）', description: '为 HTTP/SOCKS 入站设置用户名和密码，每行一组 username:password。只影响代理入站认证；留空保持应用默认。向局域网开放代理前请同时检查认证与允许网段。', kind: 'list', tab: 'lan'},
  {key: 'skip-auth-prefixes', title: '免认证网段', description: '每行一个 IPv4/IPv6 CIDR，匹配来源可跳过代理认证。仅应添加可信网络，避免将公共网络设置为免认证。', kind: 'list', tab: 'lan'},
  {key: 'lan-allowed-ips', title: '允许访问的网段', description: '每行一个允许访问代理入站的 IPv4/IPv6 CIDR。只有启用局域网代理并具备对应监听时才可访问。', kind: 'list', tab: 'lan'},
  {key: 'lan-disallowed-ips', title: '拒绝访问的网段', description: '每行一个拒绝访问代理入站的 IPv4/IPv6 CIDR。用于进一步限制来源；不替代系统防火墙。', kind: 'list', tab: 'lan'},
];
export function overrideForm(value: Record<string, unknown> | null): Record<string, string> {
  return Object.fromEntries(OVERRIDE_FIELDS.map(field => {
    let raw = value?.[field.key];
    if (field.key === 'ntp' && raw && typeof raw === 'object' && (raw as Record<string, unknown>).enable === true) {
      const ntp = {...raw} as Record<string, unknown>;
      for (const [key, fallback] of Object.entries(NTP_DEFAULTS)) {
        if (ntp[key] === fallback) delete ntp[key];
      }
      raw = ntp;
    }
    return [field.key, raw == null ? '' : field.kind === 'map' ? stringify(raw).trimEnd() : field.kind === 'list' ? Array.isArray(raw) ? raw.join('\n') : '' : String(raw)];
  }));
}

/** Windows 和 Linux 支持覆写 TUN 参数，留空时采用平台默认值。 */
export function tunForm(value: TunPreferences | null): Record<string, string> {
  return Object.fromEntries(TUN_FIELDS.map(key => {
    const raw = value?.[key];
    return [key, raw == null ? '' : Array.isArray(raw) ? raw.join('\n') : String(raw)];
  }));
}
export function parseTunForm(form: Record<string, string>): TunPreferences | null {
  const result: TunPreferences = {};
  const stack = (form.stack ?? '').trim();
  if (stack) {
    if (!TUN_STACKS.some(item => item === stack)) throw new Error('TUN 协议栈选项无效。');
    result.stack = stack as TunPreferences['stack'];
  }
  const mtu = (form.mtu ?? '').trim();
  if (mtu) {
    if (!/^\d+$/.test(mtu) || Number(mtu) < SHARED_LIMITS.minTunMtu || Number(mtu) > SHARED_LIMITS.maxTunMtu) {
      throw new Error(`TUN MTU 请输入 ${SHARED_LIMITS.minTunMtu}～${SHARED_LIMITS.maxTunMtu} 之间的整数。`);
    }
    result.mtu = Number(mtu);
  }
  for (const key of TUN_BOOLEAN_FIELDS) {
    const value = (form[key] ?? '').trim();
    if (value && value !== 'true' && value !== 'false') throw new Error('TUN 开关选项无效。');
    if (value) result[key] = value === 'true';
  }
  const addresses = (form.dnsHijack ?? '').split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  if (addresses.length > SHARED_LIMITS.maxDnsHijackEntries) throw new Error(`TUN DNS 劫持地址最多填写 ${SHARED_LIMITS.maxDnsHijackEntries} 项。`);
  if (addresses.length) result.dnsHijack = addresses;
  return Object.keys(result).length ? result : null;
}
export function parseOverrideForm(form: Record<string, string>): Record<string, unknown> | null {
  const result: Record<string, unknown> = {};
  for (const field of OVERRIDE_FIELDS) {
    const value = (form[field.key] ?? '').trim();
    if (!value) continue;
    if (field.kind === 'boolean') {
      if (!['true', 'false'].includes(value)) throw new Error(`${field.title}选项无效。`);
      result[field.key] = value === 'true';
    } else if (field.kind === 'number') {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`${field.title}请输入非负整数。`);
      result[field.key] = Number(value);
    } else if (field.kind === 'list') result[field.key] = value.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
    else if (field.kind === 'map') {
      const document = parseDocument(value, {schema: 'core', uniqueKeys: true});
      if (document.errors.length) throw new Error(`${field.title} YAML 格式不正确。`);
      const map = document.toJS({maxAliasCount: 50});
      if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error(`${field.title}必须是 YAML 映射。`);
      if (field.key === 'ntp' && map.enable === true) {
        // 本地核心校验需要具体参数。只补缺失值，保留显式填写的值和校验结果。
        for (const [key, fallback] of Object.entries(NTP_DEFAULTS)) {
          if (map[key] === undefined) map[key] = fallback;
        }
      }
      validateStructuredOverride(field.key, map);
      if (Object.keys(map).length) result[field.key] = map;
    } else {
      if (field.options && !field.options.includes(value)) throw new Error(`${field.title}选项无效。`);
      result[field.key] = value;
    }
  }
  return Object.keys(result).length ? result : null;
}
