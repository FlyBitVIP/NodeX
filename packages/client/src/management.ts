import type {DnsCategory, DnsRecord, EgressResult, IPQuality, NodeDiagnosis, PortSettings, Resource, StartupSettings, TunPreferences} from '@nodex/contracts';
import {
  CLIENT_LIMITS, DEFAULT_DNS_QUERY_TYPE, defaultDelayConcurrency, DEFAULT_SUBSCRIPTION_TIMEOUT, DEFAULT_TEST_TIMEOUT,
  DEFAULT_TEST_URL, DNS_QUERY_TYPES, LOG_LEVELS, MAX_SUBSCRIPTION_TIMEOUT, MOBILE_STARTUP_PAGES, PROCESS_MODES,
  PROXY_PORT_KEYS, ROUTE_MODES, sanitizeSubscriptionUserAgent, SETTINGS_KEYS, SHARED_LIMITS, TUN_BOOLEAN_FIELDS, TUN_FIELDS, TUN_STACKS,
} from '@nodex/contracts';
import {ClientError, record, requiredText, safeWebUrl} from './native';

const OVERRIDE_KEYS = new Set(['etag-support', 'keep-alive-idle', 'keep-alive-interval', 'disable-keep-alive', 'inbound-tfo', 'inbound-mptcp', 'authentication', 'skip-auth-prefixes', 'lan-allowed-ips', 'lan-disallowed-ips', 'hosts', 'geodata-mode', 'geodata-loader', 'geosite-matcher', 'geox-url', 'geo-auto-update', 'geo-update-interval', 'experimental', 'sniffer', 'ntp']);

export function portSettings(value: unknown): PortSettings {
  const ports = record(value), keys: readonly string[] = PROXY_PORT_KEYS;
  if (Object.keys(ports).some(key => !keys.includes(key)) || !keys.every(key => Number.isInteger(ports[key]) && Number(ports[key]) >= 0 && Number(ports[key]) <= 65535)) throw new ClientError('端口需为 0～65535 的整数，0 表示禁用', 'INVALID_INPUT');
  const enabled = Object.values(ports).filter(port => Number(port) !== 0);
  if (new Set(enabled).size !== enabled.length) throw new ClientError('非零监听端口不能重复', 'INVALID_INPUT');
  return ports as unknown as PortSettings;
}

export function subscriptionUserAgent(value: unknown): string {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value) || value.trim().length > SHARED_LIMITS.maxUserAgentLength) throw new ClientError(`订阅 User-Agent 最多 ${SHARED_LIMITS.maxUserAgentLength} 字符，不能包含换行或控制字符`, 'INVALID_INPUT');
  // 将默认 User-Agent 中 clash.meta 两侧的全角括号转为半角，再过滤非 ASCII 字符。
  const agent = value.trim().replace(/^(mihomo\.nodex\/[!-~]+) （clash\.meta）$/, '$1 (clash.meta)');
  return sanitizeSubscriptionUserAgent(agent).trim();
}

export function startupSettings(value: unknown): StartupSettings {
  const item = record(value);
  if (typeof item.enabled !== 'boolean' || typeof item.supported !== 'boolean' ||
      (item.requiresApproval !== undefined && typeof item.requiresApproval !== 'boolean') ||
      (!item.supported && item.enabled)) throw new ClientError('系统未返回有效的自启动状态', 'STARTUP_RESPONSE');
  return item as unknown as StartupSettings;
}

