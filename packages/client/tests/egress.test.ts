import assert from 'node:assert/strict';
import test from 'node:test';
import {INITIAL_CORE, type CoreSnapshot, type NativeReply, type NativeTransport} from '@nodex/contracts';
import {createClient} from '../src/index';
import {initialPreferences, PREFERENCES_KEY} from '../src/preferences';

const CONFIG = 'proxies:\n  - {name: A, type: ss, server: example.invalid, port: 443, cipher: aes-128-gcm, password: test}\nproxy-groups:\n  - {name: Proxy, type: select, proxies: [A]}\nrules: ["MATCH,Proxy"]\n';
const failure = (code: string, message: string): NativeReply => ({ok: false, error: {code, message}});
const success = (ip = '192.0.2.1'): NativeReply => ({ok: true, data: {status: 'ok', mode: 'rule', kind: 'proxy', group: 'Proxy', ip, cached: false}});

async function fixture(running = true) {
  let core: CoreSnapshot = {...structuredClone(INITIAL_CORE), instanceId: 'instance-one', generation: running ? 7 : 0,
    state: running ? 'running' : 'stopped', revision: running ? 'revision-one' : undefined,
    groups: [{name: 'Proxy', type: 'Selector', now: 'A', all: ['A']}], nodes: [{name: 'A', type: 'ss'}]};
  let egress: (payload: Record<string, unknown>) => unknown = () => success();
  let start: ((payload: Record<string, unknown>) => unknown) | undefined;
  const calls: Array<{method: string; payload: Record<string, unknown>}> = [];
  const transport: NativeTransport = {async invoke(method, raw) {
    const payload = JSON.parse(raw); calls.push({method, payload});
    if (method === 'core.egress') return JSON.stringify(await egress(payload));
    if (method === 'core.start' && start) return JSON.stringify(await start(payload));
    const data = method === 'core.snapshot' ? structuredClone(core) : method === 'storage.get' ? {value: payload.key === PREFERENCES_KEY ? {version: 1, preferences: initialPreferences()} : null}
      : method === 'settings.sync' ? {settings: payload.settings, requiresReconnect: false, validationLevel: 'structure'}
        : method === 'core.validate' ? {valid: true} : method === 'links.poll' ? [] : {};
    return JSON.stringify({ok: true, data});
  }};
  const client = createClient(transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await client.initialize(); await client.command('refreshSnapshot');
  return {client, calls, setEgress: (handler: typeof egress) => {egress = handler;}, setStart: (handler: NonNullable<typeof start>) => {start = handler;},
    setCore: (next: Partial<CoreSnapshot>) => {core = {...core, ...next};}};
}
function assertReadOnly(calls: Array<{method: string}>) {
  assert.equal(calls.some(call => ['core.start', 'core.stop', 'core.select', 'core.mode', 'core.tun', 'core.systemProxy', 'core.delay'].includes(call.method)), false);
}
async function settle() {for (let turn = 0; turn < 12; turn++) await Promise.resolve();}

test('出口组织和原始零分保留；坏元信息不覆盖有效IP或伪造优质评分', async () => {
  const {client, calls, setEgress} = await fixture();
  try {
    setEgress(() => ({ok:true,data:{status:'ok',mode:'rule',kind:'proxy',ip:'8.8.4.4',cached:false,organization:'Example Network',ipType:'hosting',riskScore:0,metadataSource:'ipquery'}}));
    await client.command('loadEgress');
    assert.equal(client.getState().egress?.organization, 'Example Network');
    assert.equal(client.getState().egress?.riskScore, 0);
    assert.equal(client.getState().egress?.ipType, 'hosting');
    for (const bad of [{riskScore:'0'}, {riskScore:101}, {riskScore:-1}, {riskScore:null}, {metadataSource:'unknown'}, {organization:'bad\norganization',ipType:'invented',riskScore:undefined}]) {
      setEgress(() => ({ok:true,data:{status:'ok',mode:'rule',kind:'proxy',ip:'8.8.4.4',cached:false,organization:'Example',ipType:'hosting',riskScore:0,metadataSource:'ipquery',...bad}}));
      await client.command('loadEgress', {force:true});
      assert.equal(client.getState().egress?.ip, '8.8.4.4');
      assert.equal(client.getState().egress?.status, 'ok');
      assert.equal(client.getState().egress?.riskScore, undefined);
      assert.equal(client.getState().error, undefined);
    }
    assertReadOnly(calls);
  } finally {client.dispose();}
});

test('旧接口失败仅留在出口区域，同实例切路由或强制刷新也不重复调用且不清写全局错误', async () => {
  const {client, calls, setCore, setEgress} = await fixture();
  setEgress(() => failure('UNKNOWN_METHOD', '不支持的内核方法：core.egress'));
  await client.command('setMode', {mode: 'invalid'}); const globalError = client.getState().error;
  const before = structuredClone(client.getState().core);
  await client.command('loadEgress', {group: 'Proxy'});
  assert.equal(client.getState().error, globalError); assert.deepEqual(client.getState().core, before);
  assert.equal(client.getState().egressErrorCode, 'UNKNOWN_METHOD'); assert.match(client.getState().egressError!, /当前运行服务不支持出口查询/);
  assert.equal(client.getState().egressUnsupported, true); assert.equal(client.getState().egressLoading, false);
  await client.command('window.state'); assert.match(client.getState().egressError!, /连接状态不受影响/);
  await client.command('loadEgress', {group: 'Proxy', force: true});
  setCore({mode: 'global', generation: 8}); await client.command('refreshSnapshot');
  await client.command('loadEgress', {group: 'GLOBAL'});
  assert.equal(calls.filter(call => call.method === 'core.egress').length, 1);
  assert.equal(client.getState().egressUnsupported, true); assertReadOnly(calls); client.dispose();
});

test('实际实例更换后解除不支持标记，新实例低代次可获得真实出口', async () => {
  const {client, calls, setCore, setEgress} = await fixture();
  setEgress(() => failure('UNSUPPORTED_METHOD', 'unsupported method')); await client.command('loadEgress', {group: 'Proxy'});
  assert.equal(client.getState().egressUnsupported, true);
  setCore({instanceId: 'instance-two', generation: 0}); await client.command('refreshSnapshot');
  assert.equal(client.getState().egressUnsupported, false); assert.equal(client.getState().egressError, undefined);
  setEgress(() => success('192.0.2.2')); await client.command('loadEgress', {group: 'Proxy'});
  assert.equal(client.getState().egress?.ip, '192.0.2.2'); assert.equal(client.getState().egressLoading, false);
  assert.equal(client.getState().error, undefined); assert.equal(calls.filter(call => call.method === 'core.egress').length, 2);
  assertReadOnly(calls); client.dispose();
});

test('出口 UNKNOWN_METHOD 与显式启动并发不误报启动失败，也不吞掉真实启动错误', async () => {
  for (const failStart of [false, true]) {
    const {client, calls, setCore, setEgress, setStart} = await fixture(false);
    await client.command('addProfile', {content: CONFIG});
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => {entered = resolve;});
    setStart(payload => new Promise(resolve => {release = () => {
      if (failStart) resolve(failure('CORE_START', '真实启动失败'));
      else {setCore({state: 'running', generation: 1, revision: String(payload.revision)}); resolve({ok: true, data: {}});}
    }; entered();}));
    setEgress(() => failure('UNKNOWN_METHOD', '不支持的内核方法：core.egress'));
    const pendingStart = client.command('start'); await started;
    await client.command('loadEgress', {group: 'Proxy'});
    assert.equal(client.getState().error, undefined); release(); await pendingStart;
    assert.equal(client.getState().core.state, failStart ? 'stopped' : 'running');
    assert.equal(client.getState().error, failStart ? '真实启动失败' : undefined);
    await client.command('loadEgress', {group: 'Proxy', force: true});
    assert.equal(client.getState().error, failStart ? '真实启动失败' : undefined);
    assert.equal(calls.filter(call => call.method === 'core.start').length, 1);
    assert.equal(calls.some(call => ['core.stop', 'core.select', 'core.mode'].includes(call.method)), false);
    assert.equal(calls.filter(call => call.method === 'core.egress').length, 1); client.dispose();
  }
});

