import type {ApplicationPreferences, ProfilePreview, RoutingRule, SubscriptionProfile} from '@nodex/contracts';
import {CLIENT_LIMITS, CLIENT_TIMING, DEFAULT_TEST_URL} from '@nodex/contracts';
import {visibleDelay, type DelayResult} from './delay-history';
import type {DelayQueue} from './delay-queue';
import {ClientError, errorText} from './native';
import {runtimeBaseConfig, runtimeProfileOverride} from './routing';

export interface PreviewDelayContext {
  identity: string;
  profile: SubscriptionProfile;
  profiles?: readonly SubscriptionProfile[];
  globalOverride?: string;
  globalRoutingRules?: readonly RoutingRule[];
  instanceId?: string;
  batch?: boolean;
  preview: ProfilePreview;
  preferences: ApplicationPreferences;
}

/** 停核时只传递链路实际引用的组选择。原生仍要在本次配置中核实每一跳的成员关系。 */
export function previewChainSelections(preview: Pick<ProfilePreview, 'groups' | 'nodes'>, running = false) {
  // 已连接时自动组也有真实出口，应计入测速缓存身份；停核时仍只向内核提交可核实的选择。
  if (!preview.nodes.some(node => node.dialerProxy)) return {};
  const selected = new Map(preview.groups.filter(group => group.now && (running || group.selectable !== false))
    .map(group => [group.name, group.now]));
  const picks = new Map<string, string>();
  for (const node of preview.nodes) {
    let name = node.dialerProxy;
    while (name && !picks.has(name)) {
      const member = selected.get(name);
      if (!member) break;
      picks.set(name, member);
      name = member;
    }
  }
  return picks.size ? {chainSelections: Object.fromEntries(picks)} : {};
}

/** 测速、诊断与启动共用脚本处理后的基础配置，保留独立的覆写层，避免用原文校验脚本改过的前置组。 */
export function previewProbeConfig(context: PreviewDelayContext) {
  const customOverride = runtimeProfileOverride(context.profile, context.profiles, context.globalOverride, undefined, context.globalRoutingRules);
  return {config: runtimeBaseConfig(context.profile), ...previewChainSelections(context.preview),
    ...(customOverride && {customOverride}), revision: context.profile.revision};
}

