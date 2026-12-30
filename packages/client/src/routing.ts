import {CLIENT_LIMITS, COMPOUND_RULE_TYPES, NO_RESOLVE_RULE_TYPES, ROUTING_RULE_TYPES} from '@nodex/contracts';
import type {FinalRoutingRule, RoutingRule, RoutingRules, RoutingRuleType, SubscriptionProfile} from '@nodex/contracts';
import {stringify} from 'yaml';
import {ClientError, record} from './native';
import {applyOverlay, yamlMap} from './profile-overlay';
import {proxyChainSources, readStoredProxyChains} from './proxy-chains';
import {compileProfileChains} from './proxy-chain-profiles';
import {builtInRuleProviders, compiledBuiltInRuleProviders, compiledRemoteRuleProviders, readStoredRemoteRuleProviders, ruleProviderReferences} from './remote-rules';
import {assignFinalRuleIds} from './final-rules';
import {routingBase, routingBuiltIns, routingName, routingPlanDiff} from './routing-plan';
import {compileRoutingNodeGroups, readRoutingNodeGroups, routingNodeGroupCandidates, subscriptionGroupRows} from './routing-groups';

const ruleTypes = new Set<string>(ROUTING_RULE_TYPES);
const builtInProviderNames = new Set(builtInRuleProviders.map(item => item.name));
const field = routingName;

function ruleField(type: string, value: unknown): value is string {
  if (!COMPOUND_RULE_TYPES.has(type)) return field(value);
  if (typeof value !== 'string' || value.length > CLIENT_LIMITS.compoundRuleLength || /[\x00-\x1f\x7f]/.test(value)) return false;
  const expression = value.trim();
  if (!expression.startsWith('(') || !expression.endsWith(')') || !expression.includes(',')) return false;
  let depth = 0;
  // 仅接收完整括号表达式。内部规则类型及依赖由 Mihomo 完整验证。
  for (let i = 0; i < expression.length; i++) {
    if (expression[i] === '(') depth++;
    if (expression[i] === ')') depth--;
    if (depth > 20 || depth < 0 || depth === 0 && i < expression.length - 1) return false;
  }
  return depth === 0;
}

function validRuleValue(type: RoutingRuleType, value: string): boolean {
  if (type === 'DOMAIN' || type === 'DOMAIN-SUFFIX') {
    return value.length <= 253 && value.split('.').every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label));
  }
  if (type === 'DOMAIN-KEYWORD') return /^[a-z\d_.-]+$/i.test(value);
  if (type === 'GEOIP') return /^(?:[a-z]{2}|lan|private|telegram)$/i.test(value);
  if (type === 'GEOSITE') return /^[a-z\d_!@.-]+$/i.test(value);
  if (type === 'NETWORK') return /^(tcp|udp)$/i.test(value);
  if (type === 'DST-PORT') {
    return value.split('/').every(part => {
      if (!/^\d{1,5}(-\d{1,5})?$/.test(part)) return false;
      const [start, end = start] = part.split('-').map(Number);
      return start > 0 && start <= end && end <= 65535;
    });
  }
  if (type !== 'IP-CIDR' && type !== 'IP-CIDR6') return true;
  const [address, prefix, extra] = value.split('/');
  if (extra !== undefined || !/^\d{1,3}$/.test(prefix ?? '')) return false;
  if (type === 'IP-CIDR') {
    const parts = address.split('.');
    return Number(prefix) <= 32 && parts.length === 4 && parts.every(n => /^\d{1,3}$/.test(n) && Number(n) <= 255);
  }
  return Number(prefix) <= 128 && address.includes(':') && /^[\da-f:.]+$/i.test(address);
}