export function tunPreferences(value: unknown): TunPreferences | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ClientError('TUN 参数需为对象或使用默认值', 'INVALID_INPUT');
  const keys: readonly string[] = TUN_FIELDS;
  const input = record(value), result: Record<string, unknown> = {};
  if (Object.keys(input).some(key => !keys.includes(key))) throw new ClientError('TUN 参数包含宿主保留或不支持的字段', 'INVALID_INPUT');
  for (const [key, item] of Object.entries(input)) {
    if (item === null || item === '') continue;
    if (key === 'stack' && !TUN_STACKS.some(stack => stack === String(item))) throw new ClientError('TUN 协议栈无效', 'INVALID_INPUT');
    if (key === 'mtu' && (!Number.isInteger(item) || Number(item) < SHARED_LIMITS.minTunMtu || Number(item) > SHARED_LIMITS.maxTunMtu)) throw new ClientError(`TUN MTU 需为 ${SHARED_LIMITS.minTunMtu}～${SHARED_LIMITS.maxTunMtu} 的整数`, 'INVALID_INPUT');
    if (TUN_BOOLEAN_FIELDS.some(field => field === key) && typeof item !== 'boolean') throw new ClientError('TUN 开关参数无效', 'INVALID_INPUT');
    if (key === 'dnsHijack') {
      if (!Array.isArray(item) || item.length > SHARED_LIMITS.maxDnsHijackEntries || item.some(entry => typeof entry !== 'string')) throw new ClientError(`DNS 劫持需为最多 ${SHARED_LIMITS.maxDnsHijackEntries} 个 IP:端口或 any:端口`, 'INVALID_INPUT');
      if (!item.length) continue;
      for (const entry of item) {
        const address = entry.replace(/^(?:tcp|udp):\/\//, '');
        const match = /^(any|(?:\d{1,3}\.){3}\d{1,3}|\[[a-fA-F0-9:.]+\]):(\d+)$/.exec(address);
        if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) throw new ClientError('DNS 劫持仅支持 IP:端口或 any:端口', 'INVALID_INPUT');
        if (match[1] !== 'any') {
          try {new URL(`tcp://${address}`);} catch {throw new ClientError('DNS 劫持 IP 地址无效', 'INVALID_INPUT');}
          if (!match[1].startsWith('[') && match[1].split('.').some(part => Number(part) > 255 || part.length > 1 && part.startsWith('0'))) throw new ClientError('DNS 劫持 IP 地址无效', 'INVALID_INPUT');
        }
      }
    }
    result[key] = item;
  }
  return Object.keys(result).length ? result as TunPreferences : null;
}

