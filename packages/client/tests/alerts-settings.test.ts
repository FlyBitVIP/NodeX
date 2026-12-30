import assert from 'node:assert/strict';
import test from 'node:test';
import {APPLICATION_OVERRIDE_DEFAULTS, INITIAL_CORE, type CoreSnapshot, type NativeTransport} from '@nodex/contracts';
import {createClient} from '../src/index';
import {applicationPreferences, initialPreferences, migrateLegacyPreferences, PREFERENCES_KEY} from '../src/preferences';
import {settingsPatch} from '../src/management';

async function fixture(stored: unknown = {version: 1, preferences: initialPreferences()}, pollIntervalMs = 0) {
  let core: CoreSnapshot = {...structuredClone(INITIAL_CORE), instanceId: 'isolated-instance'};
  const storage = new Map<string, unknown>([[PREFERENCES_KEY, stored]]), calls: Array<{method: string; payload: Record<string, unknown>}> = [];
  const hooks = new Map<string, (payload: Record<string, unknown>) => unknown>();
  const client = createClient({async invoke(method, raw) {
    const payload = JSON.parse(raw); calls.push({method, payload});
    if (hooks.has(method)) return JSON.stringify(await hooks.get(method)!(payload));
    let data: unknown = {};
    if (method === 'storage.get') data = {value: storage.get(payload.key) ?? null};
    if (method === 'storage.set') storage.set(payload.key, structuredClone(payload.value));
    if (method === 'settings.legacy.get') data = {present: false};
    if (method === 'settings.sync') data = {settings: payload.settings, requiresReconnect: false, validationLevel: 'structure'};
    if (method === 'core.snapshot') data = core;
    if (method === 'core.validate') data = {valid: true};
    if (method === 'core.start') {core = {...core, state: 'running', generation: core.generation + 1, revision: String(payload.revision)}; data = core;}
    if (method === 'core.stop') {core = {...core, state: 'stopped'}; data = core;}
    if (method === 'links.poll') data = [];
    return JSON.stringify({ok: true, data});
  }} satisfies NativeTransport, {pollIntervalMs, autoUpdateIntervalMs: 0});
  await client.initialize(); await new Promise<void>(resolve => setImmediate(resolve));
  return {client, storage, hooks, calls, setCore: (value: Partial<CoreSnapshot>) => {core = {...core, ...value};}};
}

test('警告与真实错误独立排队；信息不弹警告，确认和报告不清掉真实操作error', async () => {
  const {client} = await fixture();
  await client.command('setMode', {mode: 'invalid'}); const actualError = client.getState().error;
  await client.command('reportAlert', {level: 'warning', message: '明确的本地警告'});
  const queue = client.getState().alerts!; assert.equal(queue.length, 2); assert.equal(queue[0].level, 'error'); assert.equal(queue[1].level, 'warning');
  assert.equal(client.getState().error, actualError);
  await client.command('reportAlert', {level: 'warning', message: '明确的本地警告'}); assert.equal(client.getState().alerts?.length, 2);
  await client.command('dismissAlert', {id: queue[0].id}); assert.equal(client.getState().error, actualError); assert.equal(client.getState().alerts?.length, 1);
  await client.command('clearError'); assert.equal(client.getState().alerts?.length, 1);
  await client.command('saveSettings', {patch: {testTimeout: 6000}}); assert.equal(client.getState().noticeLevel, 'info'); assert.equal(client.getState().alerts?.length, 1);
  await assert.rejects(client.command('reportAlert', {level: 'info', message: '普通信息'}));
  client.dispose();
});

