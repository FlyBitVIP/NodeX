import assert from 'node:assert/strict';
import test from 'node:test';
import {defaultServiceSettings, INITIAL_CORE, SERVICE_IDS, type ClientState, type NativeTransport} from '@nodex/contracts';
import {createServices, SERVICE_SETTINGS_KEY, serviceSettings} from '../src/services';
import {ClientError} from '../src/native';
import {createClient} from '../src/index';

const checkedAt = '2026-11-18T00:00:00.000Z';
function fixture() {
  let state = {core: {...INITIAL_CORE, state: 'running', generation: 4}, serviceSettings: defaultServiceSettings()} as ClientState;
  let identity = 'route-a', now = Date.parse(checkedAt);
  let invoke: (method: string, payload: Record<string, unknown>) => Promise<unknown> = async (method, payload) => method === 'storage.get' ? {value: null}
    : method === 'core.services' ? {generation: 4, routeKey: 'native-route-a', items: (payload.names as string[]).map(name => ({name, status: 'available', checkedAt, delay: 37, ip: '192.0.2.1', countryCode: 'sg'}))} : {};
  const calls: Array<{method: string; payload: Record<string, unknown>}> = [];
  const services = createServices({getState: () => state, update: patch => {state = {...state, ...patch};}, identity: () => identity, now: () => now,
    call: async (method, payload) => {calls.push({method, payload}); return invoke(method, payload);}});
  return {services, calls, get state() {return state;}, patch: (patch: Partial<ClientState>) => {state = {...state, ...patch};},
    route: (next: string) => {identity = next; services.invalidate();}, tick: (ms: number) => {now += ms;}, invoke: (next: typeof invoke) => {invoke = next;}};
}
async function settle() {for (let i = 0; i < 15; i++) await Promise.resolve();}

test('服务顺序及启用设置严格验证，至少保留一项，默认不增加存储写入', async () => {
  assert.deepEqual(serviceSettings(defaultServiceSettings()), defaultServiceSettings());
  for (const invalid of [{order: ['google'], disabled: []}, {order: SERVICE_IDS, disabled: SERVICE_IDS}, {order: SERVICE_IDS, disabled: ['not-known']}, {order: [...SERVICE_IDS.slice(1), 'github'], disabled: []}]) assert.throws(() => serviceSettings(invalid));
  const f = fixture(); f.patch({serviceSettings: undefined});
  await f.services.load();
  assert.deepEqual(f.state.serviceSettings, defaultServiceSettings()); assert.deepEqual(f.calls.map(call => call.method), ['storage.get']);
  const settings = {order: [...SERVICE_IDS].reverse(), disabled: ['google']};
  await f.services.save(settings);
  assert.deepEqual(f.state.serviceSettings, settings); assert.equal(f.calls[1].payload.key, SERVICE_SETTINGS_KEY);
  f.services.dispose();
});

test('坏的服务设置保留错误且不能自动按默认设置发请求', async () => {
  const f = fixture(); f.patch({serviceSettings: undefined}); f.invoke(async () => ({value: {version: 1, settings: {order: [], disabled: []}}}));
  await f.services.run({names: ['google']});
  assert.equal(f.state.serviceSettings, undefined); assert.match(f.state.serviceCheckError!, /设置无效/);
  assert.equal(f.calls.some(call => call.method === 'core.services'), false); f.services.dispose();
});

test('存储响应缺字段或版本无效不能伪装成首次使用', async () => {
  for (const response of [{}, null, {value: undefined}, {value: {version: 2, settings: defaultServiceSettings()}}]) {
    const f = fixture(); f.patch({serviceSettings: undefined}); f.invoke(async () => response);
    await f.services.run({names: ['google']}); assert.equal(f.state.serviceSettings, undefined);
    assert.ok(f.state.serviceCheckError); assert.equal(f.calls.some(call => call.method === 'core.services'), false); f.services.dispose();
  }
});

test('读取设置期间切换路由，只有新请求可以开始检测，旧请求不借用新路由复活', async () => {
  const f = fixture(); f.patch({serviceSettings: undefined}); let release!: (value: unknown) => void;
  f.invoke(async (method, payload) => method === 'storage.get' ? new Promise(resolve => {release = resolve;})
    : {generation: 4, routeKey: 'new', items: (payload.names as string[]).map(name => ({name, status: 'available', checkedAt}))});
  const old = f.services.run({names: ['google']}); await settle(); f.route('route-new');
  const fresh = f.services.run({names: ['github']}); release({value: null}); await Promise.all([old, fresh]);
  assert.deepEqual(f.calls.filter(call => call.method === 'core.services').map(call => call.payload.names), [['github']]); f.services.dispose();
});

test('保存新设置后，迟到的旧读取及读取错误不能覆盖新设置', async () => {
  for (const failed of [false, true]) {
    const f = fixture(); f.patch({serviceSettings: undefined}); let finish!: (value: unknown) => void, reject!: (error: Error) => void;
    f.invoke(async method => method === 'storage.get' ? new Promise((resolve, failure) => {finish = resolve; reject = failure;}) : {});
    const load = f.services.load(); const changed = {order: [...SERVICE_IDS].reverse(), disabled: []}; await f.services.save(changed);
    if (failed) reject(new Error('旧读取失败')); else finish({value: {version: 1, settings: defaultServiceSettings()}});
    await load; assert.deepEqual(f.state.serviceSettings, changed); assert.equal(f.state.serviceCheckError, undefined); f.services.dispose();
  }
});

