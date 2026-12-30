import type {ClientState, NodeDiagnosis} from '@nodex/contracts';
import {CLIENT_TIMING, DEFAULT_TEST_URL, SHARED_LIMITS} from '@nodex/contracts';
import {ClientError, errorText, requiredProxyName, safeWebUrl, uniqueId} from './native';
import {nodeDiagnosis} from './management';
import {previewProbeConfig, type PreviewDelayContext} from './preview-delay';
import {createDiagnosisHistory, type DiagnosisSubject} from './diagnosis-history';

type DiagnosisPatch = Partial<Pick<ClientState, 'nodeDiagnosis' | 'nodeDiagnosisTarget' | 'nodeDiagnosisProfileId' | 'nodeDiagnosisLoading' | 'nodeDiagnosisError' | 'nodeDiagnosisErrorCode' | 'nodeDiagnosisStorageError'>>;
interface Dependencies {
  getState(): ClientState;
  previewContext(): PreviewDelayContext | undefined;
  syncPreviewSettings(): Promise<unknown>;
  update(patch: DiagnosisPatch): void;
  call(method: string, payload: Record<string, unknown>): Promise<unknown>;
  storageScope: string;
}

/** 独立维护本次探测和最近报告，保留历史时不影响节点选择、连接或测速。 */
export function createNodeDiagnosis(dependencies: Dependencies) {
  const history = createDiagnosisHistory(dependencies.call, dependencies.storageScope);
  let sequence = 0;
  let activeProbe: number | undefined;
  let cancelWait: ((error: ClientError) => void) | undefined;
  let subject: DiagnosisSubject | undefined;
  let completed: NodeDiagnosis | undefined;
  let storageError: string | undefined;
  let disposed = false;
  const identity = () => {
    const core = dependencies.getState().core;
    return JSON.stringify([core.instanceId, core.generation, core.revision]);
  };

  function cancel(error: ClientError) {
    const pending = cancelWait;
    cancelWait = undefined;
    pending?.(error);
  }

  const resolveSubject = (payload: Record<string, unknown>): DiagnosisSubject => ({
    profileId: typeof payload.profileId === 'string' ? payload.profileId : dependencies.getState().activeProfileId,
    name: typeof payload.name === 'string' ? payload.name : '',
  });
  const sameSubject = (next: DiagnosisSubject) => subject?.name === next.name && subject?.profileId === next.profileId;

  function select(next: DiagnosisSubject) {
    if (!sameSubject(next)) {
      completed = undefined;
      storageError = undefined;
    }
    subject = next;
    dependencies.update({nodeDiagnosis: undefined, nodeDiagnosisTarget: next.name || undefined, nodeDiagnosisProfileId: next.profileId,
      nodeDiagnosisLoading: true, nodeDiagnosisError: undefined, nodeDiagnosisErrorCode: undefined, nodeDiagnosisStorageError: storageError});
  }

  // 恢复结果页只读本地报告。已经在内存中的结果、进行中的任务及错误都原样保留。
  async function restore(payload: Record<string, unknown>) {
    const next = resolveSubject(payload);
    if (disposed || !next.name || sameSubject(next) || activeProbe !== undefined) return;
    const request = ++sequence;
    select(next);
    try {
      const saved = await history.load(next);
      if (disposed || request !== sequence) return;
      completed = saved;
      dependencies.update({nodeDiagnosis: saved, nodeDiagnosisLoading: false});
    } catch {
      if (disposed || request !== sequence) return;
      dependencies.update({nodeDiagnosisLoading: false, nodeDiagnosisStorageError: '无法读取上次诊断结果。'});
    }
  }

  async function run(payload: Record<string, unknown>) {
    if (disposed) return;
    const request = ++sequence;
    cancel(new ClientError('诊断已被新的请求替代', 'STALE_OPERATION'));
    const next = resolveSubject(payload);
    activeProbe = request;
    select(next);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let wakePoll: (() => void) | undefined;
    let finished = false;
    let savedReport: Promise<void> | undefined;
    const current = () => !disposed && request === sequence;
    try {
      const name = requiredProxyName(payload.name, '节点');
      if (payload.timeout !== undefined && (!Number.isInteger(payload.timeout) || Number(payload.timeout) < 1 || Number(payload.timeout) > SHARED_LIMITS.maxTestTimeoutMs)) throw new ClientError(`诊断超时需为 1～${SHARED_LIMITS.maxTestTimeoutMs} 毫秒`, 'INVALID_INPUT');
      const state = dependencies.getState();
      if (state.activeProfileId !== next.profileId) throw new ClientError('当前订阅已切换，请从原订阅的节点列表重新诊断。', 'STALE_OPERATION');
      const preview = state.core.state === 'stopped' ? dependencies.previewContext() : undefined;
      if (preview && !preview.preview.nodes.some(node => node.name === name)) {
        throw new ClientError('当前订阅没有可独立诊断的这个节点，请重新读取订阅或连接后诊断。', 'NODE_NOT_FOUND');
      }
      const settings = preview?.preferences ?? state.settings;
      const timeout = payload.timeout === undefined ? settings?.testTimeout : Number(payload.timeout);
      const url = payload.url === undefined ? (settings && (settings.testUrl || DEFAULT_TEST_URL)) : safeWebUrl(payload.url, true);
      const context = identity();
      const requestId = uniqueId('diagnosis');
      async function receive() {
        if (preview) {
          // 独立诊断使用当前应用覆写，设置同步期间切换订阅会使原请求失效。
          await dependencies.syncPreviewSettings();
          if (!current() || finished) return;
          if (preview.identity !== dependencies.previewContext()?.identity) throw new ClientError('订阅或设置已变化，请重新诊断。', 'STALE_OPERATION');
        }
        let raw = await dependencies.call('core.nodeDiagnosis', {name, timeout, url, requestId,
          ...(preview ? previewProbeConfig(preview) : {expectedRevision: state.core.revision})});
        let polling = false;
        while (current() && !finished) {
          if (context !== identity() || next.profileId !== dependencies.getState().activeProfileId || preview && preview.identity !== dependencies.previewContext()?.identity) {
            throw new ClientError('配置或运行服务已变化，请重新诊断当前节点。', 'STALE_OPERATION');
          }
          const report = nodeDiagnosis(raw);
          if (report.name !== name) throw new ClientError('诊断返回的节点与本次请求不一致，请重新诊断。', 'DIAGNOSIS_RESPONSE');
          // 宿主可直接返回最终报告，分阶段返回的进度必须匹配当前任务。
          if ((polling || report.requestId !== undefined) && report.requestId !== requestId) {
            throw new ClientError('收到其他诊断任务的进度，请重新诊断。', 'DIAGNOSIS_RESPONSE');
          }
          if (report.status !== 'running') {
            // 完整结果已确认，后续内核切换不会将它作废。落盘独立于探测超时。
            completed = report;
            activeProbe = undefined;
            storageError = undefined;
            savedReport = history.save(next, report).catch(() => {
              if (disposed || !sameSubject(next) || completed !== report) return;
              storageError = '本次诊断结果未能写入本机存储，退出前可复制保存。';
              dependencies.update({nodeDiagnosisStorageError: storageError});
            });
            dependencies.update({nodeDiagnosis: report, nodeDiagnosisError: undefined, nodeDiagnosisErrorCode: undefined, nodeDiagnosisStorageError: undefined});
            return;
          }
          dependencies.update({nodeDiagnosis: report, nodeDiagnosisError: undefined, nodeDiagnosisErrorCode: undefined});
          polling = true;
          await new Promise<void>(resolve => {wakePoll = resolve; pollTimer = setTimeout(resolve, 200);});
          if (!current() || finished) return;
          raw = await dependencies.call('core.diagnosisProgress', {requestId});
        }
      }
      const deadline = new Promise<never>((_, reject) => {
        cancelWait = reject;
        // IPC 应答与网络探测分别限时，防止宿主无响应时页面持续加载。
        timer = setTimeout(() => reject(new ClientError('等待诊断报告超时，尚未获得结果，请重试。', 'DIAGNOSIS_TIMEOUT')), (timeout ?? SHARED_LIMITS.maxTestTimeoutMs) + CLIENT_TIMING.probeResponseGraceMs);
      });
      await Promise.race([receive(), deadline]);
    } catch (error) {
      if (!current()) return;
      const code = error instanceof ClientError ? error.code : 'DIAGNOSIS_ERROR';
      const message = ['UNKNOWN_METHOD', 'UNSUPPORTED_CAPABILITY', 'UNKNOWN_COMMAND', 'NOT_IMPLEMENTED'].includes(code)
        ? '当前运行服务不支持节点诊断，请退出旧版后打开新版。' : errorText(error);
      dependencies.update({...(completed && {nodeDiagnosis: completed}), nodeDiagnosisError: message, nodeDiagnosisErrorCode: code});
      // 先结束本次探测，再异步回读上次完整报告。慢存储不阻塞重试，也不让迟到的探测接管页面。
      if (!completed && next.name) {
        void history.load(next).then(saved => {
          if (!saved || !current()) return;
          completed = saved;
          dependencies.update({nodeDiagnosis: saved});
        }).catch(() => {});
      }
    } finally {
      finished = true;
      clearTimeout(pollTimer);
      wakePoll?.();
      if (timer) clearTimeout(timer);
      if (current()) {activeProbe = undefined; cancelWait = undefined; dependencies.update({nodeDiagnosisLoading: false});}
    }
    await savedReport;
  }

  return {
    restore,
    run,
    invalidate() {
      if (activeProbe === undefined) return;
      activeProbe = undefined;
      ++sequence;
      cancel(new ClientError('配置或运行服务已变化', 'STALE_OPERATION'));
      dependencies.update({...(completed && {nodeDiagnosis: completed}), nodeDiagnosisLoading: false,
        nodeDiagnosisError: '诊断期间连接已变化，本次诊断中止。可重新诊断。', nodeDiagnosisErrorCode: 'STALE_OPERATION'});
    },
    dispose() {disposed = true; ++sequence; cancel(new ClientError('客户端已关闭', 'STALE_OPERATION'));},
  };
}
