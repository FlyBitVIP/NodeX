import {bytes} from './model';
import {nativeTimestamp} from './device-time';

/** 历史取该连接累计的两个方向，仅在两项都有记录时统计总流量。 */
export function requestTraffic(row: Record<string, unknown>): string {
  const {upload, download} = row;
  return typeof upload === 'number' && typeof download === 'number' && upload >= 0 && download >= 0
    ? bytes(upload + download) : '—';
}

export function connectionAge(startedAt: string, sampledAt: number): string {
  const age = sampledAt - nativeTimestamp(startedAt);
  if (!Number.isFinite(age)) return '—';
  const seconds = Math.max(0, Math.floor(age / 1000));
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  return `${Number((seconds / 3600).toFixed(1))} h`;
}
