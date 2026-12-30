import type {SubscriptionProfile} from '@nodex/contracts';
import {record} from './native';

const times = ['lastCheckAt', 'updatedAt'] as const;
const usage = ['upload', 'download', 'total', 'expire'] as const;
const allowed = new Set<string>([...times, ...usage]);

/** 仅检查时间和流量变化可走小记录。来源、账号能力、配置或其他任何字段变化仍保存完整记录。 */
export function refreshSummaryOnly(previous: SubscriptionProfile, next: SubscriptionProfile) {
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)] as (keyof SubscriptionProfile)[]);
  for (const key of keys) {
    if (previous[key] !== next[key] && (!allowed.has(key) || next[key] === undefined)) return false;
  }
  return true;
}

export function refreshSummaries(profiles: SubscriptionProfile[]) {
  return profiles.filter(profile => profile.url && profile.lastCheckAt).map(
    ({id, revision, lastCheckAt, updatedAt, upload, download, total, expire}) =>
      ({id, revision, lastCheckAt, updatedAt, upload, download, total, expire}),
  );
}

/** 外层存储代次已核对。仅应用同一订阅、同一版本的数值和时间，禁止合并未知字段。 */
export function applyRefreshSummaries(profiles: SubscriptionProfile[], summaries: unknown) {
  if (!Array.isArray(summaries)) return profiles;
  const byId = new Map(summaries.map(item => {
    const value = record(item);
    return [value.id, value];
  }));
  return profiles.map(profile => {
    const value = byId.get(profile.id);
    if (!profile.url || !value || value.revision !== profile.revision) return profile;
    const next = {...profile};
    for (const key of times) {
      const datetime = value[key];
      if (typeof datetime === 'string' && Number.isFinite(Date.parse(datetime))) next[key] = datetime;
    }
    for (const key of usage) {
      const amount = value[key];
      if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) next[key] = amount;
    }
    return next;
  });
}