export function readStoredRoutingRules(value: unknown): RoutingRule[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > CLIENT_LIMITS.routingRules) {
    throw new ClientError(`每个规则列表最多保存 ${CLIENT_LIMITS.routingRules} 条分流规则`, 'INVALID_ROUTE');
  }
  const ids = new Set<string>();
  return value.map((input, index) => {
    const rule = record(input);
    const {id, type, value, target, enabled, noResolve} = rule;
    const label = `第 ${index + 1} 条分流规则`;
    if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id) || ids.has(id)
      || typeof type !== 'string' || !ruleTypes.has(type) || !ruleField(type, value) || !field(target)
      || typeof enabled !== 'boolean' || (noResolve !== undefined && typeof noResolve !== 'boolean')) {
      throw new ClientError(`${label}的类型、匹配值或出口无效`, 'INVALID_ROUTE');
    }
    ids.add(id);
    const kind = type as RoutingRuleType;
    const validValue = kind === 'DOMAIN' || kind === 'DOMAIN-SUFFIX'
      ? value.trim().toLowerCase().replace(/\.$/, '') : value.trim();
    if (!validRuleValue(kind, validValue) || (noResolve && !NO_RESOLVE_RULE_TYPES.has(kind))) {
      throw new ClientError(`${label}的匹配值或 DNS 选项无效`, 'INVALID_ROUTE');
    }
    return {id, type: kind, value: validValue, target: target.trim(), enabled,
      ...(noResolve ? {noResolve: true} : {})};
  });
}

export function compiledRoutingRules(rules: readonly RoutingRule[]): string[] {
  return rules.filter(rule => rule.enabled).map(rule =>
    [rule.type, rule.value, rule.target, ...(rule.noResolve ? ['no-resolve'] : [])].join(','));
}

const owns = (map: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(map, key);

function yamlLayer(text?: string) {
  return text?.replace(/^\s*#.*$/gm, '').trim() ? yamlMap(text, true).data : {};
}

function ruleList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every(rule => typeof rule === 'string')) {
    throw new ClientError('rules 需要由字符串组成的 YAML 列表', 'INVALID_ROUTE');
  }
  return value;
}

function subRuleLines(value: unknown): string[] {
  return Object.values(record(value)).flatMap(item => Array.isArray(item) ? item.filter(rule => typeof rule === 'string') : []);
}

/** 不存在的引用只影响当前订阅；更新订阅或重新补齐节点组后会自动恢复。 */
function applicableGlobalRules(rules: readonly RoutingRule[], targets: string[], unavailable: Set<string>,
  subRules: string[], declared: Record<string, unknown>, notices: string[]) {
  const exits = new Set(targets.filter(name => !unavailable.has(name)));
  const subTargets = new Set(subRules);
  const hasProvider = (name: string) => owns(declared, name) || builtInProviderNames.has(name);
  let skipped = 0;
  const active = rules.filter(rule => {
    if (!rule.enabled) return false;
    const validTarget = (rule.type === 'SUB-RULE' ? subTargets : exits).has(rule.target);
    const validProvider = rule.type === 'RULE-SET' ? hasProvider(rule.value)
      : !COMPOUND_RULE_TYPES.has(rule.type) || ruleProviderReferences(rule.value).every(hasProvider);
    if (validTarget && validProvider) return true;
    ++skipped;
    return false;
  });
  if (skipped) notices.push(`当前订阅缺少所需的出口、子规则或规则集，已跳过 ${skipped} 条全局规则`);
  return active;
}

/** 编辑器汇总各订阅可选项，始终保留内置出口，允许先添加全局规则再导入订阅。 */
export function globalRoutingView(profiles: readonly SubscriptionProfile[], rules: readonly RoutingRule[],
  revision: string, globalOverride?: string,
): RoutingRules {
  const targets = new Set<string>(routingBuiltIns);
  const policies = new Set<string>(routingBuiltIns);
  const providers = new Set(builtInProviderNames);
  const subRules = new Set<string>();
  for (const profile of profiles) {
    try {
      const {view, effective} = routingDefinition(profile, profiles, globalOverride);
      for (const name of view.targets) targets.add(name);
      for (const name of view.policyTargets ?? []) policies.add(name);
      for (const name of view.subRuleTargets ?? []) subRules.add(name);
      for (const name of Object.keys(record(effective['rule-providers'])).filter(field)) providers.add(name);
    } catch {
      // 单份订阅损坏时仍允许管理其它订阅共享的规则，原订阅的校验错误由其编辑页报告。
    }
  }
  return {revision, rules: rules.map(rule => ({...rule})), targets: [...targets], policyTargets: [...policies],
    providers: [...providers], subRuleTargets: [...subRules], builtInProviders: builtInRuleProviders, subscriptionRules: []};
}

