import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APPLICATION_OVERRIDE_DEFAULTS, CLIENT_LIMITS, DEFAULT_PROXY_PORTS, DEFAULT_SUBSCRIPTION_TIMEOUT,
  DEFAULT_TEST_TIMEOUT, DEFAULT_TEST_URL, INITIAL_CORE, SETTINGS_KEYS, SHARED_DEFAULTS, SHARED_LIMITS,
  defaultSubscriptionUserAgent, initialPreferences,
} from '@nodex/contracts';
import config from '../../../native/core-adapter/config/shared.json';
import schema from '../../../native/core-adapter/config/shared.schema.json';
import {settingsPatch} from '../src/management';
import {applicationPreferences, corePreferences, preferenceEntryPatch, preferencesRecord} from '../src/preferences';

interface ConfigField {
  description?: string;
  properties?: Record<string, ConfigField>;
  required?: string[];
  enum?: string[];
  type?: string;
}

test('共享配置的每个字段都有中文说明，默认值与声明类型一致', () => {
  function check(value: unknown, field: ConfigField, path: string) {
    if (field.enum) assert.ok(field.enum.includes(String(value)), path);
    else if (field.type === 'integer') assert.ok(Number.isSafeInteger(value), path);
    else assert.equal(typeof value, field.type, path);
    if (!field.properties) return;
    const entries = value as Record<string, unknown>;
    assert.deepEqual(Object.keys(entries).sort(), Object.keys(field.properties).sort(), path);
    for (const key of field.required ?? []) assert.ok(Object.hasOwn(entries, key), key);
    for (const [key, child] of Object.entries(field.properties)) {
      const name = `${path}.${key}`;
      assert.match(child.description ?? '', /\p{Script=Han}/u, name);
      check(entries[key], child, name);
    }
  }
  assert.equal(config.$schema, './shared.schema.json');
  check(config, schema, 'shared');
});

test('五端初始偏好可完整保存和下发，端口与覆写对象互相独立', () => {
  assert.equal(INITIAL_CORE.port, DEFAULT_PROXY_PORTS.mixed);
  assert.equal(INITIAL_CORE.mode, SHARED_DEFAULTS.mode);
  for (const platform of ['android', 'ios', 'windows', 'macos', 'linux']) {
    const prefs = initialPreferences(platform);
    assert.deepEqual(Object.keys(prefs).sort(), [...SETTINGS_KEYS, 'portsConfigured'].sort());
    assert.deepEqual(applicationPreferences(prefs), prefs);
    assert.equal(prefs.testUrl, '');
    assert.equal(prefs.subscriptionUserAgent, '');
    assert.equal(prefs.subscriptionTimeout, DEFAULT_SUBSCRIPTION_TIMEOUT);
    const applied = corePreferences(prefs, platform);
    assert.equal(applied.testUrl, DEFAULT_TEST_URL);
    assert.equal(applied.testTimeout, DEFAULT_TEST_TIMEOUT);
    assert.equal(applied.subscriptionUserAgent, defaultSubscriptionUserAgent(platform));
    const mobile = platform === 'android' || platform === 'ios';
    assert.ok(prefs.testConcurrency <= (mobile ? CLIENT_LIMITS.mobileDelayConcurrency : CLIENT_LIMITS.desktopDelayConcurrency));
    prefs.ports.mixed = 12345;
    prefs.overrides!['geo-update-interval'] = 12;
    const next = initialPreferences(platform);
    assert.notStrictEqual(next.ports, prefs.ports);
    assert.notStrictEqual(next.overrides, prefs.overrides);
    assert.deepEqual(next.ports, DEFAULT_PROXY_PORTS);
    assert.deepEqual(next.overrides, APPLICATION_OVERRIDE_DEFAULTS);
  }
});

test('默认值只补缺失设置，显式关闭和单项重置互不干扰', () => {
  const saved = {...initialPreferences(), tcpConcurrent: false, unifiedDelay: false, autoUpdateApp: false,
    overrides: {'geo-auto-update': false, 'geo-update-interval': 12}};
  const {preferences} = preferencesRecord({version: 1, preferences: saved});
  assert.equal(preferences.tcpConcurrent, false);
  assert.equal(preferences.unifiedDelay, false);
  assert.equal(preferences.autoUpdateApp, false);
  assert.deepEqual(preferences.overrides, {...APPLICATION_OVERRIDE_DEFAULTS, ...saved.overrides});
  const reset = preferenceEntryPatch(preferences, {section: 'overrides', key: 'geo-update-interval', value: null});
  assert.deepEqual(reset.overrides, {...APPLICATION_OVERRIDE_DEFAULTS, 'geo-auto-update': false});
  assert.deepEqual(settingsPatch({testTimeout: null, subscriptionTimeout: ''}),
    {testTimeout: DEFAULT_TEST_TIMEOUT, subscriptionTimeout: DEFAULT_SUBSCRIPTION_TIMEOUT});
});

test('测速超时和虚拟网卡 MTU 的上下界均可保存，超出边界则拒绝', () => {
  const {minTestTimeoutMs, maxTestTimeoutMs, minTunMtu, maxTunMtu} = SHARED_LIMITS;
  for (const [testTimeout, mtu] of [[minTestTimeoutMs, minTunMtu], [maxTestTimeoutMs, maxTunMtu]]) {
    assert.deepEqual(settingsPatch({testTimeout, tun: {mtu}}), {testTimeout, tun: {mtu}});
  }
  for (const testTimeout of [minTestTimeoutMs - 1, maxTestTimeoutMs + 1]) assert.throws(() => settingsPatch({testTimeout}));
  for (const mtu of [minTunMtu - 1, maxTunMtu + 1]) assert.throws(() => settingsPatch({tun: {mtu}}));
});
