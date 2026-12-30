import assert from 'node:assert/strict';
import test from 'node:test';
import {DEFAULT_TEST_URL, INITIAL_CORE, type ApplicationPreferences, type CoreSnapshot, type NativeReply, type NativeTransport, type SubscriptionProfile} from '@nodex/contracts';
import {createClient, parseSubscription} from '../src/index';
import {initialPreferences, PREFERENCES_KEY} from '../src/preferences';

function config(names: string[]) {
  return `proxies:\n${names.map(name => `  - {name: ${name}, type: ss, server: example.invalid, port: 443, cipher: aes-128-gcm, password: test}`).join('\n')}\nproxy-groups:\n  - {name: Proxy, type: select, proxies: [${names.join(', ')}]}\nrules: ["MATCH,Proxy"]\n`;
}
function profile(id: string, names: string[]): SubscriptionProfile {
  const parsed = parseSubscription(config(names));
  return {id, name: id, kind: 'file', config: parsed.config, revision: parsed.revision, createdAt: '2026-11-17T00:00:00Z'};
}
const failure = (code: string, message: string): NativeReply => ({ok: false, error: {code, message}});
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
const DELAY_HISTORY_KEY = 'nodex.client.v1.delay-history';
const QUARTER_HOUR = 15 * 60 * 1000;
const cached = (completedAt: number) => ({version: 2, profiles: [
  {id: 'primary', revision: 'revision-primary', completedAt, nodes: [['A', 11], ['B', 15]]},
]});
function times(raw: unknown) {
  const history = raw as {version: number; profiles: Array<{id: string; completedAt?: number}>};
  assert.equal(history.version, 2);
  return Object.fromEntries(history.profiles.map(row => [row.id, row.completedAt]));
}

async function fixture(options: {names?: string[]; pending?: SubscriptionProfile; preferences?: ApplicationPreferences; state?: CoreSnapshot['state']; snapshotFailure?: boolean; reusable?: boolean; batch?: boolean; pollIntervalMs?: number; platform?: string; now?: () => number; delayHistory?: unknown} = {}) {
  const primary = {...profile('primary', options.names || ['A', 'B']), revision: 'revision-primary'};
  const secondary = profile('secondary', ['other']);
  const records = new Map<string, unknown>([
    [PREFERENCES_KEY, {version: 1, preferences: options.preferences || initialPreferences(options.platform)}],
    [DELAY_HISTORY_KEY, options.delayHistory],
    ['nodex.client.v1', {version: 1, theme: 'system', profiles: [primary, secondary], activeProfileId: primary.id,
      pendingCandidates: options.pending ? {[primary.id]: options.pending} : {}, profileSelections: {}, orderRequests: {}}],
  ]);
  let core: CoreSnapshot = {...structuredClone(INITIAL_CORE), instanceId: 'instance-one', state: options.state || 'stopped', generation: 4,
    nodes: [{name: 'runtime-only', type: 'ss'}]};
  if (options.reusable) core.capabilities.previewDelaySettingsReuse = true;
  if (options.batch) core.capabilities.previewDelayBatch = true;
  let snapshotFailure = options.snapshotFailure;
  let probe: (payload: Record<string, unknown>) => unknown = payload => ({ok: true, data: {name: payload.name, revision: payload.revision, delay: 17, url: payload.url}});
  let sync: ((payload: Record<string, unknown>) => unknown) | undefined;
  let start: ((payload: Record<string, unknown>) => unknown) | undefined;
  const calls: Array<{method: string; payload: Record<string, unknown>}> = [];
  const transport: NativeTransport = {async invoke(method, raw) {
    const payload = JSON.parse(raw); calls.push({method, payload});
    if (method === 'core.previewDelay') return JSON.stringify(await probe(payload));
    if (method === 'settings.sync' && sync) return JSON.stringify(await sync(payload));
    if (method === 'core.start' && start) return JSON.stringify(await start(payload));
    if (method === 'core.snapshot' && snapshotFailure) return JSON.stringify(failure('UNAVAILABLE', '服务状态未知'));
    let data: unknown;
    if (method === 'storage.get') data = {value: records.get(String(payload.key)) ?? null};
    else if (method === 'storage.set') {records.set(String(payload.key), structuredClone(payload.value)); data = {};}
    else if (method === 'core.snapshot') data = structuredClone(core);
    else if (method === 'settings.sync') data = {settings: payload.settings, requiresReconnect: false, validationLevel: 'structure',
      instanceId: options.reusable ? core.instanceId : undefined};
    else if (method === 'core.validate') data = {valid: true};
    else if (method === 'core.start') {core = {...core, state: 'running', generation: core.generation + 1, revision: String(payload.revision)}; data = core;}
    else if (method === 'core.delay') data = {name: payload.name, delay: 23};
    else if (method === 'core.nodeDiagnosis') data = {requestId: payload.requestId, name: payload.name, type: 'ss', startedAt: '2026-11-18T00:00:00Z',
      finishedAt: '2026-11-18T00:00:01Z', status: 'success', steps: [{id: 'url_test', status: 'ok', message: 'HTTP 204'}]};
    else if (method === 'links.poll') data = [];
    else data = {};
    return JSON.stringify({ok: true, data});
  }};
  const client = createClient(transport, {pollIntervalMs: options.pollIntervalMs ?? 0, autoUpdateIntervalMs: 0, platform: options.platform, now: options.now});
  await client.initialize(); await settle();
  if (!options.snapshotFailure) await client.command('refreshSnapshot');
  return {client, calls, primary, secondary, records, setProbe: (handler: typeof probe) => {probe = handler;}, setSync: (handler: NonNullable<typeof sync>) => {sync = handler;},
    setStart: (handler: NonNullable<typeof start>) => {start = handler;}, setCore: (next: Partial<CoreSnapshot>) => {core = {...core, ...next};},
    setSnapshotFailure: (failed: boolean) => {snapshotFailure = failed;}};
}
function assertProbeOnly(calls: Array<{method: string}>) {
  assert.equal(calls.some(call => ['core.start', 'core.stop', 'core.select', 'core.mode', 'core.tun', 'core.systemProxy', 'core.lan', 'core.delay'].includes(call.method)), false);
}

