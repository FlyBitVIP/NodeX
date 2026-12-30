import type {ApplicationPreferences} from '@nodex/contracts';
import {
  APPLICATION_OVERRIDE_DEFAULTS, DEFAULT_PROXY_PORTS, DEFAULT_TEST_URL, effectiveSubscriptionUserAgent,
  initialPreferences, SETTINGS_KEYS,
} from '@nodex/contracts';
import {ClientError, record} from './native';
import {settingsPatch} from './management';

export const PREFERENCES_KEY = 'nodex.settings.v1';
const KEYS: readonly string[] = [...SETTINGS_KEYS, 'portsConfigured'];
const RETIRED_OVERRIDE_KEYS = new Set(['global-client-fingerprint', 'global-ua', 'external-controller', 'secret', 'external-controller-cors']);
export interface PreferencesRecord {version: 1; preferences: ApplicationPreferences;}

export {initialPreferences};

/** 本地偏好按版本完整校验，缺少必填字段或版本未知时拒绝载入。 */
export function applicationPreferences(value: unknown): ApplicationPreferences {
  const input = record(value);
  if (!KEYS.every(key => Object.prototype.hasOwnProperty.call(input, key)) || Object.keys(input).some(key => !KEYS.includes(key)) || typeof input.portsConfigured !== 'boolean') throw new ClientError('本地设置记录不完整或包含未知字段，已保留原记录', 'SETTINGS_STORAGE_INVALID');
  const patch = settingsPatch(Object.fromEntries(SETTINGS_KEYS.map(key => [key, input[key]])));
  return {...patch, portsConfigured: input.portsConfigured} as unknown as ApplicationPreferences;
}

/** 版本化迁移只补已知的新设置并清理废弃字段。 */
function migrateStoredFields(value: unknown, platform?: string): {preferences: Record<string, unknown>; migrated: boolean} {
  const input = record(value);
  let preferences = input, migrated = false;
  const defaults = initialPreferences(platform);
  for (const key of ['tun', 'testConcurrency', 'subscriptionTimeout', 'updateSubscriptionsOnStartup', 'startupPage', 'autoUpdateApp'] as const) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) {
      preferences = {...preferences, [key]: defaults[key]};
      migrated = true;
    }
  }
  // 缺少 subscriptionTimeout 的记录无法区分并发数 5 是否为手动值，迁移时按默认值处理。
  if (!Object.prototype.hasOwnProperty.call(input, 'subscriptionTimeout') && input.testConcurrency === 5) {
    preferences = {...preferences, testConcurrency: defaults.testConcurrency};
    migrated = true;
  }
  // 默认 User-Agent 存为空字符串，实际值由客户端按平台和版本生成。
  const ua = input.subscriptionUserAgent;
  if (typeof ua === 'string' && (ua === 'Nodex/v0.1.0' || /^Nodex\/Mihomo\/v\d{4}\.\d{4}\.\d{6}$/.test(ua))) {
    preferences = {...preferences, subscriptionUserAgent: ''};
    migrated = true;
  }
  if (input.testUrl === DEFAULT_TEST_URL) {
    preferences = {...preferences, testUrl: ''};
    migrated = true;
  }
  for (const key of ['tcpConcurrent', 'unifiedDelay'] as const) {
    if (input[key] === null) {preferences = {...preferences, [key]: defaults[key]}; migrated = true;}
  }
  const overrides = input.overrides;
  if (overrides && typeof overrides === 'object' && !Array.isArray(overrides) && Object.keys(overrides).some(key => RETIRED_OVERRIDE_KEYS.has(key))) {
    const retained = Object.fromEntries(Object.entries(overrides).filter(([key]) => !RETIRED_OVERRIDE_KEYS.has(key)));
    preferences = {...preferences, overrides: Object.keys(retained).length ? retained : null}; migrated = true;
  }
  // 仅为缺失或值为 null 的覆写项补默认值，显式 false 和自定义值有效。
  if (overrides === null || overrides && typeof overrides === 'object' && !Array.isArray(overrides)) {
    const current = record(preferences.overrides);
    if (Object.keys(APPLICATION_OVERRIDE_DEFAULTS).some(key => current[key] === undefined || current[key] === null)) {
      preferences = {...preferences, overrides: Object.fromEntries(Object.entries({...APPLICATION_OVERRIDE_DEFAULTS, ...current}).map(([key, value]) => [key, value ?? APPLICATION_OVERRIDE_DEFAULTS[key as keyof typeof APPLICATION_OVERRIDE_DEFAULTS]]))};
      migrated = true;
    }
  }
  return {preferences, migrated};
}