/** 本地管理项读取各层的实际值。原生仍负责 Settings 和受保护字段，JS 只排序后续覆写。 */
export function routingDefinition(profile: SubscriptionProfile, profiles: readonly SubscriptionProfile[], globalOverride?: string,
  strictChains = false, original = yamlMap(profile.config, true).data, globalRules: readonly RoutingRule[] = [],
) {
  const base = routingBase(profile, original);
  const subscriptionRules = ruleList(original.rules);
  const baseRules = ruleList(base.rules);
  const global = yamlLayer(globalOverride);
  const custom = yamlLayer(profile.customOverride);
  const remoteProviders = readStoredRemoteRuleProviders(profile.remoteRuleProviders);
  const remote = compiledRemoteRuleProviders(remoteProviders, profile.id);
  const chains = readStoredProxyChains(profile.proxyChains);
  const routes: Record<string, unknown> = Object.keys(remote).length ? {'rule-providers': remote} : {};
  const highRules: '自定义覆写' | '全局覆写' | undefined = owns(custom, 'rules') ? '自定义覆写' : owns(global, 'rules') ? '全局覆写' : undefined;
  const late = (lower: Record<string, unknown>) => applyOverlay(applyOverlay(lower, global), custom);
  const inherited = late(applyOverlay(base, routes));
  const nodeGroups = readRoutingNodeGroups(profile.routingNodeGroups);
  const customGroups = compileRoutingNodeGroups(nodeGroups, original, inherited);
  const graph = nodeGroups.length ? {...inherited, 'proxy-groups': customGroups.definitions} : inherited;
  // 后续覆写显式清空规则时，链式节点仍可选，不自动生成 MATCH。
  const graphForChains = highRules && !ruleList(graph.rules).length ? {...graph, rules: ['MATCH,DIRECT']} : graph;
  const compiled = compileProfileChains(profile, graphForChains, profiles, strictChains, globalOverride);
  const unavailableTargets = new Set(chains
    .filter(chain => owns(compiled.unavailable, chain.id))
    .map(chain => chain.name));
  const rules = readStoredRoutingRules(profile.routingRules);
  const available = rules.filter(rule => !unavailableTargets.has(rule.target));
  const subRuleTargets = Object.keys(record(graph['sub-rules'])).filter(field);
  const notices: string[] = [];
  const names = (list: unknown) => Array.isArray(list) ? list.map(item => record(item).name).filter(field) : [];
  const policyTargets = [...new Set([...routingBuiltIns, ...names(graph['proxy-groups'])])];
  const targets = [...new Set([...policyTargets, ...names(graph.proxies), ...compiled.targets, ...unavailableTargets])];
  // 全局规则独立保存。每次按当前订阅的实际出口和规则集重新解析，不将它们写回订阅。
  const localPrefix = compiledRoutingRules(available);
  const shared = globalRules.length ? applicableGlobalRules(globalRules, targets, unavailableTargets,
    subRuleTargets, record(graph['rule-providers']), notices) : [];
  const prefix = shared.length ? [...localPrefix, ...compiledRoutingRules(shared)] : localPrefix;
  if (prefix.length) routes.rules = [...prefix, ...baseRules];
  const data = late(applyOverlay(base, routes));
  const generated: Record<string, unknown> = {};
  if (nodeGroups.length) generated['proxy-groups'] = customGroups.definitions;
  const builtIn = compiledBuiltInRuleProviders([...ruleList(data.rules), ...subRuleLines(data['sub-rules'])], profile.id, record(data['rule-providers']));
  if (Object.keys(builtIn).length) generated['rule-providers'] = builtIn;
  if (compiled.targets.length) {
    generated.proxies = compiled.proxies;
    generated['proxy-groups'] = compiled.groups;
    if (Object.keys(compiled.providers).length) generated['proxy-providers'] = compiled.providers;
    if (compiled.fallbackRule) generated.rules = [...ruleList(data.rules), compiled.fallbackRule];
  }
  const effective = applyOverlay(data, generated);
  const {firstHops, exitNodes} = proxyChainSources(graph, chains);
  const effectiveRules = ruleList(effective.rules);
  const baseSource = profile.routingScriptOutput ? '脚本' : '订阅';
  const finalRules = assignFinalRuleIds(effectiveRules.map((raw, index): Omit<FinalRoutingRule, 'enabled' | 'id'> => {
    if (compiled.fallbackRule && index === effectiveRules.length - 1) return {raw, source: '链式代理'};
    if (highRules) return {raw, source: highRules};
    if (index < localPrefix.length) return {raw, source: '本地'};
    if (index < prefix.length) return {raw, source: '全局规则', originId: shared[index - localPrefix.length].id};
    return {raw, source: baseSource};
  }), profile.finalRuleDisables);
  if (highRules) notices.push(`${highRules}中的 rules 替换了前面的规则列表`);
  let providerNames: string[] | undefined;
  const view: RoutingRules = {rules, targets, policyTargets, subscriptionRules, finalRules,
    // 启动、编译覆写只使用 effective；进入规则界面或校验引用时才构造完整的目录选项。
    get providers() {
      return providerNames ??= [...new Set([...Object.keys(record(effective['rule-providers'])).filter(field), ...builtInProviderNames])];
    },
    remoteProviders, chains, chainEntries: firstHops, chainExits: exitNodes, subRuleTargets,
    revision: profile.revision, builtInProviders: builtInRuleProviders,
    nodeGroups: [...subscriptionGroupRows(original), ...customGroups.rows],
    nodeGroupCandidates: routingNodeGroupCandidates(original),
    get preview() {return {...routingPlanDiff(original, effective), finalRules, notices, shadowed: highRules};},
    get providerReferences() {
      // 由最终活动规则计数，并保留被覆写/停用的配置引用，避免用户误删规则集。
      const count = new Map([...remoteProviders, ...builtInRuleProviders].map(provider => [provider.name, 0]));
      const texts = new Set([...effectiveRules, ...compiledRoutingRules(rules.map(rule => ({...rule, enabled: true}))),
        ...baseRules, ...subRuleLines(graph['sub-rules']), ...subRuleLines(original['sub-rules'])]);
      for (const text of texts) {
        for (const name of ruleProviderReferences(text)) {
          if (count.has(name)) count.set(name, count.get(name)! + 1);
        }
      }
      return Object.fromEntries(count);
    }};
  return {base, data, effective, view, chains: compiled, global, custom, routes, generated, prefix, highRules, available};
}

