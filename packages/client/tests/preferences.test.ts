import assert from 'node:assert/strict';
import test from 'node:test';
import {APPLICATION_OVERRIDE_DEFAULTS, DEFAULT_TEST_URL, defaultSubscriptionUserAgent, INITIAL_CORE, NODEX_VERSION, type NativeTransport, type SubscriptionProfile} from '@nodex/contracts';
import {createClient} from '../src/index';
import {initialPreferences, migrateLegacyPreferences, preferencesRecord, PREFERENCES_KEY} from '../src/preferences';

test('旧默认值迁移为空，自定义测速地址和 UA 保留', () => {
  for (const ua of ['Nodex/v0.1.0', 'Nodex/Mihomo/v2026.0101.000003', `Nodex/Mihomo/${NODEX_VERSION}`, 'CustomSub/2', 'Nodex/Mihomo/Mac/v2026.0101.000003']) {
    const original = {...initialPreferences(), testUrl: DEFAULT_TEST_URL, subscriptionUserAgent: ua};
    const expected = ua.startsWith('CustomSub') || ua.includes('/Mac/') ? ua : '';
    for (const saved of [preferencesRecord({version: 1, preferences: original}).preferences, migrateLegacyPreferences(original)]) {
      assert.equal(saved.subscriptionUserAgent, expected);
      assert.equal(saved.testUrl, '');
    }
  }
  const testUrl = 'https://example.test/generate_204';
  assert.equal(migrateLegacyPreferences({testUrl}).testUrl, testUrl);
});

test('五个平台的默认订阅 UA 各自包含系统名和一个版本前缀', () => {
  for (const [platform, name] of [['windows', 'Windows'], ['macos', 'Mac'], ['android', 'Android'], ['ios', 'iOS'], ['linux', 'Linux']]) {
    assert.equal(defaultSubscriptionUserAgent(platform), `mihomo.nodex/${name}/${NODEX_VERSION} (clash.meta)`);
  }
  const oldDefault = `mihomo.nodex/Windows/${NODEX_VERSION} （clash.meta）`;
  const migrated = preferencesRecord({version: 1, preferences: {...initialPreferences(), subscriptionUserAgent: oldDefault}});
  assert.equal(migrated.preferences.subscriptionUserAgent, defaultSubscriptionUserAgent('windows'));
  assert.equal(migrated.migrated, true);
});

