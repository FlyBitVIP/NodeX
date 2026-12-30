/**
 * 比较原生 JSON 记录，不序列化整份快照或配置。
 * 键是否存在也属于数据：删除字段和保留值为 undefined 的字段不能混为一谈。
 */
function equalRecord(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && Array.isArray(right) && left.length !== right.length) return false;
  const leftObject = left as Record<string, unknown>;
  const rightObject = right as Record<string, unknown>;
  const keys = Object.keys(leftObject);
  if (keys.length !== Object.keys(rightObject).length) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(rightObject, key) || !equalRecord(leftObject[key], rightObject[key])) return false;
  }
  return true;
}

/**
 * 以名称匹配节点或分组；完全相同的记录复用旧引用，保持下一份数据的顺序。
 * 输入始终只读，全部条目及顺序未变时连数组本身也复用，减少每秒快照的界面更新。
 */
export function shareNamedList<T extends {name: string}>(previous: T[], next: T[]): T[] {
  if (previous === next) return previous;
  // 流量快照通常按订阅顺序带回完全相同的节点。先顺序比较，
  // 仅从首个差异建立索引，避免每次采样都为全部节点分配桶和新数组。
  const commonLength = Math.min(previous.length, next.length);
  let start = 0;
  while (start < commonLength && equalRecord(previous[start], next[start])) start++;
  if (start === previous.length && start === next.length) return previous;
  const result = previous.slice(0, start);
  const byName = new Map<string, T[]>();
  for (let index = start; index < previous.length; index++) {
    const item = previous[index];
    const bucket = byName.get(item.name);
    if (bucket) bucket.push(item);
    else byName.set(item.name, [item]);
  }
  for (let index = start; index < next.length; index++) {
    const item = next[index];
    const bucket = byName.get(item.name);
    const match = bucket?.findIndex(candidate => equalRecord(candidate, item)) ?? -1;
    // 重名也只消费一个旧条目，不能用同一个记录覆盖下一份数据里的另一行。
    result.push(match < 0 ? item : bucket!.splice(match, 1)[0]);
  }
  return result;
}