export function preferencesRecord(value: unknown, platform?: string): PreferencesRecord & {migrated?: boolean} {
  const input = record(value);
  if (input.version !== 1 || Object.keys(input).some(key => key !== 'version' && key !== 'preferences')) throw new ClientError('本地设置记录版本不受支持或内容已损坏，未覆盖原记录', 'SETTINGS_STORAGE_INVALID');
  const migrated = migrateStoredFields(input.preferences, platform);
  const preferences = applicationPreferences(migrated.preferences);
  const needsWrite = migrated.migrated || preferences.subscriptionUserAgent !== migrated.preferences.subscriptionUserAgent;
  return {version: 1, preferences, ...(needsWrite ? {migrated: true} : {})};
}

/** 仅迁移指定设置文件，字段是否存在不代表宿主能力。 */
export function migrateLegacyPreferences(value: unknown, platform?: string): ApplicationPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ClientError('旧应用设置不是有效对象，未迁移或覆盖', 'SETTINGS_LEGACY_INVALID');
  const input = record(value), allowed = [...KEYS, '_portsConfigured'];
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new ClientError('旧应用设置包含未知字段，已保留原文件', 'SETTINGS_LEGACY_INVALID');
  if (input._portsConfigured !== undefined && typeof input._portsConfigured !== 'boolean') throw new ClientError('旧应用端口标记无效，已保留原文件', 'SETTINGS_LEGACY_INVALID');
  if (input.portsConfigured !== undefined && typeof input.portsConfigured !== 'boolean') throw new ClientError('旧应用端口标记无效，已保留原文件', 'SETTINGS_LEGACY_INVALID');
  if (input.ports !== undefined && (!input.ports || typeof input.ports !== 'object' || Array.isArray(input.ports))) throw new ClientError('旧应用端口设置无效，已保留原文件', 'SETTINGS_LEGACY_INVALID');
  // 迁移以平台默认值为基础，显式配置优先。
  const defaults = initialPreferences(platform);
  const publicFields = Object.fromEntries(Object.entries(input).filter(([key]) => key !== '_portsConfigured'));
  return applicationPreferences(migrateStoredFields({...defaults, ...publicFields,
    ports: input.ports === undefined ? defaults.ports : {...defaults.ports, ...record(input.ports)},
    portsConfigured: input.portsConfigured ?? input._portsConfigured ?? defaults.portsConfigured}).preferences);
}

/** Windows 返回直接值，其余宿主包在 value 中；只有明确空值才表示不存在。 */
export function unwrapPreferenceStorage(value: unknown): unknown {
  const input = record(value);
  return Object.prototype.hasOwnProperty.call(input, 'value') ? input.value : value;
}

/** 下载和测速调度属于客户端；内核只接收生成配置及执行连接所需的设置。 */
export function corePreferences(value: ApplicationPreferences, platform?: string) {
  const {testConcurrency: _clientLimit, subscriptionTimeout: _subscriptionTimeout,
    updateSubscriptionsOnStartup: _startupRefresh, startupPage: _startupPage, autoUpdateApp: _autoUpdate, ...settings} = value;
  return {...settings, testUrl: settings.testUrl || DEFAULT_TEST_URL,
    subscriptionUserAgent: effectiveSubscriptionUserAgent(settings.subscriptionUserAgent, platform)};
}

/** 设置页只提交本次改动的映射项。进入写队列后再与最新的已保存值合并，避免两个失焦事件彼此覆盖。 */
export function preferenceEntryPatch(previous: ApplicationPreferences, entry: unknown): Record<string, unknown> {
  const {section, key, value} = record(entry);
  if ((section !== 'ports' && section !== 'dns' && section !== 'overrides' && section !== 'tun') ||
      typeof key !== 'string' || !/^[a-zA-Z][a-zA-Z0-9-]*$/.test(key) || key in Object.prototype || value === undefined) {
    throw new ClientError('设置项无效', 'INVALID_INPUT');
  }
  const next: Record<string, unknown> = {...previous[section]};
  if (value !== null) next[key] = value;
  else if (section === 'ports' && Object.prototype.hasOwnProperty.call(DEFAULT_PROXY_PORTS, key)) {
    next[key] = DEFAULT_PROXY_PORTS[key as keyof typeof DEFAULT_PROXY_PORTS];
  } else delete next[key];
  if (section === 'overrides') {
    // 清空输入即恢复应用默认；其它可选字段仍沿用订阅内容。
    return settingsPatch({overrides: {...APPLICATION_OVERRIDE_DEFAULTS, ...next}});
  }
  return settingsPatch({[section]: Object.keys(next).length ? next : null});
}

export function preferenceFingerprint(value: ApplicationPreferences | ReturnType<typeof corePreferences>): string {
  const canonical = (input: unknown): unknown => Array.isArray(input) ? input.map(canonical) : input && typeof input === 'object'
    ? Object.fromEntries(Object.keys(input).sort().map(key => [key, canonical(record(input)[key])])) : input;
  return JSON.stringify(canonical(value));
}