/** 只允许公开字段进入原生，禁止写只读状态或透传控制端口等任意配置。 */
export function settingsPatch(value: unknown, platform?: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new ClientError('设置内容无效', 'INVALID_INPUT');
  const patch = {...record(value)};
  if (!Object.keys(patch).length || Object.keys(patch).some(key => !SETTINGS_KEYS.some(field => field === key))) throw new ClientError('设置包含不支持或只读的字段', 'INVALID_INPUT');
  for (const [key, item] of Object.entries(patch)) {
    if (key === 'testUrl') {
      const url = typeof item === 'string' && !item.trim() ? '' : safeWebUrl(item, true);
      patch[key] = url === DEFAULT_TEST_URL ? '' : url;
    } else if (key === 'tun') patch[key] = tunPreferences(item);
    else if (key === 'subscriptionUserAgent') patch[key] = subscriptionUserAgent(item);
    else if (key === 'updateSubscriptionsOnStartup' || key === 'autoUpdateApp') {
      if (typeof item !== 'boolean') throw new ClientError('设置开关值无效', 'INVALID_INPUT');
    } else if (key === 'startupPage') {
      if (!MOBILE_STARTUP_PAGES.some(page => page === item)) throw new ClientError('启动页设置无效', 'INVALID_INPUT');
    } else if (key === 'subscriptionTimeout') {
      const timeout = item === '' || item === null ? DEFAULT_SUBSCRIPTION_TIMEOUT : item;
      if (!Number.isInteger(timeout) || Number(timeout) < 1 || Number(timeout) > MAX_SUBSCRIPTION_TIMEOUT) throw new ClientError(`订阅超时时间需为 1～${MAX_SUBSCRIPTION_TIMEOUT} 毫秒的整数`, 'INVALID_INPUT');
      patch[key] = timeout;
    } else if (key === 'ports') patch[key] = portSettings(item);
    else if (key === 'testTimeout') {
      const timeout = item === '' || item === null ? DEFAULT_TEST_TIMEOUT : item;
      if (!Number.isInteger(timeout) || Number(timeout) < SHARED_LIMITS.minTestTimeoutMs || Number(timeout) > SHARED_LIMITS.maxTestTimeoutMs) throw new ClientError(`测速超时需为 ${SHARED_LIMITS.minTestTimeoutMs}～${SHARED_LIMITS.maxTestTimeoutMs} 毫秒的整数`, 'INVALID_INPUT');
      patch[key] = timeout;
    } else if (key === 'testConcurrency') {
      const concurrency = item === '' || item === null ? defaultDelayConcurrency(platform) : item;
      if (!Number.isSafeInteger(concurrency) || Number(concurrency) < 1) throw new ClientError('测速线程数需为正整数', 'INVALID_INPUT');
      patch[key] = concurrency;
    } else if (key === 'logLevel' && !LOG_LEVELS.some(level => level === String(item))) throw new ClientError('日志级别无效', 'INVALID_INPUT');
    else if (['ipv6', 'tcpConcurrent', 'unifiedDelay'].includes(key) && !(item === null || typeof item === 'boolean')) throw new ClientError('设置开关值无效', 'INVALID_INPUT');
    else if (key === 'findProcessMode' && !(item === null || PROCESS_MODES.some(mode => mode === String(item)))) throw new ClientError('进程查找方式无效', 'INVALID_INPUT');
    else if (key === 'dns' && !(item === null || (typeof item === 'object' && !Array.isArray(item)))) throw new ClientError('DNS 设置需为对象或沿用订阅', 'INVALID_INPUT');
    else if (key === 'overrides') {
      if (!(item === null || (typeof item === 'object' && !Array.isArray(item)))) throw new ClientError('附加设置需为对象或沿用订阅', 'INVALID_INPUT');
      if (Object.keys(record(item)).some(field => !OVERRIDE_KEYS.has(field))) throw new ClientError('附加设置包含平台保留或不支持的字段', 'INVALID_INPUT');
      if (record(record(item).ntp)['write-to-system'] === true) throw new ClientError('不能通过订阅设置修改系统时间', 'INVALID_INPUT');
    }
  }
  if (typeof patch.testUrl === 'string' && patch.testUrl.length > SHARED_LIMITS.maxTestUrlLength) throw new ClientError('测速网址超过长度限制', 'INVALID_INPUT');
  if (patch.dns && JSON.stringify(patch.dns).length > CLIENT_LIMITS.settingsSectionUnits) throw new ClientError(`DNS 设置超过 ${CLIENT_LIMITS.settingsSectionUnits / 1024}KiB 限制`, 'INVALID_INPUT');
  if (patch.overrides && JSON.stringify(patch.overrides).length > CLIENT_LIMITS.settingsSectionUnits) throw new ClientError(`附加设置超过 ${CLIENT_LIMITS.settingsSectionUnits / 1024}KiB 限制`, 'INVALID_INPUT');
  if (JSON.stringify(patch).length > CLIENT_LIMITS.settingsPatchUnits) throw new ClientError('设置内容过大', 'INVALID_INPUT');
  return patch;
}

export function resourceList(value: unknown): Resource[] {
  if (!Array.isArray(value)) throw new ClientError('原生资源列表响应无效', 'RESOURCE_RESPONSE');
  return value.map(resource);
}