test('旧实例迟到的不支持错误及旧路由成功不覆盖新查询，加载结束且不修改核心', async () => {
  const {client, calls, setCore, setEgress} = await fixture(); let release!: (reply: NativeReply) => void;
  setEgress(() => new Promise(resolve => {release = resolve;}));
  const first = client.command('loadEgress', {group: 'Proxy'});
  setCore({instanceId: 'instance-two', generation: 0}); await client.command('refreshSnapshot'); await first;
  assert.equal(client.getState().egressLoading, false);
  setEgress(() => success('192.0.2.9')); await client.command('loadEgress', {group: 'Proxy'});
  release(failure('UNKNOWN_METHOD', 'old process')); await Promise.resolve(); await Promise.resolve();
  assert.equal(client.getState().egress?.ip, '192.0.2.9'); assert.equal(client.getState().egressUnsupported, false);
  assert.equal(client.getState().egressError, undefined);
  setEgress(() => new Promise(resolve => {release = resolve;}));
  const oldRoute = client.command('loadEgress', {group: 'Proxy'});
  setCore({mode: 'direct'}); await client.command('refreshSnapshot'); await oldRoute;
  release(success('192.0.2.20')); await Promise.resolve(); await Promise.resolve();
  assert.equal(client.getState().egress, undefined); assert.equal(client.getState().egressLoading, false);
  assert.equal(client.getState().core.mode, 'direct'); assertReadOnly(calls); client.dispose();
});

