import {CLIENT_TIMING, type ClientState} from '@nodex/contracts';
import {egressResult} from './management';
import {ClientError, errorText, requiredText} from './native';

type EgressPatch = Partial<Pick<ClientState, 'egress' | 'egressLoading' | 'egressError' | 'egressErrorCode' | 'egressUnsupported'>>;
interface Dependencies {
  getState(): ClientState;
  update(patch: EgressPatch): void;
  call(method: string, payload: Record<string, unknown>): Promise<unknown>;
  identity(group?: string): string;
}

const UNSUPPORTED_CODES = new Set(['UNKNOWN_METHOD', 'UNSUPPORTED_METHOD', 'UNSUPPORTED_CAPABILITY', 'UNKNOWN_COMMAND', 'NOT_IMPLEMENTED']);
const UNSUPPORTED_MESSAGE = '当前运行服务不支持出口查询，请退出旧版后打开新版。连接状态不受影响。';

/** 出口查询的错误仅在查询区域展示，不影响连接状态和活动服务。 */
export function createEgress(dependencies: Dependencies) {
  let sequence = 0;
  let cancelWait: (() => void) | undefined;
  let disposed = false;
  let target: string | undefined;

  async function run(payload: Record<string, unknown>) {
    if (disposed || dependencies.getState().egressLoading || dependencies.getState().egressUnsupported) return;
    const request = ++sequence;
    const current = () => !disposed && request === sequence;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let wakeRetry: (() => void) | undefined;
    let querying = true;
    const stopRetry = () => {
      querying = false;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      const wake = wakeRetry; wakeRetry = undefined; wake?.();
    };
    dependencies.update({egress: undefined, egressLoading: true, egressError: undefined, egressErrorCode: undefined});
    try {
      const group = payload.group === undefined ? undefined : requiredText(payload.group, '出口策略组');
      target = group;
      const context = dependencies.identity(group), mode = dependencies.getState().core.mode;
      const operation = (async () => {
        // 切换模式会使原查询失效。原生请求尚未结束时，补查与首次查询
        // 共享总截止时间，取消、关闭或超时后停止重试。
        while (querying && current()) {
          try {return await dependencies.call('core.egress', {group, force: payload.force === true});}
          catch (error) {
            if (!(error instanceof ClientError) || error.code !== 'EGRESS_BUSY' || !querying || !current()) throw error;
            await new Promise<void>(resolve => {
              wakeRetry = resolve;
              retryTimer = setTimeout(() => {retryTimer = undefined; wakeRetry = undefined; resolve();}, 500);
            });
          }
        }
        throw new ClientError('出口查询的配置或运行服务已变化', 'STALE_OPERATION');
      })();
      const deadline = new Promise<never>((_, reject) => {
        cancelWait = () => {reject(new ClientError('出口查询的配置或运行服务已变化', 'STALE_OPERATION')); stopRetry();};
        // 原生探测限时 8 秒，界面另设 IPC 应答期限。
        timer = setTimeout(() => {reject(new ClientError('等待出口查询结果超时，请重试。连接状态不受影响。', 'EGRESS_TIMEOUT')); stopRetry();}, CLIENT_TIMING.egressResponseTimeoutMs);
      });
      const result = egressResult(await Promise.race([operation, deadline]));
      if (!current() || context !== dependencies.identity(group)) return;
      if (result.mode !== mode) throw new ClientError('出口查询返回的路由模式与本次请求不一致，请重试。', 'EGRESS_RESPONSE');
      dependencies.update({egress: result});
    } catch (error) {
      if (!current()) return;
      const code = error instanceof ClientError ? error.code : 'EGRESS_ERROR';
      const unsupported = UNSUPPORTED_CODES.has(code);
      dependencies.update({egress: undefined, egressError: unsupported ? UNSUPPORTED_MESSAGE : errorText(error),
        egressErrorCode: code, ...(unsupported ? {egressUnsupported: true} : {})});
    } finally {
      stopRetry();
      if (timer) clearTimeout(timer);
      if (current()) {cancelWait = undefined; dependencies.update({egressLoading: false});}
    }
  }

  function cancel() {const pending = cancelWait; cancelWait = undefined; pending?.();}
  return {
    run,
    target: () => target,
    invalidate(instanceChanged: boolean) {
      ++sequence;
      cancel();
      // 接口可用性按进程实例缓存，切换模式或节点不触发重复检测。
      const unsupported = !instanceChanged && dependencies.getState().egressUnsupported === true;
      dependencies.update({egress: undefined, egressLoading: false, egressUnsupported: unsupported,
        ...(!unsupported ? {egressError: undefined, egressErrorCode: undefined} : {})});
    },
    dispose() {disposed = true; ++sequence; cancel();},
  };
}