export function resource(value: unknown): Resource {
  const item = record(value);
  if (typeof item.id !== 'string' || !item.id || typeof item.name !== 'string' ||
      !['proxy', 'rule', 'geo'].includes(String(item.kind)) || typeof item.vehicleType !== 'string' ||
      !Number.isFinite(item.count) || Number(item.count) < 0 || !Number.isFinite(item.size) || Number(item.size) < 0 ||
      typeof item.updating !== 'boolean' || typeof item.canUpdate !== 'boolean' ||
      (item.reloadedGeneration !== undefined && (!Number.isSafeInteger(item.reloadedGeneration) || Number(item.reloadedGeneration) <= 0))) {
    throw new ClientError('原生资源响应无效，保留已有列表', 'RESOURCE_RESPONSE');
  }
  return item as unknown as Resource;
}

function validEntryReference(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object') return false;
  const {addresses, checkedAt, upstreams} = record(value);
  if (!Array.isArray(addresses) || !addresses.length || !addresses.every(ip => typeof ip === 'string' && ip.length > 0) ||
      typeof checkedAt !== 'string' || !Number.isFinite(Date.parse(checkedAt))) return false;
  // 核对记录的上游信息可缺省，指定时仅允许关联本次返回的地址。
  if (upstreams === undefined) return true;
  if (!upstreams || typeof upstreams !== 'object' || Array.isArray(upstreams)) return false;
  const answers = new Set(addresses);
  return Object.entries(upstreams).every(([ip, server]) => answers.has(ip) && typeof server === 'string' && server.trim().length > 0);
}

/** 逐地址校验可选的上游和 TTL 信息。 */
function validAnswerMetadata(value: Record<string, unknown>): boolean {
  const {upstreams, ttl} = value;
  return (upstreams === undefined || !!upstreams && typeof upstreams === 'object' && !Array.isArray(upstreams) &&
    Object.values(upstreams).every(servers => Array.isArray(servers) && servers.every(server => typeof server === 'string'))) &&
    (ttl === undefined || !!ttl && typeof ttl === 'object' && !Array.isArray(ttl) &&
    Object.values(ttl).every(seconds => Number.isInteger(seconds) && seconds >= 0));
}

function validEntryResolution(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object') return false;
  const {addresses, source, failedTypes, domain, resolvers} = record(value);
  return validAnswerMetadata(record(value)) && (source === 'hosts' || source === 'resolver') && Array.isArray(addresses) &&
    addresses.every(ip => typeof ip === 'string' && ip.length > 0) &&
    (domain === undefined || typeof domain === 'string' && domain.length > 0) &&
    (resolvers === undefined || Array.isArray(resolvers) && resolvers.every(raw => {
      const {upstream, answers} = record(raw);
      return typeof upstream === 'string' && upstream.length > 0 && Array.isArray(answers) && answers.every(value => {
        const {address, ttl} = record(value);
        return typeof address === 'string' && address.length > 0 && (ttl === undefined || Number.isSafeInteger(ttl) && Number(ttl) >= 0);
      });
    })) &&
    (failedTypes === undefined || Array.isArray(failedTypes) && failedTypes.every(type => type === 'A' || type === 'AAAA'));
}

/** 识别 Windows 服务交接期间返回的默认映射地址，自定义映射池由内核按配置识别。 */
function legacyEntryMapping(address?: string): boolean {
  return !!address && /^(?:\[?::ffff:)?198\.(?:18|19)\.\d{1,3}\.\d{1,3}\]?(?::\d+)?$/i.test(address);
}

export function dnsRecord(value: unknown): DnsRecord {
  const item = record(value);
  if (!['domain', 'type', 'initiator', 'time'].every(key => typeof item[key] === 'string') ||
      typeof item.cached !== 'boolean' || (item.upstream !== undefined && typeof item.upstream !== 'string') ||
      !validAnswerMetadata(item) || !Array.isArray(item.answers) || !item.answers.every(answer => typeof answer === 'string') ||
      !validEntryReference(item.reference) || (item.entryAddressUnavailable !== undefined && typeof item.entryAddressUnavailable !== 'boolean') ||
      !Number.isFinite(item.delay) || Number(item.delay) < 0 || (item.addressWarning !== undefined && typeof item.addressWarning !== 'string') ||
      (item.category !== undefined && !['direct', 'proxy', 'node', 'cache', 'other'].includes(String(item.category)))) {
    throw new ClientError('原生 DNS 响应无效，未生成查询结果', 'DNS_RESPONSE');
  }
  const row = item as unknown as DnsRecord;
  if ((row.initiator === 'proxy' || row.category === 'node') && row.answers.some(legacyEntryMapping)) {
    const answers = row.answers.filter(address => !legacyEntryMapping(address));
    return {...row, answers, entryAddressUnavailable: !answers.length, addressWarning: undefined};
  }
  return row;
}