interface Dependencies {
  context(): PreviewDelayContext | undefined;
  call(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  publish(): void;

}
const MISSING_API_CODES = new Set(['UNKNOWN_METHOD', 'UNSUPPORTED_METHOD', 'UNKNOWN_COMMAND', 'NOT_IMPLEMENTED', 'UNSUPPORTED_CAPABILITY']);

/** 历史成绩只用于显示，独立探测和运行内核的健康检查相互隔离。 */
export function createPreviewDelay(dependencies: Dependencies) {
  let identity: string | undefined;
  let disposed = false;
  const results = new Map<string, DelayResult>();
  let source: ProfilePreview | undefined, projected: ProfilePreview | undefined;

  let history: ReadonlyMap<string, DelayResult> | undefined;
  function project(preview: ProfilePreview, context: string | undefined, saved?: ReadonlyMap<string, DelayResult>): ProfilePreview {
    if (identity !== context) {identity = context; results.clear(); source = undefined; projected = undefined;}
    if (history !== saved) {history = saved; projected = undefined;}
    if (!results.size && !history?.size) return preview;
    // 订阅版本和成绩均未变化时复用节点数组，减少首页轮询的分配开销。
    if (source === preview && projected) return projected;
    source = preview;
    projected = {...preview, nodes: preview.nodes.map(node => {
      const result = visibleDelay(results.get(node.name), history?.get(node.name));
      return result ? {...node, ...result} : node;
    })};
    return projected;
  }
  async function probe(payload: Record<string, unknown>, timeout: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const operation = dependencies.call('core.previewDelay', payload);
      return await Promise.race([operation, new Promise<never>((_, reject) => {
        // IPC 超时与节点网络超时使用不同错误码，前者不影响节点可用性。
        timer = setTimeout(() => reject(new ClientError('等待独立测速响应超时，尚未取得探测结果', 'PREVIEW_RESPONSE_TIMEOUT')), timeout + CLIENT_TIMING.probeResponseGraceMs);
      })]);
    } finally {if (timer) clearTimeout(timer);}
  }
  async function run(context: PreviewDelayContext, name: string | undefined, queue: DelayQueue) {
    const single = name !== undefined;
    const names = name === undefined ? [...new Set(context.preview.nodes.map(item => item.name))] : [name];
    if (!names.length) throw new ClientError(context.preview.providerPending ? '当前订阅没有已加载的静态节点，提供者节点需连接后加载' : '当前订阅没有可独立测速的静态节点', 'PREVIEW_EMPTY');
    if (single && !context.preview.nodes.some(item => item.name === names[0])) throw new ClientError('节点不在当前订阅的静态预览中', 'NODE_NOT_FOUND');
    if (names.length > CLIENT_LIMITS.previewQueueSize) throw new ClientError(`独立测速一次最多 ${CLIENT_LIMITS.previewQueueSize} 个节点，请按单个节点测试`, 'PREVIEW_QUEUE_LIMIT');
    const current = () => !disposed && dependencies.context()?.identity === context.identity;
    project(context.preview, context.identity, history);
    const timeout = context.preferences.testTimeout;
    let payload: Promise<Record<string, unknown>> | undefined;
    let batchId: string | undefined;
    // 只在第一次实际发起探测时合成覆写，整个批次复用；重复点击不重新解析订阅。
    const prepare = () => payload ??= Promise.resolve().then(async () => {
      const {config, customOverride, ...selection} = previewProbeConfig(context);
      const common = {...selection, expectedInstanceId: context.instanceId,
        url: context.preferences.testUrl || DEFAULT_TEST_URL, timeout};
      const full = {...common, config, ...(customOverride && {customOverride})};
      // 单节点测速或宿主未启用批处理时直接提交完整配置。
      if (!context.batch || names.length === 1) return full;
      const reply = await probe({...full, batchAction: 'prepare'}, timeout);
      if (typeof reply?.batchId !== 'string' || !reply.batchId || reply.revision !== common.revision) {
        throw new ClientError('独立测速批次或版本无效', 'PREVIEW_RESPONSE');
      }
      batchId = reply.batchId;
      return {...common, batchId};
    });
    let batchError: ClientError | undefined;
    const measure = async (name: string) => {
      let result: DelayResult;
      try {
        // 批次接口不可用或网络变化导致批次失效时，剩余项标记为未执行。
        if (batchError) throw batchError;
        const request = await prepare();
        if (!current()) return;
        const reply = await probe({...request, name}, timeout);
        if (reply?.name !== name || !Number.isFinite(reply.delay) || Number(reply.delay) < 0 ||
          (reply.revision !== undefined && reply.revision !== context.profile.revision)) {
          throw new ClientError('独立测速返回的节点、版本或延迟无效', 'PREVIEW_RESPONSE');
        }
        result = {delay: Number(reply.delay), failed: false, error: undefined, delayErrorCode: undefined, delayStatus: 'success'};
      } catch (error) {
        const code = error instanceof ClientError ? error.code : 'PREVIEW_ERROR';
        if (MISSING_API_CODES.has(code)) batchError = new ClientError('当前运行服务不支持独立测速，请退出旧版后打开新版', code);
        else if (batchId && code === 'STALE_OPERATION') batchError = new ClientError(errorText(error), code);
        const failed = code === 'DELAY_FAILED' || code === 'DELAY_TIMEOUT';
        result = {delay: undefined, failed: failed ? true : undefined, error: batchError?.message ?? errorText(error), delayErrorCode: code, delayStatus: failed ? 'failed' : 'not_executed'};
      }
      if (!current()) return;
      results.set(name, result);
      projected = undefined;
      dependencies.publish();
    };
    try {
      return await queue.schedule(context.identity, current, names, single, measure);
    } finally {
      // 仅释放本次创建的批次。切换订阅后旧任务返回不能清空新任务；宿主中断时由内核超时回收。
      if (batchId) void dependencies.call('core.previewDelay', {batchAction: 'release', batchId}).catch(() => {});
    }
  }
  return {run, project, attempts: results as ReadonlyMap<string, DelayResult>, dispose() {disposed = true; results.clear(); source = undefined; projected = undefined;}};
}
