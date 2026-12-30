import {CLIENT_TIMING, type AppUpdateDownloadProgress, type ClientState} from '@nodex/contracts';
import {ClientError, errorText, uniqueId, type nativeCaller} from './native';

type UpdateCommand = 'checkUpdate' | 'downloadUpdate' | 'installUpdate';
type UpdateState = NonNullable<ClientState['update']>;

interface Dependencies {
  platform?: string;
  call: ReturnType<typeof nativeCaller>;
  getState(): ClientState;
  update(patch: Pick<ClientState, 'update'>): void;
  busy(name: UpdateCommand, enabled: boolean): void;
  isDisposed(): boolean;
  preferencesLoaded(): boolean;
}

const retryableInstallErrors = new Set([
  'INSTALL_PERMISSION_REQUIRED', 'UPDATE_INSTALL_CONFIRMATION_REQUIRED', 'UPDATE_INSTALL_CANCELLED', 'UPDATE_INSTALL_FAILED',
]);

export function isAppUpdateCommand(name: string): name is UpdateCommand {
  return name === 'checkUpdate' || name === 'downloadUpdate' || name === 'installUpdate';
}

/** 切换到直连可能从零开始下载，只核对本次回包，不要求进度单调增加。 */
function readProgress(value: Record<string, unknown>): AppUpdateDownloadProgress | undefined {
  const {receivedBytes, totalBytes, route} = value;
  if (typeof receivedBytes !== 'number' || !Number.isSafeInteger(receivedBytes) || receivedBytes < 0 ||
      typeof totalBytes !== 'number' || !Number.isSafeInteger(totalBytes) || totalBytes <= 0 || receivedBytes > totalBytes) return;
  return {receivedBytes, totalBytes, route: route === 'proxy' || route === 'direct' || route === 'system' ? route : undefined};
}

/** 构建号相同仍可能重新打包。只有清单和本地包的摘要一致，才能复用上次验签的结果。 */
function matchesPackage(downloaded: UpdateState, checked: UpdateState): boolean {
  return Number.isSafeInteger(checked.build) && downloaded.build === checked.build &&
    typeof checked.sha256 === 'string' && downloaded.sha256 === checked.sha256;
}