const testedNodes = (calls: Array<{method: string; payload: Record<string, unknown>}>) =>
  calls.filter(call => call.method === 'core.previewDelay' || call.method === 'core.delay').map(call => call.payload.name);

test('手机冷启动自动测当前订阅，每份订阅的十五分钟间隔跨重启保留', async () => {
  let clock = Date.parse('2026-12-01T01:00:00Z');
  const completed = clock;
  const first = await fixture({platform: 'ios', now: () => clock});
  let delayHistory: unknown;
  try {
    await settle();
    assert.deepEqual(testedNodes(first.calls), ['A', 'B']);
    delayHistory = first.records.get(DELAY_HISTORY_KEY);
    assert.deepEqual(times(delayHistory), {primary: clock});
    assertProbeOnly(first.calls);
  } finally {first.client.dispose();}

  clock += QUARTER_HOUR - 1;
  const second = await fixture({platform: 'android', now: () => clock, delayHistory});
  try {
    await second.client.command('checkAutomaticDelay'); await settle();
    assert.deepEqual(testedNodes(second.calls), []);
    assert.deepEqual(second.client.getState().profilePreview?.nodes.map(node => node.delay), [17, 17]);
    await second.client.command('activateProfile', {id: second.secondary.id});
    await second.client.command('checkAutomaticDelay'); await settle();
    assert.deepEqual(testedNodes(second.calls), ['other']);
    assert.deepEqual(times(second.records.get(DELAY_HISTORY_KEY)), {primary: completed, secondary: clock});

    clock++;
    await second.client.command('activateProfile', {id: second.primary.id});
    await second.client.command('checkAutomaticDelay'); await settle();
    assert.deepEqual(testedNodes(second.calls), ['other']);
    clock++;
    await second.client.command('checkAutomaticDelay'); await settle();
    assert.deepEqual(testedNodes(second.calls), ['other', 'A', 'B']);
  } finally {second.client.dispose();}
});

test('停留节点页不因时间或轮询丢成绩，返回、最小化恢复按十五分钟边界去重', async () => {
  for (const platform of ['windows', 'linux', 'macos', 'android', 'ios']) {
    let clock = 1_000_000;
    const {client, calls, setCore} = await fixture({platform, now: () => clock, delayHistory: cached(clock)});
    const page = (page: string) => client.command('setViewActivity', {page});
    const enter = async () => {await page('nodes'); await client.command('checkAutomaticDelay'); await settle();};
    const restore = async () => {
      await client.command('setViewActivity', {visible: false});
      await client.command('setViewActivity', {visible: true});
      await client.command('checkAutomaticDelay'); await settle();
    };
    try {
      await enter();
      await page('home');
      clock += QUARTER_HOUR - 1;
      await enter();
      clock++;
      await restore();
      assert.deepEqual(testedNodes(calls), [], platform);
      // 运行状态和组成员变化不会触发整份订阅刷新。
      setCore({state: 'running', revision: 'revision-primary', nodes: [{name: 'A', type: 'ss'}, {name: 'C', type: 'ss'}]});
      await client.command('refreshSnapshot');
      await restore();
      assert.deepEqual(testedNodes(calls), [], platform);
      clock += QUARTER_HOUR;
      await client.command('refreshSnapshot'); await settle();
      assert.equal(client.getState().core.nodes[0].delay, 11, platform);
      assert.deepEqual(testedNodes(calls), [], platform);
      await restore();
      assert.deepEqual(testedNodes(calls), ['A', 'C'], platform);
      assert.deepEqual(client.getState().core.nodes.map(node => node.delay), [23, 23], platform);
    } finally {client.dispose();}
  }
});

test('批量测速有个别节点未执行时，短时间重新进入不重测已完成节点', async () => {
  const {client, calls, setProbe} = await fixture({platform: 'linux'});
  try {
    setProbe(p => p.name === 'A' ? {ok: true, data: {name: 'A', delay: 42}} : failure('PREVIEW_BUSY', '宿主忙'));
    await client.command('testDelay', {node: 'all'});
    await client.command('checkAutomaticDelay'); await settle();
    assert.deepEqual(testedNodes(calls), ['A', 'B']);
    assert.equal(client.getState().profilePreview?.nodes[0].delay, 42);
  } finally {client.dispose();}
});

test('临时未执行保留原成绩和时间，真实超时更新成绩', async () => {
  const {client, records, setProbe} = await fixture({platform: 'linux', delayHistory: cached(100), now: () => 200});
  try {
    setProbe(() => failure('PREVIEW_BUSY', '宿主忙'));
    await client.command('testDelay', {node: 'all'});
    assert.deepEqual(client.getState().profilePreview?.nodes.map(n => n.delay), [11, 15]);
    assert.deepEqual(times(records.get(DELAY_HISTORY_KEY)), {primary: 100});
    setProbe(() => failure('DELAY_TIMEOUT', '超时'));
    await client.command('testDelay', {node: 'A'});
    assert.equal(client.getState().profilePreview?.nodes[0].delayErrorCode, 'DELAY_TIMEOUT');
  } finally {client.dispose();}
});

