import {parseDocument, stringify} from 'yaml';

export {GEO_RESOURCE_DEFAULTS, NTP_DEFAULTS} from '@nodex/contracts';

/** 可视编辑按完整映射保存，单项修改不会覆盖未编辑的同级字段。 */
export function readOverrideMap(text: string, title = '覆写'): Record<string, unknown> {
  if (!text.trim()) return {};
  const document = parseDocument(text, {schema: 'core', uniqueKeys: true});
  if (document.errors.length) throw new Error(`${title}格式无效：${document.errors[0].message}`);
  const value = document.toJS({maxAliasCount: 50});
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${title}必须为映射。`);
  return value;
}
export function writeOverrideMap(value: Record<string, unknown>): string {return Object.keys(value).length ? stringify(value).trimEnd() : '';}
export function setOverrideItem(value: Record<string, unknown>, key: string, next: unknown): Record<string, unknown> {
  const result = {...value};
  if (next === undefined || next === '') delete result[key]; else result[key] = next;
  return result;
}

const isMap = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function checkKeys(value: Record<string, unknown>, allowed: readonly string[], title: string) {
  const invalid = Object.keys(value).find(key => !allowed.includes(key));
  if (invalid) throw new Error(`${title}不支持字段 ${invalid}，原内容已保留。`);
}
function boolean(value: unknown, title: string) {if (value != null && typeof value !== 'boolean') throw new Error(`${title}请选择开启、关闭或不覆写。`);}
function string(value: unknown, title: string) {if (value != null && typeof value !== 'string') throw new Error(`${title}必须为文本。`);}
function strings(value: unknown, title: string) {
  if (value != null && (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim()))) throw new Error(`${title}请填写完整的列表项。`);
}
function integer(value: unknown, min: number, max: number, title: string) {
  if (value != null && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)) throw new Error(`${title}请输入 ${min}～${max} 之间的整数。`);
}
function ports(value: unknown, title: string) {
  strings(value, title);
  if (Array.isArray(value) && value.some(item => {
    const match = /^\[?\s*(\d+)(?:\s*-\s*(\d+))?\s*\]?$/.exec(item);
    return !match || Number(match[1]) < 1 || Number(match[1]) > 65535 || !!match[2] && (Number(match[2]) < Number(match[1]) || Number(match[2]) > 65535);
  })) throw new Error(`${title}请填写 1～65535 的端口或升序范围。`);
}

/** 保存前检查字段完整性和类型，域名、CIDR 及平台能力由内核校验。 */
export function validateStructuredOverride(key: string, value: Record<string, unknown>): void {
  if (key === 'geox-url') {
    checkKeys(value, ['geoip', 'mmdb', 'asn', 'geosite'], '地理资源地址');
    for (const [name, address] of Object.entries(value)) {
      if (address == null || address === '') continue;
      try {if (typeof address !== 'string' || !['http:', 'https:'].includes(new URL(address).protocol)) throw new Error();}
      catch {throw new Error(`${name} 请输入完整的 HTTP/HTTPS 地址。`);}
    }
  } else if (key === 'hosts') {
    for (const [domain, addresses] of Object.entries(value)) {
      if (!domain.trim()) throw new Error('Hosts 请输入域名。');
      if (typeof addresses === 'string') {if (!addresses.trim()) throw new Error(`Hosts“${domain}”请输入地址或域名。`);}
      else {strings(addresses, `Hosts“${domain}”`); if (!Array.isArray(addresses) || !addresses.length) throw new Error(`Hosts“${domain}”请输入地址或域名。`);}
    }
  } else if (key === 'experimental') {
    checkKeys(value, ['fingerprints', 'quic-go-disable-gso', 'quic-go-disable-ecn', 'dialer-ip4p-convert'], '实验网络选项');
    strings(value.fingerprints, '实验指纹');
    for (const name of ['quic-go-disable-gso', 'quic-go-disable-ecn', 'dialer-ip4p-convert']) boolean(value[name], name);
  } else if (key === 'sniffer') {
    checkKeys(value, ['enable', 'override-destination', 'force-dns-mapping', 'parse-pure-ip', 'sniffing', 'force-domain', 'skip-domain', 'skip-src-address', 'skip-dst-address', 'port-whitelist', 'sniff'], '域名嗅探');
    for (const name of ['enable', 'override-destination', 'force-dns-mapping', 'parse-pure-ip']) boolean(value[name], name);
    for (const name of ['sniffing', 'force-domain', 'skip-domain', 'skip-src-address', 'skip-dst-address']) strings(value[name], name);
    if (Array.isArray(value.sniffing) && value.sniffing.some(name => !['http', 'tls', 'quic'].includes(name))) throw new Error('嗅探协议仅支持 http、tls、quic。');
    ports(value['port-whitelist'], '嗅探端口');
    if (value.sniff != null) {
      if (!isMap(value.sniff)) throw new Error('分协议嗅探设置必须为映射。');
      checkKeys(value.sniff, ['HTTP', 'TLS', 'QUIC'], '分协议嗅探');
      for (const [protocol, options] of Object.entries(value.sniff)) {
        if (options == null) continue;
        if (!isMap(options)) throw new Error(`${protocol} 嗅探设置必须为映射。`);
        checkKeys(options, ['ports', 'override-destination'], `${protocol} 嗅探`);
        ports(options.ports, `${protocol} 嗅探端口`); boolean(options['override-destination'], `${protocol} 覆盖目标地址`);
      }
    }
  } else if (key === 'ntp') {
    checkKeys(value, ['enable', 'server', 'port', 'interval', 'dialer-proxy', 'write-to-system'], 'NTP');
    boolean(value.enable, 'NTP'); string(value.server, 'NTP 服务器'); string(value['dialer-proxy'], 'NTP 出口');
    integer(value.port, 0, 65535, 'NTP 端口'); integer(value.interval, 0, 10080, 'NTP 同步间隔');
    if (value['write-to-system'] != null && value['write-to-system'] !== false) throw new Error('Nodex 不允许 NTP 修改系统时间。');
    if (value.enable === true && (typeof value.server !== 'string' || !value.server.trim() || typeof value.port !== 'number' || value.port < 1 || typeof value.interval !== 'number' || value.interval < 1)) throw new Error('开启 NTP 时请完整填写服务器、端口和同步间隔。');
  }
}
