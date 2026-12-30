import {egressSelections, type CoreSnapshot, type EgressResult} from '@nodex/contracts';

/** 首页按实际选中节点复用完整出口结果，内核代次、接管开关和无关策略组不参与匹配。
 * 展示缓存仅适用于已完成的测量，进行中的查询由客户端和内核核对路由。 */
export function homeEgressIdentity(
  core: Pick<CoreSnapshot, 'groups' | 'nodes' | 'revision' | 'profileId'>, target?: string,
) {
  const groups = new Map(core.groups.map(group => [group.name, group]));
  const nodes = new Map(core.nodes.map(node => [node.name, node]));
  const path: unknown[] = [core.profileId, core.revision];
  const seen = new Set<string>();
  let name = target;
  while (name) {
    if (seen.has(name)) {
      path.push(['cycle', name]);
      break;
    }
    seen.add(name);
    const group = groups.get(name);
    if (group) {
      // 规则组和 GLOBAL 可以通过不同父组指向同一个节点。多出口组则保留全部选择依赖。
      if (!group.now || group.type === 'LoadBalance' || group.type === 'Relay') {
        path.push([group.type, egressSelections(core.groups, name)]);
        break;
      }
      name = group.now;
      continue;
    }
    const node = nodes.get(name);
    path.push([name, node?.type, node?.providerName]);
    name = node?.dialerProxy;
  }
  if (!target) path.push(egressSelections(core.groups));
  return JSON.stringify(path);
}

export interface HomeMeasurement {
  identity: string;
  result: EgressResult;
  expires: number;
}

// 首页重挂、切换接管方式或直连模式都不覆盖另一条路径的结果。两份缓存分别到期，
// 仅保存在当前客户端内存中，每次换代理节点仍需重新确认出口。
export const homeMeasurements = {
  direct: new WeakMap<object, HomeMeasurement>(),
  proxy: new WeakMap<object, HomeMeasurement>(),
};