test('手机等待内核观测就绪，桌面仅在进入节点页时自动测速', async () => {
  const mobile = await fixture({platform: 'android', snapshotFailure: true});
  try {
    assert.deepEqual(testedNodes(mobile.calls), []);
    mobile.setSnapshotFailure(false);
    mobile.setCore({state: 'running', revision: mobile.primary.revision});
    await mobile.client.command('refreshSnapshot'); await settle();
    assert.deepEqual(testedNodes(mobile.calls), ['runtime-only']);
  } finally {mobile.client.dispose();}

  for (const platform of ['linux', 'windows', 'macos']) {
    const desktop = await fixture({platform, delayHistory: {version: 1, completedAt: {primary: Date.now()}}});
    try {
      assert.deepEqual(testedNodes(desktop.calls), []);
      await desktop.client.command('checkAutomaticDelay'); await settle();
      assert.deepEqual(testedNodes(desktop.calls), ['A', 'B']);
      await desktop.client.command('checkAutomaticDelay'); await settle();
      assert.deepEqual(testedNodes(desktop.calls), ['A', 'B']);
    } finally {desktop.client.dispose();}
  }
});

test('手机并发进入节点页与手动全测合并，单节点测速不刷新整个订阅的间隔', async () => {
  let clock = Date.parse('2026-12-01T01:00:00Z');
  const {client, calls, records, setProbe} = await fixture({platform: 'android', now: () => clock,
    delayHistory: cached(clock)});
  try {
    clock += QUARTER_HOUR;
    await client.command('testDelay', {node: 'A'});
    assert.deepEqual(times(records.get(DELAY_HISTORY_KEY)), {primary: clock - QUARTER_HOUR});
    const release: Array<() => void> = [];
    setProbe(payload => new Promise(resolve => release.push(() => resolve({ok: true, data: {name: payload.name, delay: 9}}))));
    const manual = client.command('testDelay', {node: 'all'});
    await client.command('checkAutomaticDelay');
    await client.command('testDelay', {node: 'all'});
    await settle();
    assert.deepEqual(testedNodes(calls), ['A', 'A', 'B']);
    release.forEach(done => done());
    await manual; await settle();
    assert.deepEqual(testedNodes(calls), ['A', 'A', 'B']);
    assert.deepEqual(times(records.get(DELAY_HISTORY_KEY)), {primary: clock});
  } finally {client.dispose();}
});

test('手机自动测速期间切换订阅，已作废的批次不会更新测速时间', async () => {
  const previous = Date.parse('2026-12-01T01:00:00Z');
  let clock = previous;
  const {client, calls, records, secondary, setProbe} = await fixture({platform: 'ios', now: () => clock,
    delayHistory: cached(previous)});
  const release: Array<() => void> = [];
  try {
    clock += QUARTER_HOUR + 1;
    setProbe(payload => new Promise(resolve => release.push(() => resolve({ok: true, data: {name: payload.name, delay: 9}}))));
    await client.command('checkAutomaticDelay'); await settle();
    assert.deepEqual(testedNodes(calls), ['A', 'B']);
    await client.command('activateProfile', {id: secondary.id});
    setProbe(payload => ({ok: true, data: {name: payload.name, delay: 9}}));
    release.forEach(done => done());
    await settle();
    assert.deepEqual(testedNodes(calls), ['A', 'B', 'other']);
    assert.deepEqual(times(records.get(DELAY_HISTORY_KEY)), {primary: previous, secondary: clock});
  } finally {release.forEach(done => done()); client.dispose();}
});

test('桌面上次成绩在重测期间保留，点测和失败分类跨重启恢复，不落盘原始错误', async () => {
  let clock = 1_000_000;
  const first = await fixture({platform: 'windows', now: () => clock});
  let delayHistory: unknown;
  try {
    await first.client.command('testDelay', {node: 'all'});
    first.setProbe(() => failure('DELAY_TIMEOUT', '内部请求错误 example.invalid'));
    await first.client.command('testDelay', {node: 'B'});
    delayHistory = first.records.get(DELAY_HISTORY_KEY);
    assert.doesNotMatch(JSON.stringify(delayHistory), /example.invalid|password/);
  } finally {first.client.dispose();}
  clock += QUARTER_HOUR + 1;
  const next = await fixture({platform: 'windows', now: () => clock, delayHistory});
  const release: Array<() => void> = [];
  try {
    const visible = () => next.client.getState().profilePreview?.nodes.map(n => n.delay ?? n.delayErrorCode);
    assert.deepEqual(visible(), [17, 'DELAY_TIMEOUT']);
    next.setProbe(p => new Promise(resolve => release.push(() => resolve({ok: true, data: {name: p.name, delay: 42}}))));
    await next.client.command('checkAutomaticDelay'); await settle();
    assert.deepEqual(testedNodes(next.calls), ['A', 'B']);
    assert.deepEqual(visible(), [17, 'DELAY_TIMEOUT']);
    release.forEach(done => done()); await settle();
    assert.deepEqual(visible(), [42, 42]);
    next.setCore({state: 'running', revision: next.primary.revision, nodes: [{name: 'A', type: 'ss'}]});
    await next.client.command('refreshSnapshot');
    assert.equal(next.client.getState().core.nodes[0].delay, 42);
    await next.client.command('testDelay', {node: 'A'});
    next.setCore({state: 'stopped'});
    await next.client.command('refreshSnapshot');
    assert.deepEqual(visible(), [23, 42]);
    next.setCore({state: 'running', revision: 'different'});
    await next.client.command('refreshSnapshot');
    assert.equal(next.client.getState().core.nodes[0].delay, undefined);
  } finally {release.forEach(done => done()); next.client.dispose();}
});

