import {CLIENT_LIMITS} from '@nodex/contracts';
import type {ProxyChain, ProxyChainCustomHop, ProxyChainSources, SubscriptionProxyChain} from '@nodex/contracts';
import {ClientError, record} from './native';

type Mapping = Record<string, unknown>;
type NodeOutbound = {kind: 'proxy' | 'inline'; config: Mapping};
type Outbound = NodeOutbound | {kind: 'group'; config: Mapping};

const builtinNames = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'PASS-RULE', 'COMPATIBLE', 'GLOBAL']);
const nonProxyTypes = new Set(['direct', 'reject', 'reject-drop', 'pass', 'pass-rule', 'compatible', 'dns', 'relay']);
const validName = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value);
const groupFlag = (value: unknown) => value === true || value === 'true' || value === '1'
  || (typeof value === 'number' && Number.isInteger(value) && value !== 0);
const validId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);

function invalid(message: string): never {
  throw new ClientError(message, 'INVALID_PROXY_CHAIN');
}

function credentialsLength(value: string) {
  return Array.from(value).reduce((length, character) => {
    const code = character.codePointAt(0)!;
    return length + (code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4);
  }, 0);
}

/** 表单、持久化和内核配置共用校验规则。只复制允许的字段，手动节点不能携带额外拨号依赖。 */
export function normalizeCustomChainHop(value: unknown): ProxyChainCustomHop | undefined {
  const {type, server, port, username, password} = record(value);
  if ((type !== 'http' && type !== 'socks5') || typeof server !== 'string' || typeof port !== 'number'
    || !Number.isInteger(port) || port < 1 || port > 65535
    || (username !== undefined && typeof username !== 'string') || (password !== undefined && typeof password !== 'string')) return;
  const host = server.trim().replace(/^\[([^\]]+)\]$/, '$1');
  if (host.includes(':')) {
    if (!/^[\da-f:.]+$/i.test(host)) return;
    // URL 解析器负责核对 IPv6 的分段与缩写，避免把端口或路径拼进主机。
    try {new URL('http://[' + host + ']');} catch {return;}
  } else if (!host || host.length > 253 || !host.replace(/\.$/, '').split('.')
    .every(segment => /^[\da-z](?:[\da-z-]{0,61}[\da-z])?$/i.test(segment))) return;
  const user = typeof username === 'string' ? username : '';
  const secret = typeof password === 'string' ? password : '';
  if (!!user !== !!secret || /[\x00-\x1f\x7f]/.test(user + secret) || (type === 'http' && user.includes(':'))
    || [user, secret].some(text => credentialsLength(text) > (type === 'socks5' ? 255 : 1024))) return;
  return {type, server: host, port, ...(user ? {username: user, password: secret} : {})};
}

export function readStoredProxyChains(value: unknown): ProxyChain[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > CLIENT_LIMITS.proxyChains) invalid('每份订阅最多保存 ' + CLIENT_LIMITS.proxyChains + ' 条链式代理');
  const ids = new Set<string>();
  const names = new Set<string>();
  return value.map((input, index) => {
    const {id, name, firstHop, firstHopProfileId, customFirstHop, exit, exitProfileId, customExit, enabled} = record(input);
    const label = '第 ' + (index + 1) + ' 条链式代理';
    if (!validId(id) || ids.has(id) || !validName(name)
      || name.includes(',') || names.has(name.trim()) || builtinNames.has(name.trim().toUpperCase())
      || typeof firstHop !== 'string' || typeof enabled !== 'boolean' || typeof exit !== 'string'
      || (firstHopProfileId !== undefined && !validId(firstHopProfileId)) || (exitProfileId !== undefined && !validId(exitProfileId))
      || (customFirstHop !== undefined ? firstHop !== '' || firstHopProfileId !== undefined : !validName(firstHop))
      || (customExit !== undefined ? exit !== '' || exitProfileId !== undefined
        : !validName(exit) || (firstHop === exit && firstHopProfileId === exitProfileId))) {
      invalid(label + '的名称、入口或出口无效');
    }
    ids.add(id);
    names.add(name.trim());
    return {id, name: name.trim(), firstHop, exit, enabled,
      ...(firstHopProfileId ? {firstHopProfileId} : {}), ...(exitProfileId ? {exitProfileId} : {}),
      ...(customFirstHop === undefined ? {} : {customFirstHop: normalizeCustomChainHop(customFirstHop)
        ?? invalid(label + '的手动前置地址、端口或认证信息无效')}),
      ...(customExit === undefined ? {} : {customExit: normalizeCustomChainHop(customExit)
        ?? invalid(label + '的手动出口地址、端口或认证信息无效')})};
  });
}

