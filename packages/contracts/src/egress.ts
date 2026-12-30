import type {ProxyGroup} from './index';

/** 目标明确时只提取出口依赖的组选择，否则使用完整路由身份。
 * 界面和客户端共用此指纹，计算过程不改变自动组选择。
 * 节点的 dialer-proxy 等依赖由原生端在查询和提交结果时核验。
 */
export function egressSelections(groups: readonly ProxyGroup[], target?: string): Array<[string, string, string[]?]> {
  if (!target) return groups.map(item => [item.name, item.now] as [string, string]).sort((a, b) => a[0].localeCompare(b[0]));
  const byName = new Map(groups.map(item => [item.name, item]));
  const visited = new Set<string>();
  const result: Array<[string, string, string[]?]> = [];
  const visit = (name: string) => {
    if (visited.has(name)) return;
    visited.add(name);
    const group = byName.get(name);
    if (!group) return;
    if (['LoadBalance', 'Relay'].includes(group.type) || !group.now) {
      result.push([name, group.now, [...group.all]]);
      group.all.forEach(visit);
    } else {
      result.push([name, group.now]);
      visit(group.now);
    }
  };
  visit(target);
  return result.sort((a, b) => a[0].localeCompare(b[0]));
}