/** 手动和自动更新共用原生验签流程。客户端每次跨越异步操作后重新读取状态，避免使用旧开关或旧进度。 */
export function createAppUpdates(dependencies: Dependencies) {
  const {call, getState, update, busy, isDisposed, preferencesLoaded} = dependencies;
  const supportsAutomaticInstall = ['windows', 'macos', 'linux', 'android'].includes(dependencies.platform ?? '');
  const supportsCheck = supportsAutomaticInstall || dependencies.platform === 'ios';
  let automaticRunning = false;
  let checkTimer: ReturnType<typeof setInterval> | undefined;

  function isBusy() {
    const {busy} = getState();
    return automaticRunning || busy.checkUpdate || busy.downloadUpdate || busy.installUpdate;
  }

  async function download() {
    const checked = getState().update;
    if (checked?.status !== 'available' || checked.verified !== true) {
      throw new ClientError('请先检查并验证更新清单', 'UPDATE_UNVERIFIED');
    }
    const id = uniqueId('update');
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isCurrent = () => !isDisposed() && !finished && getState().update?.status === 'downloading';

    // 等上一轮返回再调度下一轮。下载结束后即使有迟到回包，也不能覆盖安装结果。
    async function pollProgress() {
      if (!isCurrent()) return;
      try {
        const value = await call('updates.progress', {id});
        const current = getState().update;
        if (!isCurrent() || !current) return;
        if (value?.active === true) {
          const progress = readProgress(value);
          const previous = current.downloadProgress;
          if (progress && (previous?.receivedBytes !== progress.receivedBytes ||
              previous.totalBytes !== progress.totalBytes || previous.route !== progress.route)) {
            update({update: {...current, downloadProgress: progress}});
          }
        } else if (value?.active !== false) return;
      } catch (error) {
        // 宿主不支持进度查询时停止轮询，临时查询失败不影响下载。
        if (error instanceof ClientError &&
            ['UNKNOWN_METHOD', 'UNSUPPORTED_CAPABILITY', 'NOT_IMPLEMENTED'].includes(error.code)) return;
      }
      if (isCurrent()) timer = setTimeout(() => {void pollProgress();}, CLIENT_TIMING.appUpdateProgressMs);
    }

    update({update: {...checked, status: 'downloading', downloadProgress: undefined}});
    try {
      const pending = call('updates.download', {id});
      void pollProgress();
      const result = await pending;
      if (isDisposed()) return;
      if (result?.verified !== true) throw new ClientError('安装包尚未通过签名与身份验证', 'UPDATE_UNVERIFIED');
      update({update: {...checked, ...result, status: 'ready', downloadProgress: undefined}});
    } finally {
      finished = true;
      clearTimeout(timer);
    }
  }

  async function perform(action: UpdateCommand, automatic = false) {
    if (action === 'checkUpdate') {
      update({update: {status: 'checking'}});
      const result = await call('updates.check');
      if (isDisposed()) return;
      if (result?.verified !== true || typeof result.available !== 'boolean') {
        throw new ClientError('更新清单尚未通过签名验证，未提供可安装更新', 'UPDATE_UNVERIFIED');
      }
      update({update: {...result, status: result.available ? 'available' : 'upToDate'}});
      return;
    }
    if (action === 'downloadUpdate') {
      await download();
      return;
    }
    // 手动更新在同一个互斥命令中完成下载、验签和安装。系统授权后重试可以复用已验证的包。
    if (!automatic && getState().update?.status === 'available') {
      await download();
      if (isDisposed()) return;
    }
    const ready = getState().update;
    if (ready?.status !== 'ready' || ready.verified !== true) {
      throw new ClientError('没有已验证的待安装更新', 'UPDATE_UNVERIFIED');
    }
    const result = await call('updates.install', automatic ? {automatic: true} : undefined);
    if (isDisposed()) return;
    if (result?.started !== true) throw new ClientError('原生未确认启动系统安装器', 'UPDATE_NOT_STARTED');
    update({update: {...getState().update, status: 'installing', error: undefined, errorCode: undefined}});
  }

  function failure(error: unknown): UpdateState {
    const current = getState().update;
    // 权限不足、取消或安装器失败不影响包的验证结果，可从原包重试。
    const retryable = current?.status === 'ready' && current.verified === true &&
      error instanceof ClientError && retryableInstallErrors.has(error.code);
    return {...current, status: retryable ? 'ready' : 'error', downloadProgress: undefined,
      error: errorText(error), errorCode: error instanceof ClientError ? error.code : undefined};
  }

  function canCheckAutomatically() {
    const state = getState();
    return !isDisposed() && !state.busy.importConfig && state.ready && preferencesLoaded() && state.settings?.autoUpdateApp === true;
  }

  async function checkAutomatically(onOpen = false) {
    if (!supportsCheck || !canCheckAutomatically() || (!onOpen && !supportsAutomaticInstall) || isBusy() ||
        getState().update?.status === 'installing') return;
    const current = getState().update;
    const downloaded = current?.status === 'ready' && current.verified === true ? current : undefined;
    const canInstall = () => canCheckAutomatically() && supportsAutomaticInstall;
    automaticRunning = true;
    try {
      await perform('checkUpdate');
      const checked = getState().update;
      if (!canCheckAutomatically() || checked?.status !== 'available') return;
      if (downloaded && matchesPackage(downloaded, checked)) {
        update({update: {...downloaded, notes: checked.notes}});
        // 返回客户端时允许重试安装授权，避免自动重开已取消的安装。
        const retryDesktop = (dependencies.platform === 'linux' || dependencies.platform === 'macos') &&
          downloaded.errorCode === 'UPDATE_INSTALL_FAILED';
        if (downloaded.errorCode && downloaded.errorCode !== 'INSTALL_PERMISSION_REQUIRED' && !retryDesktop) return;
      } else {
        if (!canInstall()) return;
        await perform('downloadUpdate');
      }
      // 下载期间用户可以关闭自动更新，或开始导入配置。
      if (canInstall()) {
        busy('installUpdate', true);
        try {await perform('installUpdate', true);}
        finally {busy('installUpdate', false);}
      }
    } catch (error) {
      // 后台错误只显示在更新页。检查失败时继续保留上次已验签的安装包。
      if (!isDisposed()) update({update: downloaded && getState().update?.status === 'checking'
        ? {...downloaded, error: errorText(error)} : failure(error)});
    } finally {
      automaticRunning = false;
    }
  }

  return {
    perform, failure, isBusy, checkAutomatically,
    // 导入配置与自动更新、安装互斥，允许并行手动检查更新。
    blocksImport: () => automaticRunning || getState().busy.installUpdate,
    start() {
      // iOS 只在打开或恢复时检查商店版本，不调度周期检查或下载安装。
      if (supportsAutomaticInstall) {
        checkTimer = setInterval(() => {void checkAutomatically();}, CLIENT_TIMING.appUpdateCheckMs);
        (checkTimer as unknown as {unref?: () => void}).unref?.();
      }
      void checkAutomatically(true);
    },
    dispose() {
      if (checkTimer) clearInterval(checkTimer);
    },
  };
}
