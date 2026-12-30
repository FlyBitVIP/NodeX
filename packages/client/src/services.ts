import {CLIENT_TIMING, defaultServiceSettings, SERVICE_IDS, type ClientState, type ServiceCheck, type ServiceCheckStatus, type ServiceID, type ServiceSettings} from '@nodex/contracts';
import {ClientError, errorText, record} from './native';

export const SERVICE_SETTINGS_KEY = 'nodex.service-settings.v1';
const IDS = new Set<string>(SERVICE_IDS);
const STATUSES = new Set<ServiceCheckStatus>(['available', 'unavailable', 'restricted', 'disallowed-isp', 'blocked', 'unsupported-region', 'originals-only', 'coming-soon', 'timeout', 'failed']);
type Patch = Partial<Pick<ClientState, 'busy' | 'serviceChecks' | 'serviceChecking' | 'serviceSettings' | 'serviceCheckError'>>;
interface Dependencies {
  getState(): ClientState;
  update(patch: Patch): void;
  call(method: string, payload: Record<string, unknown>): Promise<unknown>;
  identity(): string;
  now(): number;
}

/** 保存完整顺序，禁用项另记；读取坏数据不能把用户选择静默重置。 */
export function serviceSettings(value: unknown): ServiceSettings {
  const source = record(value), order = source.order, disabled = source.disabled;
  if (!Array.isArray(order) || order.length !== SERVICE_IDS.length || new Set(order).size !== order.length || order.some(id => typeof id !== 'string' || !IDS.has(id))
    || !Array.isArray(disabled) || new Set(disabled).size !== disabled.length || disabled.length >= SERVICE_IDS.length || disabled.some(id => typeof id !== 'string' || !IDS.has(id))) {
    throw new ClientError('服务检测设置无效，请检查检测顺序和启用项目。', 'SERVICE_SETTINGS');
  }
  return {order: [...order] as ServiceID[], disabled: [...disabled] as ServiceID[]};
}

function text(value: unknown, max = 256): string | undefined {return typeof value === 'string' && value.length <= max && !/[\x00-\x1f]/.test(value) ? value : undefined;}
function ipAddress(value: unknown): string | undefined {
  const ip = text(value, 64);
  if (!ip) return;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && ip.split('.').every(part => Number(part) <= 255)) return ip;
  if (ip.includes(':') && /^[0-9a-f.:]+$/i.test(ip)) {try {new URL(`http://[${ip}]/`); return ip;} catch {return;}}
}
function serviceItem(value: unknown): ServiceCheck {
  const item = record(value);
  if (typeof item.name !== 'string' || !IDS.has(item.name) || typeof item.status !== 'string' || !STATUSES.has(item.status as ServiceCheckStatus)
    || typeof item.checkedAt !== 'string' || !Number.isFinite(Date.parse(item.checkedAt))) throw new ClientError('服务检测返回了无效结果。', 'SERVICE_RESPONSE');
  const delay = typeof item.delay === 'number' && Number.isFinite(item.delay) && item.delay >= 0 ? item.delay : undefined;
  // IPv4/IPv6 格式均由内核产生；界面不接收网址、端口或带空白的伪造地址。
  const ip = ipAddress(item.ip);
  return {name: item.name as ServiceID, status: item.status as ServiceCheckStatus, checkedAt: item.checkedAt, delay,
    region: text(item.region, 100), countryCode: typeof item.countryCode === 'string' && /^[A-Z]{2}$/i.test(item.countryCode) ? item.countryCode.toUpperCase() : undefined,
    ip, message: text(item.message, 1000),
    chains: Array.isArray(item.chains) && item.chains.length <= 64 && item.chains.every(chain => text(chain, 512) !== undefined) ? [...item.chains] : undefined};
}