/** 只向内核传最终合成序号；源码变化后因找不到标识而失效的关闭状态不会误关其它规则。 */
export function disabledRoutingIndices(profile: SubscriptionProfile, profiles: readonly SubscriptionProfile[], globalOverride?: string,
  globalRules: readonly RoutingRule[] = [],
): number[] {
  if (!profile.finalRuleDisables?.length) return [];
  return routingDefinition(profile, profiles, globalOverride, false, undefined, globalRules).view.finalRules?.flatMap((rule, index) => rule.enabled ? [] : [index]) ?? [];
}

export function routingRulesFor(profile: SubscriptionProfile, profiles: readonly SubscriptionProfile[] = [], strictChains = false,
  globalOverride?: string, globalRules: readonly RoutingRule[] = [],
): RoutingRules {
  const result = routingDefinition(profile, profiles, globalOverride, strictChains, undefined, globalRules);
  if (strictChains && !result.highRules) checkRoutingReferences(result.available, result.view);
  return result.view;
}

export function checkRoutingReferences(rules: readonly RoutingRule[], source: RoutingRules): void {
  const targets = new Set(source.targets);
  const providers = new Set(source.providers);
  rules.forEach((rule, index) => {
    if (!rule.enabled) return;
    const targetExists = rule.type === 'SUB-RULE'
      ? source.subRuleTargets?.includes(rule.target) : targets.has(rule.target);
    if (!targetExists) throw new ClientError(`第 ${index + 1} 条规则引用的出口或子规则已不存在`, 'INVALID_ROUTE');
    if (rule.type === 'RULE-SET' && !providers.has(rule.value)) {
      throw new ClientError(`第 ${index + 1} 条规则引用的规则集已不存在`, 'INVALID_ROUTE');
    }
  });
}

