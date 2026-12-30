import type {TrafficDay} from '@nodex/contracts';

const TRAFFIC_RANGES = [1, 7, 30, 90] as const;
export const TRAFFIC_PAGE_SIZE = 15;
export const TRAFFIC_PLOT_INSET = 3;

export function trafficRanges(retentionDays: number) {
  // 额外提供完整保存期，例如 3 天或 45 天。保留时间不足一周时不能补出一周的空记录。
  return [...TRAFFIC_RANGES.filter(days => days < retentionDays), retentionDays];
}

export function trafficPeriod(rows: readonly TrafficDay[], today: string, days: number) {
  // 内核按设备本地日期结算。只在 UTC 坐标上移动日历，避免跨夏令时把日期移到前一天。
  const end = Date.parse(today + 'T00:00:00Z');
  const existing = new Map(rows.map(row => [row.date, row]));
  const chart = Array.from({length: days}, (_, index) => {
    const date = new Date(end - (days - index - 1) * 86_400_000).toISOString().slice(0, 10);
    return existing.get(date) ?? {date, upload: 0, download: 0};
  });
  // 只有折线图需要补齐无流量的日期。列表按新到旧排列，总览不计入区间外的历史数据。
  const list = chart.filter(row => existing.has(row.date)).reverse();
  let upload = 0, download = 0;
  for (const row of list) {
    upload += row.upload;
    download += row.download;
  }
  return {chart, list, upload, download, total: upload + download};
}

interface TrafficPlotPoint {x: number; y: number}

export function trafficPlotSegment(from: TrafficPlotPoint, to: TrafficPlotPoint, windows: boolean) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  const angle = Math.atan2(dy, dx);
  // 线段两端各越过数据点半个单位，填补像素取整造成的缝隙。
  const width = length + 1;
  const height = 2;
  const cx = width / 2;
  const cy = height / 2;
  const left = (from.x + to.x) / 2 - cx;
  const top = (from.y + to.y) / 2 - cy;
  if (!windows) return {width, height, left, top, transform: [{rotate: `${angle}rad`}]};

  // Windows Fabric 以视图左上角为原点应用矩阵，显式平移以围绕线段中心旋转。
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const matrix = [
    cos, sin, 0, 0,
    -sin, cos, 0, 0,
    0, 0, 1, 0,
    cx - cos * cx + sin * cy, cy - sin * cx - cos * cy, 0, 1,
  ];
  return {width, height, left, top, transform: [{matrix}]};
}

export function trafficDateLabel(date: string, short = false): string {
  return new Date(date + 'T00:00:00Z').toLocaleDateString(undefined, {
    timeZone: 'UTC', ...(short ? {month: 'numeric', day: 'numeric'} : {}),
  });
}