test('断开状态诊断当前候选订阅时使用预览同一份配置；不启动运行内核或改写延迟', async () => {
  const pending = profile('primary', ['C']);
  const {client, calls} = await fixture({pending});
  try {
    const nodes = structuredClone(client.getState().profilePreview?.nodes);
    await client.command('diagnoseNode', {name: 'C'});
    assert.equal(client.getState().nodeDiagnosis?.status, 'success');
    const probe = calls.find(call => call.method === 'core.nodeDiagnosis');
    assert.ok(probe); assert.equal(probe.payload.config, pending.config); assert.equal(probe.payload.revision, pending.revision);
    assert.equal(probe.payload.url, DEFAULT_TEST_URL);
    assert.equal(client.getState().core.state, 'stopped'); assert.deepEqual(client.getState().profilePreview?.nodes, nodes); assertProbeOnly(calls);
  } finally {client.dispose();}
});

test('断开后单个和全部真实调用独立API，成绩只投影预览且复用本地测速设置', async () => {
  const preferences = {...initialPreferences(), testUrl: 'https://probe.example/204', testTimeout: 8000};
  const {client, calls, records} = await fixture({preferences}); const before = structuredClone(client.getState().core);
  await client.command('testDelay', {node: 'A'});
  assert.equal(client.getState().profilePreview?.nodes[0].delay, 17);
  assert.equal(client.getState().profilePreview?.nodes[0].delayStatus, 'success');
  assert.equal(client.getState().profilePreview?.nodes[1].delay, undefined);
  await client.command('selectProxy', {group: 'Proxy', node: 'A'});
  assert.equal(client.getState().profilePreview?.nodes[0].delay, 17);
  await client.command('testDelay', {node: 'all'}); await client.command('refreshSnapshot');
  assert.ok(client.getState().profilePreview?.nodes.every(node => node.delay === 17));
  assert.deepEqual(client.getState().core, before);
  const probes = calls.filter(call => call.method === 'core.previewDelay'); assert.equal(probes.length, 3);
  assert.ok(probes.every(call => call.payload.url === preferences.testUrl && call.payload.timeout === 8000 && call.payload.config === client.getState().profiles[0].config));
  assert.ok(calls.findIndex(call => call.method === 'settings.sync') < calls.findIndex(call => call.method === 'core.previewDelay'));
  assert.equal(JSON.stringify(records.get('nodex.client.v1')).includes('delayStatus'), false);
  assertProbeOnly(calls); client.dispose();
});

test('名为 all 的真实节点可以独立测速', async () => {
  const {client, calls} = await fixture({names: ['all', '另一个节点']});
  try {
    await client.command('testDelay', {node: 'all', all: false});
    assert.deepEqual(calls.filter(call => call.method === 'core.previewDelay').map(call => call.payload.name), ['all']);
  } finally {client.dispose();}
});

test('桌面端 66 节点按 16 个并发补位，所有节点均返回且没有重复探测', async () => {
  const names = Array.from({length: 66}, (_, index) => 'N' + index);
  const {client, calls, setProbe} = await fixture({platform: 'windows', names});
  const release: Array<() => void> = [];
  try {
    setProbe(payload => new Promise(resolve => {
      release.push(() => resolve({ok: true, data: {name: payload.name, revision: payload.revision, delay: 12}}));
    }));
    const batch = client.command('testDelay', {node: 'all'});
    for (const size of [16, 16, 16, 16, 2]) {
      await settle();
      assert.equal(release.length, size);
      release.splice(0).forEach(done => done());
    }
    await batch;
    assert.deepEqual(testedNodes(calls), names);
    assert.equal(client.getState().busy.testDelay, false);
    assertProbeOnly(calls);
  } finally {client.dispose();}
});

test('独立测速默认八并发，单节点优先插队且不重复探测正在执行的节点', async () => {
  const {client, calls, setProbe} = await fixture({names: Array.from({length: 11}, (_, index) => `N${index}`)});
  let active = 0, maximum = 0;
  const releases = new Map<string, () => void>();
  setProbe(payload => new Promise(resolve => {
    const name = String(payload.name);
    active++; maximum = Math.max(maximum, active);
    releases.set(name, () => {active--; releases.delete(name); resolve({ok: true, data: {name, revision: payload.revision, delay: 8}});});
  }));
  const pending = client.command('testDelay', {node: 'all'}); await settle();
  const names = () => calls.filter(call => call.method === 'core.previewDelay').map(call => call.payload.name);
  assert.deepEqual(names(), ['N0', 'N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7']);
  await client.command('testDelay', {node: 'all'});
  const manual = client.command('testDelay', {node: 'N10'}), duplicate = client.command('testDelay', {node: 'N1'});
  await settle(); assert.equal(names().length, 8);
  releases.get('N1')!(); await duplicate; await settle();
  assert.equal(names().at(-1), 'N10');
  releases.get('N10')!(); await manual; await settle();
  while (releases.size) {Array.from(releases.values()).forEach(release => release()); await settle();}
  await pending;
  assert.equal(names().length, 11); assert.equal(maximum, 8); assert.equal(client.getState().busy.testDelay, false);
  assert.ok(calls.filter(call => call.method === 'core.previewDelay').every(call => call.payload.url === DEFAULT_TEST_URL));
  assertProbeOnly(calls); client.dispose();
});