test('真实网络失败报告和坏响应只影响出口区域', async () => {
  const {client, calls, setEgress} = await fixture(); const before = structuredClone(client.getState().core);
  setEgress(() => ({ok: true, data: {status: 'error', mode: 'rule', kind: 'proxy', group: 'Proxy', cached: false, error: '真实连接超时'}}));
  await client.command('loadEgress', {group: 'Proxy'});
  assert.equal(client.getState().egress?.error, '真实连接超时'); assert.equal(client.getState().egressError, undefined);
  setEgress(() => ({ok: true, data: {ip: 'invalid'}})); await client.command('loadEgress', {group: 'Proxy'});
  assert.equal(client.getState().egressErrorCode, 'EGRESS_RESPONSE'); assert.equal(client.getState().error, undefined);
  assert.deepEqual(client.getState().core, before); assertReadOnly(calls); client.dispose();
});

test('旧原生查询收尾期间切模式，新查询静默等待补查且不接受旧模式结果', async context => {
  const {client, calls, setCore, setEgress} = await fixture();
  let releaseOld!: (reply: NativeReply) => void, nativeBusy = true, invocation = 0;
  setEgress(() => {
    if (++invocation === 1) return new Promise(resolve => {releaseOld = resolve;});
    return nativeBusy ? failure('EGRESS_BUSY', '出口查询进行中，请稍后重试')
      : {ok: true, data: {status: 'ok', mode: 'global', kind: 'proxy', ip: '192.0.2.25', cached: false}};
  });
  context.mock.timers.enable({apis: ['setTimeout']});
  try {
    const old = client.command('loadEgress');
    setCore({mode: 'global'}); await client.command('refreshSnapshot'); await old;
    const current = client.command('loadEgress'); await settle();
    assert.equal(invocation, 2); assert.equal(client.getState().egressLoading, true);
    assert.equal(client.getState().egressError, undefined); assert.equal(client.getState().error, undefined);
    await client.command('loadEgress'); assert.equal(invocation, 2, '等待期间重复触发不能并发查询');
    nativeBusy = false; releaseOld(success('192.0.2.99')); await settle();
    assert.equal(client.getState().egress, undefined, '旧模式结果不得复活');
    context.mock.timers.tick(500); await current;
    assert.equal(invocation, 3); assert.equal(client.getState().egress?.ip, '192.0.2.25');
    assert.equal(client.getState().egress?.mode, 'global'); assert.equal(client.getState().egressLoading, false);
    assert.equal(client.getState().egressError, undefined); assert.equal(client.getState().error, undefined);
    assert.equal(client.getState().alerts?.length || 0, 0); assertReadOnly(calls);
  } finally {context.mock.timers.reset(); client.dispose();}
});

test('持续忙不会重置十五秒总预算，超时后没有后台重试或忙弹窗', async context => {
  const {client, calls, setEgress} = await fixture();
  setEgress(() => failure('EGRESS_BUSY', '出口查询进行中，请稍后重试'));
  context.mock.timers.enable({apis: ['setTimeout']});
  try {
    const request = client.command('loadEgress'); await settle();
    for (let turn = 0; turn < 3; turn++) {context.mock.timers.tick(500); await settle();}
    assert.equal(calls.filter(call => call.method === 'core.egress').length, 4);
    assert.equal(client.getState().egressError, undefined);
    context.mock.timers.tick(13501); await request; await settle();
    assert.equal(client.getState().egressErrorCode, 'EGRESS_TIMEOUT');
    assert.equal(client.getState().egressLoading, false); assert.notEqual(client.getState().egressUnsupported, true);
    const completedCalls = calls.length;
    context.mock.timers.tick(60000); await settle(); assert.equal(calls.length, completedCalls);
    assert.equal(client.getState().error, undefined); assert.equal(client.getState().alerts?.length || 0, 0); assertReadOnly(calls);
  } finally {context.mock.timers.reset(); client.dispose();}
});

