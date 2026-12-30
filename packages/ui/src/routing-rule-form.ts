import {
  CLIENT_LIMITS, COMPOUND_RULE_TYPES, NO_RESOLVE_RULE_TYPES, ROUTING_RULE_TYPES,
  type RemoteRuleProvider, type RoutingRule, type RoutingRules, type RoutingRuleType,
} from '@nodex/contracts';
import {routingTargetChoices} from './routing-flow';

const simpleTypes = ROUTING_RULE_TYPES.filter(type => !COMPOUND_RULE_TYPES.has(type));
export const protocols = ['tcp', 'udp'].map(value => ({value, label: value.toUpperCase()}));

/** 已有复合规则可继续编辑其类型，新建规则只显示常用类型。 */
export function ruleTypeChoices(original: RoutingRuleType) {
  return COMPOUND_RULE_TYPES.has(original) ? [original, ...simpleTypes] : simpleTypes;
}

export function ruleValueLimit(type: RoutingRuleType) {
  return COMPOUND_RULE_TYPES.has(type) ? CLIENT_LIMITS.compoundRuleLength : 254;
}

/** 表单检查已去除首尾空白的输入。复合条件允许内部逗号，完整语法由内核校验。 */
export function validRuleValue(type: RoutingRuleType, value: string, providers: readonly string[]) {
  if (type === 'RULE-SET') return providers.includes(value);
  if (type === 'NETWORK') return protocols.some(item => item.value === value);
  if (!value || /[\x00-\x1f]/u.test(value)) return false;
  if (COMPOUND_RULE_TYPES.has(type)) return value.startsWith('(') && value.endsWith(')');
  return !value.includes(',');
}

/** 纯域名规则集没有 IP 匹配阶段，因此不展示“仅匹配已知 IP”。 */
export function canSkipResolution(type: RoutingRuleType, value: string, behavior?: RemoteRuleProvider['behavior']) {
  if (type === 'RULE-SET') return !!value && behavior !== 'domain';
  return NO_RESOLVE_RULE_TYPES.has(type);
}

/** 切换匹配类型时只更新关联字段，保留规则 ID、启用状态等其他草稿内容。 */
export function ruleTypePatch(draft: RoutingRule, next: RoutingRuleType, snapshot: RoutingRules) {
  let value = draft.value;
  if (next === 'NETWORK') value = 'tcp';
  else if (draft.type === 'NETWORK' || next === 'RULE-SET' || draft.type === 'RULE-SET'
    || COMPOUND_RULE_TYPES.has(next) || COMPOUND_RULE_TYPES.has(draft.type)) value = '';

  // 子规则名称与普通策略组使用不同的候选列表，跨列表切换时才重选出口。
  let target = draft.target;
  if (next === 'SUB-RULE') target = snapshot.subRuleTargets?.[0] ?? '';
  else if (draft.type === 'SUB-RULE') target = routingTargetChoices(snapshot)[0] ?? '';

  return {type: next, value, target, noResolve: NO_RESOLVE_RULE_TYPES.has(next) && draft.noResolve || undefined};
}