test('独立批量测速复用同一内核实例已经确认的设置', async () => {
  const {client, calls, setCore} = await fixture({reusable: true});
  try {
    assert.equal(client.getState().settingsSyncState, 'synced');
    const startupCalls = calls.length;
    await client.command('testDelay', {node: 'all'});
    const firstBatch = calls.slice(startupCalls);
    assert.equal(firstBatch.some(call => call.method === 'settings.sync'), false);
    assert.deepEqual(firstBatch.filter(call => call.method === 'core.previewDelay').map(call => call.payload.expectedInstanceId),
      ['instance-one', 'instance-one']);

    const previousCalls = calls.length;
    setCore({instanceId: 'instance-two', generation: 0});
    await client.command('refreshSnapshot');
    await client.command('testDelay', {node: 'A'});
    const nextBatch = calls.slice(previousCalls);
    const syncIndex = nextBatch.findIndex(call => call.method === 'settings.sync');
    const probeIndex = nextBatch.findIndex(call => call.method === 'core.previewDelay');
    assert.ok(syncIndex >= 0 && probeIndex > syncIndex);
    assert.equal(nextBatch[probeIndex].payload.expectedInstanceId, 'instance-two');
  } finally {client.dispose();}
});

test('停核批量 1024 节点仅跨桥传一次正文，短请求完成后释放；单点维持原协议', async () => {
  const names = Array.from({length: 1024}, (_, i) => 'Station-' + i);
  const {client, calls, setProbe, primary} = await fixture({names, reusable: true, batch: true});
  try {
    const probes = () => calls.filter(call => call.method === 'core.previewDelay').map(call => call.payload);
    setProbe(payload => ({ok: true, data: payload.batchAction === 'prepare' ? {batchId: 'opaque-key', revision: payload.revision}
      : payload.batchAction === 'release' ? {released: true} : {name: payload.name, delay: 14, revision: payload.revision}}));
    await client.command('testDelay', {node: 'all'});
    const batch = probes();
    assert.equal(batch.length, names.length + 2);
    assert.equal(batch[0].config, primary.config);
    assert.equal(batch[0].batchAction, 'prepare');
    assert.deepEqual(batch.at(-1), {batchId: 'opaque-key', batchAction: 'release'});
    const short = batch.slice(1, -1);
    assert.deepEqual(short.map(node => node.name), names);
    assert.ok(short.every(node => !('config' in node) && !('customOverride' in node) && node.batchId === 'opaque-key' &&
      node.expectedInstanceId === 'instance-one' && node.revision === primary.revision));
    assert.ok(JSON.stringify(batch).length < primary.config.length * 4);
    assert.equal(client.getState().profilePreview!.nodes.filter(node => node.delay === 14).length, names.length);
    await client.command('testDelay', {node: names[0]});
    assert.equal(probes().length, batch.length + 1);
    assert.equal(probes().at(-1)?.config, primary.config);
    assertProbeOnly(calls);
  } finally {client.dispose();}
});

test('停核准备期间切换状态，迟到的批次只释放，不继续探测和回填', async () => {
  const {client, calls, setProbe} = await fixture({batch: true});
  try {
    let finish!: () => void;
    setProbe(payload => payload.batchAction === 'prepare' ? new Promise(resolve => {
      finish = () => resolve({ok: true, data: {batchId: 'canceled-key', revision: payload.revision}});
    }) : {ok: true, data: {released: true}});
    const pending = client.command('testDelay', {node: 'all'});
    await settle();
    await client.command('start');
    finish();
    await pending;
    assert.deepEqual(calls.filter(call => call.method === 'core.previewDelay').map(call => call.payload.batchAction), ['prepare', 'release']);
    assert.equal(client.getState().profilePreview!.nodes.some(node => node.delay !== undefined), false);
  } finally {client.dispose();}
});

test('停核批次失效后跳过剩余跨桥请求，节点未执行不算网络失败', async () => {
  const names = Array.from({length: 80}, (_, i) => 'Station-' + i);
  const {client, calls, setProbe} = await fixture({batch: true, names});
  try {
    setProbe(payload => payload.batchAction === 'prepare' ? {ok: true, data: {batchId: 'old-key', revision: payload.revision}}
      : payload.batchAction === 'release' ? {ok: true, data: {released: true}} : failure('STALE_OPERATION', '物理 DNS 已变化'));
    await client.command('testDelay', {node: 'all'});
    const probes = calls.filter(call => call.method === 'core.previewDelay');
    assert.ok(probes.length > 2 && probes.length <= 34);
    assert.equal(probes.at(-1)?.payload.batchAction, 'release');
    assert.ok(client.getState().profilePreview!.nodes.every(node =>
      node.delayStatus === 'not_executed' && node.delayErrorCode === 'STALE_OPERATION' && !node.failed));
  } finally {client.dispose();}
});

