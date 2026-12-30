import type {AppearancePreferences, ApplicationPreferences, GlobalRoutingScript, RoutingRule, ServiceSettings, SubscriptionProfile, ThemePreference} from '@nodex/contracts';
import {CLIENT_LIMITS, DEFAULT_MOBILE_STARTUP_PAGE, MAX_TRAFFIC_RETENTION_DAYS} from '@nodex/contracts';
import {appearancePreferences} from './appearance';
import {ClientError, record, safeWebUrl} from './native';
import {normalizeClientApiUrl} from './portal';
import {applicationPreferences} from './preferences';
import {overlayContent} from './profile-overlay';
import {profileUpdateSettings} from './profiles';
import {readStoredProxyChains} from './proxy-chains';
import {readStoredRemoteRuleProviders} from './remote-rules';
import {readStoredRoutingRules} from './routing';
import {checkedGlobalRoutingScripts, checkedRoutingPlan, checkedRoutingScript, checkedRoutingScriptOutput} from './routing-plan';
import {readRoutingNodeGroups} from './routing-groups';
import {serviceSettings} from './services';
import {parseSubscription} from './subscriptions';
import {readFinalRuleDisables} from './final-rules';

/** 备份文件的 UTF-8 字节数上限。 */
export const MAX_BACKUP_BYTES = CLIENT_LIMITS.backupBytes;

interface BackupImage {
  base64: string;
  extension: 'png' | 'jpg' | 'webp';
  name?: string;
}

export interface BackupClient {
  theme: ThemePreference;
  nodeDisplayMode: 'default' | 'compact';
  appearance: Omit<AppearancePreferences, 'background'>;
  profiles: SubscriptionProfile[];
  activeProfileId?: string;
  globalOverride?: string;
  globalRoutingRules?: RoutingRule[];
  routingScripts?: GlobalRoutingScript[];
  sharedRoutingRules?: RoutingRule[];
  profileSelections: Record<string, Record<string, string>>;
}

export interface BackupConfig {
  client: BackupClient;
  preferences: ApplicationPreferences;
  services: ServiceSettings;
  startup?: boolean;
  trafficRetentionDays?: number;
  mitmHosts?: string[];
  background?: BackupImage;
}

function invalid(): never {
  throw new ClientError('配置文件内容无效或与当前版本不兼容，本机配置未更改', 'INVALID_BACKUP');
}

export function checkBackupSize(content: string) {
  let bytes = 0;
  for (const char of content) {
    const code = char.codePointAt(0)!;
    bytes += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
    if (bytes > MAX_BACKUP_BYTES) throw new ClientError(`配置文件不能超过 ${MAX_BACKUP_BYTES / (1024 * 1024)} MiB`, 'BACKUP_TOO_LARGE');
  }
}

const safeId = (value: unknown): value is string => typeof value === 'string' && /^[a-z\d_.-]{1,128}$/i.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const shortText = (value: unknown, max: number): value is string => typeof value === 'string' && Boolean(value.trim()) &&
  value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const yamlText = (value: unknown): value is string => typeof value === 'string' && value.length <= CLIENT_LIMITS.documentUnits;

