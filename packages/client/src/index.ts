import type {
  ApplicationPreferences, ClientController, ClientState, CoreSnapshot, CustomRoutingNodeGroup, GlobalRoutingScript,
  NativeTransport, ProfilePreview, ProxyChain, ProxyNode, RemoteRuleProvider, RemoteRuleProviderDraft, Resource,
  RoutingRule, RoutingRules, RoutingScriptOutput, RoutingTraceInput, RoutingTraceResult, RuleSetContentPage,
  SubscriptionProfile, ThemePreference,
} from '@nodex/contracts';
import {
  canSelectProxyGroupMember, CLIENT_LIMITS, CLIENT_TIMING, defaultDelayConcurrency, DEFAULT_MAC_NETWORK,
  DEFAULT_NODE_DISPLAY_MODE, DEFAULT_NODE_SORT_MODE, DEFAULT_PROFILE_UPDATE_HOURS, DEFAULT_PROXY_PORTS,
  DEFAULT_TEST_URL, DEFAULT_THEME, defaultServiceSettings, effectiveSubscriptionUserAgent, egressSelections,
  GLOBAL_ROUTING_ID, INITIAL_CORE, ROUTE_MODES, THEME_OPTIONS,
} from '@nodex/contracts';
import {FBoardApi, normalizeBaseUrl, rows} from './fboard';
import {createHttp, type HttpOptions} from './http';
import {ClientError, errorText, nativeCaller, record, requiredProxyName, requiredText, safeWebUrl, uniqueId} from './native';
import {
  decodeSubscriptionSource, downloadSubscription, subscriptionFailureDetail, subscriptionHttp,
  normalizeLegacyTLSConfig, parseSubscription, proxyShareProfileInput, subscriptionMetadata,
} from './subscriptions';
import {editComposedProfile, overlayContent, yamlMap} from './profile-overlay';
import {
  checkRoutingReferences, compiledRoutingRules, disabledRoutingIndices, editableRoutingConfig,
  globalRoutingView, readStoredRoutingRules, routingDefinition, routingRulesFor, runtimeBaseConfig,
  runtimeProfileOverride,
} from './routing';
import {
  chainRoutingScriptOutput, checkedGlobalRoutingScript, checkedGlobalRoutingScripts, checkedRoutingScriptOutput,
  routingScriptInput,
} from './routing-plan';
import {readRoutingNodeGroups} from './routing-groups';
import {migrateGlobalScripts, migrateRoutingPlan} from './routing-migration';
import {readFinalRuleDisables, routingRuleHit} from './final-rules';
import {
  builtInRuleProviders, builtInRemoteRuleProvider, catalogRuleProvider, mergeRemoteRuleEdits,
  normalizeRemoteRuleProvider, readStoredRemoteRuleProviders,
} from './remote-rules';
import {readStoredProxyChains} from './proxy-chains';
import {chainDependencyIds, proxyChainView} from './proxy-chain-profiles';
import {changedChainNames, renamedChains, routeUsesChains, selectionUsesChains} from './proxy-chain-selection';
import {createMitmControl} from './mitm';
import {createNetworkRecords} from './network-records';
import {createAppUpdates, isAppUpdateCommand} from './app-update';
import {profilePreview} from './preview';
import {dnsCategory, dnsQuestion, dnsRecord, dnsRecordList, resource, resourceList, settingsPatch, startupSettings} from './management';
import {applyRefreshSummaries, refreshSummaries, refreshSummaryOnly} from './refresh-summary';
import {autoUpdateHours, editProfileMetadata, keepProfileName, profileUpdateDue, profileUpdateSettings} from './profiles';
import {parseInstallLink} from './links';
import {editorPayload} from './editor';
import {
  applicationPreferences, corePreferences, initialPreferences, migrateLegacyPreferences, preferenceEntryPatch,
  preferenceFingerprint, preferencesRecord, PREFERENCES_KEY, unwrapPreferenceStorage,
} from './preferences';
import {createNodeDiagnosis} from './diagnosis';
import {createEgress} from './egress';
import {createServices, SERVICE_SETTINGS_KEY, serviceSettings} from './services';
import {applyImportSteps, backupImage, decodeBackup, encodeBackup, type ImportStep} from './config-backup';
import {validateGlobalGroup} from './global-groups';
import {DelayQueue} from './delay-queue';
import {DelayHistory, delayScopeTag, delayTarget, visibleDelay, withoutMeasuredDelay, type DelayResult, type UnboundDelay} from './delay-history';
import {createPreviewDelay, previewChainSelections, type PreviewDelayContext} from './preview-delay';
import {alertInput, appendAlert} from './alerts';
import {appearancePreferences, DEFAULT_APPEARANCE} from './appearance';
import {shareNamedList} from './snapshot-sharing';
import {createAccountPortal, normalizeClientApiUrl, PORTAL_COMMANDS, profileAccountDestination} from './portal';
import {appAccessApps, appAccessPolicy} from './app-access';
import {readConfiguration} from './configuration-recovery';
import {
  clientStateRecord, isCompatibleStoredProfile, isNodeSortMode, pendingOverrideContent, recoverClientState,
  storedSelections, storedSession, storedStringMap, type GlobalScriptChange, type NodeViewPreferences,
  type PendingGlobalOverride, type PersistedState, type ScriptProfileChange,
} from './stored-client';

export {ClientError, nativeCaller} from './native';
export {normalizeCustomChainHop} from './proxy-chains';
export {normalizeLegacyTLSConfig, parseSubscription, subscriptionMetadata} from './subscriptions';
export {FBoardApi} from './fboard';
export {parseInstallLink} from './links';
export {importStashRemoteRuleProviders} from './remote-rules';
export {fboardProfiles, normalizeClientApiUrl, profileAccountDestination} from './portal';

export interface ClientOptions extends HttpOptions {
  /** 真实宿主平台，Linux 渲染进程需显式提供。 */
  platform?: string;
  /** 支持独立存储项的宿主可单独保存节点选择，兼容只实现单文件存储的嵌入方。 */
  separateSelections?: boolean;
  /** 轮询仅更新观测，不承担 VPN 心跳；0 供测试和自带事件桥的宿主关闭轮询。 */
  pollIntervalMs?: number;
  storageKey?: string;
  /** 订阅自动更新的轮询间隔。设为 0 可关闭周期检查，不影响启动刷新或客户端版本检查。 */
  autoUpdateIntervalMs?: number;
  /** Linux 通用 HTTP 使用独立的宿主桥，订阅仍由支持独立路由的原生入口下载。 */
  subscriptionViaCore?: boolean;
  now?: () => number;
}

interface LaunchOptions {
  removeOnSuccess?: string;
  routing?: boolean;
  refresh?: boolean;
  preservePendingActivation?: boolean;
  allowTunElevation?: boolean;
}

interface ActivateOptions {
  preservePendingActivation?: boolean;
  controlTileId?: string;
  allowTunElevation?: boolean;
}

/** 激活确认在生命周期队列外等待，停止命令可立即入队。 */
interface ActivationWaiter {
  done: Promise<void>;
  complete: () => void;
  /** 只有从该序号开始的快照才能用于判定切换中断或版本不匹配。 */
  failureFrom?: number;
}

/** 原生受理启动到快照确认之间的临时状态，不能直接充当已生效的订阅。 */
interface PendingStart {
  profile: SubscriptionProfile;
  selectDefaults: boolean;
  removeOnSuccess?: string;
  waitingForLaunch?: boolean;
  // 三种启动路径分别记录可采信的最早快照序号，避免旧请求的迟到回包触发错误回退。
  activationObservationFrom?: number;
  routingObservationFrom?: number;
  coldObservationFrom?: number;
  previousVpn?: SubscriptionProfile;
  unconfirmedUntil?: number;
  refresh?: boolean;
  activation?: ActivationWaiter;
  preservePendingActivation?: boolean;
  selectionOverrides?: Record<string, string>;
}

type Payload = Record<string, unknown>;
type DesktopNetworkPreferences = NonNullable<ClientState['desktopNetworkPreferences']>;

const GLOBAL_OVERRIDE_ID = 'global-override';
const CLIENT_STATE_KEY = 'nodex.client.v1';
const DESKTOP_NETWORK_KEY = 'nodex.desktop-network.v1';
const DESKTOP_SWITCHES = [['systemProxy', '系统代理'], ['tun', '虚拟网卡']] as const;
const PROFILE_SWITCH_ROLLBACK = '切换订阅失败，已回退';
const NODE_SWITCH_ROLLBACK = '切换节点失败，已回退';

// 这些交互共享内核生命周期队列，不能与订阅切换或网络开关并行执行。
const CORE_COMMANDS = new Set([
  'start', 'stop', 'activateProfile', 'setMode', 'selectProxy', 'selectGlobalGroup',
  'setSystemProxy', 'setTun', 'setLan', 'applySettings', 'saveProfileConfig', 'validateProfileConfig', 'editProfile',
]);

/** 实际路由身份不依赖快照数组顺序；测速与流量变化不会使出口观测失效。 */
function routeIdentity(core: CoreSnapshot, group?: string): string {
  const selections = egressSelections(core.groups, group);
  return JSON.stringify([core.instanceId, core.generation, core.revision, core.state, core.mode, group, selections]);
}