function list(value: unknown): Mapping[] {
  return Array.isArray(value) ? value.map(record) : [];
}

export function providerProxyDialer(provider: Mapping, proxy: Mapping): string | undefined {
  const forced = record(provider.override)['dialer-proxy'];
  const shared = provider['dialer-proxy'];
  // Mihomo 先应用代理集合的拨号设置，再应用 override。显式空字符串会清除拨号设置。
  const effective = typeof forced === 'string' ? forced : typeof shared === 'string' && shared ? shared : proxy['dialer-proxy'];
  return validName(effective) ? effective : undefined;
}

export function subscriptionProxyChains(data: Mapping): SubscriptionProxyChain[] {
  const chains = new Map<string, SubscriptionProxyChain>();
  function add(proxy: Mapping, name: unknown, firstHop: unknown) {
    if (validName(name) && validName(firstHop) && usableProxy({kind: 'proxy', config: proxy}) && !chains.has(name)) {
      chains.set(name, {name, firstHop});
    }
  }
  for (const proxy of list(data.proxies)) add(proxy, proxy.name, proxy['dialer-proxy']);
  for (const input of Object.values(record(data['proxy-providers']))) {
    const provider = record(input);
    const override = record(provider.override);
    // 需要执行内核筛选、表达式或读取外部文件的集合，从运行时快照取得实际成员。
    if (provider.type !== 'inline' || provider.filter || provider['exclude-filter'] || provider['exclude-type']
      || (Array.isArray(override['override-expr']) && override['override-expr'].length > 0)) continue;
    const prefix = typeof override['additional-prefix'] === 'string' ? override['additional-prefix'] : '';
    const suffix = typeof override['additional-suffix'] === 'string' ? override['additional-suffix'] : '';
    for (const proxy of list(provider.payload)) {
      if (validName(proxy.name)) add(proxy, prefix + proxy.name + suffix, providerProxyDialer(provider, proxy));
    }
  }
  return [...chains.values()];
}

function sourceOutbounds(data: Mapping) {
  const groups = list(data['proxy-groups']);
  const proxies = list(data.proxies);
  const entries = new Map<string, Outbound | null>();
  const register = (kind: Outbound['kind'], config: Mapping) => {
    const name = config.name;
    if (validName(name)) entries.set(name, entries.has(name) ? null : {kind, config});
  };
  proxies.forEach(proxy => register('proxy', proxy));
  groups.forEach(group => register('group', group));
  // 纯 inline 集合的节点配置随订阅一起保存。带成员重写或筛选的集合由内核解释。
  for (const value of Object.values(record(data['proxy-providers']))) {
    const provider = record(value);
    if (provider.type === 'inline' && !Object.keys(record(provider.override)).length
      && !provider.filter && !provider['exclude-filter'] && !provider['exclude-type'] && !provider['dialer-proxy']) {
      list(provider.payload).forEach(proxy => register('inline', proxy));
    }
  }
  return {groups, proxies, entries};
}

function usableProxy(outbound: Outbound | null | undefined): outbound is NodeOutbound {
  return (outbound?.kind === 'proxy' || outbound?.kind === 'inline') && typeof outbound.config.type === 'string'
    && !nonProxyTypes.has(outbound.config.type.toLowerCase());
}

export function proxyChainSources(data: Mapping, chains: readonly ProxyChain[] = []): ProxyChainSources {
  const {entries} = sourceOutbounds(data);
  const exitNodes: string[] = [];
  const firstHops: string[] = [];
  for (const [name, outbound] of entries) {
    if (builtinNames.has(name.toUpperCase())) continue;
    if (usableProxy(outbound)) exitNodes.push(name);
    if (outbound?.kind === 'group' || usableProxy(outbound)) firstHops.push(name);
  }
  for (const chain of chains) {
    if (chain.enabled && !entries.has(chain.name)) firstHops.push(chain.name);
  }
  return {firstHops, exitNodes};
}