function backupProfile(value: unknown): SubscriptionProfile {
  const p = record(value);
  if (!safeId(p.id) || !shortText(p.name, CLIENT_LIMITS.profileNameLength) || !safeId(p.revision) || !shortText(p.createdAt, 40) || !Number.isFinite(Date.parse(p.createdAt))
    || (p.kind !== 'file' && p.kind !== 'subscription' && p.kind !== 'fboard') || !yamlText(p.config)) return invalid();
  // 备份校验复用订阅解析规则，保存原文以维持自定义标记的顺序。
  parseSubscription(p.config);
  if (p.rawContent !== undefined && !yamlText(p.rawContent)) return invalid();
  if (p.nameEdited !== undefined && typeof p.nameEdited !== 'boolean') return invalid();
  if (p.autoUpdateEnabled !== undefined && typeof p.autoUpdateEnabled !== 'boolean') return invalid();
  if (p.autoUpdateHours !== undefined && (!Number.isInteger(p.autoUpdateHours) || Number(p.autoUpdateHours) < 0 || Number(p.autoUpdateHours) > CLIENT_LIMITS.profileUpdateHours)) return invalid();
  const result: SubscriptionProfile = {
    id: p.id, name: p.name, revision: p.revision, createdAt: p.createdAt, kind: p.kind, config: p.config, rawContent: p.rawContent,
    ...(typeof p.nameEdited === 'boolean' && {nameEdited: p.nameEdited}),
    url: p.url === undefined ? undefined : safeWebUrl(p.url, true),
    homepage: p.homepage === undefined ? undefined : safeWebUrl(p.homepage, true),
    customOverride: p.customOverride === undefined ? undefined : overlayContent(p.customOverride),
    ...profileUpdateSettings({url: typeof p.url === 'string' ? p.url : undefined,
      autoUpdateHours: typeof p.autoUpdateHours === 'number' ? p.autoUpdateHours : undefined,
      autoUpdateEnabled: typeof p.autoUpdateEnabled === 'boolean' ? p.autoUpdateEnabled : undefined}),
  };
  if (p.routingRules !== undefined) result.routingRules = readStoredRoutingRules(p.routingRules);
  if (p.routingPlan !== undefined) result.routingPlan = checkedRoutingPlan(p.routingPlan);
  if (p.routingScriptOverride !== undefined) result.routingScriptOverride = checkedRoutingScript(p.routingScriptOverride);
  if (p.routingNodeGroups !== undefined) result.routingNodeGroups = readRoutingNodeGroups(p.routingNodeGroups);
  if (p.routingScriptOutput !== undefined && (result.routingScriptOverride?.enabled || result.routingPlan?.mode === 'script')) {
    result.routingScriptOutput = checkedRoutingScriptOutput(p.routingScriptOutput);
  }
  if (p.remoteRuleProviders !== undefined) result.remoteRuleProviders = readStoredRemoteRuleProviders(p.remoteRuleProviders);
  if (p.proxyChains !== undefined) result.proxyChains = readStoredProxyChains(p.proxyChains);
  if (p.finalRuleDisables !== undefined) result.finalRuleDisables = readFinalRuleDisables(p.finalRuleDisables);
  if (p.apiType !== undefined) {
    if (p.apiType !== 'fboard') return invalid();
    result.apiType = 'fboard';
    result.apiUrl = p.apiUrl === undefined ? undefined : normalizeClientApiUrl(p.apiUrl);
  }
  for (const key of ['updatedAt', 'lastCheckAt'] as const) {
    const date = p[key];
    if (date === undefined) continue;
    if (!shortText(date, 40) || !Number.isFinite(Date.parse(date))) return invalid();
    result[key] = date;
  }
  for (const key of ['upload', 'download', 'total', 'expire'] as const) {
    const n = p[key];
    if (n === undefined) continue;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return invalid();
    result[key] = n;
  }
  return result;
}

export function backupImage(value: unknown): BackupImage {
  const {base64, extension, name} = record(value);
  if ((extension !== 'png' && extension !== 'jpg' && extension !== 'webp') || typeof base64 !== 'string'
    || !base64.length || base64.length > Math.ceil(CLIENT_LIMITS.backupImageBytes / 3) * 4 || base64.length % 4 !== 0
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || (name !== undefined && !shortText(name, 200))) return invalid();
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  if (base64.length / 4 * 3 - padding > CLIENT_LIMITS.backupImageBytes) return invalid();
  return {base64, extension, ...(typeof name === 'string' ? {name} : {})};
}

function validMitmHost(value: unknown) {
  if (!shortText(value, 260)) return false;
  const [name, port, extra] = value.split(':');
  const localhost = name.toLowerCase() === 'localhost';
  const labels = name.split('.');
  const ipv4 = labels.length === 4 && labels.every(label => /^(?:0|[1-9]\d{0,2})$/.test(label) && Number(label) <= 255);
  const hostname = name.length <= 253 && labels.length > 1 && !ipv4 &&
    labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
  return (localhost || hostname) && extra === undefined && (port === undefined || /^\d{1,5}$/.test(port) && +port >= 1 && +port <= 65535);
}