export function dnsCategory(value: unknown): DnsCategory | 'all' {
  if (value === undefined) return 'all';
  if (!['all', 'direct', 'proxy', 'node', 'cache', 'other'].includes(String(value))) throw new ClientError('DNS 记录分类无效', 'INVALID_INPUT');
  return value as DnsCategory | 'all';
}

function validDiagnosisEvent(value: unknown): boolean {
  const event = record(value);
  return typeof event.at === 'string' && Number.isFinite(Date.parse(event.at)) &&
    typeof event.message === 'string' && ['running', 'ok', 'error', 'info'].includes(String(event.status)) &&
    (event.address === undefined || typeof event.address === 'string') &&
    (event.packetTtl === undefined || Number.isInteger(event.packetTtl) && Number(event.packetTtl) >= 0 && Number(event.packetTtl) <= 255) &&
    (event.packetTtlUnavailable === undefined || typeof event.packetTtlUnavailable === 'boolean') &&
    (event.delayMs === undefined || typeof event.delayMs === 'number' && Number.isFinite(event.delayMs) && event.delayMs >= 0);
}

function validDiagnosisConnectionAttempt(value: unknown): boolean {
  const attempt = record(value);
  return typeof attempt.address === 'string' && attempt.address.length > 0 &&
    ['running', 'selected', 'discarded', 'failed', 'protocol_failed', 'succeeded', 'unconfirmed', 'not_observed'].includes(String(attempt.status)) &&
    (attempt.network === undefined || typeof attempt.network === 'string') &&
    (attempt.firstResponse === undefined || typeof attempt.firstResponse === 'boolean') &&
    (attempt.delayUs === undefined || Number.isSafeInteger(attempt.delayUs) && Number(attempt.delayUs) >= 0) &&
    (attempt.waitUs === undefined || Number.isSafeInteger(attempt.waitUs) && Number(attempt.waitUs) >= 0) &&
    (attempt.delayMs === undefined || typeof attempt.delayMs === 'number' && Number.isFinite(attempt.delayMs) && attempt.delayMs >= 0) &&
    (attempt.error === undefined || typeof attempt.error === 'string');
}