/** 管理项只在最终配置中合成，原始订阅和自定义覆写保留各自的内容。 */
export function runtimeProfileOverride(profile: SubscriptionProfile, profiles: readonly SubscriptionProfile[] = [], globalOverride?: string,
  observeChains?: (names: readonly string[], syntheticGlobal: boolean, fallbackGroup: string | undefined, localRuleCount: number) => void,
  globalRules: readonly RoutingRule[] = [],
): string | undefined {
  if (!globalRules.length && !globalOverride && !profile.routingScriptOutput && !profile.routingNodeGroups?.length &&
    !profile.routingRules?.length && !profile.remoteRuleProviders?.length && !profile.proxyChains?.length &&
    !profile.config.includes('nodex-preset-') && !profile.customOverride?.includes('nodex-preset-')) return profile.customOverride;
  const {chains, view, available, highRules, routes, global, custom, generated, prefix} = routingDefinition(profile, profiles, globalOverride, false, undefined, globalRules);
  observeChains?.(chains.hiddenProxyNames, !!chains.syntheticGlobal, chains.fallbackRule?.slice('MATCH,'.length), highRules ? 0 : prefix.length);
  if (!highRules) checkRoutingReferences(available, view);
  const hasLate = Object.keys(global).length || Object.keys(custom).length;
  const layers = hasLate ? [routes, global, custom, generated] : [applyOverlay(routes, generated)];
  const active = layers.filter(layer => Object.keys(layer).length);
  if (!active.length) return undefined;
  // 分开传递各层。先删除一个映射、再重建部分键时，压成一份 YAML 会恢复已删除的旧成员。
  return active.map(layer => stringify(layer)).join('---\n');
}

/** 脚本输出在系统设置前作为基础 YAML，订阅原文独立保留。 */
export function runtimeBaseConfig(profile: SubscriptionProfile): string {
  if (!profile.routingScriptOutput) return profile.config;
  return stringify(routingBase(profile, yamlMap(profile.config, true).data));
}

/** 最终配置可编辑原订阅的规则；由分流界面管理的前缀只从该界面修改。 */
export function withoutRoutingPrefix(text: string, rules: readonly string[]): string {
  if (!rules.length) return text;
  const {doc, data} = yamlMap(text, true);
  const lines = data.rules;
  if (!Array.isArray(lines) || rules.some((rule, index) => lines[index] !== rule)) {
    throw new ClientError('请在规则页面修改本地或全局规则，最终配置中仍可编辑其后的订阅规则', 'ROUTING_PREFIX_CHANGED');
  }
  doc.set('rules', doc.createNode(lines.slice(rules.length)));
  return String(doc);
}