test('服务开关与拖动连续提交时立即生效，逐项落盘，失败恢复最近的成功设置并可重试', async () => {
  const initial = defaultServiceSettings();
  const reordered = {order: [...SERVICE_IDS].reverse(), disabled: []};
  const toggled = {...reordered, disabled: [reordered.order[0]]};
  for (const firstSucceeds of [true, false]) {
    let stored = initial;
    const writes: typeof initial[] = [];
    let finish!: (success: boolean) => void;
    const transport: NativeTransport = {async invoke(method, raw) {
      if (method === 'storage.get') return JSON.stringify({ok: true, data: {value: {version: 1, settings: stored}}});
      assert.equal(method, 'storage.set');
      const next = JSON.parse(raw).value.settings;
      writes.push(next);
      const success = await new Promise<boolean>(resolve => {finish = resolve;});
      if (success) stored = next;
      return JSON.stringify(success ? {ok: true, data: {}} : {ok: false, error: {message: '写入失败'}});
    }};
    const client = createClient(transport);
    try {
      await client.command('loadServiceSettings');
      const first = client.command('saveServiceSettings', reordered);
      const second = client.command('saveServiceSettings', toggled);
      assert.deepEqual(client.getState().serviceSettings, toggled);
      await settle();
      assert.deepEqual(writes, [reordered]);
      finish(firstSucceeds);
      if (firstSucceeds) await first; else await assert.rejects(first, /写入失败/);
      await settle();
      assert.deepEqual(client.getState().serviceSettings, toggled);
      assert.equal(client.getState().busy.saveServiceSettings, true);
      assert.deepEqual(writes, [reordered, toggled]);
      finish(!firstSucceeds);
      if (firstSucceeds) {
        await assert.rejects(second, /写入失败/);
        assert.deepEqual(client.getState().serviceSettings, reordered);
        const retry = client.command('saveServiceSettings', toggled);
        await settle(); finish(true); await retry;
      } else await second;
      assert.equal(client.getState().busy.saveServiceSettings, false);
      assert.deepEqual(stored, toggled);
    } finally {client.dispose();}
    const reopened = createClient(transport);
    try {await reopened.command('loadServiceSettings'); assert.deepEqual(reopened.getState().serviceSettings, toggled);}
    finally {reopened.dispose();}
  }
});

test('本地设置读取无响应时十秒结束等待，不写默认值或启动检测', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture(); f.patch({serviceSettings: undefined}); f.invoke(() => new Promise(() => {}));
  const pending = f.services.run({names: ['google']}); await settle(); t.mock.timers.tick(10000); await pending;
  assert.match(f.state.serviceCheckError!, /读取.*超时/); assert.equal(f.calls.length, 1); assert.equal(f.state.serviceSettings, undefined); f.services.dispose();
});

test('服务检测整批去重，缓存一分钟，手动刷新绕过缓存，保留各自出口', async () => {
  const f = fixture(); let release!: (value: unknown) => void;
  f.invoke(() => new Promise(resolve => {release = resolve;}));
  const first = f.services.run({names: ['google', 'github']}); const repeat = f.services.run({names: ['youtube'], force: true});
  assert.equal(first, repeat); await settle(); assert.deepEqual(f.state.serviceChecking, ['google', 'github']);
  release({generation: 4, routeKey: 'native', items: ['google', 'github'].map((name, index) => ({name, status: 'available', checkedAt, delay: 30, ip: `192.0.2.${index + 1}`}))});
  await first; assert.deepEqual(f.state.serviceChecks?.map(item => item.ip), ['192.0.2.1', '192.0.2.2']);
  await f.services.run({names: ['google', 'github']}); assert.equal(f.calls.length, 1);
  f.invoke(async (_method, payload) => ({generation: 4, routeKey: 'native', items: (payload.names as string[]).map(name => ({name, status: 'restricted', checkedAt}))}));
  await f.services.run({names: ['google'], force: true}); assert.equal(f.calls.length, 2); assert.equal(f.state.serviceChecks?.find(item => item.name === 'google')?.status, 'restricted');
  f.tick(60000); await f.services.run({names: ['github']}); assert.equal(f.calls.length, 3); f.services.dispose();
});

test('切模式或节点后立即清理旧结果，迟到检测不能复活，独立新请求可以恢复', async () => {
  const f = fixture(); let release!: (value: unknown) => void;
  f.invoke(() => new Promise(resolve => {release = resolve;}));
  const old = f.services.run({names: ['google']}); await settle(); f.route('route-b'); await old;
  assert.deepEqual(f.state.serviceChecks, []); assert.deepEqual(f.state.serviceChecking, []);
  release({generation: 4, routeKey: 'old', items: [{name: 'google', status: 'available', checkedAt}]}); await settle(); assert.deepEqual(f.state.serviceChecks, []);
  f.invoke(async () => ({generation: 4, routeKey: 'new', items: [{name: 'google', status: 'available', checkedAt}]}));
  await f.services.run({names: ['google']}); assert.equal((f.state as ClientState).serviceChecks?.[0].status, 'available'); f.services.dispose();
});

