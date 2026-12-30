import assert from 'node:assert/strict';
import test from 'node:test';
import {defaultServiceSettings, GLOBAL_ROUTING_ID, INITIAL_CORE, type CoreSnapshot, type NativeTransport, type SubscriptionProfile} from '@nodex/contracts';
import {createClient} from '../src/index';
import {decodeBackup, encodeBackup, type BackupConfig} from '../src/config-backup';
import {initialPreferences, PREFERENCES_KEY} from '../src/preferences';
import {SERVICE_SETTINGS_KEY} from '../src/services';

const CLIENT = 'nodex.client.v1';
const config = 'proxies: [{name: 节点, type: ss, server: example.test, port: 443, cipher: aes-128-gcm, password: demo}]\nproxy-groups: [{name: Policy, type: select, proxies: [节点]}]\nrules: ["DOMAIN,example.test,Policy", "MATCH,DIRECT"]\n';
const profile: SubscriptionProfile = {id: 'new', kind: 'subscription', name: '新订阅', config, rawContent: config,
  url: 'https://example.test/sub-secret', revision: 'revision-new', createdAt: '2025-10-01T10:00:00.000Z',
  customOverride: 'mode: rule', autoUpdateHours: 6, autoUpdateEnabled: false,
  finalRuleDisables: [JSON.stringify(['订阅', 'DOMAIN,example.test,Policy', 0])]};
const session = {baseUrl: 'https://panel.example.test/', accessToken: 'local-credentials-only',
  refreshToken: 'local-refresh-only', expiresAt: '2099-10-15T00:00:00.000Z', user: {id: 72}};
const incoming: BackupConfig = {client: {theme: 'light', nodeDisplayMode: 'compact', appearance: {accentColor: '#91ABDD', backgroundOpacity: .4, backgroundFit: 'stretch'},
  profiles: [profile], activeProfileId: profile.id, profileSelections: {new: {Policy: '节点'}}, globalOverride: 'udp: true'},
  preferences: {...initialPreferences(), testTimeout: 8000}, services: {...defaultServiceSettings(), disabled: ['youtube']},
  startup: true, trafficRetentionDays: 25, mitmHosts: ['example.test'],
  background: {base64: 'eA==', extension: 'png', name: '壁纸.png'}};

test('旧配置备份没有启动页时采用首页，已设置的启动页随备份保留', () => {
  const stored = JSON.parse(encodeBackup({...incoming, preferences: {...incoming.preferences, startupPage: 'nodes'}}));
  assert.equal(decodeBackup(JSON.stringify(stored)).preferences.startupPage, 'nodes');
  delete stored.preferences.startupPage;
  assert.equal(decodeBackup(JSON.stringify(stored)).preferences.startupPage, 'home');
});

test('备份恢复保留订阅名称来源，也兼容没有记录来源的旧备份', () => {
  for (const nameEdited of [true, false, undefined]) {
    const data = encodeBackup({...incoming, client: {...incoming.client, profiles: [{...profile, nameEdited}]}});
    assert.equal(decodeBackup(data).client.profiles[0].nameEdited, nameEdited);
  }
});