test('旧服务的套接字错误在弹窗内显示中文，保留端口、原始错误状态和有用的配置详情', async () => {
  const {client, hooks} = await fixture();
  try {
    const prefix = '本地 7890 端口不可用：';
    const raw = prefix + 'listen tcp 0.0.0.0:7890: bind: Only one usage of each socket address (protocol/network address/port) is normally permitted.';
    await client.command('addProfile', {content: 'proxies: [{name: A, type: http, server: 127.0.0.1, port: 1}]'});
    hooks.set('core.start', () => ({ok: false, error: {code: 'PORT_IN_USE', message: raw}}));
    await client.command('start');
    assert.equal(client.getState().error, raw);
    assert.equal(client.getState().alerts?.[0].message, prefix + '端口已被占用，请更换端口或关闭占用它的程序');

    await client.command('reportAlert', {level: 'error', message: prefix + 'listen tcp [::]:7890: bind: address already in use'});
    assert.equal(client.getState().alerts?.length, 1);
    const report = async (message: string) => {
      await client.command('reportAlert', {level: 'warning', message});
      return client.getState().alerts?.at(-1)?.message;
    };
    assert.equal(await report('读取系统代理失败：Access is denied.'), '读取系统代理失败：系统拒绝访问，请检查权限');
    assert.equal(await report('DNS TCP 绑定失败：listen tcp [::1]:1053: bind: address already in use'), 'DNS TCP 绑定失败：[::1]:1053，端口已被占用，请更换端口或关闭占用它的程序');
    assert.equal(await report('更新失败：context deadline exceeded。原订阅继续使用。'), '更新失败：连接超时，请稍后重试。原订阅继续使用。');
    const configMessage = '第 12 行 YAML 配置错误：proxy-groups[0].name';
    assert.equal(await report(configMessage), configMessage);
  } finally {client.dispose();}
});

test('持续coreError恢复前确认后不重复弹，恢复后再故障会产生新id', async () => {
  const {client, hooks} = await fixture(undefined, 5);
  try {
    hooks.set('core.snapshot', () => ({ok: false, error: {code: 'UNAVAILABLE', message: '相同的连接故障'}}));
    await new Promise(resolve => setTimeout(resolve, 25));
    const first = client.getState().alerts!.find(alert => alert.message === '相同的连接故障')!; assert.ok(first);
    await client.command('dismissAlert', {id: first.id}); await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(client.getState().alerts?.some(alert => alert.message === first.message), false);
    hooks.delete('core.snapshot'); await new Promise(resolve => setTimeout(resolve, 20));
    hooks.set('core.snapshot', () => ({ok: false, error: {code: 'UNAVAILABLE', message: first.message}}));
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(client.getState().alerts?.some(alert => alert.message === first.message && alert.id > first.id));
  } finally {client.dispose();}
});

test('成功启停不产生成功notice；端口实际退让按实例和代次只警告一次', async () => {
  const {client, setCore} = await fixture();
  const content = 'proxies: [{name: A, type: http, server: 127.0.0.1, port: 1}]\nproxy-groups: [{name: Proxy, type: select, proxies: [A]}]\nrules: ["MATCH,Proxy"]\n';
  await client.command('addProfile', {content}); await client.command('start');
  assert.equal(client.getState().notice, undefined); await client.command('stop'); assert.equal(client.getState().notice, undefined);
  setCore({state: 'running', generation: 2, port: 7891, portFallback: {requested: 7890, actual: 7891}});
  await client.command('refreshSnapshot'); const first = client.getState().alerts!.find(alert => /7890.*7891/.test(alert.message))!;
  assert.ok(first); assert.equal(first.level, 'warning'); await client.command('dismissAlert', {id: first.id});
  await client.command('refreshSnapshot'); assert.equal(client.getState().alerts?.some(alert => /7890.*7891/.test(alert.message)), false);
  setCore({generation: 3}); await client.command('refreshSnapshot'); assert.ok(client.getState().alerts?.some(alert => /7890.*7891/.test(alert.message)));
  client.dispose();
});

test('旧主记录移除退役覆写并补新默认，保留常规UA和显式false；坏记录不会被默认覆盖', async () => {
  const previous = {...initialPreferences(), tcpConcurrent: false, unifiedDelay: null, subscriptionUserAgent: 'OwnedSub/2', overrides: {'global-ua': 'OldOverride/1', 'external-controller': '127.0.0.1:9090', secret: 'old-controller-secret', 'external-controller-cors': {}, 'keep-alive-idle': 0}} as Record<string, unknown>;
  delete previous.tun;
  const {client, storage, calls} = await fixture({version: 1, preferences: previous});
  assert.equal(client.getState().settings?.subscriptionUserAgent, 'OwnedSub/2'); assert.equal(client.getState().settings?.tcpConcurrent, false); assert.equal(client.getState().settings?.unifiedDelay, true);
  assert.deepEqual(client.getState().settings?.overrides, {...APPLICATION_OVERRIDE_DEFAULTS, 'keep-alive-idle': 0}); assert.equal(client.getState().settings?.tun, null);
  assert.equal(JSON.stringify(storage.get(PREFERENCES_KEY)).includes('old-controller-secret'), false);
  assert.equal(calls.some(call => call.method === 'settings.get' || call.method === 'settings.set'), false); client.dispose();
  const broken = {version: 1, preferences: {...initialPreferences(), overrides: {'unknown-key': true}}};
  const failed = await fixture(broken); assert.ok(failed.client.getState().settingsError); assert.deepEqual(failed.storage.get(PREFERENCES_KEY), broken); failed.client.dispose();
});

