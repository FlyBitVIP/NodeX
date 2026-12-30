import {builtInProxyType, supportsProxyGroupSelection, type ProfilePreview, type ProxyGroup, type ProxyGroupMember, type ProxyNode, type SubscriptionProfile} from '@nodex/contracts';
import {parseDocument} from 'yaml';
import {record} from './native';
import {previewOverlay} from './profile-overlay';
import {previewGroupFilter, providerPreview} from './preview-filters';
import {chainDependencyIds} from './proxy-chain-profiles';
import {routingDefinition} from './routing';
import {notePreviewTLS} from './subscriptions';

const groupTypes = new Map([['select', 'Selector'], ['url-test', 'URLTest'], ['fallback', 'Fallback'], ['load-balance', 'LoadBalance'], ['relay', 'Relay']]);
const rows = (value: unknown) => Array.isArray(value) ? value.map(record) : [];
const namesIn = (value: unknown) => Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : [];
const nameAndType = (row: Record<string, unknown>): row is typeof row & {name: string; type: string} =>
  typeof row.name === 'string' && typeof row.type === 'string';

interface PreviewPlan {
  base: ProfilePreview;
  staticTypes: Map<string, {type: string; dialer?: string}>;
}

// 路由层按不可变引用和配置原文判断是否需要重建。仅节点选择变化时无需重复解码 YAML、
// 合成链路或执行过滤。弱键随订阅释放，缓存不保存语法树或展开后的节点凭据。
const plans = new WeakMap<SubscriptionProfile, {inputs: unknown[]; plan: PreviewPlan}>();

export function profilePreview(profile: SubscriptionProfile, selections: Record<string, string> = {},
  profiles: readonly SubscriptionProfile[] = [], globalOverride?: string,
): ProfilePreview {
  const inputs: unknown[] = [profile.id, profile.revision, profile.config, profile.customOverride, globalOverride,
    profile.routingScriptOutput, profile.routingNodeGroups, profile.routingRules, profile.remoteRuleProviders,
    profile.proxyChains, profile.finalRuleDisables];
  try {
    for (const id of chainDependencyIds(profile)) {
      const source = profiles.find(item => item.id === id);
      inputs.push(id, source?.revision, source?.config, source?.customOverride);
    }
  } catch {
    // 本地配置损坏时使用空预览，依赖检查仍可继续。
    return {profileId: profile.id, revision: profile.revision, nodes: [], groups: [], providerPending: false};
  }
  const cached = plans.get(profile);
  if (cached && cached.inputs.length === inputs.length && inputs.every((value, index) => cached.inputs[index] === value)) {
    return project(cached.plan, selections);
  }
  const plan = preparePreview(profile, profiles, globalOverride);
  plans.set(profile, {inputs, plan});
  return project(plan, selections);
}