function mockBackupHost() {
  const oldProfile = {...profile, id: 'old', name: '旧订阅', revision: 'revision-old'};
  const records = new Map<string, unknown>([
    [CLIENT, {version: 1, profiles: [oldProfile], activeProfileId: oldProfile.id, session, theme: 'dark'}],
    [PREFERENCES_KEY, {version: 1, preferences: {...initialPreferences(), updateSubscriptionsOnStartup: false}}],
    [SERVICE_SETTINGS_KEY, {version: 1, settings: defaultServiceSettings()}],
  ]);
  let core: CoreSnapshot = {...INITIAL_CORE, state: 'running', revision: oldProfile.revision};
  let retention = 180, startup = false, hosts: string[] = [];
  const nativeImage = {'uri': 'file:///controlled/background.png', name: '壁纸.png'};
  const calls: [string, Record<string, any>][] = [];
  const mock = {failStorage: false, rejectedProfile: false, value: {content: encodeBackup(incoming)} as Record<string, unknown>, exported: ''};
  const transport: NativeTransport = {async invoke(method, raw) {
    const data = JSON.parse(raw) as Record<string, any>;
    calls.push([method, data]);
    const ok = (value?: unknown) => JSON.stringify({ok: true, data: value});
    switch (method) {
      case 'core.snapshot': return ok(core);
      case 'core.validate': return ok({valid: !mock.rejectedProfile, profileOverrideSupported: true, validationSettingsApplied: !!data.validationSettings});
      case 'core.stop': core = {...core, state: 'stopped'}; return ok(core);
      case 'settings.sync': return ok({requiresReconnect: false, validationLevel: 'structure'});
      case 'storage.get': return ok({value: records.get(data.key) ?? null});
      case 'storage.set':
        if (data.key === CLIENT && mock.failStorage) {
          mock.failStorage = false;
          return JSON.stringify({ok: false, error: {code: 'DISK_ERROR', message: 'mock'}});
        }
        records.set(data.key, structuredClone(data.value)); return ok({saved: true});
      case 'links.poll': return ok([]);
      case 'startup.get': return ok({supported: true, enabled: startup});
      case 'startup.set': startup = data.enabled; return ok({supported: true, enabled: startup});
      case 'mitm.get': return ok({supported: true, enabled: false, hosts});
      case 'mitm.configure': hosts = data.hosts; return ok({supported: true, enabled: false, hosts});
      case 'traffic.retention': retention = data.retentionDays;
      case 'traffic.get': return ok({retentionDays: retention, today: '2026-11-20', rows: []});
      case 'configBackup.importFile': return ok(mock.value);
      case 'configBackup.exportFile': mock.exported = data.content; return ok({saved: true});
      case 'configBackup.writeBackground': return ok(nativeImage);
      case 'configBackup.readBackground': return ok({base64: 'eA==', extension: 'png'});
      case 'logs.tail': return ok([{time: '2026-11-20T00:00:00Z', level: 'info', message: 'only on this device'}]);
      default: return ok();
    }
  }};
  const client = createClient(transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  return {client, mock, records, calls};
}

test('导入完整配置替换旧订阅、恢复附加设置，导出保持可移植且不包含会话和日志', async () => {
  const {client, mock, calls, records} = mockBackupHost();
  try {
    await client.initialize();
    await client.command('setNodeSortMode', {mode: 'delay'});
    await client.command('importConfig');
    const state = client.getState();
    assert.equal(state.error, undefined);
    assert.equal(state.notice, '配置已导入');
    assert.equal(state.core.state, 'stopped');
    assert.deepEqual(state.profiles.map(x => x.id), ['new']);
    assert.deepEqual(state.profiles[0].finalRuleDisables, profile.finalRuleDisables);
    assert.equal(state.profiles[0].customOverride, profile.customOverride);
    assert.equal(state.session?.accessToken, session.accessToken);
    assert.equal(state.settings?.testTimeout, 8000);
    assert.equal(calls.find(([method]) => method === 'core.validate')?.[1].validationSettings.testTimeout, 8000);
    assert.equal(state.startup?.enabled, true);
    assert.equal(state.appearance?.background?.uri, 'file:///controlled/background.png');
    assert.equal(state.appearance?.backgroundFit, 'stretch');
    assert.equal(state.nodeSortMode, 'delay');
    assert.equal((records.get(CLIENT) as {nodeSortMode: string}).nodeSortMode, 'delay');
    assert.deepEqual(state.serviceSettings?.disabled, ['youtube']);
    assert.equal(calls.find(([method]) => method === 'traffic.retention')?.[1].retentionDays, 25);
    await client.command('exportConfig');
    assert.equal(client.getState().notice, '配置已导出');
    assert.ok(!mock.exported.includes(session.accessToken));
    assert.ok(!mock.exported.includes('file:///controlled/background.png'));
    assert.ok(!mock.exported.includes('only on this device'));
    const exported = decodeBackup(mock.exported);
    assert.deepEqual(exported.background, incoming.background);
    assert.deepEqual(exported.client.appearance, incoming.client.appearance);
    assert.deepEqual(exported.client.profileSelections, incoming.client.profileSelections);
    assert.equal(exported.client.profiles[0].url, profile.url);
    assert.equal(exported.trafficRetentionDays, 25);
    assert.deepEqual(exported.mitmHosts, ['example.test']);
    assert.ok(!calls.some(([method]) => method.includes('clear')));
  } finally {client.dispose();}
});

test('全局规则独立导出和恢复，兼容旧版备份且不会混入订阅', async () => {
  const {client, mock, calls, records} = mockBackupHost();
  const rules = [{id: 'public', type: 'DOMAIN' as const, value: 'example.test', target: 'DIRECT', enabled: true}];
  try {
    await client.initialize();
    mock.value = {content: encodeBackup({...incoming, client: {...incoming.client, globalRoutingRules: rules}})};
    await client.command('importConfig');
    assert.equal(client.getState().error, undefined);
    assert.match(calls.find(([method]) => method === 'core.validate')?.[1].customOverride, /DOMAIN,example.test,DIRECT/);
    assert.deepEqual((await client.readRoutingRules!(GLOBAL_ROUTING_ID)).rules, rules);
    assert.deepEqual((await client.readRoutingRules!(profile.id)).finalRules?.map(rule => rule.enabled), [true, false, true]);
    await client.command('exportConfig');
    const exported = decodeBackup(mock.exported).client;
    assert.deepEqual(exported.globalRoutingRules, rules);
    assert.equal(exported.profiles[0].routingRules, undefined);
    mock.failStorage = true;
    await assert.rejects(client.saveRoutingRules!(GLOBAL_ROUTING_ID, []));
    assert.deepEqual((await client.readRoutingRules!(GLOBAL_ROUTING_ID)).rules, rules);
    assert.deepEqual((records.get(CLIENT) as typeof exported).globalRoutingRules, rules);
    mock.value = {content: encodeBackup(incoming)};
    await client.command('importConfig');
    assert.equal(client.getState().error, undefined);
    assert.deepEqual((await client.readRoutingRules!(GLOBAL_ROUTING_ID)).rules, []);
  } finally {client.dispose();}
});

test('取消及损坏配置不会停止当前连接或写入任何配置', async () => {
  const {client, mock, calls} = mockBackupHost();
  try {
    await client.initialize();
    const begin = calls.length;
    mock.value = {cancelled: true};
    await client.command('importConfig');
    assert.equal(client.getState().error, undefined);
    mock.value = {content: '{ "format":"nodex-config","version":1 }'};
    await client.command('importConfig');
    assert.match(client.getState().error ?? '', /本机配置未更改/);
    mock.rejectedProfile = true;
    mock.value = {content: encodeBackup(incoming)};
    await client.command('importConfig');
    assert.match(client.getState().error ?? '', /未通过内核校验/);
    assert.equal(client.getState().core.state, 'running');
    assert.ok(!calls.slice(begin).some(([method]) => method === 'core.stop' || method === 'storage.set'));
  } finally {client.dispose();}
});

test('任一配置写入失败时补偿已经写入的配置，未裁剪本机流量数据', async () => {
  const {client, mock, records, calls} = mockBackupHost();
  try {
    await client.initialize();
    const before = structuredClone(records);
    mock.failStorage = true;
    await client.command('importConfig');
    assert.match(client.getState().error ?? '', /原设置和订阅已保留/);
    assert.deepEqual(records, before);
    assert.deepEqual(client.getState().profiles.map(x => x.id), ['old']);
    assert.equal(client.getState().settings?.testTimeout, initialPreferences().testTimeout);
    assert.ok(!calls.some(([method]) => method === 'traffic.retention'));
    assert.equal(calls.find(([method]) => method === 'appearance.background.prune')?.[1].uri, '');
  } finally {client.dispose();}
});
