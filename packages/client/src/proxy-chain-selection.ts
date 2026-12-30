import type {CoreSnapshot, ProxyChain, SubscriptionProfile} from '@nodex/contracts';

/** 用稳定 ID 对照已运行与待应用的链路，同时考虑引用它作为前置的同订阅链路。 */
export function changedChainNames(previous: SubscriptionProfile, next: SubscriptionProfile): Set<string> {
  const before = previous.proxyChains ?? [];
  const after = new Map((next.proxyChains ?? []).map(chain => [chain.id, chain]));
  const names = new Set<string>();
  for (const chain of before) {
    const updated = after.get(chain.id);
    if (!chain.enabled || JSON.stringify(chain) === JSON.stringify(updated)) continue;
    names.add(chain.name);
    if (updated?.enabled) names.add(updated.name);
  }
  for (;;) {
    const count = names.size;
    for (const chain of before) {
      if (chain.enabled && (!chain.firstHopProfileId || chain.firstHopProfileId === previous.id) && names.has(chain.firstHop)) names.add(chain.name);
    }
    if (names.size === count) return names;
  }
}

export function renamedChains(before: readonly ProxyChain[] = [], after: readonly ProxyChain[] = []): Map<string, string> {
  const names = new Map(after.filter(chain => chain.enabled).map(chain => [chain.id, chain.name]));
  const renames = new Map<string, string>();
  for (const chain of before) {
    const name = names.get(chain.id);
    if (chain.enabled && name && name !== chain.name) renames.set(chain.name, name);
  }
  return renames;
}

/** 跟随运行快照的实际组选项；负载均衡组可能同时使用多个分支。 */
export function selectionUsesChains(core: CoreSnapshot, roots: readonly string[], names: ReadonlySet<string>): boolean {
  if (!names.size) return false;
  const groups = new Map(core.groups.map(group => [group.name, group]));
  const visited = new Set<string>();
  const pending = [...roots];
  while (pending.length) {
    const name = pending.pop()!;
    if (names.has(name)) return true;
    if (visited.has(name)) continue;
    visited.add(name);
    const group = groups.get(name);
    if (group?.type === 'LoadBalance') pending.push(...group.all);
    else if (group?.now && group.all.includes(group.now)) pending.push(group.now);
  }
  return false;
}

export function routeUsesChains(core: CoreSnapshot, names: ReadonlySet<string>, mode = core.mode): boolean {
  if (mode === core.mode && core.connections.some(connection => connection.outbound && names.has(connection.outbound))) return true;
  if (mode === 'direct') return false;
  const roots = mode === 'global' ? ['GLOBAL'] : core.groups.filter(group => group.name !== 'GLOBAL').map(group => group.name);
  return selectionUsesChains(core, roots, names);
}
