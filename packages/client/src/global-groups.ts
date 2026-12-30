import type {CoreSnapshot, ProxyGroup} from '@nodex/contracts';
import {ClientError} from './native';

/** 只检查当前运行图，不修改订阅，也不展开自动组的 Now 为固定选择。 */
export function validateGlobalGroup(core: CoreSnapshot, name: string): ProxyGroup {
  if (core.state !== 'running') throw new ClientError('请先连接后选择全局出口分组', 'NOT_RUNNING');
  const global = core.groups.find(group => group.name === 'GLOBAL');
  const target = core.groups.find(group => group.name === name && group.source !== 'internal');
  if (!global || global.type !== 'Selector') throw new ClientError('当前 GLOBAL 策略组不支持手动选择出口分组', 'INVALID_GLOBAL_GROUP');
  if (!target || name === 'GLOBAL' || !global.all.includes(name)) throw new ClientError('当前全局策略组不包含这个订阅分组，未修改全局出口', 'INVALID_GLOBAL_GROUP');
  const byName = new Map(core.groups.map(group => [group.name, group]));
  const visited = new Set<string>();
  const pending = [name];
  // 检查所有候选分支，防止自动选择或故障切换后形成指向 GLOBAL 的环路。
  while (pending.length) {
    const current = pending.pop()!;
    if (current === 'GLOBAL') throw new ClientError('该分组可引用 GLOBAL，设为全局出口会形成循环，未修改当前选择', 'GLOBAL_GROUP_CYCLE');
    if (visited.has(current)) continue;
    visited.add(current);
    const group = byName.get(current);
    if (group) pending.push(...group.all);
  }
  return global;
}
