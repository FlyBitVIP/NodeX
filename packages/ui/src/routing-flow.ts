import type {ConnectionRecord, RoutingRule, RoutingRuleType, RoutingRules} from '@nodex/contracts';

/** 从规则集或代理的入口创建本地规则，沿用订阅提供的出口名称。 */
export function newRoutingRule(id: string, defaultTarget: string, provider?: string): RoutingRule {
  return {
    id,
    type: provider ? 'RULE-SET' : 'DOMAIN-SUFFIX',
    value: provider ?? '',
    target: defaultTarget,
    enabled: true,
  };
}

const builtinTargets = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS']);

/** 选择器只列系统出口和策略组；旧节点出口仍由表单显示为当前值。 */
export function routingTargetChoices(snapshot: RoutingRules) {
  return snapshot.policyTargets ?? snapshot.targets.filter(target => builtinTargets.has(target));
}

export type RoutingRuleSeed = Pick<RoutingRule, 'type' | 'value' | 'noResolve'> & {target?: string};

export interface RoutingTraceSeed {
  host: string;
  port?: number;
  network?: 'tcp' | 'udp';
  inbound?: 'http' | 'https' | 'socks4' | 'socks5' | 'tun' | 'redir' | 'tproxy' | 'inner';
  process?: string;
  sourceIp?: string;
  sourcePort?: number;
  destinationIp?: string;
}

export interface RoutingEntry {
  profileId?: string;
  tab: 'groups' | 'local' | 'trace';
  rule?: RoutingRuleSeed;
  trace?: RoutingTraceSeed;
}

/** 内核记录以 host:port 或 [IPv6]:port 表示端点。裸 IPv6 保留整个地址。 */
export function routingEndpoint(input: string): {host: string; port?: number} {
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/u.exec(input);
  const pair = bracketed ?? /^([^:]+):(\d+)$/u.exec(input);
  if (!pair) return {host: input};
  const port = Number(pair[2]);
  return {host: pair[1], port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined};
}

function addressFamily(host: string): 4 | 6 | undefined {
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/u.test(host) && host.split('.').every(part => Number(part) < 256)) return 4;
  if (host.includes(':') && /^[a-f\d:.]+$/iu.test(host)) return 6;
  return undefined;
}

/** 快捷规则优先匹配记录中的目标域名，缺少域名时精确匹配目标地址。 */
export function ruleSeedFromConnection(row: ConnectionRecord): RoutingRuleSeed | undefined {
  const host = row.destinationHost || routingEndpoint(row.destinationAddress || row.destination).host;
  if (!host || host === '—') return undefined;
  const family = addressFamily(host);
  const type: RoutingRuleType = family === 6 ? 'IP-CIDR6' : family === 4 ? 'IP-CIDR' : 'DOMAIN';
  return {type, value: family ? `${host}/${family === 6 ? 128 : 32}` : host, noResolve: family ? true : undefined,
    target: row.outbound || row.chain || undefined};
}

const traceInbounds = new Set<RoutingTraceSeed['inbound']>(['http', 'https', 'socks4', 'socks5', 'tun', 'redir', 'tproxy', 'inner']);

export function traceSeedFromConnection(row: ConnectionRecord): RoutingTraceSeed | undefined {
  const destination = routingEndpoint(row.destinationAddress || row.destination);
  const source = routingEndpoint(row.source);
  const host = row.destinationHost || destination.host;
  if (!host || host === '—') return undefined;
  const network = row.network.toLowerCase();
  const inbound = row.inbound?.toLowerCase() as RoutingTraceSeed['inbound'];
  return {host, port: destination.port, network: network === 'udp' ? 'udp' : 'tcp',
    inbound: traceInbounds.has(inbound) ? inbound : undefined, process: row.process,
    sourceIp: addressFamily(source.host) ? source.host : undefined, sourcePort: source.port,
    destinationIp: addressFamily(destination.host) ? destination.host : undefined};
}