const CONFIG = 'proxies: [{name: Test, type: ss, server: example.invalid, port: 443, cipher: aes-128-gcm, password: test-only}]\nproxy-groups: [{name: Proxy, type: select, proxies: [Test]}]\nrules: ["MATCH,Proxy"]\n';
const PROFILE = {id: 'profile-test', name: 'Test', kind: 'file', config: CONFIG, revision: 'r1', createdAt: '2026-11-16T00:00:00Z'};
const fail = (message: string) => ({testFailure: message});
async function until(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) {if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 1));}
  assert.fail('未在期限内观察到测试结果');
}
function host(preferences: unknown = {version: 1, preferences: initialPreferences()}, platform?: string) {
  const records = new Map<string, unknown>([[PREFERENCES_KEY, preferences]]);
  records.set('nodex.client.v1', {version: 1, profiles: [PROFILE], activeProfileId: PROFILE.id});
  let core = {...structuredClone(INITIAL_CORE), instanceId: 'core-one'};
  const calls: Array<{method: string; payload: Record<string, any>}> = [];
  const hooks = new Map<string, (payload: Record<string, any>) => unknown>();
  const transport: NativeTransport = {async invoke(method, raw) {
    const payload = JSON.parse(raw); calls.push({method, payload});
    let value: any;
    if (hooks.has(method)) value = await hooks.get(method)!(payload);
    if (value === undefined) {
      if (method === 'storage.get') value = {value: records.get(payload.key) ?? null};
      else if (method === 'storage.set') {records.set(payload.key, structuredClone(payload.value)); value = {saved: true};}
      else if (method === 'settings.legacy.get') value = {present: false};
      else if (method === 'settings.sync') value = {settings: payload.settings, instanceId: core.instanceId, requiresReconnect: core.state === 'running', validationLevel: 'structure'};
      else if (method === 'core.desktopResume') value = {systemProxy: false, tun: false};
      else if (method === 'core.snapshot') value = structuredClone(core);
      else if (method === 'core.validate') value = {valid: true};
      else if (method === 'core.start') {core = {...core, state: 'running', revision: payload.revision, generation: core.generation + 1}; value = core;}
      else if (method === 'links.poll') value = [];
      else value = {};
    }
    return JSON.stringify(value?.testFailure ? {ok: false, error: {code: 'TEST_FAILURE', message: value.testFailure}} : {ok: true, data: value});
  }};
  const client = createClient(transport, {platform, pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  return {client, records, hooks, calls, core: () => core, setCore: (value: typeof core) => {core = value;}};
}

test('清空两个设置后持久化空值，向内核继续同步实际默认值', async () => {
  const native = host(null, 'android');
  try {
    await native.client.initialize();
    await native.client.command('saveSettings', {patch: {testUrl: 'https://example.test/204', subscriptionUserAgent: 'CustomSub/2'}});
    const lastSync = () => native.calls.filter(call => call.method === 'settings.sync').at(-1)?.payload.settings;
    await until(() => lastSync()?.subscriptionUserAgent === 'CustomSub/2');
    assert.equal(lastSync().testUrl, 'https://example.test/204');
    await native.client.command('saveSettings', {patch: {testUrl: ' ', subscriptionUserAgent: ''}});
    await native.client.command('loadSettings');
    const {testUrl, subscriptionUserAgent} = (native.records.get(PREFERENCES_KEY) as {preferences: ReturnType<typeof initialPreferences>}).preferences;
    assert.equal(testUrl, '');
    assert.equal(subscriptionUserAgent, '');
    assert.equal(native.client.getState().settings?.testUrl, '');
    assert.equal(native.client.getState().settings?.subscriptionUserAgent, '');
    await until(() => lastSync()?.subscriptionUserAgent === `mihomo.nodex/Android/${NODEX_VERSION} (clash.meta)`);
    assert.equal(lastSync().testUrl, DEFAULT_TEST_URL);
    assert.equal(native.calls.some(call => call.method === 'core.start' || call.method === 'core.stop'), false);
  } finally {native.client.dispose();}
});

test('手机启动页兼容旧设置，保存后重新读取且不发给内核', async () => {
  const {startupPage: _, ...old} = initialPreferences();
  const stored = preferencesRecord({version: 1, preferences: old});
  assert.equal(stored.preferences.startupPage, 'home');
  assert.equal(stored.migrated, true);
  assert.equal(migrateLegacyPreferences(old).startupPage, 'home');
  const native = host({version: 1, preferences: old}, 'android');
  try {
    await native.client.initialize();
    for (const startupPage of ['nodes', 'profiles', 'settings', 'home']) {
      await native.client.command('saveSettings', {automatic: true, patch: {startupPage}});
      await native.client.command('loadSettings');
      assert.equal(native.client.getState().settings?.startupPage, startupPage);
      assert.equal(preferencesRecord(native.records.get(PREFERENCES_KEY)).preferences.startupPage, startupPage);
    }
    await native.client.command('saveSettings', {automatic: true, patch: {startupPage: 'general'}});
    assert.match(native.client.getState().settingsError ?? '', /启动页设置无效/);
    assert.equal(preferencesRecord(native.records.get(PREFERENCES_KEY)).preferences.startupPage, 'home');
    await until(() => native.calls.some(call => call.method === 'settings.sync'));
    assert.ok(native.calls.filter(call => call.method === 'settings.sync').every(call => !('startupPage' in call.payload.settings)));
  } finally {native.client.dispose();}
});

test('失焦和开关自动保存按到达顺序合并，DNS 删除一项保留其他项，日志级别随常规设置同步', async () => {
  const native = host();
  try {
    await native.client.initialize();
    let release!: () => void;
    native.hooks.set('storage.set', () => new Promise<void>(resolve => {
      native.hooks.delete('storage.set'); release = resolve;
    }));
    const save = (payload: Record<string, unknown>) => native.client.command('saveSettings', {automatic: true, ...payload});
    const first = save({patch: {testTimeout: 6400}});
    await until(() => !!release);
    const edits = [
      save({patch: {logLevel: 'debug'}}),
      save({entry: {section: 'dns', key: 'nameserver', value: ['192.0.2.53']}}),
      save({entry: {section: 'dns', key: 'ipv6', value: false}}),
      save({entry: {section: 'dns', key: 'nameserver', value: null}}),
      save({entry: {section: 'ports', key: 'socks', value: 8092}}),
      save({entry: {section: 'ports', key: 'http', value: 8091}}),
    ];
    release(); await Promise.all([first, ...edits]);
    await native.client.command('loadSettings');
    const saved = native.client.getState().settings!;
    assert.equal(saved.testTimeout, 6400); assert.equal(saved.logLevel, 'debug');
    assert.deepEqual(saved.dns, {ipv6: false});
    assert.equal(saved.ports.http, 8091); assert.equal(saved.ports.socks, 8092);
    assert.equal(native.client.getState().notice, undefined);
    await until(() => native.calls.some(call => call.method === 'settings.sync' && call.payload.settings.logLevel === 'debug'));
    await save({entry: {section: 'ports', key: 'mixed', value: 8091}});
    assert.match(native.client.getState().settingsError!, /重复/);
    assert.equal(native.client.getState().settings?.ports.mixed, 7890);
  } finally {native.client.dispose();}
});

test('桌面端默认 16 路，手机端默认 8 路，手动设置重启后保留，清空恢复平台默认', async () => {
  for (const platform of ['windows', 'linux', 'macos', 'android', 'ios']) {
    const expected = platform === 'android' || platform === 'ios' ? 8 : 16;
    assert.equal(migrateLegacyPreferences({}, platform).testConcurrency, expected);
    const {testConcurrency: _, ...old} = initialPreferences();
    assert.equal(preferencesRecord({version: 1, preferences: old}, platform).preferences.testConcurrency, expected);
    const native = host(null, platform);
    try {
      await native.client.initialize();
      assert.equal(native.client.getState().settings?.testConcurrency, expected);
      for (const testConcurrency of [8, 12]) {
        await native.client.command('saveSettings', {patch: {testConcurrency}});
        await native.client.command('loadSettings');
        assert.equal(native.client.getState().settings?.testConcurrency, testConcurrency);
      }
      await native.client.command('saveSettings', {patch: {testConcurrency: ''}});
      assert.equal(native.client.getState().settings?.testConcurrency, expected);
    } finally {native.client.dispose();}
  }
});

test('旧设置补默认八线程和新开关，允许更多线程，清空后使用默认值', async () => {
  const {testConcurrency: _, subscriptionTimeout: _timeout, updateSubscriptionsOnStartup: _startup, autoUpdateApp: _auto, ...old} = initialPreferences();
  assert.equal(preferencesRecord({version: 1, preferences: old}).preferences.testConcurrency, 8);
  assert.equal(preferencesRecord({version: 1, preferences: {...old, testConcurrency: 6}}).preferences.testConcurrency, 6);
  const native = host({version: 1, preferences: {...old, testConcurrency: 5}});
  try {
    await native.client.initialize();
    assert.equal(native.client.getState().settings?.testConcurrency, 8);
    assert.equal(native.client.getState().settings?.subscriptionTimeout, 5000);
    assert.equal(native.client.getState().settings?.updateSubscriptionsOnStartup, true);
    assert.equal(native.client.getState().settings?.autoUpdateApp, true);
    await native.client.command('saveSettings', {patch: {testConcurrency: 24, subscriptionTimeout: 9876, testTimeout: 6800, updateSubscriptionsOnStartup: false, autoUpdateApp: false}});
    await native.client.command('loadSettings');
    assert.equal(native.client.getState().settings?.testConcurrency, 24);
    assert.equal(native.client.getState().settings?.subscriptionTimeout, 9876);
    assert.equal(native.client.getState().settings?.updateSubscriptionsOnStartup, false);
    assert.equal(native.client.getState().settings?.autoUpdateApp, false);
    for (const invalid of [0, -1, 1.5]) {
      await native.client.command('saveSettings', {patch: {testConcurrency: invalid}});
      assert.match(native.client.getState().settingsError!, /测速线程数/);
      assert.equal(native.client.getState().settings?.testConcurrency, 24);
    }
    await native.client.command('saveSettings', {patch: {testConcurrency: '', subscriptionTimeout: null, testTimeout: ''}});
    await native.client.command('saveSettings', {entry: {section: 'ports', key: 'mixed', value: 7899}});
    await native.client.command('saveSettings', {entry: {section: 'ports', key: 'mixed', value: null}});
    const state = native.client.getState().settings!;
    assert.deepEqual([state.testConcurrency, state.subscriptionTimeout, state.testTimeout, state.ports.mixed], [8, 5000, 5000, 7890]);
    assert.equal(state.portsConfigured, false);
    await until(() => native.calls.some(call => call.method === 'settings.sync'));
    for (const {payload} of native.calls.filter(call => call.method === 'settings.sync')) {
      assert.ok(['testConcurrency', 'subscriptionTimeout', 'updateSubscriptionsOnStartup', 'autoUpdateApp'].every(key => !(key in payload.settings)));
    }
    await native.client.command('saveSettings', {patch: {testConcurrency: 5}});
    await native.client.command('loadSettings');
    assert.equal(native.client.getState().settings?.testConcurrency, 5);
  } finally {native.client.dispose();}
});

test('启动刷新更新全部远程订阅一次，包括禁用定时刷新的订阅，且给原生传入设置的超时', async () => {
  const remote = {kind: 'subscription', autoUpdateEnabled: false, createdAt: new Date().toISOString()};
  const first = {...PROFILE, ...remote, id: 'remote-a', url: 'https://example.invalid/a'};
  const second = {...PROFILE, ...remote, id: 'remote-b', url: 'https://example.invalid/b'};
  const native = host({version: 1, preferences: {...initialPreferences(), subscriptionTimeout: 7100}});
  native.records.set('nodex.client.v1', {version: 1, profiles: [first, PROFILE, second], activeProfileId: first.id});
  native.hooks.set('core.subscriptionDownload', () => ({status: 200, text: CONFIG, headers: {}}));
  try {
    await native.client.initialize();
    await until(() => native.client.getState().profiles.filter(profile => profile.lastCheckAt).length === 2);
    await native.client.initialize();
    assert.deepEqual(native.calls.filter(call => call.method === 'core.subscriptionDownload').map(({payload}) =>
      [payload.url, payload.route, payload.timeout]), [[first.url, 'direct', 7100], [second.url, 'direct', 7100]]);
    assert.equal(native.calls.some(call => call.method === 'core.start'), false);
  } finally {native.client.dispose();}
});

for (const platform of ['windows', 'macos', 'linux']) test(`${platform} 自动更新只安装验证通过的包，下载期间关闭开关后禁止后台安装`, async () => {
  for (const scenario of ['verified', 'unverified', 'turnedOff'] as const) {
    const native = host(undefined, platform);
    let resume: ((value: unknown) => void) | undefined;
    native.hooks.set('updates.check', () => ({available: true, verified: true}));
    native.hooks.set('updates.download', () => scenario === 'turnedOff' ? new Promise(resolve => {resume = resolve;}) : {verified: scenario === 'verified'});
    native.hooks.set('updates.install', () => ({started: true}));
    try {
      await native.client.initialize();
      if (scenario === 'turnedOff') {
        await until(() => !!resume);
        await native.client.command('saveSettings', {patch: {autoUpdateApp: false}});
        assert.equal(native.client.getState().settings?.autoUpdateApp, false);
        resume!({verified: true});
      }
      const status = {verified: 'installing', unverified: 'error', turnedOff: 'ready'}[scenario];
      await until(() => native.client.getState().update?.status === status);
      await new Promise(setImmediate);
      assert.deepEqual(native.calls.filter(call => call.method === 'updates.install').map(call => call.payload),
        scenario === 'verified' ? [{automatic: true}] : []);
      assert.equal(native.client.getState().alerts?.length ?? 0, 0);
      if (scenario === 'turnedOff') {
        await native.client.command('checkAppUpdateOnResume');
        assert.equal(native.calls.filter(call => call.method === 'updates.check').length, 1);
        await native.client.command('installUpdate');
        assert.equal(native.calls.filter(call => call.method === 'updates.download').length, 1);
        assert.deepEqual(native.calls.filter(call => call.method === 'updates.install').map(call => call.payload), [{}]);
      }
    } finally {native.client.dispose();}
  }
});

for (const platform of ['windows', 'macos', 'linux']) test(`${platform} 开启自动更新立即检查，结果返回前关闭开关不再下载`, async () => {
  const native = host({version: 1, preferences: {...initialPreferences(platform), autoUpdateApp: false}}, platform);
  let finishCheck!: (value: unknown) => void;
  native.hooks.set('updates.check', () => new Promise(resolve => {finishCheck = resolve;}));
  const save = (autoUpdateApp: boolean) => native.client.command('saveSettings', {patch: {autoUpdateApp}});
  try {
    await native.client.initialize();
    await save(true);
    await until(() => !!finishCheck);
    assert.equal(native.client.getState().update?.status, 'checking');
    await save(false);
    finishCheck({available: true, verified: true});
    await new Promise(setImmediate);
    assert.equal(native.client.getState().update?.status, 'available');
    assert.deepEqual(native.calls.filter(call => call.method.startsWith('updates.')).map(call => call.method), ['updates.check']);
    const saved = native.records.get(PREFERENCES_KEY) as {preferences: {autoUpdateApp: boolean}};
    assert.equal(saved.preferences.autoUpdateApp, false);
  } finally {native.client.dispose();}
});

test('本地设置与ready不等运行宿主；snapshot失败保留独立错误且不阻断设置页', async () => {
  const native = host({version: 1, preferences: {...initialPreferences(), testTimeout: 8000}});
  let release!: (value: unknown) => void;
  native.hooks.set('core.snapshot', () => new Promise(resolve => {release = resolve;}));
  native.hooks.set('settings.sync', () => fail('运行服务不可达'));
  native.hooks.set('settings.get', () => {assert.fail('不能向运行宿主读取页面设置');});
  await native.client.initialize();
  assert.equal(native.client.getState().ready, true);
  assert.equal(native.client.getState().settings?.testTimeout, 8000);
  assert.equal(native.client.getState().coreObserved, undefined);
  assert.equal(native.client.getState().coreLoading, true);
  await native.client.command('loadSettings'); // 即使检查队列失败/忙碌，本地仍可重读。
  assert.equal(native.client.getState().settingsError, undefined);
  release(fail('实际探针读取失败'));
  await until(() => !!native.client.getState().coreError);
  assert.match(native.client.getState().coreError!, /实际探针读取失败/);
  assert.equal(native.client.getState().settings?.testTimeout, 8000);
  assert.equal(native.calls.some(call => call.method === 'settings.get' || call.method === 'settings.legacy.get'), false);
  native.client.dispose();
});

test('只在本地记录与旧文件明确均不存在时创建默认，之后只读本地记录', async () => {
  const native = host(null); await native.client.initialize();
  const stored = native.records.get(PREFERENCES_KEY) as {version: number; preferences: Record<string, unknown>};
  assert.equal(stored.version, 1); assert.equal(stored.preferences.portsConfigured, false);
  assert.equal(stored.preferences.requiresReconnect, undefined);
  assert.equal(stored.preferences.validationLevel, undefined);
  const legacyCount = native.calls.filter(call => call.method === 'settings.legacy.get').length;
  await native.client.command('loadSettings');
  assert.equal(native.calls.filter(call => call.method === 'settings.legacy.get').length, legacyCount);
  assert.equal(native.calls.filter(call => call.method === 'storage.set' && call.payload.key === PREFERENCES_KEY).length, 1);
  native.client.dispose();
});

test('首次稀疏旧应用文件升级可补新字段，原文件/端口意图保留，运行态不持久化', async () => {
  const native = host(null);
  const legacy = {testTimeout: 9000, logLevel: 'error', ports: {mixed: 8090}, _portsConfigured: false, dns: {'ipv6': false}};
  const original = structuredClone(legacy);
  native.hooks.set('settings.legacy.get', () => ({present: true, settings: legacy}));
  await native.client.initialize();
  assert.deepEqual(legacy, original);
  const settings = native.client.getState().settings!;
  assert.equal(settings.testTimeout, 9000); assert.deepEqual(settings.overrides, APPLICATION_OVERRIDE_DEFAULTS);
  assert.equal(settings.subscriptionUserAgent, ''); assert.equal(settings.ports.mixed, 8090);
  assert.equal(settings.portsConfigured, false);
  const stored = native.records.get(PREFERENCES_KEY) as {preferences: Record<string, unknown>};
  assert.equal(stored.preferences._portsConfigured, undefined);
  assert.equal(stored.preferences.requiresReconnect, undefined);
  native.client.dispose();
});

test('旧完整主记录null与覆写缺键迁移应用默认，原始数据不被修改', async () => {
  for (const overrides of [null, {}, {'etag-support': null, 'geo-auto-update': null, 'keep-alive-idle': 0}]) {
    const old = {...initialPreferences(), tcpConcurrent: null, unifiedDelay: null, overrides} as Record<string, unknown>;
    delete old.tun;
    const before = structuredClone(old);
    const native = host({version: 1, preferences: old});
    try {
      await native.client.initialize();
      assert.equal(native.client.getState().settings?.tcpConcurrent, true);
      assert.equal(native.client.getState().settings?.unifiedDelay, true);
      assert.deepEqual(native.client.getState().settings?.overrides, {...APPLICATION_OVERRIDE_DEFAULTS, ...(overrides && 'keep-alive-idle' in overrides ? {'keep-alive-idle': 0} : {})});
      const persisted = native.records.get(PREFERENCES_KEY) as {preferences: Record<string, unknown>};
      assert.deepEqual(persisted.preferences.overrides, native.client.getState().settings?.overrides);
      assert.deepEqual(old, before);
    } finally {native.client.dispose();}
  }
});

test('迁移保留显式false、合法0与自定义值；新默认不能修补损坏主记录', async () => {
  const overrides = {'etag-support': false, 'geodata-loader': 'standard', 'geo-auto-update': false, 'geo-update-interval': 12, 'keep-alive-idle': 0, hosts: {'example.com': '127.0.0.1'}};
  const old = {...initialPreferences(), tcpConcurrent: false, unifiedDelay: false, overrides: {...overrides, 'global-client-fingerprint': 'firefox'}};
  const native = host({version: 1, preferences: old});
  try {
    await native.client.initialize();
    assert.equal(native.client.getState().settings?.tcpConcurrent, false);
    assert.equal(native.client.getState().settings?.unifiedDelay, false);
    assert.deepEqual(native.client.getState().settings?.overrides, overrides);
  } finally {native.client.dispose();}
  for (const broken of [{version: 1, preferences: {...old, overrides: []}}, {version: 1, preferences: {...old, overrides: {...overrides, typo: true}}}, {version: 1, preferences: {...old, testTimeout: 'invalid'}}]) {
    const fixture = host(broken);
    try {
      await fixture.client.initialize();
      assert.ok(fixture.client.getState().settingsError);
      assert.equal(fixture.client.getState().settings, undefined);
      assert.deepEqual(fixture.records.get(PREFERENCES_KEY), broken);
      assert.equal(fixture.calls.some(call => call.method === 'storage.set' && call.payload.key === PREFERENCES_KEY), false);
    } finally {fixture.client.dispose();}
  }
});

test('坏主记录或读取失败不会退回旧文件/默认，也不被窗口命令清掉专属错误', async () => {
  for (const record of [{}, {version: 2, preferences: initialPreferences()}, {version: 1, preferences: {...initialPreferences(), requiresReconnect: false}}]) {
    const native = host(record); await native.client.initialize();
    assert.ok(native.client.getState().settingsError); assert.equal(native.client.getState().settings, undefined);
    await native.client.command('window.state');
    assert.ok(native.client.getState().settingsError);
    assert.deepEqual(native.records.get(PREFERENCES_KEY), record);
    assert.equal(native.calls.some(call => call.method === 'settings.legacy.get' || call.method === 'storage.set' && call.payload.key === PREFERENCES_KEY), false);
    native.client.dispose();
  }
  const native = host();
  native.hooks.set('storage.get', input => input.key === PREFERENCES_KEY ? fail('本地读取没有权限') : undefined);
  await native.client.initialize();
  assert.match(native.client.getState().settingsError!, /本地读取没有权限/);
  assert.equal(native.calls.some(call => call.method === 'settings.legacy.get'), false);
  native.client.dispose();
});

test('迁移读取/落盘失败均保留旧文件且不提交候选，修复后可重试恢复', async () => {
  const native = host(null);
  native.hooks.set('settings.legacy.get', () => fail('旧文件损坏'));
  await native.client.initialize();
  assert.match(native.client.getState().settingsError!, /旧文件损坏/); assert.equal(native.records.get(PREFERENCES_KEY), null);
  const legacy = {logLevel: 'debug', _portsConfigured: true};
  native.hooks.set('settings.legacy.get', () => ({present: true, settings: legacy}));
  native.hooks.set('storage.set', input => input.key === PREFERENCES_KEY ? fail('写入失败') : undefined);
  await native.client.command('loadSettings');
  assert.equal(native.client.getState().settings, undefined); assert.equal(native.records.get(PREFERENCES_KEY), null);
  native.hooks.delete('storage.set'); await native.client.command('loadSettings');
  assert.equal(native.client.getState().settings?.logLevel, 'debug'); assert.equal(native.client.getState().settingsError, undefined);
  assert.deepEqual(legacy, {logLevel: 'debug', _portsConfigured: true});
  native.client.dispose();
});

test('本地保存失败保留最后成功设置、草稿参数和记录，不发送新偏好检查', async () => {
  const native = host(); await native.client.initialize();
  await until(() => native.client.getState().settingsSyncState === 'synced');
  const old = structuredClone(native.records.get(PREFERENCES_KEY));
  native.hooks.set('storage.set', input => input.key === PREFERENCES_KEY ? fail('磁盘不可写') : undefined);
  const draft = {testTimeout: 8000, subscriptionUserAgent: 'LocalDraft/1'};
  await native.client.command('saveSettings', {patch: draft});
  assert.match(native.client.getState().settingsError!, /磁盘不可写/);
  assert.equal(native.client.getState().settings?.testTimeout, 5000);
  assert.deepEqual(native.records.get(PREFERENCES_KEY), old);
  assert.deepEqual(draft, {testTimeout: 8000, subscriptionUserAgent: 'LocalDraft/1'});
  assert.equal(native.calls.some(call => call.method === 'settings.sync' && call.payload.settings.testTimeout === 8000), false);
  assert.equal(native.calls.some(call => call.method === 'core.start' || call.method === 'core.stop'), false);
  native.client.dispose();
});

test('本地保存成功但检查失败仍是保存成功；阻断新启动并保留已有连接，重试不信任宿主设置回包', async () => {
  const native = host(); native.setCore({...native.core(), state: 'running', generation: 7, revision: PROFILE.revision});
  native.hooks.set('settings.sync', () => fail('检查服务暂不可用'));
  await native.client.initialize(); await until(() => !!native.client.getState().settingsSyncError);
  await native.client.command('saveSettings', {patch: {testTimeout: 8000}});
  await until(() => !!native.client.getState().settingsSyncError);
  assert.equal(native.client.getState().error, undefined);
  assert.equal(native.client.getState().settings?.testTimeout, 8000);
  await native.client.command('window.state'); assert.ok(native.client.getState().settingsSyncError);
  await native.client.command('start');
  assert.match(native.client.getState().error!, /检查失败/);
  assert.equal(native.calls.some(call => call.method === 'core.start' || call.method === 'core.stop' || call.method === 'core.validate'), false);
  assert.equal(native.core().generation, 7);
  native.hooks.set('settings.sync', () => ({settings: {...initialPreferences(), testTimeout: 1000}, requiresReconnect: true, validationLevel: 'structure'}));
  await native.client.command('validateProfileConfig', {id: PROFILE.id, content: CONFIG});
  assert.equal(native.client.getState().profileValidation?.valid, true);
  assert.equal(native.client.getState().settings?.testTimeout, 8000);
  assert.equal(native.client.getState().settingsRequiresReconnect, true);
  assert.equal(native.client.getState().settingsSyncError, undefined);
  assert.equal(native.core().generation, 7); native.client.dispose();
});

test('运行中只在内核要求重连时自动应用设置，失败保留旧连接和本地设置', async () => {
  for (const rejected of [false, true]) {
    const native = host();
    native.setCore({...native.core(), state: 'running', generation: 7, revision: PROFILE.revision});
    native.hooks.set('settings.sync', ({settings}) => ({
      settings, instanceId: native.core().instanceId, validationLevel: 'structure',
      requiresReconnect: settings.ports.mixed === 7901 && native.core().generation === 7,
    }));
    if (rejected) native.hooks.set('core.start', () => fail('监听端口不可用'));
    try {
      await native.client.initialize();
      await until(() => native.client.getState().settingsSyncState === 'synced');
      await native.client.command('applySettings');
      const starts = () => native.calls.filter(call => call.method === 'core.start');
      assert.equal(starts().length, 0);

      await native.client.command('saveSettings', {patch: {testTimeout: 8000}});
      await until(() => native.client.getState().settingsSyncState === 'synced');
      assert.equal(native.client.getState().settingsRequiresReconnect, false);
      assert.equal(starts().length, 0);

      await native.client.command('saveSettings', {entry: {section: 'ports', key: 'mixed', value: 7901}});
      await until(() => {
        const state = native.client.getState();
        return rejected ? !!state.settingsSyncError : state.core.generation === 8 && state.settingsRequiresReconnect === false;
      });
      assert.equal(starts().length, 1);
      assert.equal(starts()[0].payload.confirmReconnect, true);
      assert.equal(starts()[0].payload.refreshRevision, PROFILE.revision);
      assert.equal(native.client.getState().core.state, 'running');
      assert.equal(native.client.getState().core.generation, rejected ? 7 : 8);
      assert.equal(native.client.getState().core.revision, PROFILE.revision);
      assert.equal(native.client.getState().settings?.ports.mixed, 7901);
      const saved = native.records.get(PREFERENCES_KEY) as {preferences: ReturnType<typeof initialPreferences>};
      assert.equal(saved.preferences.ports.mixed, 7901);
      assert.equal(native.client.getState().pendingActivation, undefined);
      assert.equal(native.calls.some(call => call.method === 'core.stop'), false);
      if (rejected) assert.match(native.client.getState().settingsSyncError!, /自动应用失败.*监听端口不可用/);
      else assert.equal(native.client.getState().settingsSyncError, undefined);
    } finally {native.client.dispose();}
  }
});

test('慢旧检查不阻塞本地读写，跨实例迟到失败不能把新偏好/状态回滚', async () => {
  const native = host(); let release!: (value: unknown) => void, count = 0;
  native.hooks.set('settings.sync', input => ++count === 1 ? new Promise(resolve => {release = resolve;}) : {settings: input.settings, requiresReconnect: true, validationLevel: 'structure'});
  await native.client.initialize(); await until(() => !!release);
  await native.client.command('saveSettings', {patch: {testTimeout: 7000}});
  await native.client.command('loadSettings');
  assert.equal(native.client.getState().settings?.testTimeout, 7000);
  assert.notEqual(native.client.getState().settingsSyncState, 'synced');
  native.setCore({...native.core(), instanceId: 'core-two', generation: 0});
  await native.client.command('refreshSnapshot');
  release(fail('旧实例的迟到失败'));
  await until(() => native.client.getState().settingsSyncState === 'synced');
  assert.equal(native.client.getState().settings?.testTimeout, 7000);
  assert.equal(native.client.getState().settingsRequiresReconnect, true);
  assert.equal(native.client.getState().settingsSyncError, undefined);
  assert.equal(native.calls.filter(call => call.method === 'settings.sync').at(-1)!.payload.settings.testTimeout, 7000);
  assert.equal(native.client.getState().core.state, 'stopped');
  assert.equal(native.calls.some(call => call.method === 'core.start'), false);
  native.client.dispose();
});

test('开始前等待已发起的本地落盘，校验期间偏好变化必须重新检查后再启动', async () => {
  const native = host(); await native.client.initialize();
  await until(() => native.client.getState().settingsSyncState === 'synced');
  let write!: (value: unknown) => void;
  native.hooks.set('storage.set', input => input.key === PREFERENCES_KEY ? new Promise(resolve => {write = resolve;}) : undefined);
  const saving = native.client.command('saveSettings', {patch: {testTimeout: 9000}});
  await until(() => !!write);
  let mirrorTimeout = 0, startedTimeout = 0, checked = 0, validate!: (value: unknown) => void;
  native.hooks.set('settings.sync', input => {mirrorTimeout = input.settings.testTimeout; return {settings: input.settings, requiresReconnect: false, validationLevel: 'structure'};});
  native.hooks.set('core.validate', () => ++checked === 1 ? new Promise(resolve => {validate = resolve;}) : {valid: true});
  native.hooks.set('core.start', () => {startedTimeout = mirrorTimeout; return undefined;});
  const starting = native.client.command('start');
  assert.equal(native.calls.some(call => call.method === 'core.start'), false);
  write(undefined); await saving; await until(() => !!validate);
  native.hooks.delete('storage.set'); await native.client.command('saveSettings', {patch: {testTimeout: 10000}});
  validate({valid: true}); await starting;
  assert.equal(startedTimeout, 10000); assert.ok(checked >= 2);
  const sequence = native.calls.filter(call => ['settings.sync', 'core.validate', 'core.start'].includes(call.method)).map(call => call.method);
  assert.equal(sequence.at(-1), 'core.start'); assert.equal(sequence.at(-2), 'core.validate');
  assert.equal(native.calls.some(call => call.method === 'core.stop'), false);
  native.client.dispose();
});

test('新内核冷启动只同步偏好并提交一次完整配置；已命中的预选和已保存的订阅不需重读或重写', async () => {
  const native = host();
  const profile = {...PROFILE, customOverride: 'mixed-port: 7901\n'};
  native.records.set('nodex.client.v1', {version: 1, profiles: [profile], activeProfileId: profile.id,
    profileSelections: {[profile.id]: {Proxy: 'Test'}}});
  native.setCore({...native.core(), capabilities: {startValidatesProfile: true}});
  try {
    await native.client.initialize();
    await until(() => native.client.getState().settingsSyncState === 'synced');
    native.calls.length = 0;
    const active = native.client.getState().profiles[0];
    let finishStart!: () => void;
    native.hooks.set('core.start', input => new Promise(resolve => {
      assert.equal(input.config, profile.config);
      assert.equal(input.customOverride, profile.customOverride);
      assert.equal(input.confirmReconnect, false);
      finishStart = () => {
        native.setCore({...native.core(), state: 'running', generation: 1, revision: profile.revision,
          groups: [{name: 'Proxy', type: 'Selector', now: 'Test', all: ['Test']}]});
        resolve(native.core());
      };
    }));
    const starting = native.client.command('start');
    await until(() => !!finishStart);
    assert.equal(native.client.getState().busy.start, true);
    assert.equal(native.client.getState().core.state, 'stopped');
    finishStart();
    await starting;
    assert.equal(native.client.getState().core.state, 'running');
    assert.equal(native.client.getState().profiles[0], active);
    assert.equal(native.client.getState().core.groups[0].now, 'Test');
    assert.deepEqual(native.calls.map(call => call.method), ['settings.sync', 'core.start']);
  } finally {native.client.dispose();}
});

test('新宿主启动拒绝不提交候选，旧宿主或刚切换的宿主仍先确认支持自定义覆写', async () => {
  for (const service of ['能力匹配', '旧版内核', '已替换内核']) {
    const supportsStartValidation = service !== '旧版内核';
    const directStart = service === '能力匹配';
    const native = host();
    const candidate = {...PROFILE, revision: 'pending', customOverride: 'mixed-port: 7901\n'};
    native.records.set('nodex.client.v1', {version: 1, profiles: [PROFILE], activeProfileId: PROFILE.id,
      pendingActivation: {profileId: PROFILE.id, reason: '手动编辑'}, pendingCandidates: {[PROFILE.id]: candidate}});
    native.setCore({...native.core(), capabilities: {startValidatesProfile: supportsStartValidation}});
    try {
      await native.client.initialize();
      await until(() => native.client.getState().settingsSyncState === 'synced');
      const pending = () => (native.records.get('nodex.client.v1') as {pendingCandidates: Record<string, SubscriptionProfile>}).pendingCandidates[PROFILE.id];
      assert.equal(pending().revision, candidate.revision);
      assert.equal(native.client.getState().profiles[0].revision, PROFILE.revision);
      assert.equal(native.calls.some(call => call.method === 'core.start'), false);
      native.calls.length = 0;
      if (service === '已替换内核') native.hooks.set('settings.sync', () => ({instanceId: 'core-two', requiresReconnect: false, validationLevel: 'structure'}));
      native.hooks.set('core.start', () => fail('监听失败'));
      await native.client.command('start');
      assert.equal(native.client.getState().core.state, 'stopped');
      assert.equal(native.client.getState().profiles[0].revision, PROFILE.revision);
      assert.equal(native.client.getState().pendingActivation, undefined);
      assert.equal(pending().revision, candidate.revision);
      assert.equal(pending().customOverride, candidate.customOverride);
      assert.match(native.client.getState().error!, directStart ? /监听失败/ : /不支持订阅覆写/);
      assert.equal(native.calls.filter(call => call.method === 'core.start').length, directStart ? 1 : 0);
      assert.equal(native.calls.filter(call => call.method === 'core.validate').length, directStart ? 0 : 1);
    } finally {native.client.dispose();}
  }
});

test('受理回包没有运行快照时仍核实状态，第一次观测失败也不丢弃待启动配置', async () => {
  const native = host();
  const candidate = {...PROFILE, revision: 'pending'};
  native.records.set('nodex.client.v1', {version: 1, profiles: [PROFILE], activeProfileId: PROFILE.id,
    pendingActivation: {profileId: PROFILE.id, reason: '手动编辑'}, pendingCandidates: {[PROFILE.id]: candidate}});
  native.setCore({...native.core(), capabilities: {startValidatesProfile: true}});
  try {
    await native.client.initialize();
    await until(() => native.client.getState().settingsSyncState === 'synced');
    native.hooks.set('core.start', () => ({state: 'starting'}));
    native.hooks.set('core.snapshot', () => fail('暂时不可读取'));
    await native.client.command('start');
    assert.equal(native.client.getState().core.state, 'stopped');
    assert.equal(native.client.getState().profiles[0].revision, PROFILE.revision);
    native.hooks.delete('core.snapshot');
    native.setCore({...native.core(), state: 'running', generation: 1, revision: candidate.revision});
    await native.client.command('refreshSnapshot');
    assert.equal(native.client.getState().profiles[0].revision, candidate.revision);
    assert.equal(native.client.getState().pendingActivation, undefined);
  } finally {native.client.dispose();}
});

test('冷启动期间旧轮询与异步偏好保存均不覆盖实际使用的设置和新运行状态', async () => {
  const native = host();
  native.setCore({...native.core(), capabilities: {startValidatesProfile: true}});
  try {
    await native.client.initialize();
    await until(() => native.client.getState().settingsSyncState === 'synced');
    const stopped = structuredClone(native.core());
    let releasePoll!: (state: typeof stopped) => void, releaseWrite!: () => void;
    native.hooks.set('core.snapshot', () => new Promise(resolve => {releasePoll = resolve;}));
    const oldPoll = native.client.command('refreshSnapshot');
    await until(() => !!releasePoll);
    native.hooks.set('storage.set', input => input.key === PREFERENCES_KEY ? new Promise(resolve => {releaseWrite = () => resolve(undefined);}) : undefined);
    const saving = native.client.command('saveSettings', {patch: {testTimeout: 9000}});
    await until(() => !!releaseWrite);
    native.calls.length = 0;
    const starting = native.client.command('start');
    assert.equal(native.calls.some(call => call.method === 'core.start'), false);
    releaseWrite();
    await Promise.all([saving, starting]);
    assert.equal(native.client.getState().core.state, 'running');
    assert.equal(native.calls.filter(call => call.method === 'settings.sync').at(-1)?.payload.settings.testTimeout, 9000);
    assert.equal(native.calls.some(call => call.method === 'core.validate'), false);
    releasePoll(stopped);
    await oldPoll;
    assert.equal(native.client.getState().core.state, 'running');
    assert.equal(native.client.getState().core.generation, 1);
  } finally {native.client.dispose();}
});