/** 静态预览仅包含名称、协议和组成员，不包含凭据或未下载的 provider。 */
function preparePreview(profile: SubscriptionProfile, profiles: readonly SubscriptionProfile[], globalOverride?: string): PreviewPlan {
  const empty: ProfilePreview = {profileId: profile.id, revision: profile.revision, nodes: [], groups: [], providerPending: false};
  try {
    const document = parseDocument(profile.config, {uniqueKeys: true, merge: true});
    if (document.errors.length) return {base: empty, staticTypes: new Map()};
    const original = record(document.toJS({maxAliasCount: 40}));
    notePreviewTLS(profile, original);
    const managed = globalOverride || profile.routingScriptOutput || profile.routingNodeGroups?.length ||
      profile.routingRules?.length || profile.remoteRuleProviders?.length || profile.proxyChains?.length;
    const routing = managed ? routingDefinition(profile, profiles, globalOverride, false, original) : undefined;
    const config = routing?.effective ?? previewOverlay(original, profile.customOverride, true);
    const compiled = routing?.chains;
    const providers = record(config['proxy-providers']);
    const staticNodes = rows(config.proxies).filter(nameAndType);
    const staticNames = staticNodes.map(node => node.name);
    const rawNodes = [...staticNodes];
    const providerMembers = new Map<string, string[]>();
    for (const [name, value] of Object.entries(providers)) {
      const provider = record(value);
      const payload = providerPreview(provider, rows(provider.payload).filter(nameAndType));
      providerMembers.set(name, payload.map(node => node.name));
      for (const node of payload) rawNodes.push(node);
      if (provider.type !== 'inline') empty.providerPending = true;
    }
    const groupRows = rows(config['proxy-groups']).filter(nameAndType);
    const groupByName = new Map(groupRows.map(group => [group.name, groupTypes.get(group.type) ?? group.type]));
    const hidden = new Set(compiled?.hiddenProxyNames);
    const nodeByName = new Map<string, typeof rawNodes[number]>();
    for (const node of rawNodes) {
      if (!nodeByName.has(node.name)) nodeByName.set(node.name, node);
    }
    const describe = (name: string): ProxyGroupMember | undefined => {
      const groupType = groupByName.get(name);
      if (groupType) return {name, type: groupType, kind: 'group'};
      const node = nodeByName.get(name);
      if (node && !hidden.has(name)) return {name, type: node.type, kind: 'node'};
      const builtIn = builtInProxyType(name);
      if (builtIn) return {name, type: builtIn, kind: 'builtin'};
    };
    const customMembership = new Map(profile.routingNodeGroups?.map(group => [group.name, new Set(group.nodes)]));
    const sortedProviders = [...providerMembers.keys()].sort();
    const firstManualGroup = new Map<string, string>();
    const groups: ProxyGroup[] = groupRows.map(group => {
      const included = group['include-all'] === true || group['include-all-proxies'] === true ? staticNames : [];
      const providers = group['include-all'] === true || group['include-all-providers'] === true ? sortedProviders : namesIn(group.use);
      const custom = customMembership.get(group.name);
      const fromProviders = providers.map(name => {
        const items = providerMembers.get(name) ?? [];
        return custom ? items.filter(name => custom.has(name)) : items;
      });
      const listed = previewGroupFilter(group, namesIn(group.proxies), included, fromProviders);
      const members: ProxyGroupMember[] = [];
      for (const name of listed.names) {
        const member = describe(name);
        if (member && !listed.excluded(name, member.type)) members.push(member);
      }
      const all = members.map(member => member.name);
      const type = groupByName.get(group.name)!;
      const selectable = supportsProxyGroupSelection(type);
      if (type === 'Selector') for (const name of all) if (!firstManualGroup.has(name)) firstManualGroup.set(name, group.name);
      return {name: group.name, type, now: '', all, members, selectable,
        source: group.name === 'GLOBAL' && compiled?.syntheticGlobal ? 'internal' : 'subscription'};
    });
    const nodes: ProxyNode[] = [];
    for (const {name, type, 'dialer-proxy': dialer} of nodeByName.values()) {
      if (hidden.has(name)) continue;
      nodes.push({name, type, group: firstManualGroup.get(name),
        ...(typeof dialer === 'string' && dialer ? {dialerProxy: dialer} : {})});
    }
    // 隐藏的跨订阅入口和内联 provider 同样参与协议解析，仅缓存类型和依赖名称。
    const staticTypes: PreviewPlan['staticTypes'] = new Map();
    for (const {name, type, 'dialer-proxy': dialer} of nodeByName.values()) {
      staticTypes.set(name, {type, dialer: typeof dialer === 'string' ? dialer : undefined});
    }
    return {staticTypes, base: {...empty, nodes, groups,
      ...(compiled?.hiddenProxyNames.length ? {internalProxyNames: compiled.hiddenProxyNames} : {}),
      ...(compiled?.targets.length ? {localChainNames: compiled.targets} : {})}};
  } catch {return {base: empty, staticTypes: new Map()};}
}

function project({base, staticTypes}: PreviewPlan, selections: Record<string, string>): ProfilePreview {
  const selectedGroup = new Map<string, string>();
  const groups = base.groups.map(group => {
    const desired = Object.hasOwn(selections, group.name) ? selections[group.name] : undefined;
    // 自动组只有用户预选时才显示一个成员，首次连接仍由内核按策略挑选。
    const now = group.selectable && desired && group.all.includes(desired) ? desired : group.type === 'Selector' ? group.all[0] ?? '' : '';
    if (now && !selectedGroup.has(now)) selectedGroup.set(now, group.name);
    return {...group, now};
  });
  const groupsByName = new Map(groups.map(group => [group.name, group]));
  // 前置策略组有明确选中项时展示该节点的协议，否则保留策略组类型。跨订阅拨号节点可用于解析协议，仍不进入节点列表。
  function dialerProtocol(name: string): string | undefined {
    const visited = new Set<string>();
    while (!visited.has(name)) {
      visited.add(name);
      const group = groupsByName.get(name);
      if (group) {
        if (!group.now || group.type === 'LoadBalance' || group.type === 'Relay' ||
            !group.members?.some(member => member.name === group.now)) return group.type;
        name = group.now;
        continue;
      }
      const node = staticTypes.get(name);
      if (!node?.dialer) return node?.type ?? builtInProxyType(name);
      name = node.dialer;
    }
    return undefined;
  }
  const nodes = base.nodes.map(node => ({...node, group: selectedGroup.get(node.name) ?? node.group, selected: selectedGroup.has(node.name),
    ...(node.dialerProxy ? {dialerProtocol: dialerProtocol(node.dialerProxy)} : {})}));
  return {...base, nodes, groups};
}
