import type {FinalRoutingRule, RoutingRuleHit} from '@nodex/contracts';
import {ClientError, record} from './native';

const ruleSources = new Set(['本地', '全局规则', '订阅', '全局覆写', '自定义覆写', '链式代理', '托管', '脚本', '共享']);

/** 键由来源、原始文本和同组出现次数组成。相同文本的两条规则也能独立控制。 */
export function readFinalRuleDisables(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ClientError('最终规则开关格式无效', 'INVALID_ROUTE');
  const result = new Set<string>();
  for (const key of value) {
    if (typeof key !== 'string') throw new ClientError('最终规则标识无效', 'INVALID_ROUTE');
    let parsed: unknown;
    try {parsed = JSON.parse(key);} catch {throw new ClientError('最终规则标识无效', 'INVALID_ROUTE');}
    if (!Array.isArray(parsed) || (parsed.length !== 3 && parsed.length !== 4) || !ruleSources.has(parsed[0]) || typeof parsed[1] !== 'string' ||
        !Number.isSafeInteger(parsed[2]) || parsed[2] < 0 || parsed.length === 4 && (typeof parsed[3] !== 'string' || !/^[\w-]{1,128}$/.test(parsed[3])) ||
        JSON.stringify(parsed) !== key) {
      throw new ClientError('最终规则标识无效', 'INVALID_ROUTE');
    }
    result.add(key);
  }
  return [...result];
}

export function assignFinalRuleIds(lines: Array<Omit<FinalRoutingRule, 'id' | 'enabled'>>, disabled: unknown): FinalRoutingRule[] {
  const disallowed = new Set(readFinalRuleDisables(disabled));
  const occurrences = new Map<string, number>();
  return lines.map(line => {
    const identity = JSON.stringify([line.source, line.raw, ...(line.originId ? [line.originId] : [])]);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    const id = JSON.stringify([line.source, line.raw, occurrence, ...(line.originId ? [line.originId] : [])]);
    return {...line, id, enabled: !disallowed.has(id)};
  });
}

export function routingRuleHit(value: unknown, expectedIndex: number): RoutingRuleHit {
  const item = record(value);
  if (item.index !== expectedIndex || typeof item.disabled !== 'boolean' || typeof item.hits !== 'string' ||
      !/^(0|[1-9][0-9]{0,19})$/.test(item.hits)) {
    throw new ClientError('内核返回的规则统计无效', 'RULE_RESPONSE');
  }
  return {index: expectedIndex, disabled: item.disabled, hits: item.hits};
}
