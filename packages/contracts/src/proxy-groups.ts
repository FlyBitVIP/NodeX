import type {ProxyGroup} from './index';

// Mihomo 内置出站标识，静态预览优先匹配配置中实际定义的组和节点。
const builtIns = new Map([
  ['DIRECT', 'Direct'], ['REJECT', 'Reject'], ['REJECT-DROP', 'RejectDrop'],
  ['COMPATIBLE', 'Compatible'], ['PASS', 'Pass'], ['PASS-RULE', 'PassRule'],
]);

export function builtInProxyType(name: string): string | undefined {
  return builtIns.get(name);
}

/** 按组类型生成静态预览，缺少 selectable 时根据类型判断可选择性。 */
export function supportsProxyGroupSelection(type: string): boolean {
  return type === 'Selector' || type === 'URLTest' || type === 'Fallback';
}

export function canSelectProxyGroupMember(group: ProxyGroup): boolean {
  return group.selectable ?? supportsProxyGroupSelection(group.type);
}