/** 编辑最终 YAML 时剔除派生配置，避免把两个管理入口写到同一持久化层。 */
export function editableRoutingConfig(profile: SubscriptionProfile, before: string, after: string, profiles: readonly SubscriptionProfile[] = [],
  globalOverride?: string, globalRules: readonly RoutingRule[] = [],
): [string, string] {
  if (profile.routingScriptOutput) {
    const original = yamlMap(before, true);
    const edited = yamlMap(after, true);
    // 最终配置允许修改与分流无关的字段。通过规则或覆写入口修改托管和脚本生成的部分。
    const derivedKeys = ['proxy-groups', 'rule-providers', 'rules', 'proxy-providers', 'proxies'];
    for (const key of derivedKeys) {
      if (JSON.stringify(original.data[key]) !== JSON.stringify(edited.data[key])) {
        throw new ClientError('请在脚本覆写或节点组中修改生成的分流配置', 'ROUTING_MANAGED_CHANGED');
      }
      original.doc.delete(key);
      edited.doc.delete(key);
    }
    return [String(original.doc), String(edited.doc)];
  }
  if (!globalRules.length && !globalOverride && !profile.customOverride && !profile.remoteRuleProviders?.length && !profile.proxyChains?.length &&
    !profile.routingNodeGroups?.length && !profile.routingRules?.some(rule => rule.value.includes('nodex-preset-')) &&
    !profile.config.includes('nodex-preset-')) {
    const prefix = compiledRoutingRules(readStoredRoutingRules(profile.routingRules));
    return [withoutRoutingPrefix(before, prefix), withoutRoutingPrefix(after, prefix)];
  }
  const {data, chains, view, prefix, highRules, global, custom, generated} = routingDefinition(profile, profiles, globalOverride, false, undefined, globalRules);
  const pair = highRules ? [before, after] as [string, string]
    : [withoutRoutingPrefix(before, prefix), withoutRoutingPrefix(after, prefix)] as [string, string];
  const managedGroups = new Set(profile.routingNodeGroups?.map(group => group.name));
  const presets = Object.keys(record(generated['rule-providers']));
  if (!profile.remoteRuleProviders?.length && !profile.proxyChains?.some(chain => chain.enabled) && !managedGroups.size && !presets.length) return pair;
  const remote = view.remoteProviders ?? [];
  const [original, edited] = pair.map(text => yamlMap(text, true));
  function ensureUnchanged(previous: unknown, current: unknown) {
    if (JSON.stringify(previous) !== JSON.stringify(current)) {
      throw new ClientError('请在节点页编辑链式代理，在规则页编辑远程规则集', 'ROUTING_MANAGED_CHANGED');
    }
  }
  for (const name of presets) {
    ensureUnchanged(record(original.data['rule-providers'])[name], record(edited.data['rule-providers'])[name]);
    for (const side of [original, edited]) side.doc.deleteIn(['rule-providers', name]);
  }
  if (managedGroups.size) {
    const list = (value: unknown) => Array.isArray(value) ? value : [];
    const managed = (value: unknown) => managedGroups.has(String(record(value).name));
    ensureUnchanged(list(original.data['proxy-groups']).filter(managed), list(edited.data['proxy-groups']).filter(managed));
    for (const side of [original, edited]) {
      side.doc.set('proxy-groups', side.doc.createNode(list(side.data['proxy-groups']).filter(group => !managed(group))));
    }
  }
  for (const [key, names] of [
    ['rule-providers', remote.map(provider => provider.name)],
    ['proxy-providers', Object.keys(chains.providers)],
  ] as const) {
    for (const name of names) {
      if (key === 'rule-providers' && [global, custom].some(layer => layer[key] === null || owns(record(layer[key]), name))) continue;
      ensureUnchanged(record(original.data[key])[name], record(edited.data[key])[name]);
      for (const side of [original, edited]) side.doc.deleteIn([key, name]);
    }
  }
  if (chains.fallbackRule) {
    for (const side of [original, edited]) {
      if (!Array.isArray(side.data.rules) || side.data.rules.at(-1) !== chains.fallbackRule) {
        throw new ClientError('链式代理生成的默认出口无法在此处修改', 'ROUTING_MANAGED_CHANGED');
      }
      side.doc.set('rules', side.doc.createNode(side.data.rules.slice(0, -1)));
    }
  }
  const managed = new Set(chains.normalizedGroups.filter(name => !managedGroups.has(name)));
  if (managed.size) {
    const groups = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
    const forName = (list: unknown[], name: string) => list.filter(group => record(group).name === name);
    const sourceGroups = groups(data['proxy-groups']);
    const originalGroups = groups(original.data['proxy-groups']).filter(group => !managedGroups.has(String(record(group).name)));
    const editedGroups = groups(edited.data['proxy-groups']).filter(group => !managedGroups.has(String(record(group).name)));
    for (const name of managed) ensureUnchanged(forName(originalGroups, name), forName(editedGroups, name));
    for (const [side, input] of [[original, originalGroups], [edited, editedGroups]] as const) {
      const result = input.flatMap(group => {
        const name = record(group).name;
        return typeof name === 'string' && managed.has(name) ? forName(sourceGroups, name) : [group];
      });
      side.doc.set('proxy-groups', side.doc.createNode(result));
    }
  }
  if (chains.targets.length) {
    const names = new Set([...chains.targets, ...chains.hiddenProxyNames]);
    const selected = (value: unknown): unknown[] =>
      Array.isArray(value) ? value.filter(node => names.has(String(record(node).name))) : [];
    ensureUnchanged(selected(original.data.proxies), selected(edited.data.proxies));
    for (const side of [original, edited]) {
      if (Array.isArray(side.data.proxies)) {
        side.doc.set('proxies', side.doc.createNode(side.data.proxies.filter(node => !names.has(String(record(node).name)))));
      }
    }
  }
  return [String(original.doc), String(edited.doc)];
}