test('服务检查逐项发布，出口补齐独立于慢项，切路由可立刻取消进行中的轮询', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture();
  let stage = 0;
  f.invoke(async (_method, payload) => {
    const google = {name: 'google', status: 'available', delay: 9, checkedAt};
    return {generation: 4, routeKey: 'route', requestId: payload.requestId, running: true,
      items: stage === 0 ? [] : [stage === 1 ? google : {...google, ip: '192.0.2.5'}]};
  });
  const run = f.services.run({names: ['google', 'github']});
  await settle();
  stage++; t.mock.timers.tick(200); await settle();
  assert.deepEqual(f.state.serviceChecking, ['github']);
  assert.equal(f.state.serviceChecks?.[0].delay, 9);
  stage++; t.mock.timers.tick(200); await settle();
  assert.equal(f.state.serviceChecks?.[0].ip, '192.0.2.5');
  assert.equal(f.state.busy.checkServices, true);
  f.route('new'); await run;
  const count = f.calls.length;
  t.mock.timers.tick(70000); await settle();
  assert.equal(f.calls.length, count);
  assert.deepEqual(f.state.serviceChecks, []);
  f.services.dispose();
});

test('未连接和过期请求静默结束；真实通信错误只保存在服务区域', async () => {
  const f = fixture(); f.patch({error: '原有业务错误'});
  for (const code of ['NOT_RUNNING', 'STALE_OPERATION']) {
    f.invoke(async () => {throw new ClientError('暂时不可检测', code);}); await f.services.run({names: ['google'], force: true});
    assert.equal(f.state.serviceCheckError, undefined); assert.equal(f.state.error, '原有业务错误');
  }
  f.invoke(async () => {throw new ClientError('本机通信失败', 'NATIVE_TRANSPORT');}); await f.services.run({names: ['google'], force: true});
  assert.equal(f.state.serviceChecks?.[0].status, 'failed'); assert.equal(f.state.serviceCheckError, '本机通信失败'); assert.equal(f.state.error, '原有业务错误');
  f.patch({core: {...f.state.core, state: 'stopped'}}); const before = f.calls.length; await f.services.run({names: ['google'], force: true}); assert.equal(f.calls.length, before); f.services.dispose();
});

test('残缺、重复、错代次的响应均拒绝，不伪装为可用', async () => {
  const f = fixture();
  for (const response of [{generation: 3, routeKey: 'old', items: []}, {generation: 4, items: []}, {generation: 4, routeKey: 'a', items: []},
    {generation: 4, routeKey: 'a', items: [{name: 'google', status: 'invented', checkedAt}]},
    {generation: 4, routeKey: 'a', items: [{name: 'google', status: 'available', checkedAt}, {name: 'google', status: 'available', checkedAt}]}]) {
    f.invoke(async () => response); await f.services.run({names: ['google'], force: true});
    assert.equal(f.state.serviceChecks?.[0].status, 'failed'); assert.deepEqual(f.state.serviceChecking, []);
  }
  f.services.dispose();
});

test('服务检测等待有65秒截止；dispose取消等待且没有后续状态写入', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture(); f.invoke(() => new Promise(() => {}));
  const pending = f.services.run({names: ['google']}); await settle(); t.mock.timers.tick(65000); await pending;
  assert.equal(f.state.serviceChecks?.[0].status, 'failed'); assert.match(f.state.serviceCheckError!, /超时/);
  const second = f.services.run({names: ['google'], force: true}); await settle(); const state = f.state;
  f.services.dispose(); await second; assert.equal(f.state, state);
});

test('集成：初始化不额外读写服务设置；命令实际分发core.services且不触碰路由与统计操作', async () => {
  const calls: string[] = [];
  const transport: NativeTransport = {async invoke(method, raw) {
    calls.push(method); const payload = JSON.parse(raw);
    const data = method === 'core.snapshot' ? {...INITIAL_CORE, state: 'running', generation: 1}
      : method === 'storage.get' ? {value: null} : method === 'links.poll' ? []
        : method === 'core.services' ? {generation: 1, routeKey: 'native', items: payload.names.map((name: string) => ({name, status: 'available', checkedAt}))} : {};
    return JSON.stringify({ok: true, data});
  }};
  const client = createClient(transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize(); assert.equal(client.getState().serviceSettings, undefined);
    const before = calls.length; await client.command('loadServiceSettings'); await client.command('checkServices', {names: ['google']});
    assert.deepEqual(calls.slice(before), ['storage.get', 'core.services']); assert.equal(client.getState().serviceChecks?.[0].status, 'available');
    assert.equal(calls.some(method => ['core.start', 'core.stop', 'core.select', 'core.mode', 'core.delay'].includes(method)), false);
  } finally {client.dispose();}
});
