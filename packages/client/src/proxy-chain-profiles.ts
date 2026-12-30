import type {ProxyChainView, SubscriptionProfile} from '@nodex/contracts';
import {record} from './native';
import {previewOverlay, yamlMap} from './profile-overlay';
import {compiledProxyChains, proxyChainSources, readStoredProxyChains, subscriptionProxyChains} from './proxy-chains';

type Mapping = Record<string, unknown>;

function effectiveProfileData(profile: SubscriptionProfile, globalOverride?: string): Mapping {
  const base = previewOverlay(yamlMap(profile.config, true).data, globalOverride, true);
  return previewOverlay(base, profile.customOverride, true);
}

/** 外部订阅只提供节点定义，不继承它的规则、系统选项或 DNS。 */
export function chainDependencyIds(profile: SubscriptionProfile): string[] {
  const ids = new Set<string>();
  for (const chain of readStoredProxyChains(profile.proxyChains)) {
    if (!chain.enabled) continue;
    for (const id of [chain.firstHopProfileId, chain.exitProfileId]) {
      if (id && id !== profile.id) ids.add(id);
    }
  }
  return [...ids];
}

export function compileProfileChains(profile: SubscriptionProfile, data: Mapping, profiles: readonly SubscriptionProfile[], strict = false,
  globalOverride?: string,
) {
  const sourceProfiles = new Map<string, Mapping>();
  for (const id of chainDependencyIds(profile)) {
    const source = profiles.find(item => item.id === id);
    if (!source) continue;
    try {sourceProfiles.set(id, effectiveProfileData(source, globalOverride));}
    catch (error) {if (strict) throw error;}
  }
  return compiledProxyChains(data, readStoredProxyChains(profile.proxyChains), {profileId: profile.id, sourceProfiles, strict,
    fixedGroups: new Set(profile.routingNodeGroups?.map(group => group.name))});
}

export function proxyChainView(profile: SubscriptionProfile, profiles: readonly SubscriptionProfile[], globalOverride?: string): ProxyChainView {
  const chains = readStoredProxyChains(profile.proxyChains);
  const base = effectiveProfileData(profile, globalOverride);
  const compiled = compileProfileChains(profile, base, profiles, false, globalOverride);
  const names = (items: unknown) => Array.isArray(items)
    ? items.flatMap(item => typeof record(item).name === 'string' ? [record(item).name as string] : []) : [];
  return {
    chains,
    subscriptionChains: subscriptionProxyChains(base),
    targets: [...new Set([...names(base.proxies), ...names(base['proxy-groups']), ...Object.keys(record(base['proxy-providers']))])],
    profiles: profiles.flatMap(item => {
      try {
        const data = item.id === profile.id ? base : effectiveProfileData(item, globalOverride);
        const {firstHops, exitNodes} = proxyChainSources(data, item.id === profile.id
          ? chains.filter(chain => !Object.prototype.hasOwnProperty.call(compiled.unavailable, chain.id)) : []);
        return [{id: item.id, name: item.name, nodes: exitNodes, entries: item.id === profile.id ? firstHops : exitNodes}];
      } catch {return [];}
    }),
    unavailable: compiled.unavailable,
  };
}