test('全新与旧稀疏未设置项采用新应用默认，明确关闭及自定义值不变', () => {
  assert.equal(initialPreferences().tcpConcurrent, true); assert.equal(initialPreferences().unifiedDelay, true);
  const legacy = migrateLegacyPreferences({logLevel: 'warning'}); assert.equal(legacy.tcpConcurrent, true); assert.equal(legacy.unifiedDelay, true);
  assert.deepEqual(legacy.overrides, APPLICATION_OVERRIDE_DEFAULTS);
  const explicit = migrateLegacyPreferences({tcpConcurrent: false, unifiedDelay: false, overrides: {'geo-auto-update': false, 'keep-alive-idle': 0, 'global-client-fingerprint': 'safari'}});
  assert.equal(explicit.tcpConcurrent, false); assert.equal(explicit.unifiedDelay, false);
  assert.deepEqual(explicit.overrides, {...APPLICATION_OVERRIDE_DEFAULTS, 'geo-auto-update': false, 'keep-alive-idle': 0});
  assert.equal(applicationPreferences({...initialPreferences(), tcpConcurrent: false, unifiedDelay: false}).unifiedDelay, false);
});

test('TUN只接受公开参数，false保留、空继承；13字段同步完整偏好且不能通过覆写开控制器或重复UA', async () => {
  const {client, calls} = await fixture();
  const tun = {stack: 'mixed', mtu: 1400, autoRoute: false, autoDetectInterface: true, strictRoute: false, dnsHijack: ['any:53', '[::1]:53']};
  await client.command('saveSettings', {patch: {tun}}); await client.command('validateProfileConfig', {id: 'missing', content: 'none'});
  assert.deepEqual(client.getState().settings?.tun, tun);
  await new Promise<void>(resolve => setImmediate(resolve)); assert.deepEqual((calls.filter(call => call.method === 'settings.sync').at(-1)!.payload.settings as Record<string, unknown>).tun, tun);
  assert.deepEqual(settingsPatch({tun: {stack: null, dnsHijack: [], strictRoute: false}}).tun, {strictRoute: false});
  assert.deepEqual(settingsPatch({tun: {dnsHijack: ['udp://127.0.0.1:53', 'tcp://any:53']}}).tun, {dnsHijack: ['udp://127.0.0.1:53', 'tcp://any:53']});
  for (const value of [{enable: true}, {device: 'wrong'}, {fd: 2}, {mtu: 9001}, {dnsHijack: ['https://127.0.0.1:53']}, {dnsHijack: ['example.com:53']}]) assert.throws(() => settingsPatch({tun: value}));
  for (const key of ['global-client-fingerprint', 'global-ua', 'external-controller', 'secret', 'external-controller-cors']) assert.throws(() => settingsPatch({overrides: {[key]: 'not-allowed'}}));
  client.dispose();
});

test('打开日志目录须由系统真实确认，失败入错误队列且不触及核心生命周期', async () => {
  const {client, hooks, calls} = await fixture();
  hooks.set('platform.openLogsFolder', () => ({ok: true, data: {opened: true}})); await client.command('openLogsFolder'); assert.equal(client.getState().error, undefined);
  hooks.set('platform.openLogsFolder', () => ({ok: true, data: {}})); await client.command('openLogsFolder');
  assert.match(client.getState().error!, /未确认打开/); assert.ok(client.getState().alerts?.some(alert => /未确认打开/.test(alert.message)));
  assert.equal(calls.some(call => ['core.start', 'core.stop', 'core.mode', 'core.tun', 'core.systemProxy'].includes(call.method)), false); client.dispose();
});
