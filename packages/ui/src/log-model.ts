import type {ClientState} from '@nodex/contracts';
import {nativeTimestamp} from './device-time';

/** 展示筛选独立于内核的采集等级；切换筛选不会改变采集设置或删除记录。 */
export const LOG_LEVEL_FILTERS = [
  {value: 'debug', label: '调试'},
  {value: 'info', label: '信息'},
  {value: 'warning', label: '警告'},
  {value: 'error', label: '错误'},
] as const;

export type LogLevelFilter = typeof LOG_LEVEL_FILTERS[number]['value'] | 'all' | 'unknown';
type LogLevel = Exclude<LogLevelFilter, 'all'>;
type LogRecord = ClientState['logs'][number];

function logLevel(value: unknown): LogLevel {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (normalized === 'warn') return 'warning';
  return normalized === 'debug' || normalized === 'info' || normalized === 'warning' || normalized === 'error' ? normalized : 'unknown';
}

export function formatLogLevel(value: unknown): string {
  const labels: Record<LogLevel, string> = {debug: '调试', info: '信息', warning: '警告', error: '错误', unknown: '未知'};
  return `[${labels[logLevel(value)]}]`;
}

/** 逐级保留由原生日志缓冲负责；筛选仅按等级阈值显示，保持真实追加顺序。 */
export function selectLogs(logs: readonly LogRecord[], filter: LogLevelFilter): readonly LogRecord[] {
  const ranks: Record<LogLevel, number> = {debug: 0, info: 1, warning: 2, error: 3, unknown: 4};
  // 未知日志等级始终可见，all 和 unknown 均按兼容值处理。
  return filter === 'all' || filter === 'debug' ? logs : logs.filter(item => filter === 'unknown' ? logLevel(item.level) === 'unknown' : ranks[logLevel(item.level)] >= ranks[filter]);
}

type LogRow = {key: string; record: LogRecord; timestamp: number; nanos: number};
// 日志按增量追加。缓存仍在缓冲区中的不可变行，淘汰后不再被缓存强引用。
const rows = new WeakMap<LogRecord, LogRow>();

function logRow(record: LogRecord, key: string): LogRow {
  const cached = rows.get(record);
  if (cached?.key === key) return cached;
  const time = nativeTimestamp(record.time);
  // JS Date 只保留毫秒，原生日志的同毫秒时间仍可按剩余六位排序。
  const fraction = /\.(\d{4,9})(?=Z$|[+-]\d{2}:\d{2}$)/i.exec(record.time)?.[1];
  const nanos = fraction ? Number(fraction.slice(3).padEnd(6, '0')) : 0;
  const row = {key, record, timestamp: Number.isFinite(time) ? time : -Infinity, nanos};
  rows.set(record, row);
  return row;
}

/** 先按原始追加顺序确定稳定键，再倒序展示。同一时刻后写入的记录在前。 */
export function selectLogRows(logs: readonly LogRecord[], filter: LogLevelFilter) {
  const occurrences = new Map<string, number>();
  const result = selectLogs(logs, filter).map(record => {
    if (record.id !== undefined) return logRow(record, String(record.id));
    const index = occurrences.get(record.time) ?? 0;
    occurrences.set(record.time, index + 1);
    return logRow(record, `${record.time}/${index}`);
  });
  // 正常的增量日志仅需反转。合并不同来源、时钟回拨时才排序，不改变内核增量游标。
  result.reverse();
  const newestFirst = (a: LogRow, b: LogRow) => b.timestamp - a.timestamp || b.nanos - a.nanos;
  if (result.some((row, index) => index > 0 && newestFirst(result[index - 1], row) > 0)) {
    result.sort(newestFirst);
  }
  return result;
}
