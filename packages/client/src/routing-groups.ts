import {
  CLIENT_LIMITS, DEFAULT_GROUP_TEST_INTERVAL_SECONDS, DEFAULT_ROUTING_GROUP_MODE, DEFAULT_TEST_URL,
  type CustomRoutingNodeGroup, type RoutingNodeGroup,
} from '@nodex/contracts';
import {ClientError, record} from './native';
import {regexLiteral} from './proxy-chains';
import {routingBuiltIns, routingName} from './routing-plan';

type Mapping = Record<string, unknown>;
const reserved = new Set([...routingBuiltIns, 'GLOBAL', 'COMPATIBLE', 'REJECT-TINYGIF']);
const validNode = (value: unknown): value is string => typeof value === 'string' && !!value.trim() &&
  value.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(value) && !reserved.has(value);
const rows = (value: unknown): Mapping[] => Array.isArray(value) ? value.map(record) : [];
const names = (value: unknown): string[] => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
const invalid = (message: string) => new ClientError(message, 'INVALID_NODE_GROUP');

export function readRoutingNodeGroups(value: unknown): CustomRoutingNodeGroup[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > CLIENT_LIMITS.routingGroups) throw invalid(`每份订阅最多可以创建 ${CLIENT_LIMITS.routingGroups} 个节点组`);
  const ids = new Set<string>(), occupied = new Set<string>(reserved);
  return value.map(item => {
    const {id, name, nodes, selectionMode = DEFAULT_ROUTING_GROUP_MODE} = record(item);
    if (selectionMode !== 'manual' && selectionMode !== 'auto') throw invalid('节点选择方式无效');
    if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id) || ids.has(id) ||
        !routingName(name) || occupied.has(name.trim().toUpperCase()) ||
        !Array.isArray(nodes) || !nodes.length || nodes.length > CLIENT_LIMITS.routingGroupNodes || !nodes.every(validNode)) {
      throw invalid('节点组的名称或节点无效，名称不能重复且至少要选择一个节点');
    }
    ids.add(id);
    occupied.add(name.trim().toUpperCase());
    return {id, name: name.trim(), nodes: [...new Set<string>(nodes)], selectionMode};
  });
}

export function routingNodeGroupCandidates(original: Mapping): string[] {
  const inline = rows(original.proxies).map(node => node.name);
  const providers = Object.values(record(original['proxy-providers'])).flatMap(provider =>
    rows(record(provider).payload).map(node => node.name));
  return [...new Set([...inline, ...providers].filter(validNode))];
}

export function subscriptionGroupRows(original: Mapping): RoutingNodeGroup[] {
  const providers = record(original['proxy-providers']);
  const groupRows = rows(original['proxy-groups']);
  return groupRows.flatMap(group => {
    if (!routingName(group.name)) return [];
    const use = group['include-all'] === true || group['include-all-providers'] === true ? Object.keys(providers) : names(group.use);
    const members = use.flatMap(name => rows(record(providers[name]).payload).map(node => node.name).filter(validNode));
    const includeAll = group['include-all'] === true || group['include-all-proxies'] === true ? rows(original.proxies).map(item => item.name).filter(validNode) : [];
    return [{name: group.name, nodes: [...new Set([...names(group.proxies), ...members, ...includeAll])], source: 'subscription' as const}];
  });
}

function providerFilter(members: string[]) {
  // Mihomo 使用反引号切分多个正则，先转义成员名称中的反引号和正则元字符。
  return '\\A(?:' + members.map(regexLiteral).join('|') + ')\\z';
}

/** 自定义组附加在机场、脚本以及 YAML 定义之后。静态节点直接引用，集合节点由名字精确过滤。 */
export function compileRoutingNodeGroups(groups: CustomRoutingNodeGroup[], original: Mapping, config: Mapping) {
  const proxyProviders = record(config['proxy-providers']);
  const originalProviders = Object.keys(record(original['proxy-providers'])).filter(name => Object.hasOwn(proxyProviders, name));
  const originalNodes = new Set(rows(original.proxies).map(item => item.name).filter(validNode));
  const proxies = rows(config.proxies).map(item => item.name).filter(validNode);
  const staticNodes = new Set(proxies.filter(name => originalNodes.has(name)));
  const existing = rows(config['proxy-groups']);
  const occupied = new Set([...subscriptionGroupRows(original).map(group => group.name),
    ...existing.map(group => String(group.name)), ...Object.keys(proxyProviders), ...proxies].map(name => name.toUpperCase()));
  const result: RoutingNodeGroup[] = [];
  const definitions = groups.map(group => {
    if (occupied.has(group.name.toUpperCase())) throw invalid(`节点组「${group.name}」与已有节点、节点组或代理集合重名`);
    const local = group.nodes.filter(node => staticNodes.has(node));
    const other = group.nodes.filter(node => !staticNodes.has(node));
    const use = other.length ? originalProviders : [];
    const unavailable = use.length ? [] : other;
    result.push({...group, source: 'custom', ...(unavailable.length && {unavailable})});
    // 纯代理集合也需要明确的健康检查地址和间隔，不能依赖订阅自行开启测速。
    const strategy = group.selectionMode === 'auto'
      ? {type: 'url-test', url: DEFAULT_TEST_URL, interval: DEFAULT_GROUP_TEST_INTERVAL_SECONDS}
      : {type: 'select'};
    return {name: group.name, ...strategy, 'empty-fallback': 'REJECT',
      ...(use.length ? {use, filter: providerFilter(other)} : {}),
      ...(local.length || !use.length ? {proxies: local.length ? local : ['REJECT']} : {})};
  });
  return {definitions: [...existing, ...definitions], rows: result};
}
