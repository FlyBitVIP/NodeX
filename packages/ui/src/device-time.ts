/**
 * 原生时间使用带时区的 RFC3339Nano，面板及订阅头也会返回 Unix 秒或毫秒。
 * 统一换为同一时刻，再交给设备默认区域和时区格式化；存储和网络值保留原样。
 */
export function nativeTimestamp(value: unknown): number {
  if (typeof value === 'number' || (typeof value === 'string' && /^-?\d{10,13}$/.test(value))) {
    const number = Number(value);
    return Math.abs(number) < 1e10 ? number * 1000 : number;
  }
  if (typeof value !== 'string' || !value.trim()) return NaN;
  return Date.parse(value.trim().replace(/\.(\d+)(?=Z$|[+-]\d{2}:\d{2}$)/i,
    (_, fraction: string) => `.${fraction.padEnd(3, '0').slice(0, 3)}`));
}

export function date(value: unknown, withTime = true): string {
  const local = new Date(nativeTimestamp(value));
  if (!Number.isFinite(local.getTime())) return '—';
  return withTime ? local.toLocaleString() : local.toLocaleDateString();
}

export function recordTime(value: unknown): string {
  const local = new Date(nativeTimestamp(value));
  return Number.isFinite(local.getTime()) ? local.toLocaleTimeString() : '—';
}

/** 订阅只显示已过去的整分钟、整小时或整天。下一次刷新只在显示值变化时安排。 */
export function subscriptionAge(value: unknown, now = Date.now()): {label: string; refreshAt?: number} {
  const updatedAt = nativeTimestamp(value);
  if (!Number.isFinite(updatedAt)) return {label: '—'};
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const elapsed = Math.max(0, now - updatedAt);
  if (elapsed < minute) return {label: '刚刚', refreshAt: updatedAt + minute};
  const [unit, suffix] = elapsed < hour ? [minute, '分钟'] as const
    : elapsed < day ? [hour, '小时'] as const : [day, '天'] as const;
  const count = Math.floor(elapsed / unit);
  return {label: `更新于${count}${suffix}前`, refreshAt: updatedAt + (count + 1) * unit};
}