function definedNames(value: unknown, description: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every(validName)) invalid(description + '含有无效引用');
  return value;
}

/** Go 字符串使用 UTF-8 字节序，等价于按 Unicode 码点排序。 */
function goStringOrder(left: string, right: string): number {
  let index = 0;
  while (index < left.length && index < right.length) {
    const a = left.codePointAt(index) ?? 0;
    const b = right.codePointAt(index) ?? 0;
    if (a !== b) return a - b;
    index += a > 0xffff ? 2 : 1;
  }
  return left.length - right.length;
}

function dialerNames(value: unknown, description: string): string[] {
  if (value === undefined || value === null || value === '') return [];
  if (!validName(value)) invalid(description + '的 dialer-proxy 引用无效');
  return [value];
}

export interface CompiledProxyChains {
  groups: Mapping[];
  providers: Mapping;
  targets: string[];
  normalizedGroups: string[];
  proxies: Mapping[];
  hiddenProxyNames: string[];
  syntheticGlobal?: boolean;
  fallbackRule?: string;
  /** 源订阅更新后，失效链按 ID 报告，其余有效链和原订阅仍可用。 */
  unavailable: Record<string, string>;
}

export interface ProxyChainCompileContext {
  profileId: string;
  sourceProfiles: ReadonlyMap<string, Mapping>;
  strict?: boolean;
  fixedGroups?: ReadonlySet<string>;
}

export const regexLiteral = (name: string) => name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&').replace(/\x60/g, '\\x60');

// Mihomo 使用 regexp2，并用反引号分隔多个筛选表达式。保留匹配与排序顺序，让内核继续执行原筛选。
function preservingFilter(filter: unknown, ignored: string[]) {
  const prefix = '\\A(?!(?:' + ignored.map(regexLiteral).join('|') + ')\\z)';
  return typeof filter === 'string' && filter
    ? filter.split('\x60').map(part => prefix + '[\\s\\S]*?(?:' + part + ')').join('\x60')
    : prefix;
}