test('超出单次1024节点上限明确拒绝，provider-only不伪造静态节点或隐式启动', async () => {
  const large = await fixture({names: Array.from({length: 1025}, (_, index) => `N${index}`)});
  await large.client.command('testDelay', {node: 'all'});
  assert.match(large.client.getState().error!, /最多 1024/); assert.equal(large.calls.some(call => call.method === 'core.previewDelay'), false);
  assertProbeOnly(large.calls); large.client.dispose();
  const remote = await fixture();
  await remote.client.command('saveProfileConfig', {id: remote.primary.id, content: 'proxy-providers:\n  remote: {type: http, url: https://example.invalid/provider, path: ./providers/remote.yaml}\nproxy-groups:\n  - {name: Proxy, type: select, use: [remote]}\nrules: ["MATCH,Proxy"]\n'});
  await remote.client.command('testDelay', {node: 'all'});
  assert.match(remote.client.getState().error!, /提供者节点需连接后加载/); assert.equal(remote.calls.some(call => call.method === 'core.previewDelay'), false);
  assertProbeOnly(remote.calls); remote.client.dispose();
});

test('不支持、忙和未执行响应有具体原因，只有真实网络失败标记failed', async () => {
  const names = ['unsupported', 'busy', 'old', 'failed', 'timeout', 'good'];
  const {client, calls, setProbe} = await fixture({names}); const before = structuredClone(client.getState().core);
  const codes: Record<string, string> = {unsupported: 'PREVIEW_UNSUPPORTED', busy: 'PREVIEW_BUSY', old: 'NODE_NOT_FOUND', failed: 'DELAY_FAILED', timeout: 'DELAY_TIMEOUT'};
  setProbe(payload => payload.name === 'good' ? {ok: true, data: {name: 'good', revision: payload.revision, delay: 12}}
    : failure(codes[String(payload.name)], `实际原因 ${payload.name}`));
  await client.command('testDelay', {node: 'all'});
  const nodes = client.getState().profilePreview!.nodes;
  for (const name of ['unsupported', 'busy', 'old']) {
    const node = nodes.find(item => item.name === name)!; assert.equal(node.delayStatus, 'not_executed'); assert.equal(node.failed, undefined); assert.equal(node.delay, undefined); assert.ok(node.error);
  }
  assert.match(nodes.find(node => node.name === 'old')!.error!, /实际原因 old/);
  for (const name of ['failed', 'timeout']) assert.equal(nodes.find(node => node.name === name)!.failed, true);
  assert.equal(nodes.find(node => node.name === 'timeout')!.delayErrorCode, 'DELAY_TIMEOUT');
  assert.equal(nodes.find(node => node.name === 'busy')!.delayErrorCode, 'PREVIEW_BUSY');
  assert.equal(nodes.find(node => node.name === 'good')!.delay, 12); assert.deepEqual(client.getState().core, before);
  assert.equal(client.getState().notice, undefined); assert.equal(client.getState().alerts?.length || 0, 0); assertProbeOnly(calls); client.dispose();
});

test('旧服务整项API缺失首批后停止，剩余节点明确未执行而不重复发送无效IPC', async () => {
  const {client, calls, setProbe} = await fixture({names: Array.from({length: 12}, (_, index) => `N${index}`)});
  setProbe(() => failure('UNSUPPORTED_METHOD', '旧接口不存在')); await client.command('testDelay', {node: 'all'});
  assert.equal(calls.filter(call => call.method === 'core.previewDelay').length, 8);
  assert.ok(client.getState().profilePreview?.nodes.every(node => node.delayStatus === 'not_executed' && node.failed === undefined && /不支持独立测速/.test(node.error!)));
  assert.equal(client.getState().busy.testDelay, false); assertProbeOnly(calls); client.dispose();
});

test('停止态的旧候选留到显式启动，迟到的离线成绩不能写入运行版本', async () => {
  const candidate = profile('primary', ['candidate']);
  const {client, calls, primary, records, setProbe} = await fixture({pending: candidate});
  try {
    assert.equal(client.getState().profiles[0].revision, primary.revision);
    assert.equal(client.getState().pendingActivation, undefined);
    assert.equal(client.getState().profilePreview?.pending, true);
    assert.equal(client.getState().profilePreview?.nodes[0].name, 'candidate');
    const storage = () => records.get('nodex.client.v1') as {pendingCandidates: Record<string, SubscriptionProfile>};
    assert.equal(storage().pendingCandidates[primary.id].revision, candidate.revision);
    let release!: () => void;
    setProbe(payload => new Promise(resolve => {release = () => resolve({ok: true, data: {name: payload.name, revision: payload.revision, delay: 99}});}));
    const pending = client.command('testDelay', {node: 'candidate'});
    await settle();
    const probe = calls.find(item => item.method === 'core.previewDelay')!;
    assert.equal(probe.payload.config, candidate.config);
    assert.equal(probe.payload.revision, candidate.revision);
    assertProbeOnly(calls);
    await client.command('start');
    release();
    await pending;
    const starts = calls.filter(call => call.method === 'core.start');
    assert.equal(starts.length, 1);
    assert.equal(starts[0].payload.revision, candidate.revision);
    assert.equal(starts[0].payload.config, candidate.config);
    assert.equal(starts[0].payload.confirmReconnect, false);
    assert.equal(client.getState().core.revision, candidate.revision);
    assert.equal(client.getState().profiles[0].revision, candidate.revision);
    assert.equal(client.getState().profilePreview?.pending, undefined);
    assert.equal(client.getState().profilePreview?.nodes[0].delay, undefined);
    assert.equal(client.getState().core.nodes[0].delay, undefined);
    assert.equal(calls.some(call => call.method === 'core.stop'), false);
    assert.deepEqual(storage().pendingCandidates, {});
  } finally {client.dispose();}
});

