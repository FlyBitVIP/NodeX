import {
  MAX_TRAFFIC_RETENTION_DAYS, type ClientController, type ConnectionPage, type TrafficBreakdown,
  type TrafficBreakdownRow, type TrafficDay, type TrafficStatistics,
} from '@nodex/contracts';
import {ClientError, type nativeCaller} from './native';

type NetworkRecords = Required<Pick<ClientController,
  'readTrafficStatistics' | 'clearTrafficStatistics' | 'setTrafficRetention' | 'readConnections' | 'closeConnection'
>>;
type TrafficMethod = 'traffic.get' | 'traffic.clear' | 'traffic.retention';
const localDate = /^\d{4}-\d{2}-\d{2}$/;

function validBytes(row: TrafficDay | TrafficBreakdownRow): boolean {
  return [row.upload, row.download].every(value => Number.isFinite(value) && value >= 0);
}

function validDay(row: TrafficDay): boolean {
  return !!row && typeof row.date === 'string' && localDate.test(row.date) && validBytes(row);
}

function validBreakdownRow(row: TrafficBreakdownRow): boolean {
  return !!row && typeof row.name === 'string' &&
    (row.label === undefined || typeof row.label === 'string') &&
    (row.other === undefined || typeof row.other === 'boolean') && validBytes(row);
}

/** 查询区间受保留天数限制，页内记录不能超过总数或本页容量。 */
function validBreakdown(detail: TrafficBreakdown, retentionDays: number): boolean {
  return !!detail && ['app', 'domain'].includes(detail.kind) &&
    [detail.days, detail.page, detail.pageSize].every(n => Number.isSafeInteger(n) && n > 0) &&
    detail.days <= retentionDays && Number.isSafeInteger(detail.total) && detail.total >= 0 &&
    Array.isArray(detail.rows) && detail.rows.length <= Math.min(detail.pageSize, detail.total) &&
    detail.rows.every(validBreakdownRow);
}

/** 统计读取、清空和保留期设置都返回最新统计，统一校验后再交给页面或备份流程。 */
export function createNetworkRecords(call: ReturnType<typeof nativeCaller>): NetworkRecords {
  async function trafficStatistics(method: TrafficMethod, query: Record<string, unknown>): Promise<TrafficStatistics> {
    const data = await call<TrafficStatistics>(method, query);
    if (!data || !Number.isInteger(data.retentionDays) || data.retentionDays < 1 || data.retentionDays > MAX_TRAFFIC_RETENTION_DAYS
      || typeof data.today !== 'string' || !localDate.test(data.today) || !Array.isArray(data.rows) || !data.rows.every(validDay)) {
      throw new ClientError('内核返回的流量统计格式无效', 'NATIVE_RESPONSE');
    }
    if (data.breakdown !== undefined && !validBreakdown(data.breakdown, data.retentionDays)) {
      throw new ClientError('内核返回的流量统计明细格式无效', 'NATIVE_RESPONSE');
    }
    return data;
  }

  return {
    readTrafficStatistics: (profileIds, options) => trafficStatistics('traffic.get', {profileIds, ...(options && {days: options.days, page: options.page})}),
    clearTrafficStatistics: profileIds => trafficStatistics('traffic.clear', {profileIds}),
    setTrafficRetention: retentionDays => trafficStatistics('traffic.retention', {retentionDays}),

    async readConnections(query) {
      const page = await call<ConnectionPage>('core.connectionPage', query);
      if (!page || !Array.isArray(page.rows) || typeof page.instanceId !== 'string' || !page.instanceId
          || ![page.active, page.closed, page.matched, page.page, page.pageSize].every(n => Number.isSafeInteger(n) && n >= 0)
          || page.pageSize === 0 || page.rows.length > page.pageSize || typeof page.sampledAt !== 'string') {
        throw new ClientError('内核返回的连接列表格式无效', 'NATIVE_RESPONSE');
      }
      return page;
    },
    async closeConnection(instanceId, id) {
      const result = await call('core.closeConnection', {instanceId, id});
      if (result?.closed !== true) throw new ClientError('内核未确认关闭所选连接', 'NATIVE_RESPONSE');
    },
  };
}