function backupClient(value: unknown): BackupClient {
  const {theme, nodeDisplayMode, appearance, profiles, activeProfileId, globalOverride, globalRoutingRules, routingScripts, sharedRoutingRules, profileSelections} = record(value);
  if ((theme !== 'system' && theme !== 'dark' && theme !== 'light') || (nodeDisplayMode !== 'default' && nodeDisplayMode !== 'compact')
    || !Array.isArray(profiles) || record(appearance).background !== undefined) return invalid();
  const subscriptions = profiles.map(backupProfile);
  const ids = new Set(subscriptions.map(profile => profile.id));
  if (ids.size !== subscriptions.length || (activeProfileId !== undefined && (!safeId(activeProfileId) || !ids.has(activeProfileId)))) return invalid();
  const selections = Object.entries(record(profileSelections)).filter(([id]) => ids.has(id)).map(([id, choices]) => {
    const entries = Object.entries(record(choices));
    if (entries.some(([group, node]) => !shortText(group, 1024) || !shortText(node, 1024))) return invalid();
    return [id, Object.fromEntries(entries) as Record<string, string>] as const;
  });
  return {theme, nodeDisplayMode, appearance: appearancePreferences(appearance), profiles: subscriptions,
    activeProfileId: typeof activeProfileId === 'string' ? activeProfileId : subscriptions[0]?.id,
    globalOverride: globalOverride === undefined ? undefined : overlayContent(globalOverride),
    ...(routingScripts !== undefined && {routingScripts: checkedGlobalRoutingScripts(routingScripts)}),
    ...(globalRoutingRules !== undefined && {globalRoutingRules: readStoredRoutingRules(globalRoutingRules)}),
    ...(sharedRoutingRules !== undefined && {sharedRoutingRules: readStoredRoutingRules(sharedRoutingRules)}),
    profileSelections: Object.fromEntries(selections)};
}

export function decodeBackup(content: unknown): BackupConfig {
  if (typeof content !== 'string') return invalid();
  checkBackupSize(content);
  try {
    const value = record(JSON.parse(content));
    if (value.format !== 'nodex-config' || value.version !== 1) return invalid();
    const {startup, trafficRetentionDays, mitmHosts, background} = value;
    if (startup !== undefined && typeof startup !== 'boolean') return invalid();
    if (trafficRetentionDays !== undefined &&
      (typeof trafficRetentionDays !== 'number' || !Number.isInteger(trafficRetentionDays) || trafficRetentionDays < 1 || trafficRetentionDays > MAX_TRAFFIC_RETENTION_DAYS)) return invalid();
    if (mitmHosts !== undefined && (!Array.isArray(mitmHosts) || mitmHosts.length > 64 || !mitmHosts.every(validMitmHost))) return invalid();
    // 启动页字段可缺省，其余偏好按已知字段完整校验。
    const preferences = applicationPreferences({startupPage: DEFAULT_MOBILE_STARTUP_PAGE, ...record(value.preferences)});
    return {client: backupClient(value.client), preferences, services: serviceSettings(value.services),
      ...(startup === undefined ? {} : {startup}), ...(trafficRetentionDays === undefined ? {} : {trafficRetentionDays}),
      ...(mitmHosts === undefined ? {} : {mitmHosts: [...mitmHosts]}), ...(background === undefined ? {} : {background: backupImage(background)})};
  } catch {
    // 解析器的错误可能包含节点口令所在行，原文不出现在操作提示或日志。
    return invalid();
  }
}

export function encodeBackup(config: BackupConfig): string {
  const content = JSON.stringify({format: 'nodex-config', version: 1, ...config});
  checkBackupSize(content);
  return content;
}

export interface ImportStep {
  apply(): Promise<unknown>;
  undo(): Promise<unknown>;
}

/** 按原值反向补偿已执行的步骤。失败的步骤也纳入回滚，覆盖原生写入完成后回包失败。 */
export async function applyImportSteps(steps: readonly ImportStep[]) {
  const applied: ImportStep[] = [];
  try {
    for (const step of steps) {applied.push(step); await step.apply();}
  } catch {
    let restored = true;
    for (const step of applied.reverse()) {
      try {await step.undo();} catch {restored = false;}
    }
    throw new ClientError(restored ? '无法写入配置，原设置和订阅已保留' : '导入失败，部分设置未能回滚，请重新导入或检查本机存储',
      restored ? 'BACKUP_WRITE' : 'BACKUP_ROLLBACK_FAILED');
  }
}
