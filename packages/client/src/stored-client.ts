import {
  DEFAULT_THEME, GLOBAL_ROUTING_ID, type AccountSession, type AppearancePreferences, type ClientState, type GlobalRoutingScript,
  type NodeSortMode, type RoutingRule, type RoutingScriptOutput, type SubscriptionProfile, type ThemePreference,
} from '@nodex/contracts';
import {appearancePreferences, DEFAULT_APPEARANCE} from './appearance';
import {ClientError, record} from './native';
import {overlayContent} from './profile-overlay';
import {readStoredRoutingRules} from './routing';
import {checkedGlobalRoutingScripts, checkedRoutingScriptOutput} from './routing-plan';

export type NodeViewPreferences = Pick<ClientState, 'nodeDisplayMode' | 'nodeSortMode'>;

/** 主配置只保存跨启动需要的业务状态，运行中的计时器和快照由控制器重建。 */
export interface PersistedState extends NodeViewPreferences {
  /** 独立选择记录必须与主配置同代，防止恢复已被导入或全量写入替换的旧选择。 */
  selectionGeneration?: string;
  version: 1;
  theme: ThemePreference;
  appearance?: AppearancePreferences;
  profiles: SubscriptionProfile[];
  globalOverride?: string;
  globalRoutingRules?: RoutingRule[];
  routingScripts?: GlobalRoutingScript[];
  pendingGlobalOverride?: PendingGlobalOverride;
  activeProfileId?: string;
  session?: AccountSession;
  orderRequests: Record<string, string>;
  pendingCandidates: Record<string, SubscriptionProfile>;
  deferredChainRevisions?: Record<string, string>;
  profileSelections: Record<string, Record<string, string>>;
  pendingActivation?: ClientState['pendingActivation'];
}

export interface ScriptProfileChange {
  id: string;
  beforeRevision: string;
  revision: string;
  output?: RoutingScriptOutput;
}

export interface GlobalScriptChange {
  scripts: GlobalRoutingScript[];
  profiles: ScriptProfileChange[];
  deferredProfiles?: ScriptProfileChange[];
}

export interface PendingGlobalOverride {
  profileId: string;
  revision: string;
  text?: string;
  globalRoutingRules?: RoutingRule[];
  scriptChange?: GlobalScriptChange;
}

export function isCompatibleStoredProfile(value: unknown): value is SubscriptionProfile {
  const profile = record(value);
  return typeof profile.id === 'string' && profile.id !== GLOBAL_ROUTING_ID && typeof profile.name === 'string' && typeof profile.config === 'string' &&
    typeof profile.revision === 'string' && (profile.kind === 'file' || profile.kind === 'subscription' || profile.kind === 'fboard');
}

export function isNodeSortMode(value: unknown): value is NodeSortMode {
  return value === 'default' || value === 'name' || value === 'delay';
}

/** 常规加载必须先报告不兼容的记录，由恢复流程确认备份后再启用可用部分。 */
export function clientStateRecord(saved: unknown) {
  const value = record(saved);
  if (value.version !== 1 || !Array.isArray(value.profiles)) {
    throw new ClientError('旧版客户端配置的版本或订阅列表无法兼容', 'CLIENT_CONFIG_INCOMPATIBLE');
  }
  const profiles = value.profiles.filter(isCompatibleStoredProfile);
  if (profiles.length !== value.profiles.length) {
    throw new ClientError('旧版订阅列表中有不兼容的记录', 'CLIENT_CONFIG_PARTIAL');
  }
  return {value, profiles, appearance: appearancePreferences(value.appearance)};
}

/** 只生成替换内容，原文件备份和提交由宿主统一处理。 */
export function recoverClientState(saved: unknown) {
  const value = record(saved);
  if (value.version !== 1 || !Array.isArray(value.profiles)) return {version: 1, theme: DEFAULT_THEME, profiles: []};
  // 已识别的配置仅修复损坏部分，保留可用订阅、节点选择及其他独立字段。
  let appearance: AppearancePreferences;
  try {appearance = appearancePreferences(value.appearance);}
  catch {appearance = {...DEFAULT_APPEARANCE};}
  return {...value, profiles: value.profiles.filter(isCompatibleStoredProfile), appearance};
}

export function storedSession(value: unknown): AccountSession | undefined {
  const session = record(value);
  if (typeof session.baseUrl !== 'string' || typeof session.accessToken !== 'string' ||
      typeof session.refreshToken !== 'string' || typeof session.expiresAt !== 'string') return;
  return session as unknown as AccountSession;
}

export function storedStringMap(value: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(record(value)).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

export function storedSelections(value: unknown): PersistedState['profileSelections'] {
  return Object.fromEntries(Object.entries(record(value)).map(([id, selections]) => [id, storedStringMap(selections)]));
}

function readScriptChanges(items: unknown): ScriptProfileChange[] {
  if (!Array.isArray(items)) return [];
  return items.map(item => {
    const {id, beforeRevision, revision, output} = record(item);
    if (typeof id !== 'string' || typeof beforeRevision !== 'string' || typeof revision !== 'string') {
      throw new ClientError('待应用的脚本覆写版本无效', 'ROUTING_PENDING');
    }
    return {id, beforeRevision, revision, output: output === undefined ? undefined : checkedRoutingScriptOutput(output)};
  });
}

/** 调用方先核对订阅与候选版本。脚本、规则和文本一起校验，任一项损坏都不能部分生效。 */
export function pendingOverrideContent(pending: Record<string, unknown>): Omit<PendingGlobalOverride, 'profileId' | 'revision'> {
  const change = record(pending.scriptChange);
  const scriptChange = pending.scriptChange === undefined ? undefined : {
    scripts: checkedGlobalRoutingScripts(change.scripts),
    profiles: readScriptChanges(change.profiles),
    deferredProfiles: readScriptChanges(change.deferredProfiles),
  };
  return {
    globalRoutingRules: pending.globalRoutingRules === undefined ? undefined : readStoredRoutingRules(pending.globalRoutingRules),
    text: typeof pending.text === 'string' ? overlayContent(pending.text) : undefined,
    scriptChange,
  };
}
