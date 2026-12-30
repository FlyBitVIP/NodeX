export interface ConnectionRecord {
  id: string;
  source: string;
  process?: string;
  destination: string;
  /** 内核为当前连接记录的目标域名。 */
  destinationHost?: string;
  /** 已知的目标 IP 和端口，IPv6 地址带方括号。 */
  destinationAddress?: string;
  network: string;
  inbound?: string;
  rule: string;
  chain: string;
  outbound?: string;
  upload: number;
  download: number;
  startedAt: string;
}

/** 独立连接页按当前查询分页。标签数字是内核完整计数，匹配数才受筛选条件影响。 */
export type ConnectionSort = 'time' | 'traffic' | 'upload' | 'download';
export interface ConnectionQuery {
  tab: 'active' | 'closed';
  search: string;
  sort: ConnectionSort;
  descending: boolean;
  page: number;
}

export interface ConnectionPage {
  /** 关闭连接时须同时提交实例和连接标识，避免操作已重启的内核。 */
  instanceId: string;
  sampledAt: string;
  active: number;
  closed: number;
  matched: number;
  page: number;
  pageSize: number;
  rows: ConnectionRecord[];
}

export {DEFAULT_TRAFFIC_RETENTION_DAYS} from '../../../native/core-adapter/config/defaults';
export {MAX_TRAFFIC_RETENTION_DAYS} from '../../../native/core-adapter/config/parameters';

export interface TrafficDay {
  date: string;
  /** 字节数，按订阅与设备本地日期累计。 */
  upload: number;
  download: number;
}

/** 明细只含目标域名或 Android 包名，不记录网址、路径、请求内容或来源地址。 */
export interface TrafficBreakdownRow {
  name: string;
  label?: string;
  other?: boolean;
  upload: number;
  download: number;
}

export interface TrafficBreakdown {
  kind: 'app' | 'domain';
  days: number;
  page: number;
  pageSize: number;
  total: number;
  rows: TrafficBreakdownRow[];
}

export interface TrafficStatistics {
  retentionDays: number;
  today: string;
  rows: TrafficDay[];
  /** 只读取日汇总时，宿主可省略明细。 */
  breakdown?: TrafficBreakdown;
}