test('忙等待在路由失效、实例切换或关闭后取消，不发起后续调用', async context => {
  context.mock.timers.enable({apis: ['setTimeout']});
  try {
    for (const change of ['route', 'instance', 'dispose']) {
      const {client, calls, setCore, setEgress} = await fixture();
      try {
        setEgress(() => failure('EGRESS_BUSY', '出口查询进行中，请稍后重试'));
        const request = client.command('loadEgress'); await settle();
        assert.equal(calls.filter(call => call.method === 'core.egress').length, 1);
        if (change === 'dispose') client.dispose();
        else {setCore(change === 'route' ? {mode: 'direct'} : {instanceId: 'instance-next', generation: 0}); await client.command('refreshSnapshot');}
        await request;
        const count = calls.filter(call => call.method === 'core.egress').length;
        context.mock.timers.tick(30000); await settle();
        assert.equal(calls.filter(call => call.method === 'core.egress').length, count, change); assert.equal(client.getState().egress, undefined);
        assert.equal(client.getState().egressError, undefined); assert.equal(client.getState().error, undefined); assertReadOnly(calls);
      } finally {client.dispose();}
    }
  } finally {context.mock.timers.reset();}
});

test('忙状态解除后真实异常立即保留，不继续重试或错误标为不支持', async context => {
  const {client, calls, setEgress} = await fixture(); let invocation = 0;
  const before = structuredClone(client.getState().core);
  setEgress(() => ++invocation === 1 ? failure('EGRESS_BUSY', '出口查询进行中，请稍后重试') : failure('UPSTREAM_DENIED', '真实上游拒绝'));
  context.mock.timers.enable({apis: ['setTimeout']});
  try {
    const request = client.command('loadEgress'); await settle();
    context.mock.timers.tick(500); await request;
    assert.equal(invocation, 2); assert.equal(client.getState().egressErrorCode, 'UPSTREAM_DENIED');
    assert.equal(client.getState().egressError, '真实上游拒绝'); assert.notEqual(client.getState().egressUnsupported, true);
    context.mock.timers.tick(30000); await settle(); assert.equal(invocation, 2);
    assert.deepEqual(client.getState().core, before); assertReadOnly(calls);
  } finally {context.mock.timers.reset(); client.dispose();}
});

test('悬挂查询有界结束，同期重复调用去重；超时及关闭后的迟到结果均被丢弃', async context => {
  const {client, calls, setEgress} = await fixture(); let release!: (reply: NativeReply) => void;
  setEgress(() => new Promise(resolve => {release = resolve;}));
  context.mock.timers.enable({apis: ['setTimeout']});
  try {
    const request = client.command('loadEgress', {group: 'Proxy'});
    await client.command('loadEgress', {group: 'Proxy'});
    assert.equal(calls.filter(call => call.method === 'core.egress').length, 1);
    context.mock.timers.tick(15001); await request;
    assert.equal(client.getState().egressLoading, false); assert.equal(client.getState().egressErrorCode, 'EGRESS_TIMEOUT');
    release(success()); await Promise.resolve(); await Promise.resolve(); assert.equal(client.getState().egress, undefined);
    const last = client.command('loadEgress', {group: 'Proxy'}); client.dispose(); await last;
    release(success()); await Promise.resolve(); await Promise.resolve(); assert.equal(client.getState().egress, undefined);
    assert.equal(client.getState().error, undefined); assertReadOnly(calls);
  } finally {context.mock.timers.reset(); client.dispose();}
});

test('无关自动组刷新不取消显式出口，相关组改变仍丢弃旧结果', async () => {
  const {client, calls, setCore, setEgress} = await fixture();
  const selected = {name: 'Proxy', type: 'Selector', now: 'A', all: ['A', 'B']};
  const unused = {name: 'Unused', type: 'URLTest', now: 'C', all: ['C', 'D']};
  setCore({groups: [selected, unused]}); await client.command('refreshSnapshot');
  let release!: (reply: NativeReply) => void;
  setEgress(() => new Promise(resolve => {release = resolve;}));
  try {
    const first = client.command('loadEgress', {group: 'Proxy'});
    setCore({groups: [selected, {...unused, now: 'D'}]}); await client.command('refreshSnapshot');
    assert.equal(client.getState().egressLoading, true);
    release(success('192.0.2.25')); await first;
    assert.equal(client.getState().egress?.ip, '192.0.2.25');
    const stale = client.command('loadEgress', {group: 'Proxy'});
    setCore({groups: [{...selected, now: 'B'}, unused]}); await client.command('refreshSnapshot'); await stale;
    release(success('192.0.2.26')); await settle();
    assert.equal(client.getState().egress, undefined); assert.equal(client.getState().egressLoading, false);
    assertReadOnly(calls);
  } finally {client.dispose();}
});