/** 每个宿主只创建一个控制器；页面卸载只能取消订阅，不能停止原生服务。 */
export function createClient(transport: NativeTransport, options: ClientOptions = {}): ClientController & {
  setSystemVpnEnabled(enabled: boolean, controlTileId?: string): Promise<void>;
  setWidgetMode(mode: 'rule' | 'global' | 'direct'): Promise<void>;
  scanAndImportSubscription(): Promise<boolean>;
  dispose(): void;
} {
  const call = nativeCaller(transport);
  const http = createHttp(options);
  let state: ClientState = {
    ready: false, theme: DEFAULT_THEME, appearance: {...DEFAULT_APPEARANCE}, profiles: [], core: {...INITIAL_CORE, groups: [], nodes: [], connections: [], capabilities: {}},
    busy: {}, plans: [], orders: [], announcements: [], tutorials: [], tickets: [], logs: [], records: [], resources: [], dnsRecords: [],
  };
  const listeners = new Set<() => void>();
  let initialization: Promise<void> | undefined;
  let appOpened = false;
  let appServicesStarted = false;
  let polling: ReturnType<typeof setInterval> | undefined;
  let viewVisible = true, viewPage = 'home', refreshOnReturn = false, skippedConnections = false;
  const needsConnections = () => viewVisible && (viewPage === 'home' || viewPage === 'connections');
  let autoUpdateTimer: ReturnType<typeof setInterval> | undefined;
  let linksTimer: ReturnType<typeof setInterval> | undefined;
  let linksAvailable = true, linksPolling = false;
  let checkingProfileUpdates = false;
  const mobileDelayTesting = options.platform === 'android' || options.platform === 'ios';
  // 仅支持原生备份事务的宿主可执行配置恢复。
  const canRecoverConfiguration = ['windows', 'android', 'linux', 'macos', 'ios'].includes(options.platform ?? '');
  const configStorageKey = () => options.storageKey || CLIENT_STATE_KEY;
  let pollInProgress = false;
  let fullObservations = 0;
  let disposed = false;
  const desktopNetworking = options.platform === 'windows' || options.platform === 'linux' || options.platform === 'macos';
  let windowsTunDeclined = false;
  let saveQueue: Promise<void> = Promise.resolve();
  let selectionGeneration: string | undefined;
  const selectionKey = `${configStorageKey()}.selection`;
  let configWriteFence: Promise<void> | undefined;
  let coreQueue: Promise<unknown> = Promise.resolve();
  let appAccessQueue: Promise<void> = Promise.resolve();
  let pendingProfileSwitches = 0;
  let pendingProxySelections = 0;
  let pendingGlobalSelections = 0;
  let pendingSettingsSaves = 0;
  let systemStops = 0;
  let preferencesQueue: Promise<unknown> = Promise.resolve();
  let linkImportQueue: Promise<void> = Promise.resolve();
  let editorQueue: Promise<void> = Promise.resolve();
  let appearanceQueue: Promise<void> = Promise.resolve();
  const appearanceOperations = new Map<string, Promise<void>>();
  let requestedEditorSession: string | undefined;
  let pendingCandidates: Record<string, SubscriptionProfile> = {};
  let deferredChainRevisions: Record<string, string> = {};
  let orderRequests: Record<string, string> = {};
  let profileSelections: Record<string, Record<string, string>> = {};
  let authBase: string | undefined;
  let authAttempt = 0;
  let snapshotSequence = 0, appliedSnapshotSequence = 0;
  const retiredInstances = new Set<string>();
  let settingsSequence = 0;
  let preferencesLoaded = false;
  let cachedPreferenceSource: ClientState['settings'];
  let cachedPreferences: ApplicationPreferences | undefined;
  let cachedPreferenceFingerprint: string | undefined;
  let settingsSyncSequence = 0;
  let settingsMirror: {fingerprint: string; instanceId: string} | undefined;
  let backgroundSyncQueued = false;
  let resourceMutation = 0;
  const ruleRefreshes = new Map<string, Promise<Resource>>();
  let batchNames: ReadonlySet<string> | undefined;
  // 同一份配置下的所有目录项共享解析结果，避免批量更新时重复解析数千次 YAML。
  let ruleCatalogCache: {profiles: readonly SubscriptionProfile[]; profile: SubscriptionProfile; global?: string;
    generated?: Set<string>; custom: Map<string, RemoteRuleProvider>} | undefined;
  let dnsRecordsSequence = 0, homeDnsSequence = 0, dnsResultSequence = 0;
  const homeRecordLoads = new Map<'requests' | 'dns', Promise<void>>();
  let logsSequence = 0;
  let validationSequence = 0;
  let alertSequence = 0;
  let lastCoreError: string | undefined;
  let lastPortFallback: string | undefined;

  let pendingStart: PendingStart | undefined;
  let profileSwitch: {id: string; launch?: PendingStart} | undefined;
  // 取出 pendingStart 后仍可能异步恢复预选，编辑操作需等待最终提交。
  const committingProfiles = new Set<string>();
  const proxySwitches = new Map<string, NonNullable<ClientState['requestedProxySelections']>[number]>();
  let delayProfile: string | undefined;
  let delayRevision: string | undefined;
  let delayGeneration: number | undefined;
  let previewPreparation: {identity: string; promise: ReturnType<typeof syncSettings>} | undefined;
  let bulkDelayAttempt: {scope: string} | undefined;
  const delayHistory = new DelayHistory();
  const refreshedForDelay = new Set<string>();
  const delayHistoryKey = `${configStorageKey()}.delay-history`;
  let delayHistoryWrites = Promise.resolve();
  let automaticDelayRequested = false, automaticDelayCheckQueued = false;
  const delayResults = new Map<string, DelayResult>();
  let delayTargetTag = '', previewChainTag = '', runtimeChainTag = '';
  // 原生测速历史按 URL 合并，无法区分请求发起时的前置组和超时时间。
  // 前置组切换后，受影响的节点仅采用当前批次或相同条件下保存的实测结果。
  let delayRuntime = '', ignoreNativeDelay: UnboundDelay | undefined;
  let previewDelayEpoch = 0;
  let previewBaseVersion = 0;
  let previewBase: ProfilePreview | undefined;
  let previewBaseConfig: string | undefined, previewBaseRevision: string | undefined;
  let previewBaseSelections: Record<string, string> | undefined;
  let previewBaseDependencies: string | undefined;
  let documentChainDependencies: string | undefined;
  let globalOverride: string | undefined;
  let globalOverrideVersion = 0;
  // 全局规则独立于订阅和迁移字段 sharedRoutingRules，订阅更新不会复制全局规则。
  let globalRoutingRules: RoutingRule[] = [];
  let pendingGlobalOverride: PendingGlobalOverride | undefined;
  const chainProjections = new Map<string, {hidden: ReadonlySet<string>; syntheticGlobal: boolean}>();
  let chainRefreshQueued = false;
  const profileEpochs = new Map<string, number>();
  const profileRefreshes = new Map<string, Promise<void>>();
  const verifiedRefreshes = new WeakMap<SubscriptionProfile, {instance: string; generation: number; settings: string; layer: string}>();
  const now = () => options.now?.() ?? Date.now();
  const timestamp = () => new Date(now()).toISOString();

  const diagnosis = createNodeDiagnosis({
    storageScope: configStorageKey(),
    getState: () => state,
    previewContext: () => state.coreError ? undefined : previewDelayContext(),
    syncPreviewSettings: () => enqueueCore(() => syncSettings()),
    call: (method, payload) => call(method, payload),
    update: patch => {
      update({...patch, ...(typeof patch.nodeDiagnosisLoading === 'boolean' && {
        busy: {...state.busy, diagnoseNode: patch.nodeDiagnosisLoading},
      })});
    },
  });
  const egress = createEgress({
    getState: () => state,
    call: (method, payload) => call(method, payload),
    identity: group => routeIdentity(state.core, group),
    update: patch => {
      update({...patch, ...(typeof patch.egressLoading === 'boolean' && {
        busy: {...state.busy, loadEgress: patch.egressLoading},
      })});
    },
  });
  const services = createServices({
    getState: () => state, call: (method, payload) => call(method, payload),
    identity: () => routeIdentity(state.core), now, update,
  });
  const mitm = createMitmControl(call);
  const networkRecords = createNetworkRecords(call);
  const appUpdates = createAppUpdates({
    get platform() {return options.platform;},
    getState: () => state, isDisposed: () => disposed, preferencesLoaded: () => preferencesLoaded,
    call, update, busy,
  });
  const changedDelays = new Set<string>();
  let previewDirty = false;
  let delayFrame: ReturnType<typeof setTimeout> | undefined;
  // 同时测速的节点数受宿主并发上限和用户设置共同限制。
  const delayLimit = mobileDelayTesting ? CLIENT_LIMITS.mobileDelayConcurrency : CLIENT_LIMITS.desktopDelayConcurrency;
  const delayQueue = new DelayQueue(
    () => Math.min(delayLimit, state.settings?.testConcurrency ?? defaultDelayConcurrency(options.platform)),
    defer => {
      if (disposed) return;
      // 批量测速每帧最多重建一次节点和加载状态集合，首帧、单点测速和批次结束时立即刷新。
      if (!defer) flushDelayFrame();
      else delayFrame ??= setTimeout(flushDelayFrame, 16);
    },
  );
  function flushDelayFrame() {
    if (delayFrame !== undefined) clearTimeout(delayFrame);
    delayFrame = undefined;
    if (disposed) return;
    const patch: Partial<ClientState> = {};
    if (changedDelays.size) {
      const saved = delayProfile && delayRevision
        ? delayHistory.get(delayProfile, delayRevision, measurementScope(), state.core.nodes)?.results : undefined;
      patch.core = {...state.core, nodes: state.core.nodes.map(item => changedDelays.has(item.name)
        ? {...item, ...visibleDelay(delayResults.get(item.name), saved?.get(item.name))} : item)};
      changedDelays.clear();
    }
    if (previewDirty) {
      previewDirty = false;
      const next = previewState(), previous = state.profilePreview;
      patch.profilePreview = next && previous ? {...next, nodes: shareNamedList(previous.nodes, next.nodes),
        groups: shareNamedList(previous.groups, next.groups)} : next;
    }
    const testing = delayQueue.testing;
    update({...patch, delayTesting: testing, busy: {...state.busy, testDelay: !!testing.length || delayQueue.batchRunning, testDelayAll: delayQueue.batchRunning}});
  }
  const previewDelay = createPreviewDelay({context: previewDelayContext, call: (method, payload) => call(method, payload),
    publish: () => {previewDirty = true;}});
  const accountPortal = createAccountPortal({getState: () => state, call: (method, payload) => call(method, payload), update, platform: options.platform,
    importSubscription: url => command('importUrlScheme', {url, allowHttp: true})});

  function update(patch: Partial<ClientState>, alertOnError = true) {
    const has = (key: keyof ClientState) => Object.prototype.hasOwnProperty.call(patch, key);
    let alerts = patch.alerts || state.alerts;
    const append = (level: 'error' | 'warning', message: string) => {alerts = appendAlert(alerts, {level, message}, () => ++alertSequence);};
    if (alertOnError && typeof patch.error === 'string' && patch.error.trim()) append('error', patch.error);
    if (has('coreError')) {
      if (patch.coreError && patch.coreError !== lastCoreError) append('error', patch.coreError);
      // 轮询故障按连续失败区间去重，恢复后再次失败才产生新提示。
      lastCoreError = patch.coreError;
    }
    if (typeof patch.notice === 'string' && patch.noticeLevel === 'warning') append('warning', patch.notice);
    if (has('notice')) patch = {...patch, noticeLevel: patch.noticeLevel || 'info'};
    if (alerts !== state.alerts) patch = {...patch, alerts};
    state = {...state, ...patch};
    // 切换订阅、设置或内核实例时清除失效请求的加载状态，并忽略迟到结果。
    if (delayQueue.invalidateIfStale()) state = {...state, delayTesting: [], busy: {...state.busy, testDelay: false, testDelayAll: false}};
    if (['profiles', 'activeProfileId', 'pendingActivation', 'core', 'coreObserved', 'coreError', 'settings'].some(key => Object.prototype.hasOwnProperty.call(patch, key))) {
      const preview = previewState(), previous = state.profilePreview;
      state = {...state, profilePreview: preview && previous ? {...preview,
        nodes: shareNamedList(previous.nodes, preview.nodes), groups: shareNamedList(previous.groups, preview.groups)} : preview};
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'profiles') || Object.prototype.hasOwnProperty.call(patch, 'activeProfileId')) {
      // 新建草稿尚未分配订阅 ID，后台订阅刷新不应把正在编辑的草稿关闭。
      if (state.profileDocument && !['create', 'globalOverride', 'scriptOverride'].includes(state.profileDocument.kind) && !state.profiles.some(profile => profile.id === state.profileDocument?.profileId)) state = {...state, profileDocument: undefined};
      if (state.profileValidation && state.profileValidation.profileId !== state.profileDocument?.profileId && !state.profiles.some(profile => profile.id === state.profileValidation?.profileId)) state = {...state, profileValidation: undefined};
    }
    if (has('profiles')) {
      const ids = new Set(state.profiles.map(profile => profile.id));
      for (const id of refreshedForDelay) if (!ids.has(id)) refreshedForDelay.delete(id);
      if (delayHistory.retain(ids)) void saveDelayHistory();
      accountPortal.reconcile();
    }
    for (const listener of listeners) listener();
    if (automaticDelayPending()) queueAutomaticDelayCheck();
  }

  function switchRollback(message: string, cause: string): Partial<ClientState> {
    return {error: cause, alerts: appendAlert(state.alerts, {level: 'error', message}, () => ++alertSequence)};
  }
  function busy(name: string, enabled: boolean) {update({busy: {...state.busy, [name]: enabled}});}
  function enqueueCore<T>(task: () => Promise<T>): Promise<T> {
    const operation = coreQueue.catch(() => {}).then(task);
    coreQueue = operation;
    return operation;
  }
  function enqueuePreferences<T>(task: () => Promise<T>): Promise<T> {
    const operation = preferencesQueue.catch(() => {}).then(task);
    preferencesQueue = operation;
    return operation;
  }

  // 主配置每次成功提交都会换代。旧副本、失败的导入和乱序写入不能覆盖其他配置的选择。
  async function restoreSelections(base: Record<string, unknown>) {
    if (!options.separateSelections || typeof base.selectionGeneration !== 'string' || !base.selectionGeneration) return base;
    selectionGeneration = base.selectionGeneration;
    try {
      const saved = record(unwrapPreferenceStorage(await call('storage.get', {key: selectionKey})));
      if (saved.version === 1 && saved.generation === selectionGeneration && saved.profileSelections &&
        typeof saved.profileSelections === 'object' && !Array.isArray(saved.profileSelections) &&
        (saved.nodeDisplayMode === 'default' || saved.nodeDisplayMode === 'compact') && isNodeSortMode(saved.nodeSortMode)) return saved;
    } catch { /* 可选小文件损坏时沿用主记录，禁止触发整份配置重建。 */ }
    return base;
  }

  function persist(nodeView?: NodeViewPreferences, lightweight = !!nodeView,
    edit?: Pick<PersistedState, 'profiles' | 'pendingCandidates' | 'deferredChainRevisions' | 'pendingActivation'> &
      Partial<Pick<PersistedState, 'activeProfileId' | 'profileSelections' | 'pendingGlobalOverride'>>): Promise<void> {
    if (state.storageLoadError) return Promise.reject(new ClientError(state.storageLoadError, 'STORAGE_READ_REQUIRED'));
    if (configWriteFence) return configWriteFence.then(() => persist(nodeView, lightweight, edit));
    if (options.separateSelections && selectionGeneration && lightweight) {
      const summaries = refreshSummaries(state.profiles);
      const activeProfileId = state.activeProfileId;
      const choices = JSON.parse(JSON.stringify(profileSelections));
      const operation = saveQueue.catch(() => {}).then(async () => {
        const value = {version: 1, generation: selectionGeneration, activeProfileId, profileSelections: choices, summaries,
          nodeDisplayMode: nodeView?.nodeDisplayMode ?? state.nodeDisplayMode ?? DEFAULT_NODE_DISPLAY_MODE,
          nodeSortMode: nodeView?.nodeSortMode ?? state.nodeSortMode ?? DEFAULT_NODE_SORT_MODE};
        await call('storage.set', {key: selectionKey, value});
        if (nodeView) update(nodeView);
      });
      saveQueue = operation;
      return operation;
    }
    const value: PersistedState = {version: 1, theme: state.theme, appearance: state.appearance, profiles: state.profiles, globalOverride,
      globalRoutingRules, pendingGlobalOverride, activeProfileId: state.activeProfileId, session: state.session, orderRequests,
      pendingCandidates, deferredChainRevisions, profileSelections, pendingActivation: state.pendingActivation, routingScripts: state.routingScripts, ...edit};
    // 在入队时捕获快照；前一次失败不阻止用户之后重新保存。
    const saved = JSON.parse(JSON.stringify(value)) as PersistedState;
    const operation = saveQueue.catch(() => {}).then(async () => {
      // 其他配置保存与节点视图切换可能同时排队，写入时取最近成功保存的显示和排序偏好。
      saved.nodeDisplayMode = nodeView?.nodeDisplayMode ?? state.nodeDisplayMode;
      saved.nodeSortMode = nodeView?.nodeSortMode ?? state.nodeSortMode;
      if (options.separateSelections) saved.selectionGeneration = uniqueId('preferences');
      await call('storage.set', {key: configStorageKey(), value: saved});
      selectionGeneration = saved.selectionGeneration;
      if (nodeView) update(nodeView);
    });
    saveQueue = operation;
    return operation;
  }

  const api = new FBoardApi({
    getSession: () => state.session,
    setSession: async session => {
      const changed = !session || session.baseUrl !== state.session?.baseUrl || String(session.user.id) !== String(state.session?.user.id);
      update({session, ...(changed ? {account: undefined, plans: [], orders: [], tickets: [], ticketDetail: undefined, quote: undefined, announcements: [], tutorials: [], contentDetail: undefined} : {})});
      await persist();
    },
  }, options);

  function profileFor(id: unknown): SubscriptionProfile {
    const profile = state.profiles.find(item => item.id === id);
    if (!profile) throw new ClientError('请选择有效的订阅来源', 'PROFILE_REQUIRED');
    return profile;
  }
  function profileStarting(id: string) {
    return pendingStart?.profile.id === id || committingProfiles.has(id);
  }
  function assertProfileWritable(id: string) {
    // 隧道先受理、后报告运行版本。在此期间目标订阅可能还不是 activeProfileId。
    if (profileStarting(id)) throw new ClientError('系统正在启动此订阅，请稍后重试', 'CORE_BUSY');
  }
  function deferredChainProfile(id: string): SubscriptionProfile | undefined {
    const candidate = pendingCandidates[id];
    return candidate?.revision === deferredChainRevisions[id] ? candidate : undefined;
  }
  function setDeferredChainProfile(candidate: SubscriptionProfile) {
    pendingCandidates[candidate.id] = candidate;
    deferredChainRevisions[candidate.id] = candidate.revision;
  }
  function clearPendingProfile(id: string) {
    delete pendingCandidates[id];
    delete deferredChainRevisions[id];
  }
  // 手动组改为自动组时，同名旧选择不能作为 URLTest 的固定出口。
  // 只处理新切入自动模式的组，保留用户后来在自动组里主动指定的节点和父组选择。
  function selectionsForProfile(candidate: SubscriptionProfile) {
    const saved = profileSelections[candidate.id];
    if (!saved || !candidate.routingNodeGroups?.length) return saved;
    const previous = state.profiles.find(profile => profile.id === candidate.id)?.routingNodeGroups;
    if (previous === candidate.routingNodeGroups) return saved;
    const automatic = new Map(previous?.filter(group => group.selectionMode === 'auto').map(group => [group.name, group.id]));
    let next = saved;
    for (const group of candidate.routingNodeGroups) {
      if (group.selectionMode !== 'auto' || automatic.get(group.name) === group.id || !Object.hasOwn(saved, group.name)) continue;
      if (next === saved) next = {...saved};
      delete next[group.name];
    }
    return next;
  }
  function chainSelections(candidate: SubscriptionProfile): Record<string, string> | undefined {
    const previous = state.profiles.find(profile => profile.id === candidate.id);
    const renames = renamedChains(previous?.proxyChains, candidate.proxyChains);
    if (!renames.size) return;
    const choices = {...profileSelections[candidate.id]};
    if (state.activeProfileId === candidate.id && state.core.state === 'running') {
      for (const group of state.core.groups) if (group.type === 'Selector' && group.now) choices[group.name] = group.now;
    }
    const updated = Object.fromEntries(Object.entries(choices).flatMap(([group, name]) => {
      const renamed = renames.get(name);
      return renamed ? [[group, renamed]] : [];
    }));
    return Object.keys(updated).length ? updated : undefined;
  }
  function previewSource(): SubscriptionProfile | undefined {
    const active = state.profiles.find(profile => profile.id === state.activeProfileId);
    return active && state.core.state === 'stopped' ? pendingCandidates[active.id] || active : active;
  }
  function chainSourceVersion(profile: SubscriptionProfile): string {
    if (!profile.proxyChains?.length) return '';
    return JSON.stringify(chainDependencyIds(profile).map(id => [id, state.profiles.find(item => item.id === id)?.revision]));
  }
  function globalFor(profile: SubscriptionProfile): string | undefined {
    return pendingGlobalOverride?.profileId === profile.id && pendingGlobalOverride.revision === profile.revision
      ? pendingGlobalOverride.text : globalOverride;
  }
  function rulesFor(profile: SubscriptionProfile): RoutingRule[] {
    const pending = pendingGlobalOverride;
    return pending?.profileId === profile.id && pending.revision === profile.revision
      ? pending.globalRoutingRules ?? globalRoutingRules : globalRoutingRules;
  }
  function profileLayerVersion(profile: SubscriptionProfile): string {
    return JSON.stringify([globalOverrideVersion, pendingGlobalOverride?.revision, chainSourceVersion(profile)]);
  }
  function settleGlobalOverride(revision: string, applied: boolean) {
    const pending = pendingGlobalOverride;
    if (pending?.revision !== revision) return;
    pendingGlobalOverride = undefined;
    if (applied) {
      globalOverride = pending.text;
      if (pending.globalRoutingRules) globalRoutingRules = pending.globalRoutingRules;
      ++globalOverrideVersion;
    }
    return applied ? pending.scriptChange : undefined;
  }
  // 只跟踪被链式节点实际引用的前置组。普通节点选择不影响其独立探测结果。
  function chainTag(topology: Pick<ProfilePreview, 'nodes' | 'groups'>, running = false) {
    const {chainSelections} = previewChainSelections(topology, running);
    return chainSelections ? '/chain' + delayScopeTag(JSON.stringify(Object.entries(chainSelections).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))) : '';
  }
  function measurementScope() {
    return delayTargetTag + (state.core.state === 'stopped' ? previewChainTag : runtimeChainTag);
  }
  function suppressUnboundDelays(kind: UnboundDelay) {
    if (ignoreNativeDelay === 'all' || ignoreNativeDelay === kind) return;
    ignoreNativeDelay = kind;
    // 每代仅在隔离范围扩大时写一次。刷新快照及连续切换前置组不重复落盘。
    if (delayRuntime && delayHistory.markUnbound(delayRuntime, kind)) void saveDelayHistory();
  }
  function basePreview(): ProfilePreview | undefined {
    const source = previewSource();
    if (!source) {previewBase = undefined; return undefined;}
    const selections = selectionsForProfile(source);
    const pending = state.core.state === 'stopped' && !!pendingCandidates[source.id];
    let dependencies = '';
    try {dependencies = profileLayerVersion(source);}
    catch {/* 宿主配置错误由预览解析器统一处理。 */}
    // 每秒快照只更新成绩投影，不重复解析大型订阅；实际配置/版本/预选变化才重建静态结构。
    const sourceChanged = !previewBase || previewBase.profileId !== source.id || previewBaseConfig !== source.config || previewBaseRevision !== source.revision
      || previewBaseDependencies !== dependencies || !!previewBase.pending !== pending;
    if (sourceChanged || previewBaseSelections !== selections) {
      previewBaseConfig = source.config; previewBaseRevision = source.revision; previewBaseSelections = selections;
      previewBaseDependencies = dependencies;
      previewBase = {...profilePreview(source, selections, state.profiles, globalFor(source)), ...(pending ? {pending: true} : {})};
      const tag = chainTag(previewBase);
      if (sourceChanged || previewChainTag !== tag) ++previewBaseVersion;
      previewChainTag = tag;
    }
    return previewBase;
  }
  function previewDelayContext(): PreviewDelayContext | undefined {
    const source = previewSource(), preview = basePreview();
    if (disposed || !source || !preview || !preferencesLoaded || !state.coreObserved || state.core.state !== 'stopped' ||
      ['start', 'stop', 'activateProfile', 'applySettings', 'saveProfileConfig', 'removeProfile', 'logout'].some(name => state.busy[name])) return undefined;
    const preferences = currentPreferences();
    // 缓存按配置正文判定版本，快照使用数字标识以免重复复制含凭据的 YAML。
    return {batch: state.core.capabilities.previewDelayBatch === true, profile: source, profiles: state.profiles, globalOverride: globalFor(source), globalRoutingRules: rulesFor(source), preview, preferences, instanceId: state.core.instanceId, identity: JSON.stringify([source.id, source.revision, previewBaseVersion,
        profileEpochs.get(source.id) || 0, previewDelayEpoch, corePreferenceFingerprint(), state.core.instanceId, state.core.generation, state.core.revision])};
  }
  function previewState(): ProfilePreview | undefined {
    const preview = basePreview();
    if (!preview) return;
    const saved = state.core.state === 'stopped' ? delayHistory.get(preview.profileId, preview.revision, measurementScope(), preview.nodes)?.results : undefined;
    return previewDelay.project(preview, previewDelayContext()?.identity, saved);
  }
  function putProfile(profile: SubscriptionProfile) {
    profileEpochs.set(profile.id, (profileEpochs.get(profile.id) || 0) + 1);
    const previous = state.profiles.find(item => item.id === profile.id);
    update({profiles: previous ? state.profiles.map(item => item.id === profile.id ? profile : item) : [...state.profiles, profile]});
    if (previous && (previous.config !== profile.config || previous.customOverride !== profile.customOverride)) {
      queueChainDependencyRefresh(profile.id);
    }
  }
  /** 元数据、待应用版本和关联网址一次写入。失败时不发布临时网址，也不清除正在编辑的文档。
   * 核心队列外的主题、节点视图等保存需等本次结果确定后，才能采集完整配置快照。 */
  async function saveProfileMetadata(payload: Payload) {
    const old = profileFor(payload.id);
    assertProfileWritable(old.id);
    const edited = editProfileMetadata(old, payload);
    const changedUrl = old.url !== edited.url;
    const deferred = deferredChainProfile(old.id);
    const candidates = {...pendingCandidates}, revisions = {...deferredChainRevisions};
    if (changedUrl) {
      if (deferred) candidates[old.id] = {...edited, proxyChains: deferred.proxyChains, routingRules: deferred.routingRules, revision: deferred.revision};
      else {delete candidates[old.id]; delete revisions[old.id];}
    } else if (candidates[old.id]) {
      candidates[old.id] = {...candidates[old.id], name: edited.name, nameEdited: edited.nameEdited,
        autoUpdateEnabled: edited.autoUpdateEnabled, autoUpdateHours: edited.autoUpdateHours};
    }
    const clearActivation = changedUrl && state.pendingActivation?.profileId === old.id;
    const writing = persist(undefined, false, {
      profiles: state.profiles.map(item => item.id === old.id ? edited : item),
      pendingCandidates: candidates, deferredChainRevisions: revisions,
      pendingActivation: clearActivation ? undefined : state.pendingActivation,
    });
    configWriteFence = writing.catch(() => {});
    try {
      await writing;
      // 异步确认可能同时提交其他订阅，只更新本次编辑的记录。
      if (candidates[old.id]) pendingCandidates[old.id] = candidates[old.id];
      else clearPendingProfile(old.id);
      putProfile(edited);
      update({notice: '订阅信息已保存',
        ...(clearActivation && state.pendingActivation?.profileId === old.id && {pendingActivation: undefined}),
        ...(changedUrl && state.profileDocument?.profileId === old.id && {profileDocument: undefined})});
    } finally {configWriteFence = undefined;}
  }
  async function insertProfile(profile: SubscriptionProfile) {
    if (pendingGlobalOverride?.scriptChange) throw new ClientError('脚本覆写正在应用，请稍后再添加订阅', 'ROUTING_PENDING');
    const previousActive = state.activeProfileId;
    const profiles = [...state.profiles, profile];
    update({profiles, activeProfileId: profiles.find(item => item.id === previousActive)?.id ?? profiles[0].id});
    try {await persist();} catch (error) {
      update({profiles: state.profiles.filter(item => item.id !== profile.id), ...(state.activeProfileId === profile.id && {activeProfileId: previousActive})});
      throw error;
    }
  }
  async function forgetProfile(id: string) {
    // 连同预选、候选和当前来源一次写入。成功前不触发编辑器关闭、测速清理或链路重建，
    // 否则一次写入失败会让内存中消失的订阅被下次无关保存永久删除。
    if (configWriteFence) await configWriteFence;
    const profiles = state.profiles.filter(item => item.id !== id);
    const candidates = {...pendingCandidates}, revisions = {...deferredChainRevisions}, selections = {...profileSelections};
    delete candidates[id]; delete revisions[id]; delete selections[id];
    const writing = persist(undefined, false, {
      profiles, activeProfileId: state.activeProfileId === id ? profiles[0]?.id : state.activeProfileId,
      pendingCandidates: candidates, deferredChainRevisions: revisions, profileSelections: selections,
      pendingGlobalOverride: pendingGlobalOverride?.profileId === id ? undefined : pendingGlobalOverride,
      pendingActivation: state.pendingActivation?.profileId === id ? undefined : state.pendingActivation,
    });
    configWriteFence = writing.catch(() => {});
    try {
      await writing;
      if (pendingGlobalOverride?.profileId === id) settleGlobalOverride(pendingGlobalOverride.revision, false);
      clearPendingProfile(id);
      delete profileSelections[id];
      profileEpochs.set(id, (profileEpochs.get(id) || 0) + 1);
      const retained = state.profiles.filter(item => item.id !== id);
      update({profiles: retained, activeProfileId: state.activeProfileId === id ? retained[0]?.id : state.activeProfileId,
        ...(state.pendingActivation?.profileId === id && {pendingActivation: undefined})});
      queueChainDependencyRefresh(id);
    } finally {configWriteFence = undefined;}
  }
  function compatibleProfile(profile: SubscriptionProfile): SubscriptionProfile {
    const normalized = normalizeLegacyTLSConfig(profile.config, profile);
    return normalized.changed ? {...profile, config: normalized.config, revision: uniqueId('revision'), updatedAt: new Date().toISOString()} : profile;
  }
  function matchesProfile(snapshot: CoreSnapshot, profile: SubscriptionProfile) {
    return snapshot.state === 'running' && snapshot.revision === profile.revision &&
      (!snapshot.profileId || snapshot.profileId === profile.id);
  }

  /** 界面重建时按订阅标识和版本确认隧道状态，不同订阅可能具有相同版本。 */
  function restoredRuntimeOwner(snapshot: CoreSnapshot) {
    if (!snapshot.profileId || !snapshot.revision || snapshot.state !== 'running' || snapshot.profileId === state.activeProfileId ||
      pendingStart || committingProfiles.size || configWriteFence || state.storageLoadError) return;
    const stored = state.profiles.find(item => item.id === snapshot.profileId);
    if (stored && matchesProfile(snapshot, stored)) return stored;
  }
  function assertRuntimeOwner() {
    const core = state.core;
    if (core.state === 'running' && core.profileId && (core.profileId !== state.activeProfileId ||
      !state.profiles.some(item => item.id === core.profileId && matchesProfile(core, item)))) {
      throw new ClientError('运行配置与当前订阅不一致，请重新选择订阅', 'PROFILE_CHANGED');
    }
  }

  function stoppingVpn() {
    // 磁贴/小组件直接复用核心队列，不经过普通按钮的 busy.stop。
    return systemStops > 0 || state.busy.stop || state.busy.logout;
  }
  /** 仅在原 VPN 已连接、原隧道已停止且用户未主动断开时尝试一次恢复。
   * 恢复操作独立于订阅切换流程，防止失败时递归回滚。恢复结果以隧道状态为准。 */
  async function recoverPreviousVpn(launch: PendingStart): Promise<boolean> {
    const previous = launch.previousVpn;
    if (!previous) return false;
    const current = () => !disposed && pendingStart === launch && state.activeProfileId === previous.id &&
      !stoppingVpn() && state.profiles.some(item => item.id === previous.id && item.revision === previous.revision);
    const restored = () => matchesProfile(state.core, previous) && state.core.tun === true;
    if (restored()) return true;
    if (!current()) return false;
    launch.waitingForLaunch = true;
    const waitForSystem = async () => {
      // 系统可先返回受理；等待期间用户手动停止或切走会使本次恢复失效。
      const attempts = Math.ceil(CLIENT_TIMING.applyTimeoutMs / CLIENT_TIMING.applyPollMs);
      for (let attempt = 0; attempt < attempts && current() && ['starting', 'stopping'].includes(state.core.state); attempt++) {
        await new Promise(resolve => setTimeout(resolve, CLIENT_TIMING.applyPollMs));
        if (current()) await snapshot();
      }
    };
    try {
      await waitForSystem();
      if (!current()) return false;
      // Android 可能已经回滚了内核，但系统网卡接管失败。此时只恢复网卡，不重建内核。
      if (options.platform === 'android' && matchesProfile(state.core, previous) && !state.core.tun) {
        await call('core.tun', {enabled: true});
        await snapshot();
        return current() && restored();
      }
      if (!['stopped', 'error'].includes(state.core.state)) return restored();
      const reply = await startCore(previous, false, undefined, undefined, true);
      await observeStart(previous, reply);
      await waitForSystem();
      return current() && restored();
    } catch {
      if (current()) await snapshot().catch(() => {});
      return current() && restored();
    }
  }

  /** 订阅重载失败时保留原配置和节点选择，恢复状态以实测连接为准。 */
  async function recordRefreshFailure(launch: PendingStart, restored: boolean, reason?: string) {
    const old = launch.previousVpn;
    if (!old || disposed || stoppingVpn() || !state.profiles.includes(old)) return;
    const message = restored ? '更新订阅失败，已恢复原 VPN 连接' : '更新订阅失败，未能恢复原 VPN 连接，请重新连接';
    putProfile({...old, error: reason || message, lastCheckAt: launch.profile.lastCheckAt});
    update({error: message});
    await persist();
  }

  async function finishStart(coreSnapshot: CoreSnapshot, sequence: number) {
    if (pendingStart?.waitingForLaunch || pendingStart?.activationObservationFrom !== undefined && sequence < pendingStart.activationObservationFrom) return;
    // 回执超时后，旧隧道仍在运行时需等待新的状态快照。
    // 若后续快照确认连接已断开，则启动隧道恢复流程。
    const observingTimeout = pendingStart?.unconfirmedUntil !== undefined;
    if (pendingStart?.unconfirmedUntil !== undefined && coreSnapshot.state === 'running' &&
      !matchesProfile(coreSnapshot, pendingStart.profile) && now() >= pendingStart.unconfirmedUntil) {
      const launch = pendingStart;
      pendingStart = undefined;
      if (launch.refresh && launch.previousVpn) {
        await recordRefreshFailure(launch, matchesProfile(coreSnapshot, launch.previousVpn) && !!coreSnapshot.tun);
      } else update({notice: '订阅切换未生效，已按当前连接刷新'});
      return;
    }
    const failureFrom = pendingStart?.activation?.failureFrom;
    const interrupted = coreSnapshot.state === 'error' || coreSnapshot.state === 'stopped';
    if (pendingStart?.coldObservationFrom !== undefined && sequence >= pendingStart.coldObservationFrom && interrupted) {
      // 冷启动确认失败时释放编辑保护，保留待应用草稿。
      pendingStart = undefined;
      return;
    }
    if (pendingStart && (observingTimeout && interrupted || failureFrom !== undefined && sequence >= failureFrom &&
      (interrupted || coreSnapshot.state === 'running' && !matchesProfile(coreSnapshot, pendingStart.profile)))) {
      // 快捷断开也会先读取一次状态。此时的 stopped 是用户意图，不应报告回退失败。
      if (stoppingVpn()) return;
      const launch = pendingStart;
      const restored = launch.previousVpn ? await recoverPreviousVpn(launch) :
        state.profiles.some(item => item.id === state.activeProfileId && matchesProfile(coreSnapshot, item));
      if (pendingStart !== launch) return;
      pendingStart = undefined;
      if (launch.refresh) {
        await recordRefreshFailure(launch, restored, coreSnapshot.lastError);
        return;
      }
      if (profileSwitch?.launch === launch || observingTimeout && !profileSwitch) {
        profileSwitch = undefined;
        const message = restored ? PROFILE_SWITCH_ROLLBACK : '切换订阅失败，未能恢复原连接，请重新连接';
        update({requestedProfileId: undefined, notice: undefined, ...switchRollback(message, coreSnapshot.lastError || message)}, false);
      }
      return;
    }
    if (pendingStart?.routingObservationFrom !== undefined && sequence >= pendingStart.routingObservationFrom
      && (coreSnapshot.state === 'error' || coreSnapshot.state === 'stopped'
        || coreSnapshot.state === 'running' && coreSnapshot.revision !== pendingStart.profile.revision)) {
      const failed = pendingStart.profile;
      pendingStart = undefined;
      if (pendingCandidates[failed.id] === failed) {
        settleGlobalOverride(failed.revision, false);
        if (!deferredChainProfile(failed.id)) clearPendingProfile(failed.id);
        await persist();
      }
      return;
    }
    // 客户端重启后可能由原生继续运行已提交候选，按实际版本恢复全局配置。
    if (!pendingStart && pendingGlobalOverride && coreSnapshot.state === 'running' && coreSnapshot.revision === pendingGlobalOverride.revision) {
      const restored = pendingCandidates[pendingGlobalOverride.profileId];
      if (restored && matchesProfile(coreSnapshot, restored)) pendingStart = {profile: restored, selectDefaults: false};
    }
    if (!pendingStart && coreSnapshot.state === 'running' && state.activeProfileId) {
      const deferred = deferredChainProfile(state.activeProfileId);
      if (deferred && matchesProfile(coreSnapshot, deferred)) {
        pendingStart = {profile: deferred, selectDefaults: false, selectionOverrides: chainSelections(deferred)};
      }
    }
    if (!pendingStart && coreSnapshot.state === 'running' && coreSnapshot.profileId && coreSnapshot.profileId !== state.activeProfileId &&
      !committingProfiles.size && !configWriteFence && state.profiles.some(item => item.id === coreSnapshot.profileId)) {
      const candidate = pendingCandidates[coreSnapshot.profileId];
      if (candidate?.id === coreSnapshot.profileId && matchesProfile(coreSnapshot, candidate)) {
        pendingStart = {profile: candidate, selectDefaults: false, selectionOverrides: chainSelections(candidate)};
      }
    }
    if (!pendingStart || !matchesProfile(coreSnapshot, pendingStart.profile)) return;
    const launch = pendingStart;
    pendingStart = undefined;
    committingProfiles.add(launch.profile.id);
    try {await commitStartedProfile(launch, coreSnapshot);}
    finally {committingProfiles.delete(launch.profile.id);}
  }
  async function commitStartedProfile(launch: PendingStart, coreSnapshot: CoreSnapshot) {
    const {profile: applied, selectDefaults, removeOnSuccess, preservePendingActivation, selectionOverrides} = launch;
    if (!preservePendingActivation) delete deferredChainRevisions[applied.id];
    const appliedGlobal = pendingGlobalOverride?.revision === applied.revision && !pendingGlobalOverride.scriptChange;
    const appliedScripts = settleGlobalOverride(applied.revision, true);
    let selectionWarning: string | undefined;
    let selectionRequested = false;
    const savedSelections = selectionsForProfile(applied);
    const choices = new Map(Object.entries({...savedSelections, ...selectionOverrides}));
    const selectableGroups = coreSnapshot.groups.filter(canSelectProxyGroupMember);
    const groupNames = new Set(selectableGroups.map(group => group.name));
    let storedChoicesChanged = !!selectionOverrides || savedSelections !== profileSelections[applied.id];
    for (const name of choices.keys()) {
      if (!groupNames.has(name) && coreSnapshot.groups.length) {
        choices.delete(name);
        storedChoicesChanged = true;
      }
    }
    // 宿主未提供预选时，仅为选择器补默认成员，自动组只恢复用户保存的选择。
    for (const group of selectableGroups) {
      const groupName = group.name;
      const direct = group.members?.map(member => member.name) ?? group.all;
      const saved = choices.get(groupName);
      const valid = saved !== undefined && direct.includes(saved);
      if (saved !== undefined && !valid) {
        if (group.source === 'internal') selectionWarning = '预选节点或策略组已不在当前配置中，请检查内核实际选择';
        // provider 尚未展开时保留预选，防止空列表覆盖有效记录。
        if (direct.length) {choices.delete(groupName); storedChoicesChanged = true;}
      }
      const needsFallback = group.type === 'Selector' && (selectDefaults || saved !== undefined) && group.source !== 'internal'
        && coreSnapshot.capabilities.selectorSelectionsOnStart !== true;
      const nodeName = valid ? saved : needsFallback ? direct[0] : undefined;
      if (nodeName === undefined) continue;
      if (groupName === 'GLOBAL' && state.core.groups.some(item => item.name === nodeName)) {
        // 订阅或 provider 更新可能引入对 GLOBAL 的循环引用。
        // 恢复前重新检查当前依赖图，跳过会形成环路的选择。
        try {validateGlobalGroup(state.core, nodeName);}
        catch (error) {selectionWarning = `连接已启动，但预选的全局出口分组未恢复：${errorText(error)}`; continue;}
      }
      // 内核已应用自动组预选时，节点不可用由健康检查处理。
      if (group.type !== 'Selector' && coreSnapshot.capabilities.selectorSelectionsOnStart === true) continue;
      if ((group.type === 'Selector' ? group.now : group.fixed) === nodeName) continue;
      selectionRequested = true;
      try {
        await call('core.select', {group: groupName, name: nodeName, expectedRevision: applied.revision,
          expectedInstanceId: coreSnapshot.instanceId, expectedGeneration: coreSnapshot.generation,
          expectedProfileId: coreSnapshot.profileId ?? applied.id});
      }
      catch (error) {selectionWarning = `连接已启动，但预选节点未应用：${errorText(error)}`;}
    }
    if (selectionRequested) {
      try {await snapshot();} catch (error) {selectionWarning = `连接已启动，暂未确认预选结果：${errorText(error)}`;}
    }
    queueSettingsSync();
    const previousActiveId = state.activeProfileId;
    const profileChanged = applied !== state.profiles.find(item => item.id === applied.id) || !!applied.error;
    const keepPending = preservePendingActivation && !!pendingCandidates[applied.id];
    const clearedDraft = !keepPending && (!!pendingCandidates[applied.id] || !!state.pendingActivation);
    if (!keepPending) clearPendingProfile(applied.id);
    if (storedChoicesChanged) profileSelections = {...profileSelections, [applied.id]: Object.fromEntries(choices)};
    if (appliedScripts || profileChanged) commitRoutingProfile(applied.error ? {...applied, error: undefined} : applied, appliedScripts);
    const document = state.profileDocument;
    const committedIntent = profileSwitch?.launch?.profile === applied;
    if (committedIntent) profileSwitch = undefined;
    update({activeProfileId: applied.id, ...(committedIntent && {requestedProfileId: undefined}), pendingActivation: keepPending ? state.pendingActivation : undefined, notice: selectionWarning, ...(selectionWarning ? {noticeLevel: 'warning' as const} : {}),
      ...(document?.profileId === applied.id && document.pending && document.sourceRevision === applied.revision
        ? {profileDocument: {...document, pending: false}} : {}),
      ...(appliedGlobal && document?.kind === 'globalOverride'
        ? {profileDocument: {...document, content: globalOverride ?? '', pending: false}} : {})});
    // 重连同一订阅时，仅补写之前保存失败的状态。
    if (removeOnSuccess) await forgetProfile(removeOnSuccess);
    else if (profileChanged || clearedDraft || appliedScripts || appliedGlobal) await persist();
    else if (applied.id !== previousActiveId || storedChoicesChanged) await persist(undefined, true);
    else await saveQueue.catch(() => persist());
  }
  function sameRuntimeScope(a: CoreSnapshot, b: CoreSnapshot) {
    return a.instanceId === b.instanceId && a.generation === b.generation && a.revision === b.revision &&
      a.profileId === b.profileId && a.state === b.state;
  }
  async function snapshot(periodic = false) {
    // 业务读取期间不插入省略连接明细的轮询，避免链路在用判断被较新的空明细覆盖。
    if (!periodic) ++fullObservations;
    try {await readSnapshot(periodic);}
    finally {
      if (!periodic) --fullObservations;
      if (!periodic && !fullObservations && refreshOnReturn && !pollInProgress) {
        refreshOnReturn = false;
        void observeSnapshot();
      }
    }
  }
  async function readSnapshot(periodic: boolean) {
    const sequence = ++snapshotSequence;
    // 主动读回用于业务决策，始终取完整快照。仅周期采样协商省略未变化的拓扑。
    const knownTopologyVersion = periodic ? state.core.topologyVersion : undefined;
    const omitConnections = !!knownTopologyVersion && !needsConnections();
    let value = await call<CoreSnapshot>('core.snapshot', knownTopologyVersion ? {knownTopologyVersion, omitConnections} : {});
    if (sequence < appliedSnapshotSequence || disposed) return;
    if (value?.topologyUnchanged && (!knownTopologyVersion || knownTopologyVersion !== value.topologyVersion ||
      value.topologyVersion !== state.core.topologyVersion || !sameRuntimeScope(value, state.core))) {
      value = await call<CoreSnapshot>('core.snapshot');
      if (value?.topologyUnchanged) throw new ClientError('内核未返回完整节点信息', 'CORE_RESPONSE');
      await applySnapshot(value, sequence);
      return;
    }
    await applySnapshot(value, sequence, omitConnections);
  }
  async function applySnapshot(value: CoreSnapshot, sequence: number, omitted = false) {
    if (!value || !['stopped', 'starting', 'running', 'stopping', 'error'].includes(value.state)) throw new ClientError('内核状态响应无效', 'CORE_RESPONSE');
    if (sequence < appliedSnapshotSequence) return;
    const incomingInstance = typeof value.instanceId === 'string' && value.instanceId ? value.instanceId : undefined;
    const currentInstance = state.core.instanceId;
    if (incomingInstance && retiredInstances.has(incomingInstance)) return;
    // 已确认实例标识后，忽略未携带标识的迟到快照。
    if (currentInstance && !incomingInstance) return;
    const instanceChanged = !!incomingInstance && incomingInstance !== currentInstance;
    if (!instanceChanged && value.generation < state.core.generation) return;
    if (instanceChanged && currentInstance) {
      retiredInstances.add(currentInstance);
      // 有界集合足以隔离交接中的旧 IPC 回复，不随长期运行无限增长。
      if (retiredInstances.size > 16) retiredInstances.delete(retiredInstances.values().next().value!);
    }
    const reuse = value.topologyUnchanged === true && !!state.core.topologyVersion &&
      value.topologyVersion === state.core.topologyVersion && sameRuntimeScope(value, state.core);
    if (value.topologyUnchanged && !reuse) return;
    if (reuse) value = {...value, nodes: state.core.nodes, groups: state.core.groups};
    skippedConnections = omitted;
    appliedSnapshotSequence = sequence;
    const restoredOwner = restoredRuntimeOwner(value);
    const owner = value.profileId ?? (pendingStart && pendingStart.profile.revision === value.revision ? pendingStart.profile.id : state.activeProfileId);
    const nextChainTag = reuse ? runtimeChainTag : value.state === 'running' ? chainTag(value, true) : '';
    const chainChanged = nextChainTag !== runtimeChainTag;
    if (chainChanged) {
      // 切回原前置节点不会恢复已失效的测速结果。
      ++previewDelayEpoch;
      runtimeChainTag = nextChainTag;
    }
    const delayOwnerChanged = instanceChanged || delayProfile !== owner || delayRevision !== value.revision || delayGeneration !== value.generation;
    if (delayOwnerChanged) {
      delayRuntime = owner && value.revision ? delayScopeTag(JSON.stringify([owner, value.revision, value.instanceId, value.generation])) : '';
      ignoreNativeDelay = delayHistory.unboundFor(delayRuntime);
    } else if (chainChanged && !ignoreNativeDelay && value.state === 'running' && state.core.state === 'running' &&
      state.core.nodes.some(node => node.dialerProxy)) {
      suppressUnboundDelays('chain');
    }
    if (chainChanged || delayOwnerChanged) {
      delayResults.clear();
      changedDelays.clear();
      delayProfile = owner; delayRevision = value.revision; delayGeneration = value.generation;
    }
    const savedDelays = owner && value.revision && value.state === 'running'
      ? delayHistory.get(owner, value.revision, delayTargetTag + runtimeChainTag, value.nodes)?.results : undefined;
    const generationChanged = instanceChanged || value.generation !== state.core.generation;
    const scopeChanged = !sameRuntimeScope(value, state.core);
    if (scopeChanged) ++dnsResultSequence;
    if (generationChanged || value.revision !== state.core.revision) diagnosis.invalidate();
    const routeChanged = routeIdentity(value, egress.target()) !== routeIdentity(state.core, egress.target());
    const serviceRouteChanged = routeIdentity(value) !== routeIdentity(state.core);
    if (instanceChanged) ++settingsSyncSequence;
    if (instanceChanged) homeRecordLoads.clear();
    let projection = value.revision ? chainProjections.get(value.revision) : undefined;
    if (!projection && value.revision) {
      const preview = restoredOwner
        ? profilePreview(restoredOwner, selectionsForProfile(restoredOwner), state.profiles, globalFor(restoredOwner)) : basePreview();
      if (preview?.revision === value.revision && preview.profileId === (restoredOwner?.id ?? state.activeProfileId)) {
        const syntheticGlobal = preview.groups.some(group => group.name === 'GLOBAL' && group.source === 'internal');
        if (syntheticGlobal || preview.internalProxyNames?.length) {
          projection = {syntheticGlobal, hidden: new Set(preview.internalProxyNames)};
        }
      }
    }
    const projectedNodes = reuse ? state.core.nodes : value.nodes.flatMap(node => {
      if (projection?.hidden.has(node.name)) return [];
      const unbound = ignoreNativeDelay === 'all' || ignoreNativeDelay === 'chain' && !!node.dialerProxy;
      return [{...(unbound ? withoutMeasuredDelay(node) : node), ...visibleDelay(delayResults.get(node.name), savedDelays?.get(node.name))}];
    });
    const projectedGroups = reuse ? state.core.groups : projection?.syntheticGlobal
      ? value.groups.map(group => group.name === 'GLOBAL' ? {...group, source: 'internal' as const} : group) : value.groups;
    const previous = instanceChanged ? INITIAL_CORE : state.core;
    // 临时读不到系统开关状态时保留同一实例最后确认的值。节点测速或出口探测失败不会代表关闭。
    const networkState = value.state === 'stopped' ? INITIAL_CORE : previous;
    update({...(restoredOwner && {activeProfileId: restoredOwner.id}),
      core: {...previous, ...value, profileId: value.profileId, lastError: value.lastError, recordCounts: value.recordCounts, localIp: value.localIp,
      systemProxy: typeof value.systemProxy === 'boolean' ? value.systemProxy : networkState.systemProxy,
      tun: typeof value.tun === 'boolean' ? value.tun : networkState.tun,
      // 宿主未报告进程内存时清空旧样本，避免与当前内核读数合计。
      applicationMemory: value.applicationMemory,
      topologyVersion: value.topologyVersion, topologyUnchanged: undefined,
      nodes: reuse ? state.core.nodes : shareNamedList(instanceChanged ? [] : state.core.nodes, projectedNodes),
      groups: reuse ? state.core.groups : shareNamedList(instanceChanged ? [] : state.core.groups, projectedGroups)},
      coreObserved: true, coreError: undefined, ...(scopeChanged && {dnsResult: undefined}), ...(generationChanged ? {resources: [], resourceUpdateFailure: undefined} : {}), ...(routeChanged ? {egress: undefined} : {}), ...(instanceChanged ? {dnsRecords: [], homeDnsRecords: undefined, dnsResult: undefined, records: [], settingsSyncState: preferencesLoaded ? 'unsynced' : undefined, settingsSyncError: undefined, settingsRequiresReconnect: undefined, ...(state.settings ? {settings: currentPreferences()} : {})} : {})});
    if (routeChanged) egress.invalidate(instanceChanged);
    if (serviceRouteChanged) services.invalidate();
    const fallback = record(value.portFallback);
    if (value.state === 'running' && Number.isInteger(fallback.requested) && Number.isInteger(fallback.actual) && Number(fallback.requested) > 0 && Number(fallback.actual) > 0 && Number(fallback.requested) <= 65535 && Number(fallback.actual) <= 65535 && fallback.requested !== fallback.actual) {
      const identity = JSON.stringify([value.instanceId, value.generation, fallback.requested, fallback.actual]);
      if (identity !== lastPortFallback) {
        lastPortFallback = identity;
        update({notice: `默认监听端口 ${fallback.requested} 已被占用，已改用 ${fallback.actual}；请使用实际监听端口。`, noticeLevel: 'warning'});
      }
    }
    // 运行实例变化仅使应用前检查失效，不能清除或覆盖独立本地设置、草稿和读取错误。
    if (instanceChanged && state.ready) queueSettingsSync();
    // 运行内核已确认生效，不重启、不重复下发节点选择。写盘失败也不能把界面回退到旧来源。
    if (restoredOwner) void persist(undefined, true).catch(error => {
      if (!disposed && state.activeProfileId === restoredOwner.id) {
        update({noticeLevel: 'warning', notice: `已恢复实际运行的订阅，但未能保存选择：${errorText(error)}`});
      }
    });
    const launch = pendingStart;
    try {await finishStart(state.core, sequence);}
    finally {if (pendingStart !== launch) launch?.activation?.complete();}
  }
  async function observeSnapshot() {
    if (pollInProgress || fullObservations || disposed) return;
    pollInProgress = true;
    if (!state.coreObserved) update({coreLoading: true});
    try {await snapshot(true);}
    catch (error) {if (!disposed) update({coreError: errorText(error), core: {...state.core, lastError: errorText(error)}});}
    finally {
      pollInProgress = false;
      if (!disposed && state.coreLoading) update({coreLoading: false});
      if (refreshOnReturn && !fullObservations) {refreshOnReturn = false; void observeSnapshot();}
    }
  }
  async function validate(profile: SubscriptionProfile, includeConfig = false, renderOnly = false, candidateGlobal?: {text?: string; rules?: RoutingRule[]}): Promise<Record<string, unknown> & {preferencesFingerprint: string; preferencesInstance: string | undefined}> {
    const overlay = candidateGlobal ? candidateGlobal.text : globalFor(profile);
    const customOverride = runtimeProfileOverride(profile, state.profiles, overlay, undefined, candidateGlobal?.rules ?? rulesFor(profile));
    const config = runtimeBaseConfig(profile);
    for (let attempt = 0; attempt < 3; attempt++) {
      const {fingerprint} = await syncSettings();
      const instance = state.core.instanceId;
      if (fingerprint !== corePreferenceFingerprint()) continue;
      const result = await call('core.validate', {
        config, revision: profile.revision, profileId: profile.id,
        ...(customOverride && {customOverride}),
        ...(includeConfig && {includeConfig: true}), ...(renderOnly && {renderOnly: true})
      });
      if (customOverride && result?.profileOverrideSupported !== true) throw new ClientError('当前内核尚不支持订阅覆写，请更新 Nodex 内核后重试', 'UNSUPPORTED_PROFILE_OVERRIDE');
      const rendered = renderOnly && result?.level === 'rendered' && typeof result.config === 'string';
      if (!rendered && result?.valid !== true) throw new ClientError(String(result?.message || '原生未确认候选配置通过校验'), 'INVALID_CONFIG');
      if (fingerprint === corePreferenceFingerprint() && instance === state.core.instanceId) return {
        ...result, validationLevel: result.validationLevel ?? (result.level === 'full' ? 'full' : 'structure'),
        preferencesFingerprint: fingerprint, preferencesInstance: instance
      };
    }
    throw new ClientError('设置在校验期间持续变化，请稍后重试；当前连接保持不变', 'SETTINGS_CHANGED');
  }

  async function startCore(profile: SubscriptionProfile, confirmReconnect: boolean, refreshRevision?: string, controlTileId?: string, restoreIfStopped = false) {
    const override = globalFor(profile);
    let syntheticGlobal = false;
    let localRuleCount = 0;
    const customOverride = runtimeProfileOverride(profile, state.profiles, override, (names, generated, _fallback, count) => {
      localRuleCount = count;
      syntheticGlobal = generated;
      chainProjections.set(profile.revision, {hidden: new Set(names), syntheticGlobal});
      if (chainProjections.size > 8) chainProjections.delete(chainProjections.keys().next().value!);
    }, rulesFor(profile));
    const disabledRuleIndices = disabledRoutingIndices(profile, state.profiles, override, rulesFor(profile));
    const ruleControlAvailable = () => state.core.capabilities.routingRuleControl === true;
    if (disabledRuleIndices.length && !ruleControlAvailable() && ['windows', 'android', 'linux'].includes(options.platform ?? '')) {
      if (!state.coreObserved) await snapshot();
      if (!ruleControlAvailable()) throw new ClientError('当前内核不支持最终规则开关，请更新内核', 'UNSUPPORTED_CAPABILITY');
    }
    if (disposed) throw new ClientError('客户端正在退出，已取消启动', 'CLIENT_DISPOSED');
    const sequence = ++snapshotSequence;
    const started = await call<CoreSnapshot>('core.start', {config: runtimeBaseConfig(profile), revision: profile.revision, profileId: profile.id,
      ...(syntheticGlobal ? {syntheticGlobal} : {}), ...(restoreIfStopped && {restoreIfStopped}),
      selections: {...selectionsForProfile(profile), ...(pendingStart?.profile === profile ? pendingStart.selectionOverrides : undefined)},
      ...(customOverride && {customOverride}), ...(localRuleCount && {localRuleCount}), ...(disabledRuleIndices.length && {disabledRuleIndices}), confirmReconnect, refreshRevision, controlTileId,
      ...(confirmReconnect && state.activeProfileId !== profile.id && {switchProfile: true})});
    return {started, sequence};
  }
  async function observeStart(profile: SubscriptionProfile, {started, sequence}: Awaited<ReturnType<typeof startCore>>) {
    // 监听成功且完整快照与当前实例、版本和请求序号一致时可直接显示。
    // 仅收到受理回执、平台字段缺失或已有更新快照时，重新向宿主查询。
    if (started?.capabilities?.startValidatesProfile && started.state === 'running' && started.revision === profile.revision &&
      started.instanceId && started.instanceId === state.core.instanceId && Number.isSafeInteger(started.generation) &&
      Array.isArray(started.nodes) && Array.isArray(started.groups) && Array.isArray(started.connections) &&
      (state.core.applicationMemory === undefined || started.applicationMemory !== undefined)) {
      await applySnapshot(started, sequence);
      if (state.core.state === 'running' && state.core.revision === profile.revision) return;
    }
    await snapshot();
  }

  async function startPrepared(profile: SubscriptionProfile, confirmReconnect: boolean, prepared: Awaited<ReturnType<typeof validate>>, refreshRevision?: string, controlTileId?: string) {
    for (let attempt = 0; attempt < 3; attempt++) {
      await enqueuePreferences(async () => {});
      if (prepared.preferencesFingerprint === corePreferenceFingerprint() && prepared.preferencesInstance === state.core.instanceId) {
        // 检查与提交同步执行，后续保存的偏好在下次显式应用时生效。
        return startCore(profile, confirmReconnect, refreshRevision, controlTileId);
      }
      prepared = await validate(profile);
    }
    throw new ClientError('设置在启动准备期间持续变化，未更改当前连接，请重新确认', 'SETTINGS_CHANGED');
  }
  async function fetchProfile(url: string, userAgent: string, timeout: number, updating: boolean) {
    // 显式注入的 HTTP 实现自行管理路由。真实平台的网络请求交给原生宿主。
    const injectedRequest = options.fetch && !options.subscriptionViaCore
      ? subscriptionHttp(createHttp({fetch: options.fetch, timeoutMs: timeout})) : undefined;
    const requestFor = (route: 'direct' | 'system-proxy') => async (address: string, ua: string) => {
      const started = performance.now();
      for (let hop = 0; hop <= 5; hop++) {
        const remaining = hop === 0 ? timeout : timeout - Math.floor(performance.now() - started);
        if (remaining <= 0) throw new ClientError('更新订阅超时', 'SUBSCRIPTION_TIMEOUT');
        const result = await call<{status: number; text: string; headers: Record<string, string>; redirect?: string}>('core.subscriptionDownload', {
          url: address, userAgent: ua, route, timeout: remaining,
        });
        if (result.redirect && route === 'system-proxy') {
          if (hop === 5) break;
          // 随重定向重新询问系统代理，保留 PAC 和例外列表对新地址的选择。
          address = safeWebUrl(result.redirect, new URL(address).protocol === 'http:');
          continue;
        }
        if (result.status < 200 || result.status >= 300) throw new ClientError(`订阅下载失败（${result.status}）`, 'SUBSCRIPTION_HTTP', result.status);
        return {text: result.text, headers: new Headers(result.headers)};
      }
      throw new ClientError('订阅跳转次数过多', 'SUBSCRIPTION_REDIRECT');
    };
    try {
      return await downloadSubscription(injectedRequest ?? requestFor('direct'), url, userAgent);
    } catch (directError) {
      try {
        return await downloadSubscription(injectedRequest ?? requestFor('system-proxy'), url, userAgent);
      } catch (proxyError) {
        const direct = subscriptionFailureDetail(directError), proxy = subscriptionFailureDetail(proxyError);
        const reason = injectedRequest && direct === proxy ? direct : `直连：${direct}\n系统代理：${proxy}`;
        const dnsFailure = direct === 'DNS 解析失败' || directError instanceof ClientError && directError.code === 'SUBSCRIPTION_NO_DNS';
        const hint = dnsFailure && proxyError instanceof ClientError && proxyError.code === 'SUBSCRIPTION_NO_SYSTEM_PROXY'
          ? '\n请检查订阅域名，或切换网络后重试。' : '';
        throw new ClientError(`${updating ? '更新订阅失败' : '拉取订阅失败'}\n${reason}${hint}`, 'SUBSCRIPTION_FETCH_FAILED');
      }
    }
  }

  async function downloaded(payload: Payload, previous?: SubscriptionProfile) {
    let content: string;
    let parsed: ReturnType<typeof parseSubscription>;
    let metadata: ReturnType<typeof subscriptionMetadata> = {};
    let url = previous?.url;
    if (typeof payload.url === 'string' || (previous?.url && payload.content === undefined)) {
      url = safeWebUrl(payload.url || previous?.url, payload.allowHttp === true || !!previous?.url && (payload.url === undefined || payload.url === previous.url));
      if (!preferencesLoaded) await loadSettings();
      const preferences = currentPreferences();
      const userAgent = effectiveSubscriptionUserAgent(preferences.subscriptionUserAgent, options.platform);
      const result = await fetchProfile(url, userAgent, preferences.subscriptionTimeout, !!previous);
      content = result.raw;
      parsed = result.parsed;
      metadata = subscriptionMetadata(result.headers);
    } else {
      if (typeof payload.content !== 'string' || !payload.content.trim()) throw new ClientError('请填写订阅内容', 'INVALID_INPUT');
      content = decodeSubscriptionSource(payload.content);
      parsed = parseSubscription(content);
    }
    const previousSettings = previous ? profileUpdateSettings(previous) : {autoUpdateEnabled: !!url, autoUpdateHours: DEFAULT_PROFILE_UPDATE_HOURS};
    if (payload.autoUpdateEnabled !== undefined && typeof payload.autoUpdateEnabled !== 'boolean') throw new ClientError('自动更新开关值无效', 'INVALID_INPUT');
    const suppliedHours = payload.autoUpdateHours === undefined ? previousSettings.autoUpdateHours : autoUpdateHours(payload.autoUpdateHours);
    const enabled = payload.autoUpdateEnabled === undefined ? suppliedHours === 0 ? false : previousSettings.autoUpdateEnabled : payload.autoUpdateEnabled === true;
    const hours = metadata.autoUpdateHours ?? (suppliedHours || DEFAULT_PROFILE_UPDATE_HOURS);
    const fallbackName = typeof payload.name === 'string' ? payload.name.trim().slice(0, CLIENT_LIMITS.profileNameLength) : '';
    const keepName = previous && keepProfileName(previous);
    const name = keepName ? previous.name
      : metadata.name || fallbackName || previous?.name || '新订阅';
    const profile: SubscriptionProfile = {
      ...previous, ...metadata,
      // 订阅响应不再声明账号能力时，撤销原站点的身份。
      apiType: metadata.apiType, apiUrl: metadata.apiUrl,
      id: previous?.id || uniqueId('profile'), name,
      ...(url && !keepName && {nameEdited: false}),
      kind: previous?.kind || (payload.kind === 'fboard' ? 'fboard' : url ? 'subscription' : 'file'), url,
      config: parsed.config, revision: previous?.config === parsed.config ? previous.revision : parsed.revision,
      rawContent: content, autoUpdateEnabled: enabled, autoUpdateHours: hours, lastCheckAt: timestamp(), error: undefined,
      createdAt: previous?.createdAt || timestamp(), updatedAt: timestamp(),
    };
    if (enabled && !url) throw new ClientError('本地文件没有可自动更新的网址', 'INVALID_INPUT');
    return {profile, warnings: parsed.warnings};
  }

  async function composedConfig(profile: SubscriptionProfile) {
    const result = await validate(profile, true, true);
    // 缺少规范化配置时使用订阅原文，含覆写的配置须先通过宿主能力校验。
    return typeof result.config === 'string' ? result.config : profile.config;
  }

  async function editedCandidate(old: SubscriptionProfile, payload: Payload) {
    const source = pendingCandidates[old.id] || old;
    const opened = state.profileDocument?.profileId === old.id ? state.profileDocument : undefined;
    if (opened?.sourceRevision && opened.sourceRevision !== source.revision) throw new ClientError('订阅已经更新，请重新打开编辑器再保存', 'PROFILE_CHANGED');
    if (opened?.kind === 'final' && opened.sourceRevision && documentChainDependencies !== profileLayerVersion(source)) {
      throw new ClientError('全局覆写或链式代理的来源已变更，请重新打开编辑器再保存', 'PROFILE_CHANGED');
    }
    let next: SubscriptionProfile;
    if (payload.kind === 'override') next = {...source, customOverride: overlayContent(payload.content)};
    else {
      const content = requiredText(payload.content, '最终订阅内容');
      if (opened?.kind === 'final' && opened.content !== undefined) {
        const [before, after] = editableRoutingConfig(source, opened.content, content, state.profiles, globalFor(source), rulesFor(source));
        next = await editComposedProfile(source, before, after, candidate =>
          composedConfig({...candidate, routingRules: undefined, remoteRuleProviders: undefined, proxyChains: undefined}));
      } else next = {...source, config: parseSubscription(content).config};
    }
    if (next.config !== source.config) next = await generateRoutingScripts(next);
    const unchanged = next.config === source.config && next.customOverride === source.customOverride;
    return {...next, revision: unchanged ? source.revision : uniqueId('revision'), updatedAt: timestamp(), error: undefined};
  }

  async function documentFor(id: unknown, kind: unknown) {
    const profile = profileFor(id);
    const read = ++validationSequence;
    if (kind !== 'raw' && kind !== 'override' && kind !== 'final') throw new ClientError('订阅内容类型无效', 'INVALID_INPUT');
    if (kind === 'raw') {
      update({profileDocument: {profileId: profile.id, kind: 'raw', ...(typeof profile.rawContent === 'string'
        ? {content: decodeSubscriptionSource(profile.rawContent)} : {error: '旧版本未保存原始订阅，请重新拉取；当前最终配置仍可使用'})}});
    } else {
      const candidate = pendingCandidates[profile.id];
      const source = candidate || profile;
      const dependencies = kind === 'final' ? profileLayerVersion(source) : undefined;
      const content = kind === 'override' ? source.customOverride || '' : await composedConfig(source);
      if (read !== validationSequence) return;
      const current = pendingCandidates[profile.id] || state.profiles.find(p => p.id === profile.id);
      if (current?.revision !== source.revision || (kind === 'final' && dependencies !== profileLayerVersion(current))) {
        throw new ClientError('订阅已经更新，请重新打开编辑器', 'PROFILE_CHANGED');
      }
      documentChainDependencies = dependencies;
      update({profileDocument: {profileId: profile.id, kind, content, sourceRevision: source.revision, pending: !!candidate}});
    }
  }

  function globalDocument(payload: Payload) {
    const document = state.profileDocument;
    if (payload.id !== GLOBAL_OVERRIDE_ID || document?.kind !== 'globalOverride') {
      throw new ClientError('全局覆写编辑器已关闭', 'DOCUMENT_CLOSED');
    }
    return document;
  }

  function validateGlobalOverride(active: SubscriptionProfile | undefined, text: string | undefined) {
    // 无订阅时先验证 YAML 结构和平台字段，节点及策略引用由以后加载的实际订阅确认。
    const sample: SubscriptionProfile = {id: GLOBAL_OVERRIDE_ID, name: '全局覆写', kind: 'file',
      config: "rules: ['MATCH,DIRECT']\n", revision: GLOBAL_OVERRIDE_ID, createdAt: '', updatedAt: ''};
    return validate(active ?? sample, !active, !active, {text});
  }

  async function saveGlobalOverride(payload: Payload) {
    const document = globalDocument(payload);
    if (pendingGlobalOverride) throw new ClientError('还有全局覆写正在等待应用', 'ROUTING_PENDING');
    const text = overlayContent(payload.content);
    if (text === globalOverride) return;
    const active = state.profiles.find(profile => profile.id === state.activeProfileId);
    const deferred = active && deferredChainProfile(active.id);
    const prepared = await validateGlobalOverride(deferred ?? active, text);
    if (state.profileDocument !== document) throw new ClientError('全局覆写编辑器已关闭', 'DOCUMENT_CLOSED');
    if (active) await snapshot();
    if (active && state.core.state !== 'stopped') {
      if (state.core.state !== 'running' || state.core.revision !== active.revision || (pendingCandidates[active.id] && !deferred) || pendingStart) {
        throw new ClientError('请先处理当前订阅待应用的配置，再保存全局覆写', 'PROFILE_CHANGED');
      }
      const candidate = {...(deferred ?? active), revision: uniqueId('revision')};
      pendingGlobalOverride = {profileId: active.id, revision: candidate.revision, text};
      await applyRoutingConfiguration(active, candidate, prepared, '全局覆写');
    } else {
      const old = globalOverride;
      globalOverride = text;
      try {await persist();}
      catch (error) {globalOverride = old; throw error;}
      ++globalOverrideVersion;
      update({profiles: [...state.profiles]});
    }
    if (state.profileDocument?.kind === 'globalOverride') {
      update({profileDocument: {...state.profileDocument, content: text ?? '', pending: false}, notice: '全局覆写已保存'});
    }
  }

  async function saveRoutingChanges(profileId: string, patch: Partial<Pick<SubscriptionProfile, 'routingRules' | 'remoteRuleProviders' | 'proxyChains' | 'routingNodeGroups'>>,
    options: {editingChainId?: string; expectedRemoteProviders?: readonly RemoteRuleProvider[]; appendRule?: RoutingRule} = {},
  ) {
    return enqueueCore(async () => {
      if (disposed) throw new ClientError('客户端正在退出', 'CLIENT_CLOSED');
      if (pendingGlobalOverride?.scriptChange) throw new ClientError('脚本覆写正在应用，请稍后再保存规则', 'ROUTING_PENDING');
      const applied = profileFor(profileId);
      const deferred = deferredChainProfile(profileId);
      const previous = deferred ?? applied;
      const {editingChainId, expectedRemoteProviders} = options;
      if (expectedRemoteProviders) {
        const merged = mergeRemoteRuleEdits(expectedRemoteProviders, patch.remoteRuleProviders ?? [], readStoredRemoteRuleProviders(previous.remoteRuleProviders));
        patch = {...patch, remoteRuleProviders: merged.length ? merged : undefined};
      }
      if (options.appendRule) patch = {...patch, routingRules: readStoredRoutingRules([...(previous.routingRules ?? []), options.appendRule])};
      const label = 'proxyChains' in patch ? '链式代理' : 'routingNodeGroups' in patch ? '节点组' : '规则';
      if (editingChainId) {
        const edited = patch.proxyChains?.find(chain => chain.id === editingChainId);
        const chains = readStoredProxyChains(previous.proxyChains);
        const former = chains.find(chain => chain.id === editingChainId);
        if (!edited || !former) throw new ClientError('当前链式节点已移除', 'PROFILE_CHANGED');
        // 表单仅编辑一个稳定 ID。保留保存排队期间发生的其他节点变更。
        patch = {proxyChains: chains.map(chain => {
          if (chain.id === editingChainId) return edited;
          if ((!chain.firstHopProfileId || chain.firstHopProfileId === profileId) && chain.firstHop === former.name) {
            return {...chain, firstHop: edited.name};
          }
          return chain;
        })};
      }
      if ('proxyChains' in patch && previous.routingRules?.length) {
        const nextChains = new Map((patch.proxyChains ?? []).map(chain => [chain.id, chain]));
        const formerChains = new Map(readStoredProxyChains(previous.proxyChains).map(chain => [chain.name, chain.id]));
        // 按节点 ID 同步规则目标名称，删除或停用链式节点时停用关联规则。
        patch = {...patch, routingRules: previous.routingRules.map(rule => {
          const id = formerChains.get(rule.target);
          if (!id) return rule;
          const next = nextChains.get(id);
          return next?.enabled ? {...rule, target: next.name} : {...rule, enabled: false};
        })};
      }
      if ('routingNodeGroups' in patch) {
        const beforeGroups = previous.routingNodeGroups ?? [];
        const nextGroups = new Map(patch.routingNodeGroups?.map(group => [group.id, group]));
        const allowed = new Set(routingView(previous).nodeGroupCandidates);
        for (const group of patch.routingNodeGroups ?? []) {
          const retained = new Set(beforeGroups.find(item => item.id === group.id)?.nodes);
          const unknown = group.nodes.find(name => !allowed.has(name) && !retained.has(name));
          if (unknown) throw new ClientError(`节点「${unknown}」不在当前订阅中`, 'INVALID_NODE_GROUP');
        }
        const oldIds = new Map(beforeGroups.map(group => [group.name, group.id]));
        const routingRules = previous.routingRules?.map(rule => {
          const id = oldIds.get(rule.target);
          if (!id || rule.type === 'SUB-RULE') return rule;
          const group = nextGroups.get(id);
          return group ? {...rule, target: group.name} : {...rule, enabled: false};
        });
        patch = {...patch, routingRules};
      }
      if (Object.entries(patch).every(([key, value]) =>
        JSON.stringify(previous[key as keyof typeof patch] ?? []) === JSON.stringify(value ?? []))) return routingView(previous);
      if ((pendingCandidates[profileId] && !deferred) || profileStarting(profileId)) {
        throw new ClientError(`请先处理该订阅待应用的配置，再保存${label}`, 'PROFILE_CHANGED');
      }
      const candidate = {...previous, ...patch};
      const definition = routingDefinition(candidate, state.profiles, globalOverride, 'proxyChains' in patch, undefined, rulesFor(candidate));
      const result = definition.view;
      if (!definition.highRules) checkRoutingReferences(definition.available, result);
      else if ('routingRules' in patch) checkRoutingReferences(result.rules, {
        ...result, providers: [...result.providers, ...(result.remoteProviders ?? []).map(item => item.name)],
      });
      // 禁用项的编辑只需要保存，避免重复解析订阅或请求内核应用不产生运行差异的改动。
      const activeChains = (chains: readonly ProxyChain[] = []) => chains.filter(chain => chain.enabled);
      const changed = 'remoteRuleProviders' in patch || 'routingNodeGroups' in patch ||
        (('routingRules' in patch || deferred) && JSON.stringify(compiledRoutingRules(readStoredRoutingRules(applied.routingRules))) !== JSON.stringify(compiledRoutingRules(result.rules))) ||
        (('proxyChains' in patch || deferred) && JSON.stringify(activeChains(applied.proxyChains)) !== JSON.stringify(activeChains(result.chains)));
      candidate.revision = changed ? uniqueId('revision') : applied.revision;
      result.revision = candidate.revision;
      if (changed) {
        const prepared = await validate(candidate);
        if (state.activeProfileId === profileId) {
          await snapshot();
          if (state.core.state !== 'stopped') {
            if (state.core.state !== 'running' || state.core.revision !== applied.revision || state.pendingActivation) {
              throw new ClientError('当前连接状态已改变，请确认当前配置后重试', 'PROFILE_CHANGED');
            }
            if (editingChainId && !routeUsesChains(state.core, changedChainNames(applied, candidate))) {
              // 当前路由继续使用已应用版本。新链路落盘，选用该链路或下次启动时再应用。
              setDeferredChainProfile(candidate);
              try {await persist();}
              catch (error) {
                if (deferred) setDeferredChainProfile(deferred); else clearPendingProfile(profileId);
                throw error;
              }
            } else {
              await applyRoutingConfiguration(applied, candidate, prepared, label);
            }
            return routingView(candidate, result);
          }
        }
      }
      if (deferred) clearPendingProfile(profileId);
      const previousSelections = profileSelections[profileId];
      const nextSelections = selectionsForProfile(candidate);
      if (nextSelections !== previousSelections) profileSelections[profileId] = nextSelections;
      putProfile(candidate);
      try {await persist();}
      catch (error) {
        if (nextSelections !== previousSelections) profileSelections[profileId] = previousSelections;
        if (deferred) setDeferredChainProfile(deferred);
        putProfile(applied);
        throw error;
      }
      return routingView(candidate, result);
    });
  }

  /** 调用方已持有核心队列。先保存候选，原生确认后才提交生效版本。 */
  async function applyRoutingConfiguration(previous: SubscriptionProfile, candidate: SubscriptionProfile,
    prepared: Awaited<ReturnType<typeof validate>>, label: string,
  ) {
    const id = previous.id;
    profileEpochs.set(id, (profileEpochs.get(id) || 0) + 1);
    const savedCandidate = pendingCandidates[id];
    const deferred = deferredChainProfile(id);
    pendingCandidates[id] = candidate;
    if (deferred) deferredChainRevisions[id] = candidate.revision;
    let saved = false;
    try {
      await persist();
      saved = true;
      await launchCandidate(candidate, () => startPrepared(candidate, true, prepared, previous.revision), {routing: true});
      await waitForRoutingApplication(candidate, label);
    } catch (error) {
      const previousStillSaved = !pendingCandidates[id] && savedCandidate &&
        state.profiles.some(profile => profile.id === id && profile.revision === previous.revision);
      if (!pendingStart && (pendingCandidates[id] === candidate || previousStillSaved)) {
        settleGlobalOverride(candidate.revision, false);
        if (deferred) setDeferredChainProfile(deferred);
        else {
          clearPendingProfile(id);
          if (savedCandidate) pendingCandidates[id] = savedCandidate;
        }
        if (saved) await persist();
      }
      throw error;
    }
  }

  /** 跨订阅的节点变更沿用活动订阅的刷新流程。离线只刷新预览，不能因此启动内核。 */
  function queueChainDependencyRefresh(dependency: string) {
    if (chainRefreshQueued || disposed || state.core.state !== 'running') return;
    const owner = state.profiles.find(profile => profile.id === state.activeProfileId);
    if (!owner || !owner.proxyChains?.length || pendingCandidates[owner.id]) return;
    try {if (!chainDependencyIds(owner).includes(dependency)) return;}
    catch {return;}
    chainRefreshQueued = true;
    void enqueueCore(async () => {
      chainRefreshQueued = false;
      if (disposed || state.activeProfileId !== owner.id || state.core.state !== 'running' || pendingCandidates[owner.id]
        || state.pendingActivation || pendingStart) return;
      const previous = profileFor(owner.id);
      if (state.core.revision !== previous.revision) return;
      const candidate = {...previous, revision: uniqueId('revision')};
      const prepared = await validate(candidate);
      await snapshot();
      if (state.core.state !== 'running' || state.activeProfileId !== previous.id || state.core.revision !== previous.revision) return;
      await applyRoutingConfiguration(previous, candidate, prepared, '链式代理');
    }).catch(error => {
      if (!disposed && state.activeProfileId === owner.id) {
        update({notice: `链式代理的来源已变更，当前连接未能应用：${errorText(error)}`, noticeLevel: 'warning'});
      }
    });
  }

  async function saveRoutingRules(profileId: string, submitted: readonly RoutingRule[]) {
    const rules = readStoredRoutingRules(submitted);
    if (profileId === GLOBAL_ROUTING_ID) return enqueueCore(() => saveGlobalRules(rules));
    return saveRoutingChanges(profileId, {routingRules: rules.length ? rules : undefined});
  }

  function globalRulesView(): RoutingRules {
    return globalRoutingView(state.profiles, globalRoutingRules, String(globalOverrideVersion), globalOverride);
  }

  /** 保存一次全局规则。运行时复用全局覆写的候选事务，失败时内核和持久化配置都保留原规则。 */
  async function saveGlobalRules(rules: RoutingRule[]): Promise<RoutingRules> {
    if (disposed) throw new ClientError('客户端正在退出', 'CLIENT_CLOSED');
    if (pendingGlobalOverride) throw new ClientError('还有全局配置正在等待应用', 'ROUTING_PENDING');
    const view = globalRulesView();
    if (JSON.stringify(rules) === JSON.stringify(globalRoutingRules)) return view;
    // 移除订阅后允许暂时缺失引用，其他规则仍可编辑。
    const oldById = new Map(globalRoutingRules.map(rule => [rule.id, rule]));
    checkRoutingReferences(rules.map(rule => {
      const old = oldById.get(rule.id);
      return old?.enabled && old.type === rule.type && old.target === rule.target && old.value === rule.value
        ? {...rule, enabled: false} : rule;
    }), view);
    // 最终规则开关以规则 ID 区分内容相同的行，ID 变化也要同步到运行中的内核。
    const changed = JSON.stringify(rules.filter(rule => rule.enabled)) !== JSON.stringify(globalRoutingRules.filter(rule => rule.enabled));
    const active = state.profiles.find(profile => profile.id === state.activeProfileId);
    const deferred = active && deferredChainProfile(active.id);
    if (active && changed) {
      const candidate = {...(deferred ?? active), revision: uniqueId('revision')};
      const prepared = await validate(candidate, false, false, {text: globalOverride, rules});
      await snapshot();
      if (state.core.state !== 'stopped') {
        if (state.core.state !== 'running' || state.core.revision !== active.revision || state.activeProfileId !== active.id ||
          (pendingCandidates[active.id] && !deferred) || pendingStart) {
          throw new ClientError('请先处理当前订阅待应用的配置，再保存全局规则', 'PROFILE_CHANGED');
        }
        pendingGlobalOverride = {profileId: active.id, revision: candidate.revision, text: globalOverride, globalRoutingRules: rules};
        await applyRoutingConfiguration(active, candidate, prepared, '全局规则');
        return {...view, revision: String(globalOverrideVersion), rules: rules.map(rule => ({...rule}))};
      }
    }
    const previous = globalRoutingRules;
    globalRoutingRules = rules;
    try {await persist();}
    catch (error) {globalRoutingRules = previous; throw error;}
    ++globalOverrideVersion;
    update({profiles: [...state.profiles]});
    return {...view, revision: String(globalOverrideVersion), rules: rules.map(rule => ({...rule}))};
  }

  function routingView(profile: SubscriptionProfile, view = routingRulesFor(profile, state.profiles, false, globalFor(profile), rulesFor(profile))): RoutingRules {
    if (state.activeProfileId !== profile.id || state.core.state !== 'running' || state.core.revision !== profile.revision) return view;
    const original = yamlMap(profile.config, true).data;
    const providers = new Set(Object.keys(record(original['proxy-providers'])));
    const candidates = new Set(view.nodeGroupCandidates);
    for (const node of state.core.nodes) {
      if (node.providerName && providers.has(node.providerName)) candidates.add(node.name);
    }
    const observed = new Map(state.core.groups.map(group => [group.name, group.all]));
    view.nodeGroupCandidates = [...candidates];
    view.nodeGroups = view.nodeGroups?.map(group => group.source === 'subscription'
      ? {...group, nodes: observed.get(group.name) ?? group.nodes}
      : {...group, unavailable: group.nodes.filter(name => !candidates.has(name))});
    return view;
  }

  async function generateRoutingScripts(profile: SubscriptionProfile, scripts: readonly GlobalRoutingScript[] = state.routingScripts ?? []): Promise<SubscriptionProfile> {
    let output: RoutingScriptOutput | undefined;
    for (const {enabled, name, source, options} of scripts) {
      if (!enabled) continue;
      try {
        const result = await call<unknown>('core.rules.script', {source, options, config: routingScriptInput(profile, output)});
        output = chainRoutingScriptOutput(output, checkedRoutingScriptOutput(result));
      } catch (error) {
        throw new ClientError(`订阅「${profile.name}」执行脚本「${name}」失败：${errorText(error)}`, 'ROUTING_SCRIPT_FAILED');
      }
    }
    return {...profile, routingScriptOutput: output};
  }

  async function validateScriptSyntax(source: string) {
    const result = await call('core.rules.scriptSyntax', {source});
    if (result?.valid !== true) throw new ClientError('JavaScript 未通过语法检查', 'ROUTING_SCRIPT_SYNTAX');
  }

  function scriptProfiles(changes: readonly ScriptProfileChange[]) {
    const byId = new Map(changes.map(change => [change.id, change]));
    return state.profiles.map(profile => {
      const change = byId.get(profile.id);
      if (!change || profile.revision !== change.beforeRevision) return profile;
      // 订阅下载独立于内核队列。脚本更新后，基于原脚本生成的下载候选失效。
      profileEpochs.set(profile.id, (profileEpochs.get(profile.id) ?? 0) + 1);
      return {...profile, revision: change.revision, routingScriptOutput: change.output};
    });
  }

  function commitRoutingProfile(applied: SubscriptionProfile, change?: GlobalScriptChange) {
    // 系统隧道可能在改名后才确认旧候选。只合并本地名称，不改变候选版本与内核应用结果。
    const saved = state.profiles.find(item => item.id === applied.id);
    if (saved?.nameEdited && (!applied.nameEdited || saved.name !== applied.name)) {
      applied = {...applied, name: saved.name, nameEdited: true};
    }
    if (!change) {putProfile(applied); return;}
    const profiles = scriptProfiles(change.profiles).map(profile => profile.id === applied.id ? applied : profile);
    commitDeferredScriptProfiles(change.deferredProfiles ?? []);
    update({profiles, routingScripts: change.scripts});
  }

  function commitDeferredScriptProfiles(changes: readonly ScriptProfileChange[]) {
    for (const {id, beforeRevision, revision, output} of changes) {
      const deferred = deferredChainProfile(id);
      if (deferred?.revision === beforeRevision) setDeferredChainProfile({...deferred, revision, routingScriptOutput: output});
    }
  }

  /** 脚本自身和全部订阅的派生结果一起提交。正在连接时沿用现有候选恢复与回滚流程。 */
  async function applyScriptList(scripts: GlobalRoutingScript[], editor?: ClientState['profileDocument']) {
    if (disposed) throw new ClientError('客户端正在退出', 'CLIENT_CLOSED');
    if (pendingGlobalOverride) throw new ClientError('还有覆写正在等待应用', 'ROUTING_PENDING');
    const previous = state.routingScripts ?? [];
    if (JSON.stringify(previous) === JSON.stringify(scripts)) return;
    for (const script of scripts) {
      if (script.source.trim() && script.source !== previous.find(item => item.id === script.id)?.source) await validateScriptSyntax(script.source);
    }
    const enabledContent = (items: readonly GlobalRoutingScript[]) => JSON.stringify(items.filter(item => item.enabled)
      .map(({source, options}) => [source, Object.entries(options).sort()]));
    const originalProfiles = state.profiles;
    const changes: ScriptProfileChange[] = [];
    const deferredChanges: ScriptProfileChange[] = [];
    let activeCandidate: SubscriptionProfile | undefined;
    let activePrepared: Awaited<ReturnType<typeof validate>> | undefined;
    const active = state.profiles.find(item => item.id === state.activeProfileId);
    if (enabledContent(previous) !== enabledContent(scripts)) {
      if (pendingStart || Object.keys(pendingCandidates).some(id => !deferredChainProfile(id))) {
        throw new ClientError('请先应用待生效的订阅配置，再更改启用的脚本', 'ROUTING_PENDING');
      }
      for (const profile of originalProfiles) {
        const generated = await generateRoutingScripts(profile, scripts);
        if (JSON.stringify(generated.routingScriptOutput) === JSON.stringify(profile.routingScriptOutput)) continue;
        const candidate = {...generated, revision: uniqueId('revision')};
        const deferred = deferredChainProfile(profile.id);
        const deferredCandidate = deferred && {...deferred, revision: uniqueId('revision'), routingScriptOutput: candidate.routingScriptOutput};
        try {
          const prepared = await validate(candidate);
          const preparedDeferred = deferredCandidate && await validate(deferredCandidate);
          if (profile.id === active?.id) {
            activeCandidate = deferredCandidate ?? candidate;
            activePrepared = preparedDeferred ?? prepared;
          }
        }
        catch (error) {throw new ClientError(`订阅「${profile.name}」的脚本结果无法应用：${errorText(error)}`, 'ROUTING_SCRIPT_FAILED');}
        changes.push({id: profile.id, beforeRevision: profile.revision, revision: candidate.revision, output: candidate.routingScriptOutput});
        if (deferred && deferredCandidate) {
          deferredChanges.push({id: deferred.id, beforeRevision: deferred.revision, revision: deferredCandidate.revision, output: deferredCandidate.routingScriptOutput});
        }
      }
    }
    if (active && activeCandidate) await snapshot();
    if (editor && state.profileDocument !== editor) throw new ClientError('脚本编辑器已关闭', 'DOCUMENT_CLOSED');
    if (originalProfiles !== state.profiles) throw new ClientError('订阅在脚本运算期间发生变化，请重新保存', 'PROFILE_CHANGED');
    if (active && activeCandidate && activePrepared && state.core.state !== 'stopped' && state.core.state !== 'error') {
      if (state.core.state !== 'running' || state.core.revision !== active.revision) {
        throw new ClientError('当前连接正在变更，请稍后保存', 'CORE_BUSY');
      }
      pendingGlobalOverride = {profileId: active.id, revision: activeCandidate.revision, text: globalOverride,
        scriptChange: {scripts, profiles: changes, deferredProfiles: deferredChanges.filter(change => change.id !== active.id)}};
      await applyRoutingConfiguration(active, activeCandidate, activePrepared, '脚本覆写');
      return;
    }
    if (changes.length) ++globalOverrideVersion;
    const savedDeferred = {...pendingCandidates}, savedDeferredRevisions = {...deferredChainRevisions};
    commitDeferredScriptProfiles(deferredChanges);
    update({routingScripts: scripts, ...(changes.length ? {profiles: scriptProfiles(changes)} : {})});
    try {await persist();}
    catch (error) {
      pendingCandidates = savedDeferred;
      deferredChainRevisions = savedDeferredRevisions;
      update({routingScripts: previous, ...(changes.length ? {profiles: originalProfiles} : {})});
      throw error;
    }
  }

  async function saveScript(input: GlobalRoutingScript, editor?: ClientState['profileDocument']) {
    const script = checkedGlobalRoutingScript(input);
    const scripts = state.routingScripts ?? [];
    await applyScriptList(scripts.some(item => item.id === script.id)
      ? scripts.map(item => item.id === script.id ? script : item) : [...scripts, script], editor);
  }

  function scriptDocument(payload: Payload) {
    const document = state.profileDocument;
    const script = state.routingScripts?.find(item => item.id === payload.id);
    if (!script || document?.kind !== 'scriptOverride' || document.profileId !== script.id) {
      throw new ClientError('脚本编辑器已关闭', 'DOCUMENT_CLOSED');
    }
    if (typeof payload.content !== 'string') throw new ClientError('脚本内容无效', 'INVALID_INPUT');
    return {document, script: checkedGlobalRoutingScript({...script, source: payload.content,
      ...(typeof payload.name === 'string' && {name: payload.name})})};
  }

  async function saveRoutingNodeGroups(profileId: string, input: readonly CustomRoutingNodeGroup[]) {
    const groups = readRoutingNodeGroups(input);
    return saveRoutingChanges(profileId, {routingNodeGroups: groups.length ? groups : undefined});
  }

  async function readRoutingRuleHits(profileId: string, revision: string, count: number) {
    const current = () => state.activeProfileId === profileId && state.core.state === 'running' &&
      state.core.revision === revision && state.core.capabilities.routingRuleControl === true;
    if (!current()) return undefined;
    const instance = state.core.instanceId;
    const result = await call<unknown>('core.rules.get', {profileId, revision});
    if (!current() || state.core.instanceId !== instance) return undefined;
    if (!Array.isArray(result) || result.length !== count) throw new ClientError('当前内核与最终规则列表不一致', 'RULE_RESPONSE');
    return result.map(routingRuleHit);
  }

  async function traceRouting(profileId: string, input: RoutingTraceInput) {
    const {revision} = profileFor(profileId);
    const instanceId = state.core.instanceId;
    const mode = state.core.mode;
    const current = () => !disposed && state.activeProfileId === profileId && state.core.state === 'running' &&
      state.core.revision === revision && state.core.instanceId === instanceId && state.core.mode === mode;
    if (!current()) throw new ClientError('请先启动该订阅，追踪使用当前实际生效的规则', 'ROUTING_NOT_RUNNING');
    const result = await call<RoutingTraceResult>('core.rules.trace', {...input, profileId, revision, expectedInstanceId: instanceId});
    if (!current()) throw new ClientError('追踪期间连接配置已变化，请重新追踪', 'PROFILE_CHANGED');
    if (result?.profileId !== profileId || result.revision !== revision || result.instanceId !== instanceId || result.mode !== mode ||
      typeof result.outbound !== 'string' || !Array.isArray(result.chain) || !Array.isArray(result.steps)) {
      throw new ClientError('内核返回的路由追踪结果与当前配置不一致', 'RULE_RESPONSE');
    }
    return result;
  }

  async function setFinalRuleEnabled(profileId: string, ruleId: string, enabled: boolean) {
    return enqueueCore(async () => {
      if (disposed) throw new ClientError('客户端正在退出', 'CLIENT_CLOSED');
      const previous = profileFor(profileId);
      const deferred = deferredChainProfile(profileId);
      if (typeof enabled !== 'boolean' || (pendingCandidates[profileId] && !deferred) || profileStarting(profileId)) {
        throw new ClientError('当前规则配置有待应用的改动，请处理后重试', 'PROFILE_CHANGED');
      }
      const rules = routingView(previous);
      const index = rules.finalRules?.findIndex(rule => rule.id === ruleId) ?? -1;
      const selected = rules.finalRules?.[index];
      if (!selected) throw new ClientError('最终规则已变化，请重新读取', 'PROFILE_CHANGED');
      if (selected.enabled === enabled) return rules;
      const disabled = new Set(readFinalRuleDisables(previous.finalRuleDisables));
      if (enabled) disabled.delete(ruleId); else disabled.add(ruleId);
      const candidate = {...previous, finalRuleDisables: disabled.size ? [...disabled] : undefined};
      let useCore = false;
      const apply = async (disabled: boolean) => {
        const reply = routingRuleHit(await call('core.rules.set', {index, profileId, revision: previous.revision, disabled}), index);
        if (reply.disabled !== disabled) throw new ClientError('内核未确认规则开关状态', 'RULE_RESPONSE');
      };
      if (state.activeProfileId === profileId) {
        await snapshot();
        if (state.core.state === 'running') {
          if (state.core.revision !== previous.revision || state.pendingActivation) {
            throw new ClientError('当前内核配置已变化，请重新读取规则', 'PROFILE_CHANGED');
          }
          if (state.core.capabilities.routingRuleControl !== true) throw new ClientError('当前内核不支持最终规则开关，请更新内核', 'UNSUPPORTED_CAPABILITY');
          await apply(!enabled);
          useCore = true;
        } else if (state.core.state !== 'stopped') {
          throw new ClientError('内核正在变更连接，请稍后重试', 'PROFILE_CHANGED');
        }
      }
      if (deferred) setDeferredChainProfile({...deferred, finalRuleDisables: candidate.finalRuleDisables});
      putProfile(candidate);
      try {await persist();}
      catch (error) {
        if (deferred) setDeferredChainProfile(deferred);
        putProfile(previous);
        if (useCore) {
          try {await apply(!selected.enabled);}
          catch {
            // 单条规则回滚失败时，用已保存的配置恢复整套开关。版本保护避免覆盖刚刚切换的连接。
            try {
              await snapshot();
              if (state.core.state === 'running' && state.core.revision === previous.revision) {
                const prepared = await validate(previous);
                await observeStart(previous, await startPrepared(previous, true, prepared, previous.revision));
              }
            } catch {
              throw new ClientError('保存规则失败，未能恢复正在运行的规则开关', 'RULE_RESTORE');
            }
          }
        }
        throw error;
      }
      return routingView(candidate);
    });
  }

  async function withRemoteRuleDownload<T>(profileId: string, names: readonly string[], work: () => Promise<T>): Promise<T> {
    if (disposed) throw new ClientError('客户端正在退出', 'CLIENT_CLOSED');
    const current = state.remoteRuleDownloads?.[profileId] ?? [];
    if (names.some(name => current.includes(name))) throw new ClientError('该规则集正在下载', 'RESOURCE_BUSY');
    update({remoteRuleDownloads: {...state.remoteRuleDownloads, [profileId]: [...current, ...names]}});
    try {return await work();}
    finally {
      const remaining = {...state.remoteRuleDownloads};
      const others = remaining[profileId]?.filter(name => !names.includes(name));
      if (others?.length) remaining[profileId] = others;
      else delete remaining[profileId];
      update({remoteRuleDownloads: remaining});
    }
  }

  async function prepareRemoteRule(profileId: string, provider: RemoteRuleProvider, detect = false) {
    const {behavior, format, ...request} = provider;
    const result = await call('resources.prepareRule', {...request, profileId, ...(!detect && {behavior, format})});
    if (typeof result?.behavior !== 'string' || typeof result?.format !== 'string' ||
        (!detect && (result.behavior !== behavior || result.format !== format))) {
      throw new ClientError('内核未确认远程规则的格式和类型', 'RESOURCE_RESPONSE');
    }
    return {provider: normalizeRemoteRuleProvider({...provider, behavior: result.behavior, format: result.format}),
      size: Number.isSafeInteger(result.size) && Number(result.size) >= 0 ? Number(result.size) : 0};
  }

  async function saveRemoteRuleProviders(profileId: string, submitted: readonly RemoteRuleProviderDraft[], options?: boolean | {addRule: {providerName: string; target: string}}) {
    const providers = readStoredRemoteRuleProviders(submitted);
    const applied = profileFor(profileId);
    const previous = readStoredRemoteRuleProviders((deferredChainProfile(profileId) ?? applied).remoteRuleProviders);
    const priorByName = new Map(previous.map(provider => [provider.name, JSON.stringify(provider)]));
    const associated = typeof options === 'object' ? options.addRule : undefined;
    const appendRule: RoutingRule | undefined = associated && {
      id: uniqueId('rule'), type: 'RULE-SET', value: associated.providerName, target: associated.target, enabled: true,
    };
    if (associated && !providers.some(provider => provider.name === associated.providerName)) {
      throw new ClientError('要引用的远程规则集不存在', 'INVALID_REMOTE_RULE');
    }
    const save = () => saveRoutingChanges(profileId, {remoteRuleProviders: providers.length ? providers : undefined},
      {expectedRemoteProviders: previous, appendRule});
    const changed = providers.map((provider, index) => ({provider, index, detect: submitted[index].detect === true}))
      .filter(({provider, detect}) => detect || priorByName.get(provider.name) !== JSON.stringify(provider));
    if (!changed.length) return save();
    return withRemoteRuleDownload(profileId, changed.map(({provider}) => provider.name), async () => {
      // 网络和文件格式识别在核心队列之外；提交时对照原规则列表，避免覆盖下载期间的编辑。
      for (let i = 0; i < changed.length; i += 4) {
        const results = await Promise.allSettled(changed.slice(i, i + 4).map(async ({provider, index, detect}) => {
          providers[index] = (await prepareRemoteRule(profileId, provider, detect)).provider;
        }));
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
      }
      return save();
    });
  }

  async function saveProxyChains(profileId: string, submitted: readonly ProxyChain[], _confirmReconnect = false, editingChainId?: string) {
    const chains = readStoredProxyChains(submitted);
    return saveRoutingChanges(profileId, {proxyChains: chains.length ? chains : undefined}, {editingChainId});
  }

  async function readRemoteRuleResources(profileId: string, names?: readonly string[]) {
    const profile = profileFor(profileId);
    const custom = new Map(readStoredRemoteRuleProviders(profile.remoteRuleProviders).map(item => [item.name, item]));
    const wanted = [...new Set(names ?? [...builtInRuleProviders.map(item => item.name), ...custom.keys()])];
    const resources: Resource[] = [];
    // 宿主单次最多接受 160 个 provider。界面只传当前页，完整读取也复用同一个分批边界。
    for (let index = 0; index < wanted.length; index += 160) {
      const providers = wanted.slice(index, index + 160).flatMap(name => {
        const provider = custom.get(name) ?? builtInRemoteRuleProvider(name) ?? catalogRuleProvider(name);
        return provider ? [provider] : [];
      });
      const result = await call<unknown>('resources.ruleStatus', {profileId, providers});
      if (profileFor(profileId).revision !== profile.revision) throw new ClientError('读取状态期间规则集已变更，请刷新', 'PROFILE_CHANGED');
      if (!Array.isArray(result)) throw new ClientError('内核未返回规则集状态', 'RESOURCE_RESPONSE');
      resources.push(...result.map(resource));
    }
    return resources;
  }

  async function readRuleSetContent(profileId: string, name: string, offset = 0): Promise<RuleSetContentPage> {
    const profile = profileFor(profileId);
    const custom = readStoredRemoteRuleProviders(profile.remoteRuleProviders).find(item => item.name === name);
    const catalog = custom ? undefined : catalogRuleProvider(name);
    const provider = custom ?? catalog ?? builtInRemoteRuleProvider(name);
    if (!provider || !Number.isSafeInteger(offset) || offset < 0) throw new ClientError('远程规则集或页码无效', 'INVALID_REMOTE_RULE');
    const read = () => call('resources.ruleContents', {...provider, profileId, offset});
    let content;
    try {content = await read();}
    catch (error) {
      // 首次查看目录项时按需下载，之后直接读取同一份内核缓存。
      if (!catalog || !(error instanceof ClientError) || error.code !== 'REMOTE_RULE_CACHE_MISSING') throw error;
      await (ruleRefreshes.get(JSON.stringify([profileId, name])) ?? refreshRemoteRuleProvider(profileId, name));
      content = await read();
    }
    const result = record(content);
    if (result.name !== name || result.behavior !== provider.behavior || result.format !== provider.format ||
      (result.source !== 'cache' && result.source !== 'bundle') || !Array.isArray(result.entries) ||
      !result.entries.every(entry => typeof entry === 'string') || typeof result.count !== 'number' ||
      typeof result.offset !== 'number' || !Number.isSafeInteger(result.count) || !Number.isSafeInteger(result.offset) ||
      result.offset < 0 || result.offset > result.count || result.entries.length > result.count - result.offset) {
      throw new ClientError('内核返回的规则集内容无效', 'RESOURCE_RESPONSE');
    }
    return {name, behavior: provider.behavior, format: provider.format, source: result.source, entries: result.entries,
      count: result.count, offset: result.offset, updatedAt: typeof result.updatedAt === 'string' ? result.updatedAt : undefined};
  }

  function recordRuleUpdate(profileId: string, name: string, result: Resource | string) {
    const batch = state.builtInRuleUpdate;
    if (!batch || batch.profileId !== profileId || !(batchNames?.has(name) || batch.results.has(name))) return;
    const results = new Map(batch.results);
    const failed = batch.failed - Number(typeof results.get(name) === 'string') + Number(typeof result === 'string');
    results.set(name, result);
    update({builtInRuleUpdate: {...batch, results, failed}});
  }

  async function refreshAllBuiltInRuleProviders(profileId: string) {
    if (disposed) throw new ClientError('客户端正在退出', 'CLIENT_CLOSED');
    const profile = profileFor(profileId);
    if (batchNames) throw new ClientError('已有一批内置规则集正在更新', 'RESOURCE_BUSY');
    // 同名自定义项优先，批量更新不覆盖用户指定的地址。
    const custom = new Set(profile.remoteRuleProviders?.map(item => item.name));
    batchNames = new Set(builtInRuleProviders.map(item => item.name).filter(name => !custom.has(name)));
    // 在队列建立时接管先前发起的单项更新，即使它在轮到该项前已经结束也不会重复下载。
    const existing = new Map(ruleRefreshes);
    const active = new Set(state.remoteRuleDownloads?.[profileId]);
    const names = [...batchNames].sort((a, b) => Number(active.has(b)) - Number(active.has(a)));
    update({builtInRuleUpdate: {profileId, total: names.length, failed: 0, running: true, results: new Map()}});
    let index = 0;
    async function worker() {
      while (!disposed && index < names.length && state.profiles.some(item => item.id === profileId)) {
        const name = names[index++];
        try {
          const pending = existing.get(JSON.stringify([profileId, name]));
          const result = await (pending ?? startRuleRefresh(profileId, name));
          recordRuleUpdate(profileId, name, result);
        } catch (error) {
          recordRuleUpdate(profileId, name, errorText(error));
        }
      }
    }
    try {await Promise.all(Array.from({length: Math.min(CLIENT_LIMITS.builtInRuleDownloads, names.length)}, worker));}
    finally {
      batchNames = undefined;
      if (state.builtInRuleUpdate) update({builtInRuleUpdate: {...state.builtInRuleUpdate, running: false}});
    }
  }

  async function refreshRemoteRuleProvider(profileId: string, name: string) {
    if (state.builtInRuleUpdate?.profileId === profileId && batchNames?.has(name)) {
      throw new ClientError('该规则集正在批量更新，请稍后再试', 'RESOURCE_BUSY');
    }
    try {
      const result = await startRuleRefresh(profileId, name);
      if (!batchNames) recordRuleUpdate(profileId, name, result);
      return result;
    } catch (error) {
      if (!batchNames) recordRuleUpdate(profileId, name, errorText(error));
      throw error;
    }
  }

  function startRuleRefresh(profileId: string, name: string): Promise<Resource> {
    const key = JSON.stringify([profileId, name]);
    if (ruleRefreshes.has(key)) return Promise.reject(new ClientError('该规则集正在下载', 'RESOURCE_BUSY'));
    const operation = downloadRuleProvider(profileId, name).finally(() => ruleRefreshes.delete(key));
    ruleRefreshes.set(key, operation);
    return operation;
  }

  async function downloadRuleProvider(profileId: string, name: string) {
    const profile = profileFor(profileId);
    const builtIn = builtInRemoteRuleProvider(name);
    if (builtIn) return withRemoteRuleDownload(profileId, [name], async () => {
      const prepared = record(await call('resources.prepareRule', {...builtIn, profileId}));
      const result = await call<unknown>('resources.ruleStatus', {profileId, providers: [builtIn]});
      const item = Array.isArray(result) && result.length === 1 ? resource(result[0]) : undefined;
      if (item?.id !== `rule:${name}`) throw new ClientError('内核未返回已更新的规则集状态', 'RESOURCE_RESPONSE');
      if (typeof prepared.count === 'number' && prepared.count > 0) item.count = prepared.count;
      if (state.activeProfileId === profileId && state.resources.some(previous => previous.id === item.id)) {
        ++resourceMutation;
        update({resources: state.resources.map(previous => previous.id === item.id ? item : previous)});
      }
      return item;
    });
    const global = globalFor(profile);
    if (!ruleCatalogCache || ruleCatalogCache.profiles !== state.profiles || ruleCatalogCache.profile !== profile || ruleCatalogCache.global !== global) {
      const custom = new Map(readStoredRemoteRuleProviders(profile.remoteRuleProviders).map(provider => [provider.name, provider]));
      ruleCatalogCache = {profiles: state.profiles, profile, global, custom};
    }
    const custom = ruleCatalogCache.custom.get(name);
    const provider = custom ?? catalogRuleProvider(name);
    if (!provider) {
      throw new ClientError('远程规则集已不存在', 'INVALID_REMOTE_RULE');
    }
    const live = state.core.state === 'running' && state.activeProfileId === profileId && state.core.revision === profile.revision;
    if (live && !custom && !ruleCatalogCache.generated) {
      const definition = routingDefinition(profile, state.profiles, global, false, undefined, rulesFor(profile));
      ruleCatalogCache.generated = new Set(Object.keys(record(definition.generated['rule-providers'])));
    }
    const liveProvider = live && (custom || ruleCatalogCache.generated?.has(name));
    return withRemoteRuleDownload(profileId, [name], async (): Promise<Resource> => {
      const id = `rule:${name}`;
      if (!liveProvider) {
        const {size} = await prepareRemoteRule(profileId, provider);
        return {id, name, kind: 'rule', vehicleType: 'HTTP', count: 0, size, updatedAt: timestamp(), updating: false, canUpdate: true};
      }
      const instance = state.core.instanceId;
      const item = resource(await call('resources.update', {id, profileId, expectedRevision: profile.revision}));
      if (item.id !== id || item.kind !== 'rule') throw new ClientError('远程规则更新响应与请求不匹配', 'RESOURCE_RESPONSE');
      if (state.activeProfileId === profileId && state.core.revision === profile.revision && state.core.instanceId === instance) {
        ++resourceMutation;
        update({resources: [...state.resources.filter(previous => previous.id !== item.id), item]});
      }
      return item;
    });
  }

  async function waitForRoutingApplication(candidate: SubscriptionProfile, label: string) {
    const deadline = Date.now() + CLIENT_TIMING.applyTimeoutMs;
    // 苹果系统隧道可能先返回受理；以真实运行版本为准，避免把尚未应用的草稿当成已保存状态。
    const saved = () => state.profiles.some(item => item.id === candidate.id && item.revision === candidate.revision);
    const unconfirmed = () => pendingStart?.profile === candidate ||
      (!saved() && state.core.state === 'running' && state.core.revision === candidate.revision);
    while (!disposed && unconfirmed() && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, CLIENT_TIMING.applyPollMs));
      try {await snapshot();} catch {/* 保留待确认候选，后续观测可以补确认。 */}
    }
    if (unconfirmed()) {
      throw new ClientError(`系统仍在确认${label}的应用结果，请稍后查看`, 'ROUTING_PENDING');
    }
    if (!saved()) {
      throw new ClientError(state.core.lastError || `系统未能应用${label}，可再次尝试`, 'CORE_START');
    }
  }

  /** 节点被选用时才应用之前保存的链路；无关的切换继续沿用原运行版本。 */
  async function applyDeferredChainRoute(roots?: readonly string[], mode?: CoreSnapshot['mode']) {
    const id = state.activeProfileId;
    if (!id || state.core.state !== 'running') return;
    const deferred = deferredChainProfile(id);
    if (!deferred) return;
    const applied = profileFor(id);
    const changed = changedChainNames(applied, deferred);
    if (!roots && skippedConnections && changed.size && (!mode || mode === state.core.mode)) await snapshot();
    const relevant = roots ? selectionUsesChains(state.core, roots, changed) : routeUsesChains(state.core, changed, mode);
    if (!relevant) return;
    if (state.core.revision !== applied.revision || state.pendingActivation || pendingStart) {
      throw new ClientError('当前连接状态已改变，请刷新节点后重试', 'PROFILE_CHANGED');
    }
    const prepared = await validate(deferred);
    await applyRoutingConfiguration(applied, deferred, prepared, '链式代理');
    return renamedChains(applied.proxyChains, deferred.proxyChains);
  }

  /** 调用方持有生命周期队列。即使外部系统刚停止 VPN，订阅刷新也不能把它重新启动。 */
  async function commitProfileRefresh(profile: SubscriptionProfile, candidate: SubscriptionProfile, unchanged: () => boolean) {
    assertProfileWritable(profile.id);
    if (pendingGlobalOverride?.scriptChange) throw new ClientError('脚本覆写正在应用，请稍后再更新订阅', 'ROUTING_PENDING');
    if (!unchanged()) throw new ClientError('订阅在下载期间发生变化，已丢弃过期结果', 'PROFILE_CHANGED');
    const deferred = deferredChainProfile(profile.id);
    const configChanged = candidate.config !== profile.config || candidate.customOverride !== profile.customOverride;
    if (configChanged && deferred) candidate = {...candidate, proxyChains: deferred.proxyChains, routingRules: deferred.routingRules};
    if (configChanged) candidate = await generateRoutingScripts(candidate);
    // 只复用本进程已验证的同一份配置。导入的配置、依赖或偏好变化时重新校验。
    const verified = verifiedRefreshes.get(profile);
    const reuse = !configChanged && !profile.error && !deferred && verified && verified.instance === state.core.instanceId &&
      verified.generation === state.core.generation && verified.layer === profileLayerVersion(profile) &&
      !state.coreError && !pendingSettingsSaves && !state.settingsLoading && state.settingsSyncState === 'synced' &&
      verified.settings === corePreferenceFingerprint() && settingsMirror?.instanceId === verified.instance &&
      settingsMirror.fingerprint === verified.settings;
    const prepared = reuse ? undefined : await validate(candidate);
    if (reuse) verifiedRefreshes.set(candidate, verified);
    else if (prepared?.preferencesInstance && prepared.preferencesInstance === state.core.instanceId) {
      verifiedRefreshes.set(candidate, {instance: prepared.preferencesInstance, generation: state.core.generation,
        settings: prepared.preferencesFingerprint, layer: profileLayerVersion(candidate)});
    }
    const activeChange = state.activeProfileId === profile.id && configChanged;
    if (activeChange) await snapshot();
    if (!unchanged()) throw new ClientError('订阅在校验期间发生变化，已丢弃过期结果', 'PROFILE_CHANGED');
    if (activeChange && prepared && state.core.state !== 'stopped') {
      if (state.core.state !== 'running' || state.core.revision !== profile.revision) {
        throw new ClientError('连接状态已改变，未替换正在使用的配置，请稍后重试', 'PROFILE_CHANGED');
      }
      await launchCandidate(candidate, () => startPrepared(candidate, true, prepared, profile.revision), {refresh: true});
    } else {
      const summaryOnly = !deferred && !pendingCandidates[profile.id] && !deferredChainRevisions[profile.id] &&
        state.pendingActivation?.profileId !== profile.id && refreshSummaryOnly(profile, candidate);
      if (deferred && !configChanged) {
        setDeferredChainProfile({...candidate, proxyChains: deferred.proxyChains, routingRules: deferred.routingRules, revision: deferred.revision});
      } else clearPendingProfile(profile.id);
      putProfile(candidate);
      if (state.pendingActivation?.profileId === profile.id) update({pendingActivation: undefined});
      await persist(undefined, summaryOnly);
    }
  }

  /** 同一来源的手动/自动更新共用一个请求；元数据/配置/删除操作通过 epoch 作废迟到响应。 */
  function refreshProfile(payload: Payload): Promise<void> {
    const profile = profileFor(payload.id);
    const existing = profileRefreshes.get(profile.id);
    if (existing) return existing;
    assertProfileWritable(profile.id);
    const epoch = profileEpochs.get(profile.id) || 0;
    const checkedAt = timestamp();
    const unchanged = () => !disposed && state.profiles.some(item => item.id === profile.id) && (profileEpochs.get(profile.id) || 0) === epoch;
    busy(`refreshProfile:${profile.id}`, true);
    const operation = (async () => {
      try {
        const {profile: candidate, warnings} = await downloaded(payload, profile);
        // 下载不占用生命周期队列；提交短事务排在正在进行的显式启动/编辑之后。
        await enqueueCore(async () => {
          candidate.lastCheckAt = checkedAt;
          await commitProfileRefresh(profile, candidate, unchanged);
          // 只在更新已成功提交后触发。非当前订阅留到选中时处理，不能为测速切换内核。
          if (delayHistory.expire(profile.id)) void saveDelayHistory();
          refreshedForDelay.add(profile.id);
          if (warnings.length) update({notice: warnings.join('；'), noticeLevel: 'warning'});
        });
      } catch (error) {
        await enqueueCore(async () => {
          if (unchanged() && !profileStarting(profile.id)) {putProfile({...profile, error: errorText(error), lastCheckAt: checkedAt}); await persist();}
        });
        throw error;
      }
    })().finally(() => {profileRefreshes.delete(profile.id); busy(`refreshProfile:${profile.id}`, false);});
    profileRefreshes.set(profile.id, operation);
    return operation;
  }

  // 当前订阅优先，至多三个下载并行。保存与热更新仍逐个进入生命周期队列。
  async function runRefreshBatch(ids: string[], process: (id: string, index: number) => Promise<void>) {
    const queue = ids.map((id, index) => ({id, index}));
    const active = queue.findIndex(item => item.id === state.activeProfileId);
    if (active > 0) queue.unshift(...queue.splice(active, 1));
    let cursor = 0;
    async function worker() {
      while (!disposed && !state.busy.importConfig && cursor < queue.length) {
        const item = queue[cursor++];
        await process(item.id, item.index);
      }
    }
    await Promise.all(Array.from({length: Math.min(3, queue.length)}, worker));
  }

  async function refreshAllProfiles() {
    const ids = state.profiles.filter(profile => profile.url).map(profile => profile.id);
    const inProgress = new Map(profileRefreshes);
    const errors: string[] = [];
    await runRefreshBatch(ids, async (id, index) => {
      const profile = state.profiles.find(item => item.id === id);
      if (!profile?.url) return;
      try {
        // 批量更新复用正在进行的订阅请求，防止等待其他来源时触发重复下载。
        await (inProgress.get(id) ?? refreshProfile({id}));
      } catch (error) {
        errors[index] = `${profile.name}：${errorText(error)}`;
      }
    });
    const failures = errors.filter(Boolean);
    if (failures.length) throw new ClientError(`订阅更新失败（${failures.length} 个）\n\n${failures.join('\n\n')}`, 'SUBSCRIPTION_REFRESH_FAILED');
  }

  async function checkProfileUpdates(startup = false) {
    if (checkingProfileUpdates || disposed || !state.ready || state.busy.importConfig || state.busy.refreshAllProfiles) return;
    checkingProfileUpdates = true;
    try {
      await runRefreshBatch(state.profiles.map(item => item.id), async id => {
        if (state.busy.refreshAllProfiles) return;
        const current = state.profiles.find(profile => profile.id === id);
        // 启动刷新和定时刷新独立。启动时更新全部有地址的订阅，包括各自关闭定时更新的订阅。
        if (!current || !(startup ? current.url : profileUpdateDue(current, now()))) return;
        if (!startup && current.id === state.activeProfileId && !state.coreObserved) return;
        // 手动最终编辑正在等待确认时不能被后台候选替换。
        if (profileStarting(current.id) ||
          (pendingCandidates[current.id] && !deferredChainProfile(current.id) && state.pendingActivation?.automatic !== true)) return;
        try {await refreshProfile({id: current.id});} catch {/* 定时刷新错误仅记录在对应订阅中。 */}
      });
    } finally {checkingProfileUpdates = false;}
  }

  /** 宿主只投递链接，解析与下载仍走同一条业务路径；不向日志写入含令牌的网址。 */
  async function pollLinks() {
    if (!linksAvailable || linksPolling || disposed || !state.ready) return;
    linksPolling = true;
    try {
      const links = await call<unknown>('links.poll');
      if (!Array.isArray(links) || links.length > 8 || !links.every(link => typeof link === 'string')) {linksAvailable = false; return;}
      for (const url of links) {
        if (disposed) break;
        await command('importUrlScheme', {url});
      }
    } catch (error) {
      if (error instanceof ClientError && ['UNKNOWN_METHOD', 'UNSUPPORTED_CAPABILITY', 'NOT_IMPLEMENTED'].includes(error.code)) linksAvailable = false;
      // 窗口链接通道的暂时失败不影响核心观测、已有连接或自动更新。
    } finally {linksPolling = false;}
  }
  async function activate(payload: Payload, {preservePendingActivation = false, controlTileId, allowTunElevation}: ActivateOptions = {}) {
    const current = profileFor(payload.id ?? state.activeProfileId);
    profileEpochs.set(current.id, (profileEpochs.get(current.id) || 0) + 1);
    const deferred = deferredChainProfile(current.id);
    const preserveDraft = preservePendingActivation && !deferred;
    const candidate = compatibleProfile(preserveDraft ? current : pendingCandidates[current.id] || current);
    // 支持启动校验的内核在建立监听前检查最终端口、偏好和订阅覆写。
    // 仅在停核且已确认该能力时省略独立预检。
    const canValidateOnStart = () => state.coreObserved && !state.coreError && state.core.state === 'stopped' &&
      !!state.core.instanceId && state.core.capabilities.startValidatesProfile === true;
    if (payload.start === true && payload.confirmReconnect !== true && canValidateOnStart()) {
      const instance = state.core.instanceId;
      const {fingerprint, instanceId} = await syncSettings();
      await enqueuePreferences(async () => {});
      // 设置回包与能力声明须来自同一内核实例，否则执行预检。
      if (canValidateOnStart() && instance === instanceId && instance === state.core.instanceId && fingerprint === corePreferenceFingerprint()) {
        await launchCandidate(candidate, () => startCore(candidate, false, undefined, controlTileId), {preservePendingActivation: preserveDraft, allowTunElevation});
        return;
      }
    }
    const canHotSwitch = () => state.coreObserved && !state.coreError && state.core.state === 'running' &&
      !!state.core.instanceId && !!state.core.revision && state.activeProfileId !== candidate.id &&
      state.core.capabilities.profileHotReload === true;
    if (canHotSwitch()) {
      const {instanceId: expectedInstance, revision} = state.core;
      const {fingerprint, instanceId} = await syncSettings();
      await enqueuePreferences(async () => {});
      // 支持热切换的宿主在替换之前完成候选校验，避免在界面和内核重复解析。
      if (canHotSwitch() && instanceId === expectedInstance && state.core.instanceId === expectedInstance &&
        state.core.revision === revision && fingerprint === corePreferenceFingerprint()) {
        await launchCandidate(candidate, () => startCore(candidate, true, revision, controlTileId),
          {preservePendingActivation: preserveDraft, allowTunElevation});
        return;
      }
    }
    const prepared = await validate(candidate);
    const running = state.core.state === 'running' || state.core.state === 'starting';
    const switchingProfile = state.activeProfileId !== candidate.id;
    if (running && !switchingProfile && state.core.revision === candidate.revision) {
      // 应用后界面重启时，内核可能已持有上次落盘的候选版本。补写已运行版本，不重新连接。
      if (pendingCandidates[candidate.id]?.revision === candidate.revision) {
        commitRoutingProfile(candidate, settleGlobalOverride(candidate.revision, true));
        clearPendingProfile(candidate.id);
      }
      update({activeProfileId: candidate.id, pendingActivation: undefined});
      await persist();
      return;
    }
    if (!running && payload.start !== true) {
      const {activeProfileId, pendingActivation} = state;
      // 只有纯切换使用小记录。应用草稿、配置迁移和全局覆写仍须连同主记录原子保存。
      const onlySelection = candidate === current && !pendingActivation && !pendingCandidates[current.id] &&
        pendingGlobalOverride?.revision !== candidate.revision;
      const selectionOverrides = chainSelections(candidate);
      if (selectionOverrides) profileSelections[candidate.id] = {...profileSelections[candidate.id], ...selectionOverrides};
      commitRoutingProfile(candidate, settleGlobalOverride(candidate.revision, true));
      clearPendingProfile(candidate.id);
      update({activeProfileId: candidate.id, pendingActivation: undefined});
      try {await persist(undefined, onlySelection);}
      catch (error) {
        // 停核时保存成功才算切换成功。先恢复已选订阅，再补写可能被并行保存捕获的状态。
        update({activeProfileId, pendingActivation});
        void persist().catch(() => {});
        throw error;
      }
      update({notice: '已选择订阅，点击启动连接'});
      return;
    }
    await launchCandidate(candidate, () => startPrepared(candidate, running, prepared, undefined, controlTileId), {preservePendingActivation: preserveDraft, allowTunElevation});
  }
  async function launchCandidate(candidate: SubscriptionProfile, start: () => ReturnType<typeof startCore>, launch: LaunchOptions = {}) {
    // 苹果系统隧道启动可以先返回受理，等快照确认替代订阅运行后才移除旧订阅。
    const {removeOnSuccess, routing, preservePendingActivation} = launch;
    const restoreNetwork = desktopNetworking && (state.core.state === 'stopped' || state.core.state === 'error');
    const switching = (state.core.state === 'running' || state.core.state === 'starting') && state.activeProfileId !== candidate.id;
    const sameRevision = switching && state.core.revision === candidate.revision;
    // 刷新当前订阅可能需要重建系统隧道，恢复目标只取刷新前正在运行的版本。
    // 内核已停止或仅启用系统代理时，刷新不会自动启动 VPN。
    // Windows 和支持独立网络开关的 macOS 由内核原子切换和回退。
    // 移动端和使用系统 VPN 的 macOS 由 JS 重新启动隧道。
    const systemVpn = options.platform === 'ios' || options.platform === 'android' ||
      (options.platform === 'macos' && state.core.capabilities.systemProxy !== true);
    const previousVpn = (switching || launch.refresh) && state.core.tun && systemVpn
      ? state.profiles.find(item => item.id === state.activeProfileId && matchesProfile(state.core, item)) : undefined;
    const watchLaunch = switching || !!previousVpn;
    const previousStart = pendingStart;
    let complete!: () => void;
    const done = watchLaunch ? new Promise<void>(resolve => {complete = resolve;}) : undefined;
    const currentStart: PendingStart = {profile: candidate, selectDefaults: state.core.state === 'stopped' || state.activeProfileId !== candidate.id,
      removeOnSuccess, preservePendingActivation, previousVpn, refresh: launch.refresh, selectionOverrides: chainSelections(candidate), waitingForLaunch: watchLaunch,
      ...(done && {activation: {done, complete}})};
    pendingStart = currentStart;
    let reply: Awaited<ReturnType<typeof startCore>>;
    try {reply = await start();}
    catch (error) {
      currentStart.activation?.complete();
      if (pendingStart !== currentStart) throw error;
      if (error instanceof ClientError && error.code === 'PROFILE_CHANGED') {
        // 宿主在拆旧隧道之前拒绝了过期刷新。系统设置可能已主动断开，不能再自动拉起。
        pendingStart = previousStart;
        await snapshot().catch(() => {});
        throw error;
      }
      const timedOut = error instanceof ClientError && error.code === 'PROVIDER_TIMEOUT';
      if (watchLaunch && (timedOut || previousVpn)) {
        // 回执丢失不代表失败。先读实际状态，同版本切换必须有宿主返回的订阅 ID 才能确认。
        const identifiable = !sameRevision || !!state.core.profileId;
        if (identifiable) {
          currentStart.waitingForLaunch = false;
          currentStart.activationObservationFrom = snapshotSequence + 1;
        }
        let observed = false;
        try {await snapshot(); observed = true;} catch { /* 后续正常轮询继续核实。 */ }
        if (pendingStart !== currentStart) {
          if (state.activeProfileId === candidate.id && matchesProfile(state.core, candidate)) return;
          throw error;
        }
        if (timedOut && (!observed || !['stopped', 'error'].includes(state.core.state))) {
          if (identifiable) {
            currentStart.activation = undefined;
            currentStart.unconfirmedUntil = now() + CLIENT_TIMING.activationRecheckMs;
          } else pendingStart = previousStart;
          update({notice: launch.refresh ? '正在核对订阅更新结果，请以实际连接为准' : '正在核对订阅切换结果，请以实际连接为准'});
          return;
        }
        if (previousVpn && !stoppingVpn() && (!observed || !await recoverPreviousVpn(currentStart))) {
          if (pendingStart === currentStart) pendingStart = previousStart;
          throw new ClientError(launch.refresh ? '更新订阅失败，未能确认原 VPN 已恢复，请检查连接' : '切换订阅失败，未能确认原 VPN 已恢复，请检查连接', 'RESTORE_FAILED');
        }
      }
      if (pendingStart === currentStart) pendingStart = previousStart;
      throw error;
    }
    previousStart?.activation?.complete();
    if (watchLaunch && pendingStart === currentStart) {
      pendingStart.waitingForLaunch = false;
      // 两份订阅可以有相同版本，只使用切换确认后发起的查询来区分当前订阅。
      if (sameRevision) pendingStart.activationObservationFrom = snapshotSequence + 1;
    }
    if (routing && pendingStart?.profile === candidate) pendingStart.routingObservationFrom = snapshotSequence + 1;
    if (!watchLaunch && !routing && pendingStart === currentStart) currentStart.coldObservationFrom = snapshotSequence + 1;
    // 已受理启动后若临时读不到状态，交给后续快照确认；不能丢掉待生效订阅或预选。
    try {if (sameRevision) await snapshot(); else await observeStart(candidate, reply);}
    catch (error) {if (pendingStart !== currentStart || !routing && !currentStart.activation) throw error;}
    if (pendingStart === currentStart && currentStart.activation) currentStart.activation.failureFrom = snapshotSequence + 1;
    if (state.core.state === 'error' || previousVpn && state.core.state === 'stopped') {
      const message = state.core.lastError || '启动失败，保留上次成功配置';
      const restored = !previousVpn || stoppingVpn() || await recoverPreviousVpn(currentStart);
      if (pendingStart === currentStart) pendingStart = undefined;
      currentStart.activation?.complete();
      if (!restored) throw new ClientError(launch.refresh ? '更新订阅失败，未能恢复原 VPN，请重新连接' : '切换订阅失败，未能恢复原 VPN，请重新连接', 'RESTORE_FAILED');
      throw new ClientError(message, 'CORE_START');
    }
    if (restoreNetwork && state.core.state === 'running' && state.core.revision === candidate.revision) {
      await applyDesktopNetwork(candidate.revision, launch.allowTunElevation === true);
    }
  }

  async function account() {
    const result = await api.request('/api/user/account');
    update({account: result});
  }
  function numericId(value: unknown): string {
    const text = String(value ?? '');
    if (!/^\d+$/.test(text) || Number(text) <= 0) throw new ClientError('记录 ID 无效', 'INVALID_INPUT');
    return text;
  }
  async function orderInput(payload: Payload) {
    const input = {plan_id: Number(numericId(payload.plan_id)), period: requiredText(payload.period, '套餐周期'), coupon_code: typeof payload.coupon_code === 'string' ? payload.coupon_code.trim() : '', use_balance: payload.use_balance === true};
    const key = JSON.stringify({base: state.session?.baseUrl, user: state.session?.user.id, ...input});
    if (payload.newIntent === true) delete orderRequests[key];
    let requestId = typeof payload.request_id === 'string' ? payload.request_id : orderRequests[key];
    if (!requestId) requestId = uniqueId('order');
    if (requestId.length < 16 || requestId.length > 64) throw new ClientError('请求标识长度必须为 16～64 字符', 'INVALID_INPUT');
    orderRequests = {...orderRequests, [key]: requestId};
    await persist(); // 请求前落盘，超时或重启后仍复用同一幂等意图。
    return {...input, request_id: requestId};
  }
  async function toggle(method: string, payload: Payload, allowElevation?: boolean) {
    if (typeof payload.enabled !== 'boolean') throw new ClientError('开关值无效', 'INVALID_INPUT');
    await call(method, {enabled: payload.enabled, confirmReconnect: true, ...(allowElevation !== undefined && {allowElevation})});
    await snapshot();
  }

  async function saveDesktopNetwork(preferences: DesktopNetworkPreferences) {
    await call('storage.set', {key: DESKTOP_NETWORK_KEY, value: {version: 1, ...preferences}});
  }

  async function setDesktopSwitch(key: keyof DesktopNetworkPreferences, payload: Payload) {
    if (!desktopNetworking) return toggle(`core.${key}`, payload);
    if (typeof payload.enabled !== 'boolean') throw new ClientError('开关值无效', 'INVALID_INPUT');
    if (!state.coreObserved || state.core.state === 'starting' || state.core.state === 'stopping') {
      throw new ClientError('内核状态正在切换，请稍后重试', 'CORE_BUSY');
    }
    const running = state.core.state === 'running';
    const previous = state.desktopNetworkPreferences;
    const windowsTun = options.platform === 'windows' && key === 'tun';
    if (running) {
      try {await toggle(`core.${key}`, payload, windowsTun ? payload.enabled : undefined);}
      catch (error) {
        if (!windowsTun || !(error instanceof ClientError) || error.code !== 'ELEVATION_CANCELLED') throw error;
        // 取消提权时保持当前连接，自动应用设置时跳过提权请求，手动切换 TUN 时可重试。
        windowsTunDeclined = true;
        return;
      }
      if (state.core.state !== 'running' || state.core[key] !== payload.enabled) {
        throw new ClientError('系统尚未确认开关已切换，请稍后重试', 'DESKTOP_SWITCH_PENDING');
      }
    }
    if (windowsTun) windowsTunDeclined = false;
    // 偏好读取失败不阻止切换正在运行的系统开关，且不覆盖读不到的记录。
    if (!previous) {
      if (running) return;
      throw new ClientError('上次的网络开关设置尚未读出，请重新打开客户端后重试', 'DESKTOP_PREFERENCES_UNAVAILABLE');
    }
    const next = {...previous, [key]: payload.enabled};
    // 系统开关已生效时，保存失败不撤销会话内的选择，并提示重试。
    if (running) update({desktopNetworkPreferences: next});
    // 内核关闭时仅落盘预选，不触发系统代理设置、Windows 提权或网络扩展创建。
    await saveDesktopNetwork(next);
    if (!running) update({desktopNetworkPreferences: next});
  }

  /** 仅保存用户明确作出的选择，不能把自动组的观测 Now 展开成永久固定节点。 */
  async function rememberRuntimeSelections(selections: Record<string, string>) {
    assertRuntimeOwner();
    const id = state.activeProfileId;
    if (!id || !state.profiles.some(profile => profile.id === id)) return;
    profileSelections = {...profileSelections, [id]: {...profileSelections[id], ...selections}};
    update({profilePreview: previewState()});
    try {await persist(undefined, true);}
    catch (error) {throw new ClientError(`出口已切换，但未能保存选择：${errorText(error)}`, 'SELECTION_SAVE_FAILED');}
  }

  async function applyProxySelection(group: string, name: string) {
    assertRuntimeOwner();
    const {instanceId, revision, generation} = state.core;
    const profileId = state.activeProfileId;
    const owner = state.core.profileId;
    const sameRuntime = () => state.activeProfileId === profileId && state.core.instanceId === instanceId &&
      state.core.generation === generation && state.core.profileId === owner && state.core.revision === revision && state.core.state === 'running';
    try {
      const reply = await call<CoreSnapshot & {group?: string; now?: string; fixed?: string}>('core.select',
        {group, name, expectedRevision: revision, selectionOnly: true,
          expectedInstanceId: instanceId, expectedGeneration: generation, expectedProfileId: owner ?? profileId});
      // 写操作确认后才分配观测序号，丢弃等待中的旧轮询；选择回包不必附带流量和连接列表。
      const sameCore = state.core.state === 'running' && state.core.instanceId === instanceId &&
        state.core.revision === revision && state.core.generation === generation;
      const sameReply = sameCore && sameRuntime() && reply?.instanceId === instanceId && reply?.revision === revision && reply?.generation === generation;
      if (sameReply && reply.group === group && typeof reply.now === 'string' && state.core.groups.some(item => item.name === group)) {
        const {now, fixed} = reply;
        const groups = state.core.groups.map(item => item.name === group ? {...item, now, fixed} : item);
        const selected = new Map(groups.map(item => [item.now, item.name]));
        const nodes = state.core.nodes.map(item => {
          const owner = selected.get(item.name);
          return item.group === owner && !!item.selected === !!owner ? item : {...item, group: owner, selected: owner ? true : undefined};
        });
        await applySnapshot({...state.core, groups, nodes, topologyVersion: undefined}, ++snapshotSequence, skippedConnections);
      } else if (sameReply && reply.state === 'running' && reply.capabilities && Array.isArray(reply.groups) &&
        Array.isArray(reply.nodes) && Array.isArray(reply.connections) &&
        (state.core.applicationMemory === undefined || reply.applicationMemory !== undefined)) {
        await applySnapshot(reply, ++snapshotSequence);
      } else await snapshot();
    } catch (error) {
      // 回包丢失时内核可能已切换。只有读取到同一运行配置的实际选择，才按成功处理。
      try {await snapshot();} catch {
        throw new ClientError('暂时无法确认节点切换结果，请刷新连接状态', 'SWITCH_UNCONFIRMED');
      }
      const observed = state.core.groups.find(item => item.name === group);
      if (!sameRuntime() || (observed?.type === 'Selector' ? observed.now : observed?.fixed) !== name) throw error;
    }
    if (!sameRuntime()) {
      throw new ClientError('运行配置已改变，请在当前订阅中重新选择节点', 'PROFILE_CHANGED');
    }
  }

  /** 模式和分组优先使用同一内核事务。宿主仅支持分步提交时，第二步失败则恢复原出口。
   * 回执或首次快照丢失时，以同一运行配置的实际状态为准。 */
  async function changeRouteMode(mode: CoreSnapshot['mode'], group?: string) {
    if (group) assertRuntimeOwner();
    if (group) validateGlobalGroup(state.core, group);
    await applyDeferredChainRoute(group ? [group] : undefined, mode);
    const previous = group ? validateGlobalGroup(state.core, group).now : undefined;
    const {revision, instanceId, capabilities, state: status, generation, profileId: owner} = state.core;
    const profile = state.activeProfileId;
    const sameRuntime = () => profile === state.activeProfileId && state.core.instanceId === instanceId &&
      state.core.revision === revision && state.core.state === status &&
      (status !== 'running' || state.core.generation === generation && state.core.profileId === owner);
    const globalNow = () => state.core.groups.find(item => item.name === 'GLOBAL')?.now;
    const legacy = group && !capabilities.atomicRouteMode && previous !== group;
    if (legacy) {
      await applyProxySelection('GLOBAL', group);
      if (globalNow() !== group) throw new ClientError('尚未确认全局出口分组已切换，请刷新状态', 'GLOBAL_SELECTION_PENDING');
    }
    let failure: unknown, reply: CoreSnapshot | undefined;
    const before = state.core;
    const appliedBefore = appliedSnapshotSequence;
    try {
      reply = await call<CoreSnapshot>('core.mode', {mode, expectedRevision: revision,
        ...(status === 'running' && {expectedInstanceId: instanceId, expectedProfileId: profile, expectedGeneration: generation}),
        ...((status === 'stopped' || status === 'error') && {expectStopped: true}),
        ...(group && capabilities.atomicRouteMode && {group})});
    } catch (error) {failure = error;}
    try {
      // 完整回执可直接确认，并发观测、回执缺字段或写入超时时重新读取状态。
      if (reply && appliedBefore === appliedSnapshotSequence && sameRuntimeScope(reply, before) &&
        !reply.topologyUnchanged && reply.mode === mode && reply.capabilities && Array.isArray(reply.groups) &&
        Array.isArray(reply.nodes) && Array.isArray(reply.connections) &&
        (before.applicationMemory === undefined || reply.applicationMemory !== undefined) &&
        (!group || reply.groups.some(item => item.name === 'GLOBAL' && item.now === group))) {
        await applySnapshot(reply, ++snapshotSequence);
      } else await snapshot();
    } catch {
      try {await snapshot();}
      catch {throw new ClientError('暂时无法确认出站模式，请刷新连接状态', 'MODE_UNCONFIRMED');}
    }
    if (!sameRuntime()) throw new ClientError('运行配置已改变，请核对当前出站模式', 'PROFILE_CHANGED');
    if (state.core.mode !== mode || group && globalNow() !== group) {
      if (legacy && previous && globalNow() === group && state.core.mode !== mode) {
        await applyProxySelection('GLOBAL', previous);
        if (globalNow() !== previous) throw new ClientError('切换失败，原全局出口未能恢复', 'RESTORE_FAILED');
      }
      throw failure ?? new ClientError('内核未确认新的出站模式，请重试', 'MODE_UNCONFIRMED');
    }
    if (group) await rememberRuntimeSelections({GLOBAL: group});
  }

  async function selectGlobalGroup(groupName: string) {
    assertRuntimeOwner();
    if (state.core.mode !== 'global') throw new ClientError('当前已不是全局模式，未修改全局出口', 'GLOBAL_MODE_CHANGED');
    validateGlobalGroup(state.core, groupName);
    await applyDeferredChainRoute([groupName]);
    const global = validateGlobalGroup(state.core, groupName);
    if (global.now !== groupName) {
      await applyProxySelection('GLOBAL', groupName);
      if (state.core.groups.find(group => group.name === 'GLOBAL')?.now !== groupName) throw new ClientError('尚未确认全局出口分组已切换，请刷新状态', 'GLOBAL_SELECTION_PENDING');
    }
    await rememberRuntimeSelections({GLOBAL: groupName});
  }

  function currentPreferences(): ApplicationPreferences {
    if (!preferencesLoaded || !state.settings) throw new ClientError('尚未成功读取本地设置，请先重新读取', 'SETTINGS_REQUIRED');
    if (cachedPreferenceSource === state.settings && cachedPreferences) return cachedPreferences;
    const {requiresReconnect: _runtime, ...preferences} = state.settings;
    cachedPreferenceSource = state.settings;
    cachedPreferences = applicationPreferences(preferences);
    cachedPreferenceFingerprint = undefined;
    return cachedPreferences;
  }
  function corePreferenceFingerprint() {
    const preferences = currentPreferences();
    return cachedPreferenceFingerprint ?? (cachedPreferenceFingerprint = preferenceFingerprint(corePreferences(preferences, options.platform)));
  }

  function commitPreferences(preferences: ApplicationPreferences) {
    // 单纯切换应用更新或订阅调度无需向内核同步，也不应让已有校验失效。
    const changed = !preferencesLoaded || !state.settings ||
      preferenceFingerprint(corePreferences(preferences, options.platform)) !== corePreferenceFingerprint();
    const target = delayTarget(preferences);
    const targetChanged = delayTargetTag !== target;
    if (targetChanged) {
      delayTargetTag = target;
      if (state.core.state === 'running') suppressUnboundDelays('all');
      ++previewDelayEpoch;
      delayResults.clear();
      changedDelays.clear();
    }
    preferencesLoaded = true;
    if (changed) ++settingsSyncSequence;
    update({settings: {...preferences, ...(!changed && state.settings?.requiresReconnect !== undefined ? {requiresReconnect: state.settings.requiresReconnect} : {})},
      ...(targetChanged && state.core.state === 'running' && {core: {...state.core, nodes: state.core.nodes.map(withoutMeasuredDelay)}}),
      ...(changed ? {settingsSyncState: 'unsynced', settingsSyncError: undefined, settingsRequiresReconnect: undefined, settingsValidationLevel: undefined} : {})});
    return changed;
  }

  async function settingsOperation(task: () => Promise<void>) {
    const sequence = ++settingsSequence;
    const current = () => !disposed && sequence === settingsSequence;
    update({settingsLoading: true, settingsError: undefined});
    try {
      await task();
    } catch (error) {
      if (!current()) return;
      update({settingsError: errorText(error)});
      throw error;
    } finally {
      // 本地设置与运行实例无关；读写独立串行，错误不会被普通窗口操作清掉。
      if (current()) update({settingsLoading: false});
    }
  }

  async function loadSettings() {
    await enqueuePreferences(() => settingsOperation(async () => {
      const stored = await readConfiguration(call, PREFERENCES_KEY, value => preferencesRecord(value, options.platform), canRecoverConfiguration ? {
        restoreAppleBackup: options.platform === 'ios' || options.platform === 'macos',
        replacement: () => ({version: 1, preferences: initialPreferences(options.platform)}), incompatibleCodes: ['SETTINGS_STORAGE_INVALID', 'INVALID_INPUT', 'INVALID_URL'],
        recovered: path => update({noticeLevel: 'warning', notice: `旧版设置无法兼容，原设置已备份到 ${path}。现在启用默认设置，你可以继续使用或修改设置。`}),
      } : undefined);
      let preferences: ApplicationPreferences;
      if (!stored) {
        const legacy = await call('settings.legacy.get');
        if (typeof legacy?.present !== 'boolean') throw new ClientError('应用未明确返回旧设置文件状态，未创建或覆盖本地记录', 'SETTINGS_LEGACY_RESPONSE');
        preferences = legacy.present ? migrateLegacyPreferences(legacy.settings, options.platform) : initialPreferences(options.platform);
        // 偏好写入成功后才更新本地状态，读取失败或数据损坏时不写入默认值。
        await call('storage.set', {key: PREFERENCES_KEY, value: {version: 1, preferences}});
      } else {
        preferences = stored.preferences;
        if (stored.migrated) await call('storage.set', {key: PREFERENCES_KEY, value: {version: 1, preferences}});
      }
      if (disposed) return;
      commitPreferences(preferences);
    }));
    queueSettingsSync();
  }

  async function saveSettings(payload: Payload) {
    if (!preferencesLoaded) await loadSettings();
    let coreChanged = false;
    let enabledAppUpdate = false;
    await enqueuePreferences(() => settingsOperation(async () => {
      const previous = currentPreferences();
      const patch = payload.entry === undefined ? settingsPatch(payload.patch, options.platform) : preferenceEntryPatch(previous, payload.entry);
      const entry = record(payload.entry);
      const ports = record(patch.ports);
      const resetPorts = entry.section === 'ports' && entry.value === null &&
        Object.entries(DEFAULT_PROXY_PORTS).every(([key, value]) => ports[key] === value);
      const preferences = applicationPreferences({...previous, ...patch,
        portsConfigured: patch.ports ? !resetPorts : previous.portsConfigured});
      if (payload.automatic === true && preferenceFingerprint(preferences) === preferenceFingerprint(previous)) return;
      await call('storage.set', {key: PREFERENCES_KEY, value: {version: 1, preferences}});
      if (disposed) return;
      coreChanged = commitPreferences(preferences);
      enabledAppUpdate = !previous.autoUpdateApp && preferences.autoUpdateApp;
      if (payload.automatic !== true) update({notice: '设置已保存到本地'});
    }));
    if (coreChanged) queueSettingsSync();
    if (enabledAppUpdate) void appUpdates.checkAutomatically();
  }

  /** 偏好同步、校验和启动共用内核队列，宿主的同步响应不覆盖本地偏好。 */
  async function syncSettings(): Promise<{fingerprint: string; instanceId?: string}> {
    if (!preferencesLoaded) await loadSettings();
    // 连接使用本地写入队列完成后的最新偏好。
    await enqueuePreferences(async () => {});
    for (let attempt = 0; attempt < 3; attempt++) {
      const preferences = corePreferences(currentPreferences(), options.platform), fingerprint = corePreferenceFingerprint();
      const instance = state.core.instanceId, sequence = ++settingsSyncSequence;
      const current = () => !disposed && sequence === settingsSyncSequence && instance === state.core.instanceId && fingerprint === corePreferenceFingerprint();
      update({settingsSyncState: 'syncing', settingsSyncError: undefined});
      try {
        const result = await call('settings.sync', {settings: preferences});
        if (!current()) continue;
        if (typeof result?.requiresReconnect !== 'boolean' || !['structure', 'full'].includes(String(result.validationLevel))) throw new ClientError('应用前检查未返回有效运行状态', 'SETTINGS_SYNC_RESPONSE');
        settingsMirror = instance && result.instanceId === instance ? {fingerprint, instanceId: instance} : undefined;
        update({settingsSyncState: 'synced', settingsSyncError: undefined, settingsRequiresReconnect: result.requiresReconnect,
          settings: {...currentPreferences(), requiresReconnect: result.requiresReconnect}, settingsValidationLevel: result.validationLevel as 'structure' | 'full'});
        return {fingerprint, instanceId: typeof result.instanceId === 'string' ? result.instanceId : undefined};
      } catch (error) {
        if (!current()) continue;
        update({settingsSyncState: 'unsynced', settingsSyncError: errorText(error), settingsRequiresReconnect: undefined, settings: currentPreferences()});
        throw new ClientError(`设置已保存在本机，应用前检查失败：${errorText(error)}。未更改当前连接。`, 'SETTINGS_SYNC_FAILED');
      }
    }
    const message = '本地设置或运行实例在检查期间持续变化，请稍后重新应用';
    update({settingsSyncState: 'unsynced', settingsSyncError: message, settingsRequiresReconnect: undefined, settings: currentPreferences()});
    throw new ClientError(message, 'SETTINGS_CHANGED');
  }

  function queueSettingsSync() {
    if (!state.ready || !preferencesLoaded || disposed || backgroundSyncQueued || state.settingsSyncState === 'synced') return;
    backgroundSyncQueued = true;
    void enqueueCore(async () => {
      backgroundSyncQueued = false;
      if (disposed) return;
      await syncSettings();
      if (!state.settingsRequiresReconnect) return;
      try {await applyRunningSettings();}
      catch (error) {update({settingsSyncError: `本地设置已保存，自动应用失败：${errorText(error)}`});}
    }).catch(() => {/* 后台同步错误单独记录，不影响本地保存结果。 */});
  }

  async function applyRunningSettings() {
    await snapshot();
    const profile = state.profiles.find(item => item.id === state.activeProfileId);
    const awaitingRestart = () => state.core.state === 'starting' || state.core.state === 'stopping';
    if (!profile || pendingStart || state.core.state !== 'running' || state.core.revision !== profile.revision) return;
    // 应用已保存的设置时沿用正在运行的订阅版本。原生按版本校验，防止意外重新启动已断开的连接。
    const applied = compatibleProfile(profile);
    const prepared = await validate(applied);
    if (!state.settingsRequiresReconnect) return;
    await observeStart(applied, await startPrepared(applied, true, prepared, profile.revision));
    const deadline = Date.now() + CLIENT_TIMING.applyTimeoutMs;
    while (!disposed && awaitingRestart() && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, CLIENT_TIMING.applyPollMs));
      await snapshot();
    }
    if (state.core.state !== 'running' || state.core.revision !== applied.revision) throw new ClientError(state.core.lastError || '未确认设置已应用，请检查实际连接状态', 'SETTINGS_NOT_APPLIED');
    if (applied !== profile) {putProfile(applied); await persist();}
    await syncSettings();
    if (state.settingsRequiresReconnect) throw new ClientError('内核尚未应用已保存的设置', 'SETTINGS_NOT_APPLIED');
  }

  /** 首页只读取当前打开的明细。手动刷新和定时刷新共用在途请求，保留各自的错误反馈方式。 */
  function loadHomeHistory(kind: 'requests' | 'dns'): Promise<void> {
    const pending = homeRecordLoads.get(kind);
    if (pending) return pending;
    const instance = state.core.instanceId, dnsEpoch = homeDnsSequence;
    const operation = (async () => {
      if (kind === 'dns') {
        const records = dnsRecordList(await call('dns.records', {category: 'all'}));
        if (dnsEpoch === homeDnsSequence && instance === state.core.instanceId) update({homeDnsRecords: records});
      } else {
        const records = rows(await call('records.get', {kind}));
        if (instance === state.core.instanceId) update({records});
      }
    })().finally(() => {if (homeRecordLoads.get(kind) === operation) homeRecordLoads.delete(kind);});
    homeRecordLoads.set(kind, operation);
    return operation;
  }
  async function pickProfileFile(kind?: 'script' | 'resumeProfile', draftName?: string) {
    if (kind === 'resumeProfile' && options.platform !== 'android') return;
    let file;
    const request = kind ? {kind} : options.platform === 'android' && draftName ? {draftName: draftName.slice(0, CLIENT_LIMITS.profileNameLength)} : undefined;
    try {file = await call('files.pick', request);} catch (error) {
      if (error instanceof ClientError && error.code === 'CANCELLED') return;
      throw error;
    }
    if (file?.cancelled === true) return;
    if (typeof file?.content !== 'string') throw new ClientError('当前宿主未返回可读取的配置文件内容', 'FILE_UNAVAILABLE');
    if (kind === 'script' && file.content.length > CLIENT_LIMITS.scriptUnits) throw new ClientError(`分流脚本不能超过 ${CLIENT_LIMITS.scriptUnits / 1024} KiB`, 'FILE_TOO_LARGE');
    return {name: typeof file.name === 'string' && file.name.trim() ? file.name.trim() : '本地配置', content: file.content};
  }

  async function importScannedSubscription(): Promise<boolean> {
    const scan = await call('profiles.scanQr');
    if (scan?.cancelled === true) return false;
    let input: {url: string; name?: string} | {content: string; name: string};
    try {
      input = typeof scan?.text === 'string' && /^(nodex|clash):/i.test(scan.text.trim())
        ? parseInstallLink(scan.text) : proxyShareProfileInput(scan?.text) ?? {url: safeWebUrl(scan?.text)};
    } catch {throw new ClientError('请扫描有效的 HTTPS 订阅或代理链接二维码', 'INVALID_QR_URL');}
    await execute('addProfile', input);
    return true;
  }

  async function scanAndImportSubscription(): Promise<boolean> {
    if (state.storageLoadError) throw new ClientError(state.storageLoadError, 'STORAGE_READ_REQUIRED');
    if (!state.ready || disposed ||
      ['addProfile', 'importUrlScheme', 'scanSubscription', 'importFile', 'addAccountProfile', 'importConfig'].some(name => state.busy[name])) return false;
    return await runCommand('scanSubscription', {}, importScannedSubscription) === true;
  }

  async function execute(name: string, payload: Payload) {
    switch (name) {
      case 'clearError': update({error: undefined, notice: undefined}); return;
      case 'cancelActivation': {
        const id = state.pendingActivation?.profileId ?? state.activeProfileId;
        if (id && pendingCandidates[id] && !deferredChainProfile(id)) {
          clearPendingProfile(id);
          if (state.profileDocument?.profileId === id && state.profileDocument.kind !== 'raw') await documentFor(id, state.profileDocument.kind);
        }
        update({pendingActivation: undefined, notice: undefined}); await persist(); return;
      }
      case 'setNodeDisplayMode': {
        const mode = payload.mode;
        if (mode !== 'default' && mode !== 'compact') throw new ClientError('节点显示模式无效', 'INVALID_INPUT');
        if (mode !== (state.nodeDisplayMode ?? DEFAULT_NODE_DISPLAY_MODE)) await persist({nodeDisplayMode: mode});
        return;
      }
      case 'setNodeSortMode': {
        const mode = payload.mode;
        if (!isNodeSortMode(mode)) throw new ClientError('节点排序方式无效', 'INVALID_INPUT');
        if (mode !== (state.nodeSortMode ?? DEFAULT_NODE_SORT_MODE)) await persist({nodeSortMode: mode});
        return;
      }
      case 'setTheme': {
        if (!THEME_OPTIONS.some(theme => theme === String(payload.theme))) throw new ClientError('外观选项无效', 'INVALID_INPUT');
        const previous = state.theme;
        update({theme: payload.theme as ThemePreference});
        try {await persist();} catch (error) {update({theme: previous}); throw error;}
        return;
      }
      case 'setAppearance': {
        const previous = state.appearance;
        const next = appearancePreferences({...previous, ...record(payload.patch)});
        update({appearance: next});
        try {await persist();} catch (error) {update({appearance: previous}); throw error;}
        // 只在偏好提交成功后清理应用自生成的旧图片；清理失败不能回滚已保存外观。
        try {await call('appearance.background.prune', {uri: next.background?.uri ?? ''});} catch { /* 宿主不支持清理或图片仍被占用时延后处理。 */ }
        return;
      }
      case 'pickBackground': {
        const image = record(await call('appearance.background.pick'));
        if (image.cancelled === true) return;
        const previous = state.appearance;
        const next = appearancePreferences({...previous, background: image});
        update({appearance: next});
        try {await persist();} catch (error) {update({appearance: previous}); throw error;}
        try {await call('appearance.background.prune', {uri: next.background?.uri ?? ''});} catch { /* 不影响已成功保存的图片。 */ }
        return;
      }
      case 'addProfile': {
        // 客户端内粘贴的代理地址含认证信息，只交给本地配置解析，不经过订阅下载器。
        const share = proxyShareProfileInput(payload.url);
        const {profile} = await downloaded(share ? {...share, name: payload.name ?? share.name} : payload);
        await enqueueCore(async () => {
          const candidate = await generateRoutingScripts(profile);
          await validate(candidate);
          await insertProfile(candidate);
        });
        return;
      }
      case 'importUrlScheme': {
        const parsed = parseInstallLink(payload.url, payload.allowHttp === true);
        await execute('addProfile', {...parsed, allowHttp: payload.allowHttp === true});
        return;
      }
      case 'editProfile': await saveProfileMetadata(payload); return;
      case 'viewProfile': {
        if (payload.kind === 'globalOverride' && payload.id === GLOBAL_OVERRIDE_ID) {
          const pending = pendingGlobalOverride && !pendingGlobalOverride.scriptChange;
          ++validationSequence;
          update({profileDocument: {profileId: GLOBAL_OVERRIDE_ID, kind: 'globalOverride',
            content: (pending ? pendingGlobalOverride?.text : globalOverride) ?? '', pending: !!pending},
            profileValidation: undefined});
          return;
        }
        if (payload.kind === 'scriptOverride') {
          const script = state.routingScripts?.find(item => item.id === payload.id);
          if (!script) throw new ClientError('脚本不存在', 'INVALID_INPUT');
          ++validationSequence;
          update({profileDocument: {profileId: script.id, kind: 'scriptOverride', title: script.name, content: script.source}, profileValidation: undefined});
          return;
        }
        if (payload.kind !== 'create') {await documentFor(payload.id, payload.kind); return;}
        // 草稿只在当前编辑器存在。返回订阅页不会留下空配置。
        ++validationSequence;
        update({profileDocument: {profileId: requiredText(payload.id, '草稿编号'), kind: 'create', content: ''}, profileValidation: undefined});
        return;
      }
      case 'closeProfileDocument': ++validationSequence; update({profileDocument: undefined, profileValidation: undefined}); return;
      case 'validateProfileConfig': {
        if (payload.kind === 'scriptOverride') {
          const {document, script} = scriptDocument(payload);
          const sequence = ++validationSequence;
          try {
            await validateScriptSyntax(script.source);
            if (document === state.profileDocument && sequence === validationSequence) {
              update({profileValidation: {profileId: script.id, valid: true, validationLevel: 'structure'}});
            }
          } catch (error) {
            if (document === state.profileDocument && sequence === validationSequence) {
              update({profileValidation: {profileId: script.id, valid: false, error: errorText(error)}});
            }
          }
          return;
        }
        if (payload.kind === 'globalOverride') {
          const draft = globalDocument(payload), sequence = ++validationSequence;
          update({profileValidation: undefined});
          try {
            const result = await validateGlobalOverride(state.profiles.find(profile => profile.id === state.activeProfileId), overlayContent(payload.content));
            if (draft === state.profileDocument && sequence === validationSequence) update({profileValidation: {
              profileId: GLOBAL_OVERRIDE_ID, valid: true, validationLevel: result.validationLevel === 'full' ? 'full' : 'structure',
            }});
          } catch (error) {
            if (draft === state.profileDocument && sequence === validationSequence) {
              update({profileValidation: {profileId: GLOBAL_OVERRIDE_ID, valid: false, error: errorText(error)}});
            }
          }
          return;
        }
        if (payload.kind === 'create') {
          const draft = state.profileDocument, sequence = ++validationSequence;
          if (draft?.kind !== 'create' || draft.profileId !== payload.id) throw new ClientError('自定义订阅草稿已关闭', 'DOCUMENT_CLOSED');
          update({profileValidation: undefined});
          try {
            const {profile} = await downloaded({content: payload.content});
            const result = await validate(await generateRoutingScripts(profile));
            if (draft === state.profileDocument && sequence === validationSequence) update({profileValidation: {profileId: draft.profileId, valid: true, validationLevel: result.validationLevel === 'full' ? 'full' : 'structure'}});
          } catch (error) {
            if (draft === state.profileDocument && sequence === validationSequence) update({profileValidation: {profileId: draft.profileId, valid: false, error: errorText(error)}});
          }
          return;
        }
        const old = profileFor(payload.id), sequence = ++validationSequence;
        const epoch = profileEpochs.get(old.id) || 0;
        update({profileValidation: undefined});
        try {
          const result = await validate(await editedCandidate(old,payload));
          if (sequence === validationSequence && state.profiles.some(profile => profile.id === old.id) && (profileEpochs.get(old.id) || 0) === epoch) update({profileValidation: {profileId: old.id, valid: true, validationLevel: ['structure', 'full'].includes(String(result.validationLevel)) ? result.validationLevel as 'structure' | 'full' : undefined}});
        } catch (error) {
          if (sequence === validationSequence && state.profiles.some(profile => profile.id === old.id) && (profileEpochs.get(old.id) || 0) === epoch) update({profileValidation: {profileId: old.id, valid: false, error: errorText(error)}});
        }
        return;
      }
      case 'openEditor': case 'readEditor': case 'layoutEditor': case 'closeEditor': case 'findEditor': case 'replaceEditor': {
        const input = editorPayload(name, payload), session = String(input.session);
        if (name !== 'closeEditor' && requestedEditorSession !== session) return;
        const method = {openEditor: 'editor.open', readEditor: 'editor.read', layoutEditor: 'editor.layout', closeEditor: 'editor.close', findEditor: 'editor.find', replaceEditor: 'editor.replace'}[name];
        const result = await call(method, input);
        if (result?.session !== session) throw new ClientError('原生编辑器会话响应无效', 'EDITOR_RESPONSE');
        if (requestedEditorSession !== session) return;
        if (name === 'closeEditor') {update({editor: undefined}); return;}
        if (name === 'layoutEditor') return;
        if (!Number.isSafeInteger(result.version) || Number(result.version) < 0 || (result.content !== undefined && typeof result.content !== 'string')) throw new ClientError('原生编辑器版本响应无效', 'EDITOR_RESPONSE');
        const previous = state.editor?.session === session ? state.editor : undefined;
        if (previous && Number(result.version) < previous.version) return;
        if (name === 'readEditor' && (input.version === undefined || Number(result.version) !== previous?.version) && typeof result.content !== 'string') throw new ClientError('原生编辑器未返回请求的最新全文', 'EDITOR_RESPONSE');
        if (typeof result.content === 'string' && result.content.length > CLIENT_LIMITS.documentUnits) throw new ClientError(`编辑器内容超过 ${CLIENT_LIMITS.documentUnits / (1024 * 1024)}MiB 限制`, 'EDITOR_RESPONSE');
        const shortcut = record(result.shortcut), selection = record(result.selection);
        if (result.shortcut !== undefined && (!Number.isSafeInteger(shortcut.id) || !['find', 'replace'].includes(String(shortcut.kind)))) throw new ClientError('编辑器快捷键响应无效', 'EDITOR_RESPONSE');
        if (result.selection !== undefined && (!Number.isSafeInteger(selection.start) || !Number.isSafeInteger(selection.end) || Number(selection.start) < 0 || Number(selection.end) < Number(selection.start))) throw new ClientError('编辑器选择响应无效', 'EDITOR_RESPONSE');
        if (name === 'readEditor' && payload.background === true && previous?.version === result.version &&
            result.content === undefined && (!result.shortcut || previous?.shortcut?.id === shortcut.id)) return;
        update({editor: {session, version: Number(result.version), content: typeof result.content === 'string' ? result.content : previous?.content ?? String(input.content || ''),
          ...(previous?.shortcut ? {shortcut: previous.shortcut} : {}), ...(result.shortcut ? {shortcut: shortcut as {id: number; kind: 'find' | 'replace'}} : {}),
          ...(typeof result.found === 'boolean' ? {found: result.found, wrapped: result.wrapped === true} : {}),
          ...(Number.isSafeInteger(result.replaced) && Number(result.replaced) >= 0 ? {replaced: Number(result.replaced)} : {}),
          ...(result.selection ? {selection: selection as {start: number; end: number}} : {})}});
        return;
      }
      case 'saveProfileConfig': {
        if (pendingGlobalOverride?.scriptChange) throw new ClientError('脚本覆写正在应用，请稍后再保存配置', 'ROUTING_PENDING');
        if (payload.kind === 'globalOverride') {await saveGlobalOverride(payload); return;}
        if (payload.kind === 'scriptOverride') {
          const {document, script} = scriptDocument(payload);
          await saveScript(script, document);
          if (document === state.profileDocument) {
            update({profileDocument: {...document, title: script.name, content: script.source}, notice: '脚本覆写已保存'});
          }
          return;
        }
        if (payload.kind === 'create') {
          const draft = state.profileDocument;
          if (draft?.kind !== 'create' || draft.profileId !== payload.id) throw new ClientError('自定义订阅草稿已关闭', 'DOCUMENT_CLOSED');
          const name = requiredText(payload.name, '订阅名称');
          if (name.length > CLIENT_LIMITS.profileNameLength) throw new ClientError(`订阅名称不能超过 ${CLIENT_LIMITS.profileNameLength} 字符`, 'INVALID_INPUT');
          const downloadedProfile = await downloaded({name, content: payload.content});
          const profile = await generateRoutingScripts(downloadedProfile.profile);
          await validate(profile);
          if (draft !== state.profileDocument) throw new ClientError('自定义订阅草稿已关闭', 'DOCUMENT_CLOSED');
          await insertProfile(profile);
          // 原生编辑器允许保存期间继续输入，再次保存时更新同一份配置。
          if (draft === state.profileDocument) update({profileDocument: {profileId: profile.id, kind: 'final', content: profile.config}});
          return;
        }
        const old = profileFor(payload.id);
        assertProfileWritable(old.id);
        // 用户明确编辑优先，立即作废此前已发起但尚未提交的后台下载。
        profileEpochs.set(old.id, (profileEpochs.get(old.id) || 0) + 1);
        const epoch = profileEpochs.get(old.id);
        const candidate = await editedCandidate(old, payload);
        const isOverlay = payload.kind === 'override';
        const validated = await validate(candidate, !isOverlay);
        const doc = {
          profileId: old.id, kind: isOverlay ? 'override' as const : 'final' as const, sourceRevision: candidate.revision,
          content: isOverlay ? candidate.customOverride || '' : typeof validated.config === 'string' ? validated.config : candidate.config
        };
        if (!state.profiles.some(profile => profile.id === old.id) || profileEpochs.get(old.id) !== epoch) throw new ClientError('订阅在校验期间发生变化，请重新查看后保存', 'PROFILE_CHANGED');
        const changed = candidate.config !== old.config || candidate.customOverride !== old.customOverride;
        if (changed && state.activeProfileId === old.id) await snapshot();
        const running = state.activeProfileId === old.id && ['running', 'starting'].includes(state.core.state);
        if (running && changed) {
          if (pendingStart || state.core.state !== 'running' || state.core.revision !== old.revision) throw new ClientError('当前连接正在变更，请稍后保存', 'CORE_BUSY');
          await applyRoutingConfiguration(old, candidate, validated, isOverlay ? '订阅覆写' : '最终订阅');
        } else if (!running || !pendingCandidates[old.id]) {
          const previous = pendingCandidates[old.id];
          const deferred = deferredChainProfile(old.id);
          const previousActivation = state.pendingActivation;
          clearPendingProfile(old.id);
          putProfile(candidate);
          if (previousActivation?.profileId === old.id) update({pendingActivation: undefined});
          try {await persist();}
          catch (error) {
            if (deferred) setDeferredChainProfile(deferred);
            else if (previous) pendingCandidates[old.id] = previous;
            putProfile(old);
            update({pendingActivation: previousActivation});
            throw error;
          }
        }
        update({notice: isOverlay ? '订阅覆写已保存' : '最终订阅已保存'});
        if (state.profileDocument?.profileId === old.id || !state.profileDocument) {
          documentChainDependencies = isOverlay ? undefined : profileLayerVersion(candidate);
          update({profileDocument: {...doc, pending: false}});
        }
        return;
      }
      case 'scanSubscription': {
        await importScannedSubscription(); return;
      }
      case 'importFile': {
        const name = payload.name === undefined ? undefined : requiredText(payload.name, '订阅名称');
        const file = await pickProfileFile();
        if (file) await execute('addProfile', {content: file.content, name: name || file.name});
        return;
      }
      case 'refreshProfile': {
        await refreshProfile(payload); return;
      }
      case 'refreshAllProfiles': await refreshAllProfiles(); return;
      case 'checkProfileUpdates': await checkProfileUpdates(); return;
      case 'removeProfile': {
        // 隧道可独立于界面运行。先确认真实来源，再决定是否需要切换或停核。
        if (!state.coreObserved || state.coreError || state.core.state !== 'stopped' || payload.id === state.activeProfileId) await snapshot();
        const profile = profileFor(payload.id);
        if (state.core.state !== 'stopped' && state.core.profileId && profile.id === state.core.profileId && profile.id !== state.activeProfileId) {
          throw new ClientError('此订阅仍在内核中使用，未删除', 'PROFILE_CHANGED');
        }
        if (profile.id === state.activeProfileId) {
          if (state.core.state !== 'stopped') {
            assertRuntimeOwner();
            if (payload.confirm !== true) throw new ClientError('当前订阅正在使用，删除前请先确认', 'CONFIRM_REQUIRED');
            const next = state.profiles.find(item => item.id !== profile.id);
            if (next && state.core.state !== 'error') {
              if (state.core.state !== 'running') throw new ClientError('内核状态正在变化，请稍后重试删除', 'CORE_BUSY');
              const replacingRevision = state.core.revision;
              if (replacingRevision !== profile.revision) throw new ClientError('实际运行的配置已经变化，未删除当前订阅', 'PROFILE_CHANGED');
              const candidate = compatibleProfile(deferredChainProfile(next.id) ?? next);
              const prepared = await validate(candidate);
              await launchCandidate(candidate, () => startPrepared(candidate, true, prepared, replacingRevision), {removeOnSuccess: profile.id});
              return;
            }
            pendingStart?.activation?.complete();
            pendingStart = undefined;
            await call('core.stop'); await snapshot();
            if ((state.core as CoreSnapshot).state !== 'stopped') throw new ClientError('原生尚未确认停止，未删除订阅', 'CORE_STOP_PENDING');
          }
        }
        assertProfileWritable(profile.id);
        await forgetProfile(profile.id); return;
      }
      case 'activateProfile': await activate(payload); return;
      case 'start': await activate({...payload, id: payload.id || state.activeProfileId, start: true}, {allowTunElevation: true}); return;
      case 'stop': {
        const previousStart = pendingStart;
        const routingStart = previousStart?.routingObservationFrom !== undefined ? previousStart : undefined;
        pendingStart = undefined;
        try {await call('core.stop', {controlTileId: payload.controlTileId});}
        catch (error) {pendingStart = previousStart; throw error;}
        // 系统快捷开关直接调用 execute，停止请求受理后立即撤销启动意图。
        // 早期快照仍为 starting 或读取失败时也不重新接管 VPN。
        previousStart?.activation?.complete();
        if (previousStart && profileSwitch?.launch === previousStart) {
          profileSwitch = undefined;
          update({requestedProfileId: undefined});
        }
        try {await snapshot();}
        catch (error) {pendingStart = routingStart; throw error;}
        const candidate = routingStart?.profile;
        if (candidate && state.core.state === 'stopped' && pendingCandidates[candidate.id] === candidate) {
          settleGlobalOverride(candidate.revision, false);
          if (!deferredChainProfile(candidate.id)) clearPendingProfile(candidate.id);
          await persist();
        } else if (routingStart) pendingStart = routingStart;
        return;
      }
      case 'refreshSnapshot': await snapshot(); return;
      case 'setMode':
        if (!ROUTE_MODES.some(mode => mode === String(payload.mode))) throw new ClientError('路由模式无效', 'INVALID_INPUT');
        if (payload.onlyWhileConnected === true) {
          // 快捷菜单只切换已连接的 VPN；在内核队列中重新核对，防止按下后磁贴先断开。
          await snapshot();
          if (state.core.state !== 'running' || !state.core.tun || state.coreError || state.core.mode === payload.mode) return;
        }
        await changeRouteMode(payload.mode as CoreSnapshot['mode'], payload.mode === 'global' && payload.group !== undefined
          ? requiredProxyName(payload.group, '全局出口分组') : undefined);
        return;
      case 'selectGlobalGroup':
        await selectGlobalGroup(requiredProxyName(payload.group, '全局出口分组')); return;
      case 'selectProxy': {
        assertRuntimeOwner();
        const groupName = requiredProxyName(payload.group, '策略组'), nodeName = requiredProxyName(payload.node, '组成员');
        if (payload.globalGroup !== undefined && typeof payload.globalGroup !== 'boolean') throw new ClientError('全局分组选择参数无效', 'INVALID_INPUT');
        if (payload.globalGroup === true && state.core.mode !== 'global') throw new ClientError('当前已不是全局模式，未修改节点或出口', 'GLOBAL_MODE_CHANGED');
        const profile = profileFor(state.activeProfileId);
        if (state.core.state !== 'running') {
          const group = state.profilePreview?.groups.find(item => item.name === groupName);
          if (!group || !canSelectProxyGroupMember(group) || !group.all.includes(nodeName)) throw new ClientError('当前分组无法预选该成员', 'INVALID_SELECTION');
          const previous = profileSelections;
          profileSelections = {...profileSelections, [profile.id]: {...profileSelections[profile.id], [groupName]: nodeName}};
          try {await persist(undefined, true);}
          catch (error) {
            profileSelections = previous;
            update({profilePreview: previewState()});
            void persist().catch(() => {});
            throw error;
          }
          update({profilePreview: previewState()});
          return;
        }
        if (payload.globalGroup === true) {
          const group = state.core.groups.find(item => item.name === groupName);
          if (!group || !canSelectProxyGroupMember(group) || !group.all.includes(nodeName)) throw new ClientError('当前分组无法手动选择该成员，未修改出口', 'INVALID_SELECTION');
        }
        const renames = await applyDeferredChainRoute([nodeName]);
        const selectedName = renames?.get(nodeName) ?? nodeName;
        await applyProxySelection(groupName, selectedName);
        const selectedGroup = state.core.groups.find(group => group.name === groupName);
        // 自动组的手动偏好与实际出口可以不同，优先核对内核保存的偏好。
        if (selectedGroup && canSelectProxyGroupMember(selectedGroup)
          && (selectedGroup.type === 'Selector' ? selectedGroup.now : selectedGroup.fixed ?? selectedGroup.now) !== selectedName) {
          throw new ClientError('内核尚未确认此出口选择，请刷新后重试', 'PROXY_SELECTION_PENDING');
        }
        // 选择父组的成员与顶部切换 GLOBAL 出口是两个操作。
        await rememberRuntimeSelections({[groupName]: selectedName});
        return;
      }
      case 'diagnoseNode': await diagnosis.run(payload); return;
      case 'loadEgress': await egress.run(payload); return;
      case 'setSystemProxy': await setDesktopSwitch('systemProxy', payload); return;
      case 'setTun': await setDesktopSwitch('tun', payload); return;
      case 'setLan': await toggle('core.lan', payload); return;
      case 'loadGuest': {
        authBase = normalizeBaseUrl(payload.baseUrl ?? state.session?.baseUrl);
        update({guestConfig: await api.publicRequest(authBase, '/api/guest/config'), captcha: undefined}); return;
      }
      case 'loadCaptcha': {
        const base = normalizeBaseUrl(payload.baseUrl ?? authBase ?? state.session?.baseUrl);
        update({captcha: await api.publicRequest(base, '/api/guest/captcha')}); return;
      }
      case 'login': {
        const attempt = ++authAttempt;
        const base = normalizeBaseUrl(payload.baseUrl);
        authBase = base;
        if (typeof payload.password !== 'string' || !payload.password.length) throw new ClientError('请填写密码', 'INVALID_INPUT');
        const result = await api.publicRequest(base, '/api/auth/login', {identifier: requiredText(payload.identifier, '用户名或邮箱'), password: payload.password, challenge_id: payload.challenge_id, captcha_token: payload.captcha_token});
        if (attempt !== authAttempt) throw new ClientError('登录请求已被新的操作替代', 'SESSION_CHANGED');
        if (result.requires_two_factor === true) {update({authChallenge: {token: requiredText(result.challenge_token, '两步验证挑战')}}); return;}
        await api.acceptLogin(base, result); update({authChallenge: undefined, notice: '登录成功'}); await account(); return;
      }
      case 'twoFactor': {
        if (!authBase || !state.authChallenge) throw new ClientError('请先提交账户登录信息', 'LOGIN_REQUIRED');
        const attempt = authAttempt;
        const result = await api.publicRequest(authBase, '/api/auth/2fa/login', {challenge_token: state.authChallenge.token, code: requiredText(payload.code, '六位验证码')});
        if (attempt !== authAttempt) throw new ClientError('两步验证请求已失效', 'SESSION_CHANGED');
        await api.acceptLogin(authBase, result); update({authChallenge: undefined}); await account(); return;
      }
      case 'logout': {
        const active = state.profiles.find(profile => profile.id === state.activeProfileId);
        if (active?.kind === 'fboard' && state.core.state !== 'stopped' && payload.disconnect !== true) throw new ClientError('当前正在使用账户订阅，请确认断开后退出', 'CONFIRM_REQUIRED');
        if (active?.kind === 'fboard' && state.core.state !== 'stopped') {
          await call('core.stop'); await snapshot();
          if ((state.core as CoreSnapshot).state !== 'stopped') throw new ClientError('原生尚未确认停止，暂未清除正在使用的账户订阅', 'CORE_STOP_PENDING');
        }
        let remoteLogoutFailed = false;
        if (state.session) {
          try {await api.request('/api/auth/logout', {});} catch {remoteLogoutFailed = true;}
        }
        authAttempt++;
        pendingCandidates = Object.fromEntries(Object.entries(pendingCandidates).filter(([, profile]) => profile.kind !== 'fboard'));
        deferredChainRevisions = Object.fromEntries(Object.entries(deferredChainRevisions).filter(([id, revision]) => pendingCandidates[id]?.revision === revision));
        const retained = new Set(state.profiles.filter(profile => profile.kind !== 'fboard').map(profile => profile.id));
        profileSelections = Object.fromEntries(Object.entries(profileSelections).filter(([id]) => retained.has(id)));
        if (pendingStart && !retained.has(pendingStart.profile.id)) {
          pendingStart.activation?.complete();
          pendingStart = undefined;
        }
        const profiles = state.profiles.filter(profile => retained.has(profile.id));
        update({session: undefined, authChallenge: undefined, account: undefined, quote: undefined, plans: [], orders: [], tickets: [], ticketDetail: undefined, announcements: [], tutorials: [], contentDetail: undefined, profiles, activeProfileId: profiles.find(item => item.id === state.activeProfileId)?.id ?? profiles[0]?.id, pendingActivation: undefined});
        await persist();
        if (remoteLogoutFailed) update({notice: '本机登录已清除，服务端退出结果暂未确认；其他通用订阅保持原状', noticeLevel: 'warning'});
        return;
      }
      case 'loadAccount': await account(); return;
      case 'addAccountProfile': {
        if (!state.account) await account();
        const raw = requiredText(state.account?.subscription_url, '账户订阅地址');
        const url = new URL(raw); url.searchParams.set('format', 'clash_meta');
        const previous = state.profiles.find(profile => profile.kind === 'fboard' && profile.url === url.href);
        if (previous) await execute('refreshProfile', {id: previous.id});
        else await execute('addProfile', {url: url.href, kind: 'fboard', name: String(state.account?.site_name || 'FBoard 订阅')});
        return;
      }
      case 'loadCatalog': update({plans: rows(await api.request('/api/user/plans'))}); return;
      case 'quoteOrder': update({quote: await api.request('/api/user/orders/quote', await orderInput(payload))}); return;
      case 'createOrder': {
        const result = await api.request('/api/user/orders', await orderInput(payload));
        update({orders: [result, ...state.orders.filter(order => order.id !== result.id)], notice: '订单已创建，请从订单列表继续付款'}); return;
      }
      case 'loadOrders': update({orders: rows(await api.request('/api/user/orders?page=1&page_size=100'))}); return;
      case 'payOrder': {
        if (!state.session) throw new ClientError('请先登录', 'LOGIN_REQUIRED');
        const id = numericId(payload.id);
        // 支付接口返回 POST 表单，客户端通过系统浏览器打开网站订单页。
        await call('platform.openUrl', {url: `${state.session.baseUrl}/my-orders/${id}`});
        update({notice: '已打开网站订单页。系统浏览器可能需要独立登录；支付后返回并刷新订单确认结果'}); return;
      }
      case 'loadContent': {
        const kind = payload.kind === 'tutorials' ? 'tutorials' : 'announcements';
        if (payload.id !== undefined) update({contentDetail: await api.request(`/api/user/${kind}/${numericId(payload.id)}`)});
        else update({[kind]: rows(await api.request(`/api/user/${kind}?page=1&page_size=100`))});
        return;
      }
      case 'loadTickets': update({tickets: rows(await api.request('/api/user/tickets?page=1&page_size=100'))}); return;
      case 'loadTicket': update({ticketDetail: await api.request(`/api/user/tickets/${numericId(payload.id)}`)}); return;
      case 'createTicket': {
        const result = await api.request('/api/user/tickets', {subject: requiredText(payload.subject, '工单主题'), message: requiredText(payload.message, '工单内容'), level: Number(payload.level || 0), ...(payload.order_id ? {order_id: Number(numericId(payload.order_id))} : {}), attachment_ids: payload.attachment_ids || []});
        update({tickets: [result, ...state.tickets.filter(ticket => ticket.id !== result.id)], notice: '工单已提交'}); return;
      }
      case 'sendTicket': {
        const id = numericId(payload.id);
        await api.request(`/api/user/tickets/${id}/messages`, {message: requiredText(payload.message, '回复内容'), attachment_ids: payload.attachment_ids || []});
        update({ticketDetail: await api.request(`/api/user/tickets/${id}`)}); return;
      }
      case 'loadDiagnostics': update({diagnostics: await call('diagnostics.get')}); return;
      case 'exportConfig': await exportConfig(); return;
      case 'importConfig': await importConfig(); return;
      case 'loadSettings': await loadSettings(); return;
      case 'saveSettings': await saveSettings(payload); return;
      case 'loadStartup': update({startup: startupSettings(await call('startup.get'))}); return;
      case 'setStartup': {
        if (typeof payload.enabled !== 'boolean') throw new ClientError('自启动开关值无效', 'INVALID_INPUT');
        const startup = startupSettings(await call('startup.set', {enabled: payload.enabled}));
        update({startup});
        if (startup.requiresApproval) update({notice: '请在系统设置中允许此应用自启动', noticeLevel: 'warning'});
        else if (!startup.supported || startup.enabled !== payload.enabled) throw new ClientError('系统未确认自启动设置已生效', 'STARTUP_NOT_APPLIED');
        return;
      }
      case 'applySettings': {
        await syncSettings();
        if (state.settingsRequiresReconnect) await applyRunningSettings();
        return;
      }
      case 'loadResources': {
        const generation = state.core.generation, mutation = resourceMutation, instance = state.core.instanceId;
        const resources = resourceList(await call('resources.list'));
        if (generation !== state.core.generation || instance !== state.core.instanceId) throw new ClientError('配置已变化，请重新加载资源', 'STALE_OPERATION');
        if (mutation !== resourceMutation) return;
        update({resources}); return;
      }
      case 'updateResource': {
        const id = requiredText(payload.id, '资源');
        update({resourceUpdateFailure: undefined});
        const known = state.resources.find(item => item.id === id);
        if (!known || !known.canUpdate) throw new ClientError('此资源不支持在线更新', 'RESOURCE_NOT_UPDATABLE');
        const generation = state.core.generation, instance = state.core.instanceId;
        const updated = resource(await call('resources.update', {id}));
        if (updated.id !== id) throw new ClientError('资源更新响应身份不匹配，保留已有记录', 'RESOURCE_RESPONSE');
        if (updated.reloadedGeneration !== undefined && instance === state.core.instanceId) {
          // 移动端重载当前数据库时更新内核代次，资源列表须与新快照匹配。
          ++resourceMutation;
          await snapshot();
          if (instance === state.core.instanceId && state.core.generation === updated.reloadedGeneration) {
            await execute('loadResources', {});
          }
          return;
        }
        if (generation !== state.core.generation || instance !== state.core.instanceId) throw new ClientError('配置已变化，未将旧资源更新结果写入新配置', 'STALE_OPERATION');
        resourceMutation++;
        update({resources: state.resources.map(item => item.id === id ? updated : item)});
        return;
      }
      case 'queryDns': {
        const sequence = ++dnsResultSequence, runtime = state.core;
        update({dnsResult: undefined});
        const result = dnsRecord(await call('dns.query', dnsQuestion(payload)));
        if (sequence !== dnsResultSequence || !sameRuntimeScope(runtime, state.core)) return;
        update({dnsResult: result});
        return;
      }
      case 'loadHomeDnsRecords': return loadHomeHistory('dns');
      case 'loadDnsRecords': {
        const sequence = ++dnsRecordsSequence, instance = state.core.instanceId;
        const fromDnsPage = viewPage === 'dns';
        const category = dnsCategory(payload.category);
        const records = dnsRecordList(await call('dns.records', {category}));
        if (sequence === dnsRecordsSequence && instance === state.core.instanceId && (!fromDnsPage || viewPage === 'dns')) update({dnsRecords: records, dnsCategory: category});
        return;
      }
      case 'clearDnsRecords': {
        ++dnsRecordsSequence; ++homeDnsSequence; ++dnsResultSequence;
        homeRecordLoads.delete('dns');
        const instance = state.core.instanceId;
        const category = dnsCategory(payload.category);
        const result = await call('dns.clear', {category});
        if (result?.cleared !== true) throw new ClientError('原生未确认清空 DNS 记录', 'DNS_RESPONSE');
        if (instance !== state.core.instanceId) return;
        // 清空过程中也可能开始新一次读取，丢弃这些较早的结果，防止已删记录回到页面。
        ++dnsRecordsSequence; ++homeDnsSequence; ++dnsResultSequence;
        homeRecordLoads.delete('dns');
        const keep = (item: ClientState['dnsRecords'][number]) => category === 'cache' ? !item.cached : category !== 'all' && (item.category || 'other') !== category;
        update({dnsRecords: state.dnsRecords.filter(keep), homeDnsRecords: state.homeDnsRecords?.filter(keep), dnsResult: undefined}); return;
      }
      case 'window.minimize': case 'window.maximize': case 'window.close': case 'window.drag': case 'window.state': {
        const result = await call(name);
        if (typeof result?.maximized === 'boolean') update({windowMaximized: result.maximized});
        return;
      }
      case 'loadLogs': {
        const sequence = ++logsSequence;
        const fromLogsPage = viewPage === 'logs';
        const logs: ClientState['logs'] = [];
        let after = 0, through = 0;
        for (;;) {
          const result = await call<{rows: ClientState['logs']; next: number; through: number; more: boolean} | ClientState['logs']>('logs.get', {after, through, pageSize: 128});
          if (disposed || sequence !== logsSequence || (fromLogsPage && viewPage !== 'logs')) return;
          if (Array.isArray(result)) { // 数组响应包含全部日志。
            logs.push(...result);
            break;
          }
          if (!result || !Array.isArray(result.rows) || result.rows.length > 128 || logs.length + result.rows.length > 5200 || typeof result.more !== 'boolean'
            || !Number.isSafeInteger(result.through) || result.through < after || (after > 0 && through !== result.through)
            || !Number.isSafeInteger(result.next) || result.next < after || result.next > result.through
            || (result.more && (!result.rows.length || result.next <= after || result.next >= result.through))) {
            throw new ClientError('内核返回了无效的日志分页', 'LOGS_RESPONSE');
          }
          logs.push(...result.rows);
          if (!result.more) break;
          after = result.next;
          through = result.through;
        }
        if (sequence === logsSequence) update({logs}); return;
      }
      case 'openLogsFolder': {
        const result = await call('platform.openLogsFolder');
        if (result?.opened !== true) throw new ClientError('系统未确认打开日志文件夹', 'OPEN_LOGS_RESPONSE');
        return;
      }
      case 'clearLogs': {
        ++logsSequence;
        const result = await call('logs.clear');
        if (result?.cleared !== true) throw new ClientError('原生未确认清空日志', 'LOGS_RESPONSE');
        update({logs: []}); return;
      }
      case 'loadRecords': {
        const kind = payload.kind || 'connections';
        const instance = state.core.instanceId;
        if ((kind === 'dns' && state.core.capabilities.dnsHistory !== true && state.core.capabilities.dnsRecords !== true) || (kind !== 'dns' && kind !== 'connections' && state.core.capabilities.requestHistory !== true)) {
          update({records: [], notice: '当前宿主未采集此类历史记录；不会将活动连接伪装为请求或 DNS 历史'}); return;
        }
        if (kind === 'requests') return loadHomeHistory('requests');
        const records = rows(await call('records.get', {kind}));
        if (instance === state.core.instanceId) update({records});
        return;
      }
      case 'checkUpdate': case 'downloadUpdate': case 'installUpdate':
        await appUpdates.perform(name);
        return;
      case 'openExternal': await call('platform.openUrl', {url: safeWebUrl(payload.url)}); return;
      case 'openLinuxUpdate':
        // 安装包地址只由 Linux 宿主根据运行架构生成，界面不接收也不转发外部下载链接。
        if (options.platform !== 'linux') throw new ClientError('当前平台不支持此更新方式', 'UNSUPPORTED_CAPABILITY');
        await call('platform.openLinuxUpdate');
        return;
      case 'openProfileHomepage': {
        // 节点和订阅页的「订阅主页」始终打开响应头声明的网页；「我的」保留 FBoard 优先级。
        // 授权仅适用于执行时从订阅读取的 HTTP 地址。
        const profile = profileFor(payload.id);
        const destination = payload.source === 'subscription' && profile.homepage
          ? {kind: 'homepage' as const, url: safeWebUrl(profile.homepage, true)} : profileAccountDestination(profile);
        if (destination?.kind !== 'homepage') throw new ClientError('该订阅没有可打开的网页', 'PROFILE_CHANGED');
        const {url} = destination;
        await call('platform.openUrl', {url, ...(url.startsWith('http:') ? {allowHttp: true} : {})});
        return;
      }
      case 'register': case 'forgotPassword': case 'resetPassword': case 'registrationEmailCode': {
        const base = normalizeBaseUrl(payload.baseUrl ?? authBase);
        const path = {register: 'register', forgotPassword: 'forgot-password', resetPassword: 'reset-password', registrationEmailCode: 'registration-email-code'}[name];
        const body = {...payload}; delete body.baseUrl;
        await api.publicRequest(base, `/api/auth/${path}`, body);
        update({notice: '请求已提交，请按站点提示继续'}); return;
      }
      default: throw new ClientError(`不支持的操作：${name}`, 'UNKNOWN_COMMAND');
    }
  }

  async function restoreDesktopNetwork() {
    if (disposed) return;
    const mac = options.platform === 'macos';
    if (mac) {
      // 使用系统 VPN 且不提供独立开关的宿主不支持预选或修改系统代理。
      await snapshot();
      if (disposed || state.core.capabilities.systemProxy !== true) return;
    }
    const raw = unwrapPreferenceStorage(await call<unknown>('storage.get', {key: DESKTOP_NETWORK_KEY}));
    let saved: DesktopNetworkPreferences | undefined;
    if (raw != null) {
      const local = record(raw);
      if (local.version !== 1 || typeof local.systemProxy !== 'boolean' || typeof local.tun !== 'boolean') {
        throw new ClientError('本地网络开关设置格式无效，已保留原记录', 'DESKTOP_PREFERENCES_INVALID');
      }
      saved = {systemProxy: local.systemProxy, tun: local.tun};
      update({desktopNetworkPreferences: saved});
    }

    let lastExit: DesktopNetworkPreferences | undefined;
    try {
      const result = record(await call<unknown>('core.desktopResume'));
      if (typeof result.tun !== 'boolean' || typeof result.systemProxy !== 'boolean') {
        throw new ClientError('上次退出的网络状态格式无效', 'DESKTOP_RESUME_RESPONSE');
      }
      lastExit = {tun: result.tun, systemProxy: result.systemProxy};
    }
    catch (error) {
      // 宿主未提供退出状态接口时忽略能力错误，其他错误仍向上抛出。
      if (!(error instanceof ClientError && ['UNKNOWN_METHOD', 'UNKNOWN_OPERATION', 'UNSUPPORTED_METHOD', 'UNSUPPORTED_CAPABILITY', 'NOT_IMPLEMENTED'].includes(error.code))) throw error;
    }
    const profileId = state.activeProfileId;
    // 仍以退出时的实际开关判断是否自动连接。手动停核后即使保留了预选，也应等待手动启动。
    const reconnect = !!profileId && preferencesLoaded && !!(lastExit?.tun || lastExit?.systemProxy);
    if ((!saved && !mac) || reconnect) await snapshot();
    if (disposed) return;
    if (!saved) {
      // Mac 缺少独立开关记录时仅预选系统代理，预选不触发自动连接。
      // 宿主已运行时使用实时状态，后续启动按已保存的开关恢复。
      const defaults = mac ? DEFAULT_MAC_NETWORK : lastExit ?? INITIAL_CORE;
      const {systemProxy, tun} = state.core.state === 'running' ? state.core : defaults;
      saved = {systemProxy, tun};
      update({desktopNetworkPreferences: saved});
      if (systemProxy || tun) await saveDesktopNetwork(saved);
    }
    // 若窗口重新附着到仍在工作的宿主，继续使用该宿主的实际状态。
    if (!disposed && reconnect && (saved.tun || saved.systemProxy) && state.activeProfileId === profileId && state.core.state === 'stopped') {
      await activate({id: profileId, start: true}, {preservePendingActivation: true});
    }
  }

  async function applyDesktopNetwork(revision: string, interactive: boolean) {
    const saved = state.desktopNetworkPreferences;
    if (!saved) return;
    const running = () => state.core.state === 'running' && state.core.revision === revision;
    const failures: string[] = [];
    // 先恢复系统代理。Windows 开启虚拟网卡如需权限交接，会接续已配置的系统代理。
    for (const [key, title] of DESKTOP_SWITCHES) {
      if (disposed) return;
      const enabled = saved[key];
      const windowsTun = options.platform === 'windows' && key === 'tun';
      const allowElevation = windowsTun ? enabled && interactive && !windowsTunDeclined : undefined;
      try {
        if (!running()) throw new ClientError('内核尚未恢复连接', 'NOT_RUNNING');
        if (state.core[key] === enabled) continue;
        // 窗口启动、更新后重开等后台恢复只复用当前有权限的宿主，不能触发系统授权。
        if (windowsTun && enabled && !allowElevation && state.core.capabilities.tunRequiresAuthorization !== false) continue;
        await toggle(`core.${key}`, {enabled}, allowElevation);
        if (!running() || state.core[key] !== enabled) throw new ClientError('系统尚未确认恢复', 'DESKTOP_RESUME_PENDING');
      } catch (error) {
        if (windowsTun && error instanceof ClientError) {
          if (error.code === 'TUN_AUTHORIZATION_REQUIRED') continue;
          if (error.code === 'ELEVATION_CANCELLED') {windowsTunDeclined = true; continue;}
        }
        failures.push(`${title}：${errorText(error)}`);
        // 核实可能已变化的运行状态，仍尝试其余开关。
        if (!disposed) await snapshot().catch(() => {});
      }
    }
    if (failures.length) throw new ClientError(failures.join('；'), 'DESKTOP_RESUME_FAILED');
  }

  async function loadClientConfiguration() {
    if (initialization) return initialization;
    initialization = (async () => {
      const failures: string[] = [];
      let legacyRefresh: SubscriptionProfile | undefined, legacyEdit: SubscriptionProfile | undefined;
      let migrated = false;
      const formerRevisions = new Map<string, string>();
      try {
        const stored = await readConfiguration(call, configStorageKey(), clientStateRecord, canRecoverConfiguration ? {
          restoreAppleBackup: options.platform === 'ios' || options.platform === 'macos',
          replacement: recoverClientState, incompatibleCodes: ['CLIENT_CONFIG_INCOMPATIBLE', 'CLIENT_CONFIG_PARTIAL', 'INVALID_APPEARANCE'],
          recovered: (path, error) => {
            const partial = error.code === 'CLIENT_CONFIG_PARTIAL' || error.code === 'INVALID_APPEARANCE';
            const detail = partial ? '已保留可用的配置并修复无法读取的项目。' : '现在启用默认配置。';
            update({noticeLevel: 'warning', notice: `旧版客户端配置无法完全兼容，原配置已备份到 ${path}。${detail}点击「确定」继续使用。你可以重新添加订阅，或在设置中导入此前导出的 config.nodex 文件。`});
          },
        } : undefined);
        if (stored) {
          const {value, appearance} = stored;
          if (typeof value.globalOverride === 'string') {
            try {globalOverride = overlayContent(value.globalOverride);}
            catch (error) {failures.push(`全局覆写读取失败：${errorText(error)}`);}
          }
          try {globalRoutingRules = readStoredRoutingRules(value.globalRoutingRules);}
          catch (error) {failures.push(`全局规则读取失败：${errorText(error)}`);}
          let sharedRoutingRules: RoutingRule[] = [];
          try {sharedRoutingRules = readStoredRoutingRules(value.sharedRoutingRules);}
          catch (error) {failures.push(`共享规则读取失败：${errorText(error)}`);}
          const convertRouting = (profile: SubscriptionProfile, updateRevision: boolean) => {
            try {
              const next = migrateRoutingPlan(profile, sharedRoutingRules, globalOverride);
              if (next === profile) return profile;
              migrated = true;
              if (updateRevision && profile.routingPlan?.mode === 'managed') {
                formerRevisions.set(profile.id, profile.revision);
                return {...next, revision: uniqueId('revision')};
              }
              return next;
            } catch (error) {
              failures.push(`订阅「${profile.name}」的旧分流设置迁移失败：${errorText(error)}`);
              return profile;
            }
          };
          const converted = stored.profiles.map<SubscriptionProfile>(profile => {
            let apiUrl: string | undefined;
            if (profile.apiType === 'fboard') {try {apiUrl = normalizeClientApiUrl(profile.apiUrl);} catch {/* 有声明但缺合法地址时，界面明确提示重新拉取。 */}}
            return convertRouting({...profile, apiType: profile.apiType === 'fboard' ? 'fboard' : undefined, apiUrl,
              rawContent: typeof profile.rawContent === 'string' ? profile.rawContent : undefined, ...profileUpdateSettings(profile)}, true);
          });
          const routingScripts = value.routingScripts === undefined ? migrateGlobalScripts(converted) : checkedGlobalRoutingScripts(value.routingScripts);
          const dropLegacyScript = (profile: SubscriptionProfile, changeRevision: boolean) => {
            if (!profile.routingScriptOverride) return profile;
            migrated = true;
            const {routingScriptOverride: older, ...next} = profile;
            if (older.enabled && routingScripts.some(script => script.enabled)) return next;
            if (next.routingScriptOutput) {
              delete next.routingScriptOutput;
              if (changeRevision) {
                formerRevisions.set(profile.id, formerRevisions.get(profile.id) ?? profile.revision);
                next.revision = uniqueId('revision');
              }
            }
            return next;
          };
          const choices = await restoreSelections(value);
          const profiles = applyRefreshSummaries(converted.map(profile => dropLegacyScript(profile, true)),
            choices !== value ? choices.summaries : undefined);
          profileSelections = storedSelections(choices.profileSelections);
          update({
            theme: THEME_OPTIONS.some(theme => theme === String(value.theme)) ? value.theme as ThemePreference : DEFAULT_THEME, appearance, profiles, routingScripts,
            nodeDisplayMode: choices.nodeDisplayMode === 'compact' || choices.nodeDisplayMode === 'default' ? choices.nodeDisplayMode : DEFAULT_NODE_DISPLAY_MODE,
            nodeSortMode: isNodeSortMode(choices.nodeSortMode) ? choices.nodeSortMode : DEFAULT_NODE_SORT_MODE,
            activeProfileId: profiles.find(item => item.id === choices.activeProfileId)?.id ??
              profiles.find(item => item.id === value.activeProfileId)?.id ?? profiles[0]?.id,
            session: storedSession(value.session),
          });
          orderRequests = storedStringMap(value.orderRequests);
          pendingCandidates = Object.fromEntries(Object.entries(record(value.pendingCandidates)).flatMap(([id, profile]) =>
            isCompatibleStoredProfile(profile) ? [[id, dropLegacyScript(convertRouting({...profile, ...profileUpdateSettings(profile)}, false), false)]] : []));
          deferredChainRevisions = Object.fromEntries(Object.entries(record(value.deferredChainRevisions)).filter(([id, revision]) =>
            typeof revision === 'string' && revision === pendingCandidates[id]?.revision)) as Record<string, string>;
          const pending = record(value.pendingGlobalOverride);
          if (typeof pending.profileId === 'string' && pending.profileId === state.activeProfileId &&
            typeof pending.revision === 'string' && pendingCandidates[pending.profileId]?.revision === pending.revision) {
            try {
              pendingGlobalOverride = {
                profileId: pending.profileId, revision: pending.revision, ...pendingOverrideContent(pending),
              };
            } catch (error) {
              delete pendingCandidates[pending.profileId];
              failures.push(`待应用的全局覆写读取失败：${errorText(error)}`);
            }
          }
          if (state.activeProfileId && pendingCandidates[state.activeProfileId] && !deferredChainProfile(state.activeProfileId)) {
            const storedPending = record(value.pendingActivation);
            // 按自动应用标记或待确认原因识别已保存的刷新候选，重新校验后应用。
            const downloadedCandidate = storedPending.profileId === state.activeProfileId &&
              (storedPending.automatic === true || typeof storedPending.reason === 'string' && storedPending.reason.startsWith('新配置已校验，应用需要确认重连'));
            if (downloadedCandidate) legacyRefresh = pendingCandidates[state.activeProfileId];
            else legacyEdit = pendingCandidates[state.activeProfileId];
          }
        }
      } catch (error) {
        // 没有成功读取或备份前，禁止启动可能写回订阅的后台任务。
        if (canRecoverConfiguration) {
          update({storageLoadError: errorText(error)});
          return;
        }
        failures.push(errorText(error));
      }
      // 订阅已校验，测速历史与偏好位于不同的存储项，可以并行读取。两者完成后再恢复网络，
      // 避免迟到的历史记录覆盖本次启动的测速，或配置读取失败后还有异步写入。
      const restoreDelays = async () => {
        if (!state.profiles.length) return;
        try {
          const saved = await call<unknown>('storage.get', {key: delayHistoryKey});
          if (!disposed) delayHistory.restore(unwrapPreferenceStorage(saved), new Set(state.profiles.map(profile => profile.id)));
        } catch { /* 下次测速成功后重建。 */ }
      };
      const delays = restoreDelays();
      try {await loadSettings();} catch (error) {
        if (canRecoverConfiguration) {
          update({storageLoadError: errorText(error)});
          return;
        }
        failures.push(errorText(error));
      } finally {await delays;}
      if (state.storageLoadError) update({storageLoadError: undefined});
      if (migrated && preferencesLoaded) {
        try {
          await enqueueCore(async () => {
            const active = state.profiles.find(profile => profile.id === state.activeProfileId);
            const former = active && formerRevisions.get(active.id);
            if (active && former && !pendingCandidates[active.id]) {
              await snapshot();
              if (state.core.state === 'running' && state.core.revision === former) {
                const prepared = await validate(active);
                await launchCandidate(active, () => startPrepared(active, true, prepared, former), {routing: true});
                await waitForRoutingApplication(active, '迁移后的规则');
              }
            }
            await persist();
          });
        } catch (error) {failures.push(`保存迁移后的规则失败：${errorText(error)}`);}
      }
      if (legacyRefresh && preferencesLoaded) {
        const candidate = legacyRefresh;
        try {
          const old = profileFor(candidate.id);
          await enqueueCore(() => commitProfileRefresh(old, candidate, () => !disposed && profileFor(candidate.id) === old));
        } catch (error) {failures.push(errorText(error));}
      }
      if (legacyEdit && preferencesLoaded) {
        const candidate = legacyEdit;
        try {
          await enqueueCore(async () => {
            await snapshot();
            // 只替换已运行的配置。离线候选留给下次启动，避免在启动客户端时自行接管网络。
            if (disposed || state.core.state !== 'running' || pendingCandidates[candidate.id] !== candidate || state.activeProfileId !== candidate.id) return;
            await activate({id: candidate.id});
          });
        } catch (error) {failures.push(`应用已保存的订阅失败：${errorText(error)}`);}
      }
      if (desktopNetworking) {
        try {await enqueueCore(restoreDesktopNetwork);}
        catch (error) {failures.push(`恢复退出前的网络设置失败：${errorText(error)}`);}
      }
      if (disposed) return;
      update({ready: true, ...(failures.length ? {error: failures.join('；')} : {})});
      if (appOpened) startAppServices();
    })().finally(() => {if (!state.ready) initialization = undefined;});
    return initialization;
  }

  function initialize() {
    appOpened = true;
    if (state.ready) startAppServices();
    return loadClientConfiguration();
  }

  function scheduleObservation() {
    if (polling) clearInterval(polling);
    if (linksTimer) clearInterval(linksTimer);
    const interval = options.pollIntervalMs ?? CLIENT_TIMING.snapshotPollMs;
    if (disposed || !appServicesStarted || interval <= 0) return;
    const period = viewVisible ? interval : Math.max(CLIENT_TIMING.backgroundPollMinMs, interval);
    polling = setInterval(() => {void observeSnapshot();}, period);
    // 链接通道独立于内核请求，窗口恢复时立即消费，不能因正在测速或读取快照而丢失唤醒。
    if (linksAvailable) {
      linksTimer = setInterval(() => {void pollLinks();}, period);
      (linksTimer as unknown as {unref?: () => void}).unref?.();
    }
    (polling as unknown as {unref?: () => void}).unref?.();
  }
  function setViewActivity(payload: Payload) {
    const wasVisible = viewVisible, needed = needsConnections();
    if (typeof payload.visible === 'boolean') viewVisible = payload.visible;
    if (typeof payload.page === 'string' && viewPage !== payload.page) {
      const leaving = viewPage;
      viewPage = payload.page;
      // 离开页面仅释放日志和 DNS 历史的显示副本，原始记录由内核管理。
      if (leaving === 'logs' && state.logs.length) update({logs: []});
      if (leaving === 'dns' && state.dnsRecords.length) update({dnsRecords: []});
      if (leaving === 'routing') ruleCatalogCache = undefined;
    }
    if (wasVisible !== viewVisible) scheduleObservation();
    if (!appServicesStarted || !viewVisible || disposed) return;
    if (!wasVisible || (!needed && needsConnections())) {
      if (pollInProgress || fullObservations) refreshOnReturn = true;
      else void observeSnapshot();
      if (!wasVisible) {
        void pollLinks();
        if (viewPage === 'nodes') requestAutomaticDelay();
      }
    }
  }

  function startAppServices() {
    if (disposed || appServicesStarted) return;
    // 系统面板可单独唤醒 JS。只有真正打开界面时，才启动自动更新、深链消费和轮询。
    appServicesStarted = true;
    void observeSnapshot();
    queueSettingsSync();
    void pollLinks();
    scheduleObservation();
    const profileUpdateInterval = options.autoUpdateIntervalMs ?? CLIENT_TIMING.profileUpdatePollMs;
    const startupRefresh = state.settings?.updateSubscriptionsOnStartup === true;
    if (profileUpdateInterval > 0) {
      autoUpdateTimer = setInterval(() => {void checkProfileUpdates();}, profileUpdateInterval);
      (autoUpdateTimer as unknown as {unref?: () => void}).unref?.();
    }
    if (startupRefresh || profileUpdateInterval > 0) void checkProfileUpdates(startupRefresh);
    appUpdates.start();
    if (mobileDelayTesting) requestAutomaticDelay();
  }

  async function setSystemVpnEnabled(enabled: boolean, controlTileId?: string) {
    if (!enabled) systemStops++;
    try {await applySystemVpnEnabled(enabled, controlTileId);}
    catch (error) {presentAppleVpnPermission(error); throw error;}
    finally {if (!enabled) systemStops--;}
  }

  /** 桌面小组件能单独唤醒宿主。复用应用的模式切换队列和链式路由，同时避免触发打开首页时的订阅更新。 */
  async function setWidgetMode(mode: 'rule' | 'global' | 'direct') {
    await loadClientConfiguration();
    if (!state.ready || disposed) throw new ClientError(state.storageLoadError || '无法读取 Nodex 配置');
    await enqueueCore(async () => {
      await snapshot();
      if (state.core.state !== 'running' || !state.core.tun || state.coreError) throw new ClientError('请先连接 VPN');
      if (state.core.mode !== mode) await execute('setMode', {mode});
    });
  }

  function presentAppleVpnPermission(error: unknown) {
    if (!(error instanceof ClientError)) return false;
    const mac = options.platform === 'macos';
    const action = mac && error.code === 'SYSTEM_EXTENSION_APPROVAL' ? 'openMacExtensionSettings'
      : error.code === 'VPN_PERMISSION_REQUIRED' ? (mac ? 'openMacVpnSettings' : options.platform === 'ios' ? 'retryIosVpnPermission' : undefined)
      : undefined;
    if (!action) return false;
    const message = errorText(error);
    update({error: message, alerts: appendAlert(state.alerts, {level: 'warning', message, action}, () => ++alertSequence)}, false);
    return true;
  }

  async function applySystemVpnEnabled(enabled: boolean, controlTileId?: string) {
    const iosControl = options.platform === 'ios' && !!controlTileId;
    async function handledBySystem() {
      // 断开操作无需等待配置加载或扩展 RPC，冷启动时扩展可能尚未就绪。
      if (!enabled) {await execute('stop', {controlTileId}); return true;}
      const status = await call<string>('vpnControl.state', {id: controlTileId, enabled});
      if (status === 'disconnecting') throw new ClientError('VPN 正在断开，请稍后重试');
      return status === 'connected' || status === 'connecting';
    }
    if (iosControl && await enqueueCore(handledBySystem)) return;
    await loadClientConfiguration();
    if (!state.ready || disposed) throw new ClientError(state.storageLoadError || '无法读取 Nodex 配置，请打开应用重试');
    // 首页和系统开关共享内核队列。以执行时的实际状态处理明确的开/关意图，重复投递不会反向操作。
    await enqueueCore(async () => {
      // 读取订阅期间按需 VPN 可能已自行连上，入队后再次核对，保持开关幂等。
      if (iosControl && await handledBySystem()) return;
      await snapshot();
      if (enabled) {
        if (state.core.state === 'running') {
          // 内核可独立于 Android VPN 接口运行。此时补接系统接口，保留已有连接。
          if (options.platform === 'android' && !state.core.tun) {
            await call('core.tun', {enabled: true, controlTileId});
            await snapshot();
            if (!state.core.tun) throw new ClientError('系统尚未确认 VPN 已连接，请重试');
          }
          return;
        }
        if (state.core.state === 'starting') return;
        if (state.core.state === 'stopping') throw new ClientError('VPN 正在断开，请稍后重试');
        if (!state.activeProfileId) throw new ClientError('请先在 Nodex 中导入并选择订阅');
        await activate({id: state.activeProfileId, start: true}, {controlTileId});
      } else if (pendingStart || state.core.state !== 'stopped' && state.core.state !== 'stopping') {
        await execute('stop', {controlTileId});
      }
    });
  }
  function saveDelayHistory() {
    // 串行落盘，防止较早完成的批次晚写回，覆盖刚刚点测的成绩。
    delayHistoryWrites = delayHistoryWrites.then(async () => {
      await call('storage.set', {key: delayHistoryKey, value: delayHistory.snapshot()});
    }).catch(() => { /* 历史记录写入失败不影响当前成绩和手动测速。 */ });
    return delayHistoryWrites;
  }

  function delaySource() {
    return state.core.state === 'stopped' ? state.profilePreview : state.core;
  }

  function automaticDelayProfile(): string | undefined {
    const id = state.activeProfileId;
    if (!id || !state.coreObserved || state.coreError || !preferencesLoaded || state.requestedProfileId || pendingStart ||
      state.busy[`refreshProfile:${id}`] || ['start', 'stop', 'activateProfile', 'applySettings', 'saveProfileConfig', 'removeProfile', 'logout', 'importConfig'].some(name => state.busy[name])) return;
    if (state.core.state === 'running' && state.core.nodes.length &&
      state.profiles.some(profile => profile.id === id && matchesProfile(state.core, profile))) return id;
    if (state.core.state === 'stopped' && state.profilePreview?.profileId === id && state.profilePreview.nodes.length) return id;
  }

  function automaticDelayPending() {
    return automaticDelayRequested || !!state.activeProfileId && refreshedForDelay.has(state.activeProfileId);
  }

  function queueAutomaticDelayCheck() {
    if (disposed || !appServicesStarted || !state.ready || !automaticDelayPending() || automaticDelayCheckQueued || bulkDelayAttempt) return;
    if (!state.activeProfileId) {automaticDelayRequested = false; return;}
    if (!automaticDelayProfile()) return;
    automaticDelayCheckQueued = true;
    void Promise.resolve().then(() => {
      automaticDelayCheckQueued = false;
      const id = automaticDelayProfile();
      if (disposed || !id || !automaticDelayPending() || bulkDelayAttempt) return;
      automaticDelayRequested = false;
      refreshedForDelay.delete(id);
      const source = delaySource();
      if (!source?.revision || delayHistory.fresh(id, source.revision, now(), delayTargetTag)) return;
      void testBulkDelay(true).catch(() => {});
    });
  }

  function requestAutomaticDelay() {
    if (disposed) return;
    automaticDelayRequested = true;
    queueAutomaticDelayCheck();
  }

  function bulkDelayScope() {
    const id = state.activeProfileId;
    const {state: coreState, instanceId, generation, revision} = state.core;
    return JSON.stringify([id, id && profileEpochs.get(id), previewSource()?.revision, previewDelayEpoch,
      coreState === 'stopped' ? previewBaseVersion : undefined, coreState, instanceId, generation, revision]);
  }

  async function testBulkDelay(automatic = false) {
    const id = state.activeProfileId;
    const scope = bulkDelayScope();
    if (bulkDelayAttempt?.scope === scope) return;
    const attempt = {scope};
    // 手动和自动共用订阅测速，独立测速同步设置期间也只允许一个批次。
    bulkDelayAttempt = attempt;
    let completed = false;
    try {
      completed = await testDelay(undefined, true);
    } finally {
      if (bulkDelayAttempt === attempt) {
        bulkDelayAttempt = undefined;
        // 启动测速与订阅刷新或内核启动冲突时，待当前配置稳定后重新检查。
        if (automatic && !completed && !disposed && scope !== bulkDelayScope()) automaticDelayRequested = true;
        queueAutomaticDelayCheck();
      }
    }
  }

  async function testDelay(node: unknown, all: boolean) {
    const name = all ? undefined : requiredProxyName(node, '节点');
    const id = state.activeProfileId;
    const scope = state.coreObserved ? bulkDelayScope() : undefined;
    if (!await runDelay(name) || disposed || !id || id !== state.activeProfileId) return false;
    if (delayFrame !== undefined || changedDelays.size || previewDirty) flushDelayFrame();
    // 最后一个请求回填与整批落盘之间也可能发生重启或换订阅，不能把旧批次记到新配置。
    const source = delaySource();
    if (!source?.revision || scope !== undefined && scope !== bulkDelayScope() ||
      state.core.state === 'running' && state.core.profileId && state.core.profileId !== id) return false;
    const preview = state.core.state === 'stopped';
    if (delayHistory.remember(id, source.revision, source.nodes, now(), name, preview, measurementScope(),
      preview ? previewDelay.attempts : delayResults)) await saveDelayHistory();
    return true;
  }

  async function runDelay(name: string | undefined) {
    const profileId = state.activeProfileId;
    if (!state.coreObserved) await snapshot();
    if (!preferencesLoaded) await loadSettings();
    if (disposed || state.activeProfileId !== profileId) return false;
    if (state.coreError || !['running', 'stopped'].includes(state.core.state)) throw new ClientError('当前连接状态尚未稳定，请确认已连接或已断开后再测速', 'DELAY_STATE_UNKNOWN');
    if (state.core.state === 'stopped') {
      const planned = previewDelayContext();
      if (!planned) throw new ClientError('请先选定订阅并等待连接操作完成，再进行独立测速', 'PREVIEW_NOT_STOPPED');
      // 内核已确认同一实例的偏好时直接排队；请求带实例标识，旧镜像不能跨进程使用。
      const reusable = state.core.capabilities.previewDelaySettingsReuse === true && state.settingsSyncState === 'synced' &&
        !pendingSettingsSaves && !state.settingsLoading && settingsMirror?.instanceId === planned.instanceId &&
        settingsMirror?.fingerprint === corePreferenceFingerprint();
      if (!reusable) {
        // 多次点击共用必要的同步，生命周期队列不持有网络探测的锁。
        if (previewPreparation?.identity !== planned.identity) {
          previewPreparation = {identity: planned.identity, promise: enqueueCore(() => syncSettings())};
        }
        const preparation = previewPreparation;
        let synchronized: string;
        try {synchronized = (await preparation.promise).fingerprint;}
        finally {if (previewPreparation === preparation) previewPreparation = undefined;}
        if (synchronized !== corePreferenceFingerprint()) throw new ClientError('本地设置在独立测速准备期间变化，请重新测速；未使用旧设置执行探测', 'SETTINGS_CHANGED');
      }
      if (planned.identity !== previewDelayContext()?.identity) throw new ClientError('订阅、设置或连接状态在独立测速准备期间变化，请重新测速；未执行旧配置探测', 'PREVIEW_CHANGED');
      return previewDelay.run(planned, name, delayQueue);
    }
    const preferences = currentPreferences();
    const names = name === undefined ? [...new Set(state.core.nodes.map(item => item.name))] : [name];
    const {generation, revision, instanceId} = state.core;
    const epoch = previewDelayEpoch;
    // 短暂快照读取失败不代表内核切换，已经发出的探测仍可以回填。
    const current = () => !disposed && state.activeProfileId === profileId && state.core.state === 'running' && generation === state.core.generation && revision === state.core.revision &&
      instanceId === state.core.instanceId && epoch === previewDelayEpoch && !['start', 'stop', 'activateProfile', 'applySettings', 'saveProfileConfig'].some(name => state.busy[name]);
    const scope = JSON.stringify(['running', profileId, instanceId, generation, revision, epoch]);
    return delayQueue.schedule(scope, current, names, name !== undefined, async name => {
      let result: DelayResult;
      try {
        const value = await call('core.delay', {name, expectedRevision: revision, expectedInstanceId: instanceId,
          url: preferences.testUrl || DEFAULT_TEST_URL, timeout: preferences.testTimeout});
        if (!Number.isFinite(value?.delay) || Number(value?.delay) < 0) throw new ClientError('内核未返回有效测速结果', 'DELAY_RESPONSE');
        result = {failed: false, delay: Number(value.delay), error: undefined, delayErrorCode: undefined, delayStatus: 'success'};
      } catch (error) {
        const failed = error instanceof ClientError && ['DELAY_FAILED', 'DELAY_TIMEOUT'].includes(error.code);
        result = {failed: failed ? true : undefined, delay: undefined, error: errorText(error), delayErrorCode: error instanceof ClientError ? error.code : undefined, delayStatus: failed ? 'failed' : 'not_executed'};
      }
      if (!current()) return;
      delayResults.set(name, result);
      changedDelays.add(name);
    });
  }
  async function runCommand<T = void>(name: string, payload: Payload, action?: () => Promise<T>): Promise<T | undefined> {
    if ((state.busy.importConfig && name !== 'importConfig') || (state.busy.exportConfig && name === 'importConfig')) return;
    const appUpdate = isAppUpdateCommand(name);
    if (appUpdate && appUpdates.isBusy()) return;
    const activating = name === 'activateProfile', selecting = name === 'selectProxy', selectingGlobal = name === 'selectGlobalGroup';
    if (state.busy[name] && !activating && !selecting && !selectingGlobal && name !== 'saveSettings') return;
    const targetProfile = payload.id ?? state.activeProfileId;
    const profileIntent: NonNullable<typeof profileSwitch> | undefined = activating && state.profiles.some(profile => profile.id === targetProfile)
      ? {id: String(targetProfile)} : undefined;
    if (profileIntent) profileSwitch = profileIntent;
    const group = selectingGlobal ? 'GLOBAL' : payload.group;
    const member = selectingGlobal ? payload.group : payload.node;
    const clickedProfile = state.activeProfileId;
    const proxyIntent = (selecting || selectingGlobal) && clickedProfile && typeof group === 'string' && typeof member === 'string'
      ? {profileId: clickedProfile, group, member} : undefined;
    const key = proxyIntent ? JSON.stringify([proxyIntent.profileId, proxyIntent.group]) : '';
    if (proxyIntent) proxySwitches.set(key, proxyIntent);
    const superseded = () => (profileIntent && profileSwitch !== profileIntent) || (proxyIntent && proxySwitches.get(key) !== proxyIntent);
    if (activating) pendingProfileSwitches++;
    if (selecting) pendingProxySelections++;
    if (name === 'selectGlobalGroup') pendingGlobalSelections++;
    if (name === 'saveSettings') pendingSettingsSaves++;
    // 单个订阅由实际请求按订阅 ID 标记且去重，同类型的另一个订阅仍可独立更新。
    const sharedBusy = name !== 'refreshProfile';
    // 界面可预先显示用户选择，路由、存储、测速和后台观测以已确认的配置为准。
    update({error: undefined, ...(sharedBusy && {busy: {...state.busy, [name]: true}}),
      ...(profileIntent && {requestedProfileId: profileIntent.id}),
      ...(proxyIntent && {requestedProxySelections: Array.from(proxySwitches.values())})});
    let switchFailure: {message: string; cause: string} | undefined;
    try {
      if (action) return await action();
      if (CORE_COMMANDS.has(name) || name === 'removeProfile' || name === 'logout') {
        let pendingLaunch: ActivationWaiter | undefined;
        do {
          pendingLaunch = await enqueueCore(async () => {
            // 同一订阅/策略组尚未开始执行的旧选择可以合并；各策略组互不影响。
            // 全局分组选择与模式变更按提交顺序串行执行。
            if (disposed || !selectingGlobal && superseded()) return;
            if (proxyIntent && state.activeProfileId !== proxyIntent.profileId) return;
            // 订阅已在排队期间切换，旧页面的模式意图和组名不能作用于新配置。
            if (name === 'setMode' && (state.activeProfileId !== clickedProfile || pendingStart?.activation)) {
              throw new ClientError('订阅已变化，请在当前订阅中重新选择出站模式', 'PROFILE_CHANGED');
            }
            // 系统先受理订阅后再建立隧道。释放生命周期队列再等确认，停止仍可立即执行。
            if (profileIntent && pendingStart?.activation) return pendingStart.activation;
            await execute(name, payload);
            if (profileIntent && profileSwitch === profileIntent && state.activeProfileId !== profileIntent.id && pendingStart?.profile.id === profileIntent.id && pendingStart.activation) {
              profileIntent.launch = pendingStart;
            }
          });
          if (pendingLaunch) await pendingLaunch.done;
        } while (pendingLaunch && !disposed && !superseded());
      } else await execute(name, payload);
    } catch (error) {
      if (superseded()) return;
      const message = errorText(error);
      if (presentAppleVpnPermission(error)) return;
      const unconfirmed = error instanceof ClientError && ['RESTORE_FAILED', 'SWITCH_UNCONFIRMED', 'PROFILE_CHANGED', 'SELECTION_SAVE_FAILED'].includes(error.code);
      if (!unconfirmed && (profileIntent && state.activeProfileId !== profileIntent.id || proxyIntent)) {
        switchFailure = {message: profileIntent ? PROFILE_SWITCH_ROLLBACK : NODE_SWITCH_ROLLBACK, cause: message};
        return;
      }
      const resourceFailure = name === 'updateResource' && typeof payload.id === 'string'
        ? {id: payload.id, message: message.includes('更新失败') ? message : `资源 ${state.resources.find(r => r.id === payload.id)?.name ?? payload.id} 更新失败：${message}`}
        : undefined;
      const importing = ['addProfile', 'importUrlScheme', 'scanSubscription', 'importFile', 'addAccountProfile'].includes(name)
        || (name === 'saveProfileConfig' || name === 'validateProfileConfig') && payload.kind === 'create';
      const failedSubscriptionFetch = error instanceof ClientError && error.code === 'SUBSCRIPTION_FETCH_FAILED';
      update({error: resourceFailure?.message ?? message, ...(resourceFailure && {resourceUpdateFailure: resourceFailure}),
        ...(appUpdate ? {update: appUpdates.failure(error)} : {})}, !importing || failedSubscriptionFetch || name === 'scanSubscription' && action !== undefined);
    } finally {
      const pending = activating ? --pendingProfileSwitches : selecting ? --pendingProxySelections : selectingGlobal ? --pendingGlobalSelections : name === 'saveSettings' ? --pendingSettingsSaves : 0;
      const clearProfile = !!(profileIntent && profileSwitch === profileIntent && (switchFailure || !profileIntent.launch) ||
        (name === 'stop' || name === 'logout' || name === 'importConfig') && profileSwitch?.launch && !pendingStart);
      if (clearProfile) profileSwitch = undefined;
      const clearProxy = !!proxyIntent && proxySwitches.get(key) === proxyIntent;
      if (clearProxy) proxySwitches.delete(key);
      // 失败反馈与取消临时回显一起发布，迟到的旧请求只能清理自己的意图。
      if (sharedBusy) update({busy: {...state.busy, [name]: pending > 0},
        ...(switchFailure && switchRollback(switchFailure.message, switchFailure.cause)),
        ...(clearProfile && {requestedProfileId: undefined}),
        ...(clearProxy && {requestedProxySelections: proxySwitches.size ? Array.from(proxySwitches.values()) : undefined})}, !switchFailure);
    }
  }
  function runAppAccess(name: 'loadAppAccess' | 'saveAppAccess', payload: Payload): Promise<void> {
    if (options.platform !== 'android' || disposed || state.busy[name]) return Promise.resolve();
    busy(name, true);
    // 列表重新读取与保存共用顺序，避免页面重开后旧策略覆盖刚应用的策略。
    const operation = appAccessQueue.then(async () => {
      if (disposed) return;
      update({appAccessError: undefined});
      try {
        if (name === 'loadAppAccess') {
          const [policy, apps] = await Promise.all([call('appAccess.load'), call('appAccess.list')]);
          if (!disposed) update({appAccessPolicy: appAccessPolicy(policy), appAccessApps: appAccessApps(apps)});
          return;
        }
        const requested = appAccessPolicy(payload, true);
        const saved = await enqueueCore(async () => {
          try {
            return appAccessPolicy(await call('appAccess.save', requested));
          } finally {
            // 应用范围变化只重建系统隧道。成功或回退后同步实际 TUN 状态。
            await snapshot().catch(() => {});
          }
        });
        if (!disposed) update({appAccessPolicy: saved});
      } catch (error) {
        if (!disposed) update({appAccessError: errorText(error)});
      }
    });
    appAccessQueue = operation.catch(() => {});
    return operation.finally(() => {if (!disposed) busy(name, false);});
  }
  function command(name: string, payload: Payload = {}): Promise<void> {
    if (name === 'setViewActivity') {setViewActivity(payload); return Promise.resolve();}
    if ((name === 'openMacExtensionSettings' || name === 'openMacVpnSettings') && options.platform === 'macos') {
      return runCommand(name, {}, async () => {
        await call(name === 'openMacExtensionSettings' ? 'platform.openNetworkExtensionSettings' : 'platform.openVpnSettings', {});
      });
    }
    if (name === 'checkAppUpdateOnResume') return appUpdates.checkAutomatically(true);
    if (name === 'checkAutomaticDelay') {requestAutomaticDelay(); return Promise.resolve();}
    if (state.storageLoadError && name !== 'reportAlert' && name !== 'dismissAlert') {
      return Promise.reject(new ClientError(state.storageLoadError, 'STORAGE_READ_REQUIRED'));
    }
    if (state.busy.importConfig && !['importConfig', 'dismissAlert'].includes(name)) return Promise.resolve();
    if (payload.background === true && name === 'loadResources') {
      if (disposed || state.core.state !== 'running') return Promise.resolve();
      return execute(name, payload).catch(() => {});
    }
    if (payload.background === true && (name === 'loadHomeDnsRecords' || name === 'loadRecords' && payload.kind === 'requests')) {
      if (disposed || !state.coreObserved) return Promise.resolve();
      const kind = name === 'loadHomeDnsRecords' ? 'dns' : 'requests';
      if (!(kind === 'dns' ? state.core.capabilities.dnsRecords || state.core.capabilities.dnsHistory : state.core.capabilities.requestHistory)) return Promise.resolve();
      // 下一轮轮询可以重试；短暂失败保留最后一次成功的列表与用户当前操作的错误信息。
      return loadHomeHistory(kind).catch(() => {});
    }
    if (PORTAL_COMMANDS.has(name)) return accountPortal.run(name, payload);
    if (name === 'reportAlert') {
      try {const alert = alertInput(payload); update({alerts: appendAlert(state.alerts, alert, () => ++alertSequence)}); return Promise.resolve();}
      catch (error) {return Promise.reject(error);}
    }
    if (name === 'dismissAlert') {
      if (!Number.isSafeInteger(payload.id) || Number(payload.id) < 1) return Promise.reject(new ClientError('提示标识无效', 'INVALID_INPUT'));
      update({alerts: (state.alerts || []).filter(alert => alert.id !== payload.id)}); return Promise.resolve();
    }
    if (name === 'setAppearance' || name === 'setTheme' || name === 'pickBackground') {
      // 选择图片对话框仅打开一次；连续提交的颜色和透明度是不同的修改，都要按顺序写入。
      const pending = appearanceOperations.get(name); if (name === 'pickBackground' && pending) return pending;
      const operation = appearanceQueue.catch(() => {}).then(() => runCommand(name, payload));
      appearanceQueue = operation; appearanceOperations.set(name, operation);
      void operation.finally(() => {if (appearanceOperations.get(name) === operation) appearanceOperations.delete(name);});
      return operation;
    }
    // 诊断独立管理 target/error/loading，允许新目标替代旧请求，不依赖全局 toast/busy 去重。
    if (name === 'testDelay') {
      // 批量/点测通过同一个优先队列合并；独立于普通操作的全局 busy 防重入。
      if (state.error) update({error: undefined});
      const all = payload.all === true || (payload.all === undefined && payload.node === 'all');
      return (all ? testBulkDelay() : testDelay(payload.node, false)).then(() => {}).catch(error => {if (!disposed) update({error: errorText(error)});});
    }
    if (name === 'diagnoseNode' || name === 'openNodeDiagnosis') return diagnosis.run(payload);
    if (name === 'restoreNodeDiagnosis') return diagnosis.restore(payload);
    if (name === 'loadEgress') return egress.run(payload);
    if (name === 'loadServiceSettings') return services.load();
    if (name === 'saveServiceSettings') return services.save(payload);
    if (name === 'checkServices') return services.run(payload);
    if (name === 'loadAppAccess' || name === 'saveAppAccess') return runAppAccess(name, payload);
    if (!state.busy[name] && ['start', 'stop', 'activateProfile', 'applySettings', 'saveProfileConfig', 'removeProfile', 'logout'].includes(name)) {
      // 显式变更请求会作废此前的探测，切回相同配置也不接受失效结果。
      ++previewDelayEpoch;
      update({profilePreview: previewState()});
    }
    if (['openEditor', 'readEditor', 'layoutEditor', 'closeEditor', 'findEditor', 'replaceEditor'].includes(name)) {
      const session = typeof payload.session === 'string' && payload.session.trim() && payload.session.length <= 128 ? payload.session.trim() : undefined;
      if (name === 'openEditor' && session) {requestedEditorSession = session; update({editor: undefined});}
      if (name === 'closeEditor' && session === requestedEditorSession) {requestedEditorSession = undefined; update({editor: undefined});}
      // 离开窗口时可单次核对原生草稿版本，避免干扰离页确认及其他操作反馈。
      const backgroundRead = name === 'readEditor' && payload.background === true && payload.version !== undefined;
      const operation = editorQueue.catch(() => {}).then(() => backgroundRead ? execute(name, payload) : runCommand(name, payload));
      editorQueue = operation;
      return operation;
    }
    if (name !== 'importUrlScheme') return runCommand(name, payload);
    // 启动链接逐条处理，独立于按钮去重和内核生命周期队列。
    const operation = linkImportQueue.catch(() => {}).then(() => runCommand(name, payload));
    linkImportQueue = operation;
    return operation;
  }
  const readStoredConfig = async (key: string) => unwrapPreferenceStorage(await call<unknown>('storage.get', {key})) ?? null;
  const writeStoredConfig = (key: string, value: unknown) => call('storage.set', {key, value});
  const unsupportedBackupOperation = (error: unknown) => error instanceof ClientError &&
    ['UNKNOWN_METHOD', 'UNKNOWN_OPERATION', 'UNSUPPORTED_METHOD', 'UNSUPPORTED_CAPABILITY', 'NOT_IMPLEMENTED'].includes(error.code);

  async function backupStartup() {
    try {return startupSettings(await call('startup.get'));}
    catch (error) {if (!unsupportedBackupOperation(error)) throw error;}
  }

  async function backupRetention() {
    try {return (await networkRecords.readTrafficStatistics([])).retentionDays;}
    catch (error) {if (!unsupportedBackupOperation(error)) throw error;}
  }

  async function backupMitm() {
    try {return await mitm.readMitm();}
    catch (error) {if (!unsupportedBackupOperation(error)) throw error;}
  }

  async function exportConfig() {
    if (state.busy.importConfig || !state.ready) return;
    if (!preferencesLoaded) await loadSettings();
    await Promise.allSettled([appearanceQueue, preferencesQueue, saveQueue, services.settleSettings()]);
    const [storedServices, startup, trafficRetentionDays, httpsDebug] = await Promise.all([
      readStoredConfig(SERVICE_SETTINGS_KEY), backupStartup(), backupRetention(), backupMitm(),
    ]);
    const {background: image, ...appearance} = state.appearance ?? DEFAULT_APPEARANCE;
    const background = image ? backupImage({
      ...record(await call('configBackup.readBackground', {uri: image.uri})), ...(image.name && {name: image.name}),
    }) : undefined;
    const content = encodeBackup({
      client: {theme: state.theme, nodeDisplayMode: state.nodeDisplayMode ?? DEFAULT_NODE_DISPLAY_MODE, appearance,
        profiles: state.profiles.map(item => {
          const {error: _lastError, routingScriptOutput: _derived, ...profile} = deferredChainProfile(item.id) ?? item;
          return profile;
        }), activeProfileId: state.activeProfileId, globalOverride, globalRoutingRules, routingScripts: state.routingScripts, profileSelections},
      preferences: currentPreferences(),
      services: storedServices === null ? defaultServiceSettings() : serviceSettings(record(storedServices).settings),
      startup: startup?.supported ? startup.enabled : undefined, trafficRetentionDays,
      mitmHosts: httpsDebug?.supported ? httpsDebug.hosts : undefined, background,
    });
    const answer = record(await call('configBackup.exportFile', {content}));
    if (answer.cancelled === true) return;
    if (answer.saved !== true) throw new ClientError('系统未确认保存 config.nodex', 'BACKUP_FILE');
    update({notice: '配置已导出'});
  }

  async function importConfig() {
    if (!state.ready) return;
    if (appUpdates.blocksImport()) {
      throw new ClientError('客户端正在更新，请在更新完成后导入配置', 'BACKUP_BUSY');
    }
    if (['addProfile', 'importUrlScheme', 'importFile', 'scanSubscription', 'addAccountProfile'].some(key => state.busy[key])) {
      throw new ClientError('订阅导入进行中，完成后可导入配置', 'BACKUP_BUSY');
    }
    const answer = record(await call('configBackup.importFile'));
    if (answer.cancelled === true) return;
    const incoming = decodeBackup(answer.content);
    await Promise.allSettled([appearanceQueue, preferencesQueue, services.settleSettings()]);
    let stagedBackground = false;
    const restore = enqueueCore(async () => {
      await saveQueue.catch(() => {});
      const {activeProfileId, globalOverride: overlay, globalRoutingRules: importedRules = [], sharedRoutingRules: importedSharedRules = [],
        profileSelections: choices, appearance, nodeDisplayMode, theme} = incoming.client;
      const converted = incoming.client.profiles.map(profile => migrateRoutingPlan(profile, importedSharedRules, overlay));
      const routingScripts = incoming.client.routingScripts ?? migrateGlobalScripts(converted);
      const profiles: SubscriptionProfile[] = [];
      try {
        // 不应用内容，不启动连接。原生仍负责逐份校验实际生效 YAML 及安全限制。
        const validationSettings = corePreferences(incoming.preferences, options.platform);
        for (const script of routingScripts) if (script.source.trim()) await validateScriptSyntax(script.source);
        for (const {routingScriptOverride: _legacyScript, ...profile} of converted) {
          // 备份中的派生脚本结果不可直接信任，恢复时用同一隔离运行时重新生成。
          profiles.push(await generateRoutingScripts(profile, routingScripts));
        }
        for (const profile of profiles.length ? profiles : [undefined]) {
          const customOverride = profile ? runtimeProfileOverride(profile, profiles, overlay, undefined, importedRules) : overlay;
          const result = await call('core.validate', {
            config: profile ? runtimeBaseConfig(profile) : 'rules: ["MATCH,DIRECT"]',
            revision: profile?.revision, profileId: profile?.id, validationSettings, ...(customOverride && {customOverride}),
          });
          if (result?.valid !== true || result.validationSettingsApplied !== true || customOverride && result.profileOverrideSupported !== true) throw new Error('invalid');
        }
      } catch {throw new ClientError('导入的设置或订阅未通过内核校验，本机配置未更改', 'INVALID_BACKUP');}
      let restoreAppearance = appearancePreferences(appearance);
      const [startup, retention, httpsDebug] = await Promise.all([
        incoming.startup === undefined ? undefined : backupStartup(),
        incoming.trafficRetentionDays === undefined ? undefined : backupRetention(),
        incoming.mitmHosts === undefined ? undefined : backupMitm(),
      ]);
      if (incoming.background) {
        // 只能使用宿主按受控路径新建的图片，禁止导入备份文件内的任意本地 URI。
        const image = await call('configBackup.writeBackground', incoming.background);
        stagedBackground = true;
        restoreAppearance = appearancePreferences({...appearance, background: image});
      }
      await snapshot();
      if (state.core.state !== 'stopped') {
        // 普通停止会放弃正在等待确认的候选。导入失败时仍须保留原本待确认的配置。
        const previousStart = pendingStart;
        pendingStart = undefined;
        try {
          await call('core.stop');
          await snapshot();
          if ((state.core as CoreSnapshot).state !== 'stopped') throw new ClientError('内核尚未停止，配置未覆盖，请稍后重试', 'CORE_STOP_PENDING');
        } finally {pendingStart = previousStart;}
      }

      await saveQueue.catch(() => {});
      let releaseFence!: () => void;
      configWriteFence = new Promise<void>(resolve => {releaseFence = resolve;});
      try {
        const nextClient: PersistedState = {version: 1, ...(options.separateSelections && {selectionGeneration: uniqueId('preferences')}), theme, appearance: restoreAppearance, profiles, activeProfileId,
          globalOverride: overlay, globalRoutingRules: importedRules, routingScripts, nodeSortMode: state.nodeSortMode,
          nodeDisplayMode, session: state.session, orderRequests, profileSelections: choices, pendingCandidates: {}};
        const destinations: [string, unknown][] = [
          [PREFERENCES_KEY, {version: 1, preferences: incoming.preferences}],
          [SERVICE_SETTINGS_KEY, {version: 1, settings: incoming.services}],
          [configStorageKey(), nextClient],
        ];
        const previousValues = await Promise.all(destinations.map(([key]) => readStoredConfig(key)));
        const steps: ImportStep[] = destinations.map(([key, value], index) => ({
          apply: () => writeStoredConfig(key, value), undo: () => writeStoredConfig(key, previousValues[index]),
        }));
        let restoredStartup = startup;
        const setStartup = async (enabled: boolean) => {
          const result = startupSettings(await call('startup.set', {enabled}));
          if (!result.supported || (result.enabled !== enabled && !(enabled && result.requiresApproval))) {
            throw new ClientError('系统未确认自启动设置已生效', 'STARTUP_NOT_APPLIED');
          }
          return result;
        };
        if (startup?.supported && incoming.startup !== undefined && incoming.startup !== startup.enabled) {
          const enabled = incoming.startup;
          steps.push({apply: async () => {restoredStartup = await setStartup(enabled);}, undo: () => setStartup(startup.enabled)});
        }
        if (httpsDebug?.supported && incoming.mitmHosts && JSON.stringify(httpsDebug.hosts) !== JSON.stringify(incoming.mitmHosts)) {
          const hosts = incoming.mitmHosts;
          steps.push({
            apply: async () => {
              if (httpsDebug.enabled) await mitm.setMitmEnabled(false);
              await mitm.configureMitm(hosts);
            },
            undo: async () => {
              await mitm.setMitmEnabled(false);
              await mitm.configureMitm(httpsDebug.hosts);
              if (httpsDebug.enabled) await mitm.setMitmEnabled(true);
            },
          });
        }
        // 导入保留本机统计数据。缩短保存期时，历史记录的裁剪在最后执行。
        if (retention !== undefined && incoming.trafficRetentionDays !== undefined && retention !== incoming.trafficRetentionDays) {
          const days = incoming.trafficRetentionDays;
          steps.push({
            apply: () => networkRecords.setTrafficRetention(days),
            undo: () => networkRecords.setTrafficRetention(retention),
          });
        }
        await applyImportSteps(steps);
        for (const profile of [...state.profiles, ...profiles]) profileEpochs.set(profile.id, (profileEpochs.get(profile.id) ?? 0) + 1);
        ++validationSequence;
        ++previewDelayEpoch;
        ++globalOverrideVersion;
        globalOverride = overlay;
        globalRoutingRules = importedRules;
        pendingGlobalOverride = undefined;
        pendingStart?.activation?.complete();
        pendingStart = undefined;
        pendingCandidates = {};
        deferredChainRevisions = {};
        selectionGeneration = nextClient.selectionGeneration;
        profileSelections = choices;
        chainProjections.clear();
        delayResults.clear();
        commitPreferences(incoming.preferences);
        services.adoptSettings(incoming.services);
        update({theme, appearance: restoreAppearance, profiles, activeProfileId, nodeDisplayMode, routingScripts,
          pendingActivation: undefined, profileDocument: undefined, profileValidation: undefined, settingsError: undefined,
          ...(restoredStartup && {startup: restoredStartup}),
          ...(restoredStartup?.requiresApproval && incoming.startup === true
            ? {notice: '配置已导入，请在系统设置中允许此应用自启动', noticeLevel: 'warning' as const} : {notice: '配置已导入'})});
      } finally {
        configWriteFence = undefined;
        releaseFence();
      }
      queueSettingsSync();
      try {await call('appearance.background.prune', {uri: restoreAppearance.background?.uri ?? ''});} catch {/* 图片已在导入事务中保存。 */}
    });
    try {await restore;}
    catch (error) {
      // 若存储也拒绝回滚，磁盘可能仍引用新图片；保留该文件便于后续恢复。
      if (stagedBackground && !(error instanceof ClientError && error.code === 'BACKUP_ROLLBACK_FAILED')) {
        try {await call('appearance.background.prune', {uri: state.appearance?.background?.uri ?? ''});}
        catch {/* 图片清理失败时仍报告原始导入错误。 */}
      }
      throw error;
    }
  }

  return {
    pickProfileFile, getState: () => state,
    readRoutingRules: async profileId => profileId === GLOBAL_ROUTING_ID ? globalRulesView() : routingView(profileFor(profileId)),
    readRoutingRuleHits,
    traceRouting,
    setFinalRuleEnabled,
    readProxyChains: async profileId => proxyChainView(deferredChainProfile(profileId) ?? profileFor(profileId), state.profiles, globalOverride),
    saveRoutingRules,
    saveGlobalRoutingScript: script => enqueueCore(() => saveScript(script)),
    deleteGlobalRoutingScript: id => enqueueCore(() => applyScriptList((state.routingScripts ?? []).filter(script => script.id !== id))),
    saveRoutingNodeGroups,
    saveRemoteRuleProviders,
    readRemoteRuleResources,
    readRuleSetContent,
    refreshRemoteRuleProvider,
    refreshAllBuiltInRuleProviders,
    saveProxyChains,
    ...mitm,
    async copyText(text) {
      if (typeof text !== 'string' || !text || text.length > 65_536) throw new ClientError('剪贴板内容超出允许范围', 'INVALID_INPUT');
      const result = await call('platform.copyText', {text});
      if (result?.copied !== true) throw new ClientError('宿主未确认写入剪贴板', 'NATIVE_RESPONSE');
    },
    ...networkRecords,
    subscribe(listener) {listeners.add(listener); return () => {listeners.delete(listener);};},
    initialize, command, setSystemVpnEnabled, setWidgetMode, scanAndImportSubscription,
    dispose() {
      // 先阻止迟到的回包更新界面，再释放等待中的激活操作和各模块的计时器。
      disposed = true;
      if (delayFrame !== undefined) clearTimeout(delayFrame);
      pendingStart?.activation?.complete();
      delayQueue.clear();
      diagnosis.dispose();
      egress.dispose();
      services.dispose();
      previewDelay.dispose();
      accountPortal.dispose();
      if (polling) clearInterval(polling);
      if (autoUpdateTimer) clearInterval(autoUpdateTimer);
      appUpdates.dispose();
      if (linksTimer) clearInterval(linksTimer);
      listeners.clear();
    },
  };
}