/** 一批检测共用请求与等待上限；重复点击加入原请求，不排队反复探测。 */
export function createServices(dependencies: Dependencies) {
  let disposed = false, sequence = 0;
  let loading: Promise<void> | undefined, running: Promise<void> | undefined;
  let cancelWait: (() => void) | undefined;
  let saveQueue: Promise<void> | undefined;
  let savedSettings: ServiceSettings | undefined;
  const cache = new Map<ServiceID, {identity: string; at: number; result: ServiceCheck}>();
  async function readSettings() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([dependencies.call('storage.get', {key: SERVICE_SETTINGS_KEY}), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ClientError('读取服务检测设置超时，请重试。', 'SERVICE_SETTINGS')), CLIENT_TIMING.serviceSettingsTimeoutMs);
      })]);
    } finally {if (timer) clearTimeout(timer);}
  }
  const load = () => {
    if (disposed || dependencies.getState().serviceSettings) return Promise.resolve();
    if (loading) return loading;
    loading = (async () => {
      try {
        const response = record(await readSettings());
        if (!Object.prototype.hasOwnProperty.call(response, 'value')) throw new ClientError('服务检测设置响应不完整，请重新读取。', 'SERVICE_SETTINGS');
        const stored = response.value;
        if (stored !== null && record(stored).version !== 1) throw new ClientError('服务检测设置版本无效，请检查本地配置。', 'SERVICE_SETTINGS');
        const settings = stored === null ? defaultServiceSettings() : serviceSettings(record(stored).settings);
        // 首次读取可能与保存交错。保留落盘基线以便失败回退，不覆盖较新的选择。
        savedSettings ??= settings;
        if (!disposed && !dependencies.getState().serviceSettings) dependencies.update({serviceSettings: settings, serviceCheckError: undefined});
      } catch (error) {if (!disposed && !dependencies.getState().serviceSettings) dependencies.update({serviceCheckError: errorText(error)});}
    })().finally(() => {loading = undefined;});
    return loading;
  };
  async function save(payload: Record<string, unknown>) {
    const settings = serviceSettings(payload);
    if (!saveQueue) savedSettings = dependencies.getState().serviceSettings;
    const operation = (saveQueue ?? Promise.resolve()).catch(() => {}).then(async () => {
      try {
        await dependencies.call('storage.set', {key: SERVICE_SETTINGS_KEY, value: {version: 1, settings}});
        savedSettings = settings;
      } finally {
        // 顺序和开关作为同一份设置保存。队首操作结束时不能撤销后续已经显示的操作。
        if (operation === saveQueue) {
          saveQueue = undefined;
          if (!disposed) dependencies.update({serviceSettings: savedSettings, busy: {...dependencies.getState().busy, saveServiceSettings: false}});
        }
      }
    });
    saveQueue = operation;
    if (!disposed) dependencies.update({
      serviceSettings: settings, serviceCheckError: undefined, busy: {...dependencies.getState().busy, saveServiceSettings: true},
    });
    return operation;
  }
  function run(payload: Record<string, unknown>): Promise<void> {
    if (disposed) return Promise.resolve();
    if (running) return running;
    const operation = perform(payload, sequence);
    running = operation;
    void operation.finally(() => {if (running === operation) running = undefined;});
    return operation;
  }
  async function perform(payload: Record<string, unknown>, entrySequence: number) {
    await load();
    if (disposed || entrySequence !== sequence || !dependencies.getState().serviceSettings || dependencies.getState().core.state !== 'running') return;
    const settings = dependencies.getState().serviceSettings!;
    let names: ServiceID[];
    if (payload.names === undefined) names = settings.order.filter(id => !settings.disabled.includes(id));
    else {
      if (!Array.isArray(payload.names) || payload.names.some(id => typeof id !== 'string' || !IDS.has(id))) {
        dependencies.update({serviceCheckError: '未知的服务检测项目。'}); return;
      }
      names = [...new Set(payload.names as ServiceID[])].filter(id => !settings.disabled.includes(id));
    }
    if (!names.length) return;
    const identity = dependencies.identity(), generation = dependencies.getState().core.generation;
    if (payload.force !== true) names = names.filter(id => {const item = cache.get(id); return !item || item.identity !== identity || dependencies.now() - item.at >= CLIENT_TIMING.serviceCacheMs;});
    if (!names.length) return;
    const request = ++sequence, current = () => !disposed && request === sequence && identity === dependencies.identity();
    const requestId = `services-${dependencies.now()}-${request}`;
    dependencies.update({serviceChecking: names, serviceCheckError: undefined, busy: {...dependencies.getState().busy, checkServices: true}});
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    const published = new Map<ServiceID, ServiceCheck>();
    try {
      const deadline = new Promise<never>((_, reject) => {
        cancelWait = () => reject(new ClientError('检测路由已变化。', 'STALE_OPERATION'));
        // 原生总限时为 60 秒，IPC 为 70 秒；界面 65 秒结束异常等待。
        timer = setTimeout(() => reject(new ClientError('等待服务检测结果超时，请重试。', 'SERVICE_TIMEOUT')), CLIENT_TIMING.serviceResponseTimeoutMs);
      });
      let query: Record<string, unknown> = {names, requestId, ...(typeof payload.timeout === 'number' ? {timeout: payload.timeout} : {})};
      let routeKey: string | undefined;
      while (current()) {
        const response = record(await Promise.race([dependencies.call('core.services', query), deadline]));
        if (!current()) return;
        const partial = response.running === true;
        if (response.generation !== generation || typeof response.routeKey !== 'string' || !response.routeKey || !Array.isArray(response.items)
          || (routeKey && routeKey !== response.routeKey) || ((partial || response.requestId !== undefined) && response.requestId !== requestId)) {
          throw new ClientError('服务检测响应已过期或格式无效。', 'SERVICE_RESPONSE');
        }
        routeKey = response.routeKey;
        const items = response.items.map(serviceItem);
        const received = new Set(items.map(item => item.name));
        if ((!partial && items.length !== names.length) || received.size !== items.length || items.some(item => !names.includes(item.name))
          || [...published.keys()].some(name => !received.has(name))) throw new ClientError('服务检测返回的项目不完整。', 'SERVICE_RESPONSE');
        // 中间快照只追加已出结果的服务。最终快照再补齐真实出口和缓存；
        // 同一帧未产生变化时，不通知整个首页重绘。
        if (!partial || items.some(item => !published.has(item.name) || published.get(item.name)?.ip !== item.ip)) {
          for (const item of items) {
            published.set(item.name, item);
            if (!partial) cache.set(item.name, {identity, at: dependencies.now(), result: item});
          }
          const previous = dependencies.getState().serviceChecks ?? [];
          dependencies.update({serviceChecks: [...previous.filter(item => !received.has(item.name)), ...items], serviceChecking: names.filter(name => !received.has(name))});
        }
        if (!partial) break;
        await Promise.race([new Promise<void>(resolve => {pollTimer = setTimeout(resolve, 200);}), deadline]);
        query = {requestId};
      }
    } catch (error) {
      if (!current()) return;
      if (error instanceof ClientError && ['STALE_OPERATION', 'NOT_RUNNING'].includes(error.code)) {
        // 同名 provider 替换实例时 JS 的路由指纹可能没变，核心会拒绝旧操作；
        // 撤下这批已显示的中间结果，避免它们留在新路由界面。
        for (const name of names) cache.delete(name);
        dependencies.update({serviceChecks: (dependencies.getState().serviceChecks ?? []).filter(item => !names.includes(item.name))});
        return;
      }
      // 检测失败留在该区域，不能触发连接操作弹窗，也不把旧成绩当成本次成功。
      const message = errorText(error);
      const previous = dependencies.getState().serviceChecks ?? [];
      const unfinished = names.filter(name => !published.has(name));
      dependencies.update({serviceCheckError: message, serviceChecks: [...previous.filter(item => !unfinished.includes(item.name)), ...unfinished.map(name => ({name, status: 'failed' as const, checkedAt: new Date(dependencies.now()).toISOString(), message}))]});
    } finally {
      if (timer) clearTimeout(timer);
      if (pollTimer) clearTimeout(pollTimer);
      if (request === sequence) {cancelWait = undefined; if (!disposed) dependencies.update({serviceChecking: [], busy: {...dependencies.getState().busy, checkServices: false}});}
    }
  }
  const invalidate = () => {
    ++sequence; cache.clear(); running = undefined; const cancel = cancelWait; cancelWait = undefined; cancel?.();
    if (!disposed) dependencies.update({serviceChecks: [], serviceChecking: [], serviceCheckError: undefined, busy: {...dependencies.getState().busy, checkServices: false}});
  };
  return {load, save, run, invalidate, async settleSettings() {
    await Promise.allSettled([loading, saveQueue]);
  }, adoptSettings(settings: ServiceSettings) {
    invalidate();
    savedSettings = settings;
    dependencies.update({serviceSettings: settings});
  }, dispose() {disposed = true; invalidate();}};
}