/** 运行快照和最终报告共用原生诊断的阶段与事件格式。 */
export function nodeDiagnosis(value: unknown): NodeDiagnosis {
  const item = record(value);
  if (!['name', 'type', 'startedAt'].every(key => typeof item[key] === 'string') ||
      (item.requestId !== undefined && typeof item.requestId !== 'string') ||
      !['running', 'success', 'error'].includes(String(item.status)) ||
      (item.status === 'running' ? typeof item.requestId !== 'string' || !item.requestId : typeof item.finishedAt !== 'string') ||
      !Array.isArray(item.steps) || !item.steps.every(raw => {
    const step = record(raw);
    return ['entry_dns', 'entry_connect', 'chain', 'node_tls', 'protocol', 'authentication', 'target_tls', 'url_test'].includes(String(step.id)) && ['running', 'ok', 'error', 'not_observable', 'not_applicable', 'not_executed', 'proven_by_request'].includes(String(step.status)) && typeof step.message === 'string' &&
      (step.events === undefined || Array.isArray(step.events) && step.events.every(validDiagnosisEvent)) &&
      (step.handshakeAddress === undefined || step.id === 'node_tls' && typeof step.handshakeAddress === 'string') &&
      (step.connectionAttempts === undefined || step.id === 'entry_connect' && Array.isArray(step.connectionAttempts) && step.connectionAttempts.every(validDiagnosisConnectionAttempt)) &&
      (step.delayMs === undefined || Number.isFinite(step.delayMs)) && (step.addresses === undefined || Array.isArray(step.addresses) && step.addresses.every(address => typeof address === 'string')) &&
      (step.upstreams === undefined || Array.isArray(step.upstreams) && step.upstreams.every(upstream => typeof upstream === 'string')) &&
        (step.source === undefined || ['literal', 'hosts', 'resolver', 'configured_backup'].includes(String(step.source))) && (step.cached === undefined || typeof step.cached === 'boolean') &&
        (step.primaryUpstreams === undefined || Array.isArray(step.primaryUpstreams) && step.primaryUpstreams.every(upstream => typeof upstream === 'string')) &&
        (step.primaryError === undefined || typeof step.primaryError === 'string') && validEntryReference(step.reference) && validEntryResolution(step.resolution) &&
        (step.entryAddressUnavailable === undefined || typeof step.entryAddressUnavailable === 'boolean') &&
        ['actualAddress', 'observedAddress', 'addressWarning'].every(key => step[key] === undefined || typeof step[key] === 'string');
  })) throw new ClientError('原生节点诊断响应无效', 'DIAGNOSIS_RESPONSE');
  const report = item as unknown as NodeDiagnosis;
  return {...report, steps: report.steps.map(step => {
    if (step.id === 'node_tls' && (legacyEntryMapping(step.handshakeAddress) || step.events?.some(event => legacyEntryMapping(event.address)))) {
      return {...step, handshakeAddress: legacyEntryMapping(step.handshakeAddress) ? '' : step.handshakeAddress,
        events: step.events?.map(event => legacyEntryMapping(event.address) ? {...event, address: undefined} : event)};
    }
    if (step.id === 'entry_dns' && step.addresses?.some(legacyEntryMapping)) {
      const addresses = step.addresses.filter(address => !legacyEntryMapping(address));
      return {...step, addresses, entryAddressUnavailable: !addresses.length, addressWarning: undefined};
    }
    if (step.id === 'entry_connect') {
      const mappedPeer = legacyEntryMapping(step.observedAddress) || legacyEntryMapping(step.actualAddress);
      const mappedAttempt = step.connectionAttempts?.some(attempt => legacyEntryMapping(attempt.address));
      if (mappedPeer || mappedAttempt) {
        const observedAddress = legacyEntryMapping(step.observedAddress) ? undefined : step.observedAddress;
        const actualAddress = legacyEntryMapping(step.actualAddress) ? undefined : step.actualAddress;
        return {...step, observedAddress, actualAddress,
          ...(mappedAttempt && {connectionAttempts: step.connectionAttempts?.filter(attempt => !legacyEntryMapping(attempt.address))}),
          ...(mappedPeer && {entryAddressUnavailable: !observedAddress && !actualAddress, addressWarning: undefined})};
      }
    }
    return step;
  })};
}

export function egressResult(value: unknown): EgressResult {
  const item = record(value);
  if (!['ok', 'error', 'selection_required', 'not_connected'].includes(String(item.status)) || !ROUTE_MODES.some(mode => mode === String(item.mode)) || !['proxy', 'direct'].includes(String(item.kind)) || typeof item.cached !== 'boolean' || item.status === 'ok' && typeof item.ip !== 'string') throw new ClientError('原生出口 IP 响应无效', 'EGRESS_RESPONSE');
  // 出口元数据逐项校验，单个字段无效不影响已验证的出口 IP。
  const result = {...item} as unknown as EgressResult;
  if (typeof result.organization !== 'string' || result.organization.length > 800 || /[\u0000-\u001f\u007f-\u009f]/.test(result.organization)) delete result.organization;
  if (!['hosting', 'mobile', 'other'].includes(String(result.ipType))) delete result.ipType;
  if (typeof result.riskScore !== 'number' || !Number.isInteger(result.riskScore) || result.riskScore < 0 || result.riskScore > 100) delete result.riskScore;
  if (result.metadataSource !== 'ipquery') {delete result.metadataSource; delete result.riskScore; delete result.ipType; delete result.organization;}
  // 分类与主查询必须属于同一 IP；来源/等级错误只丢弃辅助分类，不影响可用出口。
  result.quality = result.status === 'ok' ? ipQuality(item.quality, result.ip) : undefined;
  return result;
}