test('保存新最终配置及移除来源后，旧候选测速不能污染新节点或复活来源', async () => {
  for (const remove of [false, true]) {
    const {client, calls, primary, secondary, setProbe} = await fixture({pending: profile('primary', ['same'])}); let release!: () => void;
    setProbe(payload => new Promise(resolve => {release = () => resolve({ok: true, data: {name: payload.name, revision: payload.revision, delay: 99}});}));
    const pending = client.command('testDelay', {node: 'same'}); await settle();
    if (remove) await client.command('removeProfile', {id: primary.id, confirm: true});
    else await client.command('saveProfileConfig', {id: primary.id, content: config(['same']).replace('example.invalid', 'new.example.invalid')});
    release(); await pending;
    assert.equal(client.getState().profilePreview?.nodes[0]?.delay, undefined);
    if (remove) {
      assert.equal(client.getState().profilePreview?.profileId, secondary.id);
      assert.deepEqual(client.getState().profilePreview?.nodes.map(node => node.name), ['other']);
      assert.deepEqual(client.getState().profiles.map(item => item.id), [secondary.id]);
    }
    assert.equal(client.getState().profilePreview?.pending, undefined);
    assertProbeOnly(calls); client.dispose();
  }
});

test('切订阅再切回、换运行实例或代次时，旧同名响应全部丢弃', async () => {
  for (const change of ['profile', 'instance', 'generation']) {
    const {client, calls, primary, secondary, setCore, setProbe} = await fixture(); let release!: () => void;
    setProbe(payload => new Promise(resolve => {release = () => resolve({ok: true, data: {name: payload.name, revision: payload.revision, delay: 99}});}));
    const pending = client.command('testDelay', {node: 'A'}); await settle();
    if (change === 'profile') {await client.command('activateProfile', {id: secondary.id}); await client.command('activateProfile', {id: primary.id});}
    else {setCore(change === 'instance' ? {instanceId: 'instance-two', generation: 0} : {generation: 5}); await client.command('refreshSnapshot');}
    release(); await pending;
    assert.equal(client.getState().profilePreview?.nodes[0].delay, undefined); assert.doesNotMatch(client.getState().notice || '', /测速|丢弃旧配置/); assert.deepEqual(client.getState().delayTesting, []);
    assertProbeOnly(calls); client.dispose();
  }
});

test('显式启动作废离线响应；在线仍走原core.delay且不投影到预览', async () => {
  const {client, calls, setProbe} = await fixture(); let release!: () => void;
  setProbe(payload => new Promise(resolve => {release = () => resolve({ok: true, data: {name: payload.name, revision: payload.revision, delay: 99}});}));
  const pending = client.command('testDelay', {node: 'A'}); await settle(); await client.command('start');
  release(); await pending;
  assert.equal(client.getState().core.state, 'running'); assert.equal(client.getState().profilePreview?.nodes[0].delay, undefined);
  assert.equal(client.getState().core.nodes[0].delay, undefined);
  await client.command('testDelay', {node: 'runtime-only'}); assert.equal(client.getState().core.nodes[0].delay, 23);
  assert.equal(calls.find(call => call.method === 'core.delay')?.payload.url, DEFAULT_TEST_URL);
  assert.equal(client.getState().profilePreview?.nodes[0].delay, undefined);
  assert.equal(calls.filter(call => call.method === 'core.start').length, 1); assert.equal(calls.some(call => call.method === 'core.stop'), false); client.dispose();
});

test('本地DNS及覆写先完整同步，设置变化丢弃旧成绩；特殊依赖明确未执行', async () => {
  const {client, calls, setProbe} = await fixture(); let release!: () => void;
  setProbe(payload => new Promise(resolve => {release = () => resolve({ok: true, data: {name: payload.name, revision: payload.revision, delay: 99}});}));
  const pending = client.command('testDelay', {node: 'A'}); await settle();
  await client.command('saveSettings', {patch: {testUrl: 'https://new-probe.example/204', testTimeout: 6000, dns: {nameserver: ['https://dns.example/dns-query']}, overrides: {hosts: {'example.invalid': '192.0.2.2'}}}});
  release(); await pending; assert.equal(client.getState().profilePreview?.nodes[0].delay, undefined);
  setProbe(() => failure('PREVIEW_UNSUPPORTED', '该配置依赖自定义 DNS/hosts，未执行独立探测'));
  await client.command('testDelay', {node: 'A'});
  const checks = calls.filter(call => call.method === 'settings.sync'), last = checks.at(-1)!.payload.settings as ApplicationPreferences;
  assert.deepEqual(last.dns, {nameserver: ['https://dns.example/dns-query']}); assert.deepEqual(last.overrides, {hosts: {'example.invalid': '192.0.2.2'}});
  const node = client.getState().profilePreview!.nodes[0]; assert.equal(node.delayStatus, 'not_executed'); assert.equal(node.failed, undefined); assert.match(node.error!, /自定义 DNS/);
  assertProbeOnly(calls); client.dispose();
});