/** 生成可选择、测速和诊断的 Mihomo 节点。手动前置和跨订阅辅助节点只用于拨号。 */
export function compiledProxyChains(data: Mapping, chains: readonly ProxyChain[], context?: ProxyChainCompileContext): CompiledProxyChains {
  const active = readStoredProxyChains(chains).filter(chain => chain.enabled);
  const {groups, proxies, entries} = sourceOutbounds(data);
  const initial: CompiledProxyChains = {groups, proxies, providers: {}, targets: [], normalizedGroups: [], hiddenProxyNames: [], unavailable: {}};
  if (!active.length) return initial;
  const chainByName = new Map(active.map(chain => [chain.name, chain]));
  const originalProviders = new Map(Object.entries(record(data['proxy-providers'])));
  const originalProviderNames = [...originalProviders.keys()].sort(goStringOrder);
  const baseNames = new Set([...entries.keys(), ...originalProviderNames]);
  const takenNames = new Set([...baseNames, ...chainByName.keys()]);
  const home = context?.profileId ?? '';
  const catalogs = new Map([[home, entries]]);
  function catalog(id: string) {
    const prior = catalogs.get(id);
    if (prior) return prior;
    const source = context?.sourceProfiles.get(id);
    if (!source) return invalid('链式代理引用的订阅已不存在');
    const found = sourceOutbounds(source).entries;
    catalogs.set(id, found);
    return found;
  }

  const staticNames = proxies.map(proxy => proxy.name).filter(validName);
  const helpers = new Map<string, Mapping>();
  const helperAliases = new Map<string, string>();
  let nextHelper = 1;
  function addHelper(config: Mapping): string {
    let alias: string;
    do {alias = 'nodex-chain-hop-' + nextHelper++;} while (takenNames.has(alias));
    takenNames.add(alias);
    helpers.set(alias, {...config, name: alias});
    return alias;
  }

  function copyHop(id: string, name: string, source: Outbound, path = new Set<string>()): string {
    const key = JSON.stringify([id, name]);
    const previous = helperAliases.get(key);
    if (previous) return previous;
    if (path.has(key) || path.size >= 128) return invalid('跨订阅入口节点存在循环拨号依赖或层级过深');
    path.add(key);
    const [dialer] = dialerNames(source.config['dialer-proxy'], '节点「' + name + '」');
    let dependency = dialer;
    if (dialer && !builtinNames.has(dialer.toUpperCase())) {
      const original = catalog(id).get(dialer);
      if (id !== home) {
        if (!usableProxy(original)) return invalid('跨订阅入口的拨号依赖「' + dialer + '」不是可引用节点');
        dependency = copyHop(id, dialer, original, path);
      } else if (original?.kind === 'inline') {
        dependency = copyHop(id, dialer, original, path);
      }
    }
    path.delete(key);
    const alias = addHelper({...source.config, ...(dependency ? {'dialer-proxy': dependency} : {})});
    helperAliases.set(key, alias);
    return alias;
  }

  function resolveFirstHop(chain: ProxyChain): string {
    if (chain.customFirstHop) {
      // 每条手动链路独立持有前置凭据。SOCKS5 允许需要 UDP 的出口请求 UDP ASSOCIATE。
      const hop = chain.customFirstHop;
      return addHelper({...hop, ...(hop.type === 'socks5' ? {udp: true} : {})});
    }
    const firstProfile = chain.firstHopProfileId ?? home;
    if (builtinNames.has(chain.firstHop.toUpperCase())) return invalid('链式代理入口需要实际节点或策略组');
    if (!chain.customExit && firstProfile === (chain.exitProfileId ?? home) && chain.firstHop === chain.exit) return invalid('链式代理入口与出口不能相同');
    const firstSource = catalog(firstProfile).get(chain.firstHop);
    const sameProfile = firstProfile === home;
    let first = chain.firstHop;
    if (usableProxy(firstSource)) {
      if (!sameProfile || firstSource.kind === 'inline') first = copyHop(firstProfile, first, firstSource);
    } else if (!sameProfile || (firstSource?.kind !== 'group' && !chainByName.has(first))) {
      return invalid('链式代理「' + chain.name + '」的入口节点或分组不存在或存在重名');
    }
    return first;
  }

  const planned = new Map<string, Mapping>();
  function plan(chain: ProxyChain) {
    const prior = planned.get(chain.name);
    if (prior) return prior;
    if (baseNames.has(chain.name)) return invalid('链式代理「' + chain.name + '」与订阅名称冲突');
    const first = resolveFirstHop(chain);
    let exit: Mapping;
    if (chain.customExit) {
      exit = {...chain.customExit};
    } else {
      const source = catalog(chain.exitProfileId ?? home).get(chain.exit);
      if (!usableProxy(source) || builtinNames.has(chain.exit.toUpperCase())) {
        return invalid('链式代理「' + chain.name + '」的出口需要唯一有效的订阅节点');
      }
      exit = source.config;
    }
    const output = {...exit, name: chain.name, 'dialer-proxy': first};
    planned.set(chain.name, output);
    return output;
  }

  function providerDialers(name: string): string[] {
    const definition = record(originalProviders.get(name));
    const override = record(definition.override);
    const expressions = override['override-expr'];
    const description = '代理集合「' + name + '」';
    if (expressions !== undefined && expressions !== null && !(Array.isArray(expressions) && !expressions.length)) {
      invalid(description + '通过表达式修改节点，无法确认链式代理入口的拨号关系');
    }
    const forced = override['dialer-proxy'];
    if (forced !== undefined && forced !== null) return dialerNames(forced, description);
    const legacy = dialerNames(definition['dialer-proxy'], description);
    if (legacy.length) return legacy;
    if (definition.type !== 'inline') {
      invalid('入口分组引用了动态代理集合「' + name + '」，请选择能验证链路的入口节点或静态分组');
    }
    return list(definition.payload).flatMap(proxy => dialerNames(proxy['dialer-proxy'], description));
  }

  function dependencies(name: string): string[] {
    const chain = chainByName.get(name);
    if (chain) return dialerNames(plan(chain)['dialer-proxy'], '链式节点「' + name + '」');
    const helper = helpers.get(name);
    if (helper) return dialerNames(helper['dialer-proxy'], '辅助节点');
    const outbound = entries.get(name);
    if (!outbound) {
      if (name !== 'GLOBAL' && builtinNames.has(name)) return [];
      invalid('链式代理引用了无法确定的入口「' + name + '」');
    }
    const {kind, config} = outbound;
    if (kind !== 'group') return dialerNames(config['dialer-proxy'], '节点「' + name + '」');
    const all = groupFlag(config['include-all']);
    const allProviders = all || groupFlag(config['include-all-providers']);
    // 检查原分组所有可能被选中的分支，避免自动选择或故障转移绕回链式节点。
    return [
      ...definedNames(config.proxies, '分组「' + name + '」'),
      ...(all || groupFlag(config['include-all-proxies']) ? staticNames : []),
      ...(allProviders ? originalProviderNames : definedNames(config.use, '分组「' + name + '」')).flatMap(providerDialers),
      ...dialerNames(config['empty-fallback'], '分组「' + name + '」的空组回退'),
    ];
  }

  const closures = new Map<string, Set<string>>();
  const unavailable: [string, string][] = [];
  for (const chain of active) {
    const finished = new Set<string>();
    const visiting = new Set<string>();
    function visit(name: string): void {
      if (finished.has(name)) return;
      if (visiting.has(name)) invalid('链式代理存在循环依赖：' + [...visiting, name].join(' → '));
      if (visiting.size >= 128) invalid('链式代理入口依赖层级过深');
      visiting.add(name);
      dependencies(name).forEach(visit);
      visiting.delete(name);
      finished.add(name);
    }
    try {
      visit(chain.name);
      closures.set(chain.name, finished);
    } catch (error) {
      if (context?.strict !== false || !(error instanceof ClientError)) throw error;
      unavailable.push([chain.id, error.message]);
    }
  }

  const targets = [...closures.keys()];
  const result = {...initial, unavailable: Object.fromEntries(unavailable)};
  if (!targets.length) return result;
  const needed = new Set([...closures.values()].flatMap(nodes => [...nodes]));
  const hiddenProxyNames = [...helpers.keys()].filter(name => needed.has(name));
  const protectedNames = [...targets, ...hiddenProxyNames];
  const normalizedGroups = new Set<string>();
  const seenInSelectors = new Set<string>();
  const sortedOriginal = [...staticNames].sort(goStringOrder);
  const addedMembers = new Map<string, string[]>();
  const choiceProviders = new Map<string, Mapping>();
  const providersByMembers = new Map<string, string>();
  function appendedChoiceProvider(members: string[]): string {
    // Mihomo 固定把静态 proxies 放在 use 前面。纯 provider 选择组用专用集合追加链式候选，保留原默认节点。
    const key = JSON.stringify(members);
    const prior = providersByMembers.get(key);
    if (prior) return prior;
    let suffix = choiceProviders.size + 1;
    let name = 'nodex-chain-choices-' + suffix;
    while (takenNames.has(name)) name = 'nodex-chain-choices-' + ++suffix;
    takenNames.add(name);
    providersByMembers.set(key, name);
    choiceProviders.set(name, {type: 'inline', payload: members.map(member => planned.get(member)!)});
    return name;
  }

  function reachesGroup(chain: string, group: string): boolean {
    const pending = [chain];
    const visited = new Set<string>();
    while (pending.length) {
      const current = pending.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const name of closures.get(current) ?? []) {
        if (name === group) return true;
        // 环路检测包含其他选择组已添加的边，防止多条链路互相回拨。
        pending.push(...(addedMembers.get(name) ?? []));
      }
    }
    return false;
  }

  const effectiveGroups = groups.map(group => {
    if (!validName(group.name)) return group;
    const name = group.name;
    if (context?.fixedGroups?.has(name)) return group;
    const direct = Array.isArray(group.proxies) ? group.proxies : [];
    const additions = group.type === 'select' ? targets.filter(target => !reachesGroup(target, name) && !direct.includes(target)) : [];
    if (additions.length) addedMembers.set(name, additions);
    if (group.type === 'select' && name !== 'GLOBAL' && !groupFlag(group.hidden) && !group['exclude-type'] && !group['exclude-filter']) {
      const available = targets.filter(target => direct.includes(target) || additions.includes(target));
      available.forEach(target => seenInSelectors.add(target));
    }
    const all = groupFlag(group['include-all']);
    const includeProxies = all || groupFlag(group['include-all-proxies']);
    if (!includeProxies && !additions.length) return group;
    normalizedGroups.add(name);
    const includeProviders = all || groupFlag(group['include-all-providers']);
    const existingProviders = includeProviders ? originalProviderNames : Array.isArray(group.use) ? group.use : [];
    if (additions.length && !direct.length && (!includeProxies || !staticNames.length) && existingProviders.length > 0) {
      const originalFilter = typeof group.filter === 'string' ? group.filter : '';
      return {...group, 'include-all': false, 'include-all-proxies': false, 'include-all-providers': false,
        use: [...existingProviders, appendedChoiceProvider(additions)],
        // 在原筛选表达式末尾追加对专用集合中链式节点名称的精确匹配。
        ...(originalFilter ? {filter: originalFilter + '\x60\\A(?:' + additions.map(regexLiteral).join('|') + ')\\z'} : {})};
    }
    // 没有筛选时，按 Mihomo 的排序展开原静态节点，再添加链式节点，以免改变默认入口。
    if (includeProxies && additions.length && !group.filter) {
      return {...group, 'include-all': false, 'include-all-proxies': false,
        ...(all ? {'include-all-providers': true} : {}), proxies: [...direct, ...sortedOriginal, ...additions]};
    }
    return {...group, ...(includeProxies ? {filter: preservingFilter(group.filter, protectedNames)} : {}),
      ...(additions.length ? {proxies: [...direct, ...additions]} : {})};
  });
  // include-all-providers 仅覆盖原订阅集合，新增集合只对指定手动组可见。
  if (choiceProviders.size) {
    effectiveGroups.forEach((group, index) => {
      const all = groupFlag(group['include-all']);
      if (!all && !groupFlag(group['include-all-providers'])) return;
      if (validName(group.name)) normalizedGroups.add(group.name);
      effectiveGroups[index] = {...group, 'include-all': false, ...(all ? {'include-all-proxies': true} : {}),
        'include-all-providers': false, use: originalProviderNames};
    });
  }

  // 原 GLOBAL 为内核生成时显式保留其原成员次序，另加入链式节点。拨号辅助节点不会进入全局菜单。
  const syntheticGlobal = !groups.some(group => group.name === 'GLOBAL');
  if (syntheticGlobal) {
    effectiveGroups.push({name: 'GLOBAL', type: 'select', proxies: [
      'DIRECT', 'REJECT', ...staticNames, ...groups.map(group => group.name).filter(validName), ...targets,
    ]});
    normalizedGroups.add('GLOBAL');
  }

  const needsFallbackRule = data.rules == null || (Array.isArray(data.rules) && !data.rules.length);
  let fallbackRule: string | undefined;
  if (needsFallbackRule || targets.some(target => !seenInSelectors.has(target))) {
    let name = '链式代理';
    let suffix = 2;
    while (takenNames.has(name)) name = '链式代理 ' + suffix++;
    const selector = {name, type: 'select', proxies: ['DIRECT', ...staticNames, ...targets]};
    if (needsFallbackRule) {
      effectiveGroups.unshift(selector);
      fallbackRule = 'MATCH,' + name;
    } else effectiveGroups.push(selector);
    normalizedGroups.add(name);
  }
  return {...result, groups: effectiveGroups, providers: Object.fromEntries(choiceProviders),
    targets, normalizedGroups: [...normalizedGroups], hiddenProxyNames,
    proxies: [...proxies, ...hiddenProxyNames.map(name => helpers.get(name)!), ...targets.map(name => planned.get(name)!)],
    ...(syntheticGlobal ? {syntheticGlobal} : {}), ...(fallbackRule ? {fallbackRule} : {})};
}