function ipQuality(value: unknown, expectedIp?: string): IPQuality | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const item = value as Record<string, unknown>;
  if (!expectedIp || item.ip !== expectedIp || typeof item.source !== 'string' || !['identMe', 'ipApiCom', 'ipQuery', 'ipLocate', 'ipApiIs', 'proxyCheck'].includes(item.source)) return;
  if (item.type !== undefined && (typeof item.type !== 'string' || !['residential', 'mobile', 'business', 'hosting'].includes(item.type))) return;
  if (['isProxy', 'isVpn', 'isTor', 'isAbuser'].some(key => typeof item[key] !== 'boolean')) return;
  const level = item.isTor || item.isAbuser ? 'risky' : item.type === 'hosting' ? 'normal' : item.type ? 'good' : undefined;
  if (!level || item.level !== level) return;
  const quality: IPQuality = {ip: expectedIp, source: item.source as IPQuality['source'], type: item.type as IPQuality['type'], level,
    isProxy: item.isProxy as boolean, isVpn: item.isVpn as boolean, isTor: item.isTor as boolean, isAbuser: item.isAbuser as boolean};
  if (typeof item.organization === 'string' && item.organization.length <= 800 && !/[\u0000-\u001f\u007f-\u009f]/.test(item.organization)) quality.organization = item.organization;
  if (typeof item.asn === 'number' && Number.isInteger(item.asn) && item.asn > 0 && item.asn <= 4294967295) quality.asn = item.asn;
  return quality;
}

export function dnsRecordList(value: unknown): DnsRecord[] {
  if (!Array.isArray(value)) throw new ClientError('原生 DNS 记录响应无效', 'DNS_RESPONSE');
  return value.slice(0, 500).map(dnsRecord);
}

/** DNS 名称支持 IDN 和服务记录下划线，不接受 URL 或路径。 */
export function dnsQuestion(payload: Record<string, unknown>) {
  let domain = requiredText(payload.domain, '查询域名');
  if (domain.length > 254 || /[\s/:?#@\[\]\\]/.test(domain)) throw new ClientError('请输入域名，不要填写网址或路径', 'INVALID_INPUT');
  try {domain = new URL(`https://${domain}`).hostname.toLowerCase().replace(/\.$/, '');}
  catch {throw new ClientError('查询域名格式无效', 'INVALID_INPUT');}
  if (!domain || domain.length > 253 || domain.split('.').some(label => !/^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(label))) throw new ClientError('查询域名格式无效', 'INVALID_INPUT');
  const type = String(payload.type || DEFAULT_DNS_QUERY_TYPE).toUpperCase();
  if (!DNS_QUERY_TYPES.some(value => value === type)) throw new ClientError('DNS 查询类型不支持', 'INVALID_INPUT');
  const timeout = payload.timeout;
  if (timeout !== undefined && (!Number.isInteger(timeout) || Number(timeout) < 1 || Number(timeout) > SHARED_LIMITS.maxDnsQueryTimeoutMs)) throw new ClientError(`DNS 查询超时需为 1～${SHARED_LIMITS.maxDnsQueryTimeoutMs} 毫秒的整数`, 'INVALID_INPUT');
  return {domain, type, ...(timeout !== undefined ? {timeout} : {})};
}