test('本地设置同步失败、未知状态和过渡状态均不会误走离线API', async () => {
  for (const state of ['starting', 'stopping', 'error'] as const) {
    const {client, calls} = await fixture({state}); await client.command('testDelay', {node: 'A'});
    assert.match(client.getState().error!, /状态尚未稳定/); assert.equal(calls.some(call => call.method === 'core.previewDelay'), false); assertProbeOnly(calls); client.dispose();
  }
  const unknown = await fixture({snapshotFailure: true}); await unknown.client.command('testDelay', {node: 'A'});
  assert.equal(unknown.calls.some(call => call.method === 'core.previewDelay'), false); assert.equal(unknown.client.getState().coreObserved, undefined); assertProbeOnly(unknown.calls); unknown.client.dispose();
  const broken = await fixture(); broken.setSync(() => failure('DISK_FAILED', '设置无法保存到适配服务'));
  await broken.client.command('testDelay', {node: 'A'}); assert.equal(broken.calls.some(call => call.method === 'core.previewDelay'), false);
  assert.match(broken.client.getState().error!, /设置无法保存/); assertProbeOnly(broken.calls); broken.client.dispose();
});

test('同步完成到独立探测之间保存偏好或取消候选时，必须拒绝而不能换用新上下文冒充原请求', async () => {
  for (const change of ['settings', 'candidate']) {
    const {client, calls, setSync} = await fixture(change === 'candidate' ? {pending: profile('primary', ['A'])} : {});
    let changed = false;
    setSync(async payload => {
      if (!changed) {
        changed = true;
        if (change === 'settings') await client.command('saveSettings', {patch: {testUrl: 'https://changed-during-prepare.example/204'}});
        else await client.command('cancelActivation');
      }
      return {ok: true, data: {settings: payload.settings, requiresReconnect: false, validationLevel: 'structure'}};
    });
    try {
      await client.command('testDelay', {node: 'A'});
      assert.equal(calls.some(call => call.method === 'core.previewDelay'), false, `准备期间变化：${change}`);
      assert.match(client.getState().error!, /独立测速准备期间变化/); assertProbeOnly(calls);
    } finally {client.dispose();}
  }
});

test('IPC响应超时不等同节点网络超时，迟到结果不覆盖明确未执行状态', async context => {
  const {client, calls, setProbe} = await fixture(); let release!: () => void;
  setProbe(payload => new Promise(resolve => {release = () => resolve({ok: true, data: {name: payload.name, revision: payload.revision, delay: 99}});}));
  context.mock.timers.enable({apis: ['setTimeout']});
  try {
    const pending = client.command('testDelay', {node: 'A'}); await settle();
    context.mock.timers.tick(10001); await pending;
    const node = client.getState().profilePreview!.nodes[0]; assert.equal(node.delayStatus, 'not_executed'); assert.equal(node.failed, undefined);
    assert.match(node.error!, /尚未取得探测结果/); release(); await settle();
    assert.equal(client.getState().profilePreview?.nodes[0].delay, undefined); assert.equal(client.getState().busy.testDelay, false); assertProbeOnly(calls);
  } finally {context.mock.timers.reset(); client.dispose();}
});

test('离线批量逐节点回收进度，成功与超时都只留卡片，不改核心或弹完成总结', async () => {
  const {client, calls, setProbe} = await fixture();
  const before = structuredClone(client.getState().core);
  const replies = new Map<string, (value: unknown) => void>();
  setProbe(payload => new Promise(resolve => replies.set(String(payload.name), resolve)));
  const testing = client.command('testDelay', {node: 'all'});
  for (let attempt = 0; attempt < 20 && replies.size < 2; attempt++) await settle();
  assert.deepEqual(client.getState().delayTesting, ['A', 'B']);
  replies.get('A')!({ok: true, data: {name: 'A', delay: 7}}); await settle();
  assert.equal(client.getState().profilePreview?.nodes.find(node => node.name === 'A')?.delay, 7);
  assert.deepEqual(client.getState().delayTesting, ['B']);
  replies.get('B')!(failure('DELAY_TIMEOUT', '真实网络超时')); await testing;
  const failed = client.getState().profilePreview?.nodes.find(node => node.name === 'B');
  assert.equal(failed?.failed, true); assert.equal(failed?.error, '真实网络超时');
  assert.deepEqual(client.getState().delayTesting, []);
  assert.equal(client.getState().alerts?.length || 0, 0); assert.equal(client.getState().notice, undefined);
  assert.deepEqual(client.getState().core, before); assertProbeOnly(calls); client.dispose();
});

test('内核状态轮询暂时失败时仍保留离线批量测速的成功与失败结果', async context => {
  context.mock.timers.enable({apis: ['setInterval']});
  const {client, setProbe, setSnapshotFailure} = await fixture({pollIntervalMs: 10});
  try {
    const replies = new Map<string, (value: unknown) => void>();
    setProbe(payload => new Promise(resolve => replies.set(String(payload.name), resolve)));
    const testing = client.command('testDelay', {node: 'all'});
    await settle();
    assert.deepEqual([...replies.keys()], ['A', 'B']);

    setSnapshotFailure(true);
    context.mock.timers.tick(10);
    await settle();
    assert.ok(client.getState().coreError);
    assert.deepEqual(client.getState().delayTesting, ['A', 'B']);
    replies.get('A')!({ok: true, data: {name: 'A', delay: 7}});
    replies.get('B')!(failure('DELAY_TIMEOUT', '真实网络超时'));
    await testing;
    assert.deepEqual(client.getState().profilePreview?.nodes.map(node => node.delayStatus), ['success', 'failed']);

    setSnapshotFailure(false);
    context.mock.timers.tick(10);
    await settle();
    assert.equal(client.getState().coreError, undefined);
    assert.deepEqual(client.getState().profilePreview?.nodes.map(node => node.delayStatus), ['success', 'failed']);
    assert.equal(client.getState().profilePreview?.nodes[1].delayErrorCode, 'DELAY_TIMEOUT');
  } finally {client.dispose(); context.mock.timers.reset();}
});
