import assert from 'node:assert/strict';
import test from 'node:test';
import {INITIAL_CORE, type CoreSnapshot, type NativeReply, type NativeTransport, type NodeDiagnosis} from '@nodex/contracts';
import {createClient} from '../src/index';
import {initialPreferences, PREFERENCES_KEY} from '../src/preferences';
import {nodeDiagnosis} from '../src/management';

const good = (name: string): NodeDiagnosis => ({name, type: 'AnyTLS', status: 'success', startedAt: '2026-11-16T00:00:00Z', finishedAt: '2026-11-16T00:00:01Z', delay: 12,
  steps: [{id: 'entry_dns', status: 'ok', message: '实际解析结果', addresses: ['192.0.2.1']},
    {id: 'entry_connect', status: 'proven_by_request', message: '由实际请求证明'},
    {id: 'node_tls', status: 'not_observable', message: '复用连接没有新的独立握手证据'},
    {id: 'authentication', status: 'proven_by_request', message: '由实际请求证明'},
    {id: 'url_test', status: 'ok', message: 'HTTP 实际响应', statusCode: 204}]});
const failure = (code: string, message: string): NativeReply => ({ok: false, error: {code, message}});

async function fixture() {
  let core: CoreSnapshot = {...structuredClone(INITIAL_CORE), state: 'running', instanceId: 'instance-one', generation: 7, revision: 'revision-one', nodes: [{name: 'A', type: 'AnyTLS'}, {name: 'B', type: 'ss'}]};
  let diagnose: (payload: Record<string, unknown>) => unknown = payload => ({ok: true, data: good(String(payload.name))});
  let progress: (payload: Record<string, unknown>) => unknown = () => failure('NO_DIAGNOSIS', '诊断未运行');
  const reports = new Map<string, unknown>();
  const calls: Array<{method: string; payload: Record<string, unknown>}> = [];
  const transport: NativeTransport = {async invoke(method, raw) {
    const payload = JSON.parse(raw); calls.push({method, payload});
    if (method === 'core.nodeDiagnosis') return JSON.stringify(await diagnose(payload));
    if (method === 'core.diagnosisProgress') return JSON.stringify(await progress(payload));
    if (method === 'storage.set' && String(payload.key).startsWith('nodex.diagnosis.v1.')) {
      reports.set(String(payload.key), structuredClone(payload.value));
    }
    const data = method === 'core.snapshot' ? structuredClone(core) : method === 'storage.get' ? {value: payload.key === PREFERENCES_KEY ? {version: 1, preferences: initialPreferences()} : reports.get(String(payload.key)) ?? null}
      : method === 'settings.sync' ? {settings: payload.settings, requiresReconnect: false, validationLevel: 'structure'} : method === 'links.poll' ? [] : {};
    return JSON.stringify({ok: true, data});
  }};
  const reopen = async (profileId?: string) => {
    if (profileId) reports.set('nodex.client.v1', {version: 1, activeProfileId: profileId,
      profiles: [{id: profileId, name: profileId, kind: 'file', revision: 'revision-one', config: 'rules: ["MATCH,DIRECT"]'}]});
    const next = createClient(transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
    await next.initialize(); await next.command('refreshSnapshot');
    return next;
  };
  const client = await reopen();
  return {client, calls, reopen, setDiagnosis: (handler: typeof diagnose) => {diagnose = handler;},
    setProgress: (handler: typeof progress) => {progress = handler;}, setCore: (next: Partial<CoreSnapshot>) => {core = {...core, ...next};}};
}
function assertReadOnly(calls: Array<{method: string}>) {
  assert.equal(calls.some(call => ['core.start', 'core.stop', 'core.select', 'core.mode', 'core.tun', 'core.systemProxy', 'core.delay'].includes(call.method)), false);
}

test('本次连接的步骤先于最终结果显示，入口和目标握手独立，终态停止查询', async () => {
  const {client, calls, setDiagnosis, setProgress} = await fixture();
  const start = '2026-11-18T07:00:00Z';
  const first: NodeDiagnosis['steps'][number] = {id: 'entry_connect', status: 'running', message: '尝试入口',
    connectionAttempts: [{address: '192.0.2.3:443', network: 'tcp', status: 'running'}, {address: '[2001:db8::3]:443', network: 'tcp', status: 'running'}],
    events: [{message: 'TCP 拨号', status: 'running', at: start, address: '192.0.2.3:443'}]};
  const attempts: NonNullable<NodeDiagnosis['steps'][number]['connectionAttempts']> = [
    {address: '192.0.2.3:443', status: 'selected', firstResponse: true, delayMs: 0},
    {address: '[2001:db8::3]:443', status: 'discarded'},
  ];
  try {
    let id: unknown;
    setDiagnosis(payload => {id = payload.requestId; return {ok: true, data: {requestId: id, name: 'A', type: 'Vless', startedAt: start, status: 'running', steps: [first]}};});
    setProgress(payload => {
      assert.equal(payload.requestId, id);
      return {ok: true, data: {requestId: id, name: 'A', type: 'Vless', startedAt: start, finishedAt: start, status: 'error', error: 'certificate rejected', steps: [
        {...first, status: 'ok', observedAddress: '192.0.2.3:443', connectionAttempts: attempts}, {id: 'node_tls', status: 'ok', message: 'TLS 1.3'},
        {id: 'protocol', status: 'ok', message: '协议头已发送'}, {id: 'target_tls', status: 'error', message: 'certificate rejected'}]}};
    });
    const finished = client.command('diagnoseNode', {name: 'A'});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(client.getState().nodeDiagnosisLoading, true);
    assert.deepEqual(client.getState().nodeDiagnosis?.steps, [first]); assert.ok(id);
    await finished;
    assert.equal(client.getState().nodeDiagnosisLoading, false);
    assert.deepEqual(client.getState().nodeDiagnosis?.steps.map(step => step.id), ['entry_connect', 'node_tls', 'protocol', 'target_tls']);
    assert.deepEqual(client.getState().nodeDiagnosis?.steps[0].connectionAttempts, attempts);
    assert.equal(calls.filter(item => item.method === 'core.diagnosisProgress').length, 1); assertReadOnly(calls);
  } finally {client.dispose();}
});

test('进度返回错误任务时保留本轮已完成阶段，不接受其他请求的阶段', async () => {
  const {client, setDiagnosis, setProgress} = await fixture();
  try {
    setDiagnosis(payload => ({ok: true, data: {...good('A'), finishedAt: undefined, requestId: payload.requestId, status: 'running', steps: [good('A').steps[0]]}}));
    setProgress(() => ({ok: true, data: {...good('A'), requestId: 'stale'}}));
    await client.command('diagnoseNode', {name: 'A'});
    assert.equal(client.getState().nodeDiagnosisErrorCode, 'DIAGNOSIS_RESPONSE');
    assert.equal(client.getState().nodeDiagnosisLoading, false); assert.deepEqual(client.getState().nodeDiagnosis?.steps, [good('A').steps[0]]);
    assert.throws(() => nodeDiagnosis({...good('A'), steps: [{...good('A').steps[0], events: [{at: 'invalid', status: 'ok', message: 'bad'}]}]}), /响应无效/);
  } finally {client.dispose();}
});

test('节点诊断保留两族全部候选，各自独立于实际连接对端', () => {
  const report = good('A');
  const addresses = ['192.0.2.3', '192.0.2.5', '2001:db8::3', '2001:db8::5'];
  report.steps[0].resolution = {addresses, source: 'resolver'};
  report.steps[1].observedAddress = '192.0.2.5:443';
  assert.deepEqual(nodeDiagnosis(report), report);
  for (const resolution of [{source: 'socket', addresses}, {source: 'resolver', addresses: {}}, {source: 'hosts', addresses: [null]}]) {
    assert.throws(() => nodeDiagnosis({...report, steps: [{...report.steps[0], resolution}]}), /诊断响应无效/);
  }
});

test('配置备用DNS真实producer响应保留主上游错误与全部地址，不被旧source枚举拒绝', async () => {
  const report = good('A');
  report.steps[0] = {id: 'entry_dns', status: 'ok', source: 'configured_backup', cached: false,
    message: '主配置 DNS 失败，独立配置备用解析成功，不代表当前节点 DNS 已恢复',
    addresses: ['192.0.2.1', '192.0.2.2', '2001:db8::1', '2001:db8::2'],
    upstreams: ['https://backup.example/dns-query'], primaryUpstreams: ['tls://primary.example:853'], primaryError: 'primary resolver timeout'};
  assert.deepEqual(nodeDiagnosis(report).steps[0], report.steps[0]);
  const {client, calls, setDiagnosis} = await fixture();
  try {
    setDiagnosis(() => ({ok: true, data: report})); await client.command('diagnoseNode', {name: 'A'});
    assert.equal(client.getState().nodeDiagnosisError, undefined);
    assert.deepEqual(client.getState().nodeDiagnosis?.steps[0], report.steps[0]);
    assert.equal(client.getState().nodeDiagnosis?.steps[0].addresses?.length, 4);
    assertReadOnly(calls);
  } finally {client.dispose();}
  for (const invalid of [{primaryUpstreams: 'bad'}, {primaryUpstreams: [123]}, {primaryError: {message: 'bad'}}, {primaryError: 123}]) {
    assert.throws(() => nodeDiagnosis({...report, steps: [{...report.steps[0], ...invalid}, ...report.steps.slice(1)]}), /诊断响应无效/);
  }
});

test('旧服务返回映射地址时，诊断隐藏入口应答和映射对端，保留其余连接结果', async () => {
  const report = good('A');
  report.steps[0] = {...report.steps[0], addresses: ['198.18.2.66'], addressWarning: '保留/映射网段，不能据此确认真实公网入口'};
  const failed = {status: 'failed', address: '192.0.2.5:1443', error: '连接被拒绝'} as const;
  report.steps[1] = {...report.steps[1], observedAddress: '198.18.2.66:1443', addressWarning: report.steps[0].addressWarning,
    connectionAttempts: [{address: '198.18.2.66:1443', status: 'selected'}, failed]};
  const {client, calls, setDiagnosis} = await fixture();
  try {
    setDiagnosis(() => ({ok: true, data: report}));
    await client.command('diagnoseNode', {name: 'A'});
    const diagnosis = client.getState().nodeDiagnosis!;
    assert.deepEqual(diagnosis.steps[0].addresses, []);
    assert.equal(diagnosis.steps[0].entryAddressUnavailable, true);
    assert.equal(diagnosis.steps[1].observedAddress, undefined);
    assert.equal(diagnosis.steps[1].addressWarning, undefined);
    assert.deepEqual(diagnosis.steps[1].connectionAttempts, [failed]);
    assert.equal(diagnosis.status, report.status);
    assert.deepEqual(diagnosis.steps.slice(2), report.steps.slice(2));
    assert.equal(client.getState().nodeDiagnosisError, undefined);
    assert.equal(client.getState().nodeDiagnosis?.steps[1].actualAddress, undefined);
    assertReadOnly(calls);
  } finally {client.dispose();}
  for (const invalid of [{addressWarning: null}, {addressWarning: 123}, {observedAddress: ['bad']}, {actualAddress: {ip: 'bad'}}]) {
    assert.throws(() => nodeDiagnosis({...report, steps: [{...report.steps[0], ...invalid}]}), /诊断响应无效/);
  }
  for (const invalid of [{firstResponse: 'true'}, {address: null}, {status: 'unexpected'}, {delayMs: -1}]) {
    assert.throws(() => nodeDiagnosis({...report, steps: [{...report.steps[1], connectionAttempts: [{...failed, ...invalid}]}]}), /诊断响应无效/);
  }
});

test('旧服务 UNKNOWN_METHOD 明确留在本页；普通窗口操作不清掉错误，重试获得真实报告', async () => {
  const {client, calls, setDiagnosis} = await fixture();
  setDiagnosis(() => failure('UNKNOWN_METHOD', 'unknown method: core.nodeDiagnosis'));
  await client.command('diagnoseNode', {name: 'A'});
  assert.equal(client.getState().nodeDiagnosisTarget, 'A'); assert.equal(client.getState().nodeDiagnosisLoading, false);
  assert.equal(client.getState().nodeDiagnosisErrorCode, 'UNKNOWN_METHOD');
  assert.match(client.getState().nodeDiagnosisError!, /当前运行服务不支持节点诊断/);
  assert.equal(client.getState().nodeDiagnosis, undefined);
  await client.command('window.state'); assert.match(client.getState().nodeDiagnosisError!, /不支持节点诊断/);
  setDiagnosis(() => ({ok: true, data: good('A')})); await client.command('diagnoseNode', {name: 'A'});
  assert.equal(client.getState().nodeDiagnosis?.steps.length, 5);
  assert.equal(client.getState().nodeDiagnosis?.steps[2].status, 'not_observable');
  assert.equal(client.getState().nodeDiagnosisError, undefined); assert.equal(client.getState().nodeDiagnosisLoading, false);
  assertReadOnly(calls); client.dispose();
});

test('NOT_RUNNING/STALE_OPERATION/NODE_NOT_FOUND/DELAY_BUSY 前置失败均可见且加载结束', async () => {
  const {client, calls, setDiagnosis} = await fixture();
  for (const [code, message] of [['NOT_RUNNING', '请先连接后诊断'], ['STALE_OPERATION', '当前配置已改变'], ['NODE_NOT_FOUND', '请选择当前配置中的实际节点'], ['DELAY_BUSY', '诊断名额已满，请稍后重试']]) {
    setDiagnosis(() => failure(code, message)); await client.command('diagnoseNode', {name: 'A'});
    assert.equal(client.getState().nodeDiagnosisErrorCode, code); assert.equal(client.getState().nodeDiagnosisError, message);
    assert.equal(client.getState().nodeDiagnosisLoading, false); assert.equal(client.getState().busy.diagnoseNode, false);
    assert.equal(client.getState().nodeDiagnosisTarget, 'A'); assert.equal(client.getState().nodeDiagnosis, undefined);
  }
  assertReadOnly(calls); client.dispose();
});

test('无效报告或节点身份不符有明确失败，普通网络失败仍保留五阶段实际报告', async () => {
  const {client, calls, setDiagnosis} = await fixture();
  setDiagnosis(() => ({ok: true, data: {...good('A'), steps: [{id: 'unknown-stage', status: 'ok', message: 'bad'}]}}));
  await client.command('diagnoseNode', {name: 'A'}); assert.equal(client.getState().nodeDiagnosisErrorCode, 'DIAGNOSIS_RESPONSE');
  setDiagnosis(() => ({ok: true, data: good('B')})); await client.command('diagnoseNode', {name: 'A'});
  assert.match(client.getState().nodeDiagnosisError!, /节点与本次请求不一致/); assert.equal(client.getState().nodeDiagnosis, undefined);
  const report = good('A'); report.status = 'error'; report.error = '实际远端拒绝连接'; report.steps[1] = {id: 'entry_connect', status: 'error', message: report.error}; report.steps[4].status = 'not_executed';
  setDiagnosis(() => ({ok: true, data: report})); await client.command('diagnoseNode', {name: 'A'});
  assert.equal(client.getState().nodeDiagnosis?.error, '实际远端拒绝连接'); assert.equal(client.getState().nodeDiagnosis?.steps.length, 5);
  assert.equal(client.getState().nodeDiagnosisError, undefined); assert.equal(client.getState().core.nodes[0].failed, undefined);
  assertReadOnly(calls); client.dispose();
});

test('新目标替代在途旧请求；迟到旧结果和旧 finally 不覆盖新目标、错误或加载状态', async () => {
  const {client, calls, setDiagnosis} = await fixture(); let release!: (value: unknown) => void;
  setDiagnosis(input => input.name === 'A' ? new Promise(resolve => {release = resolve;}) : failure('NODE_NOT_FOUND', 'B 已不在当前配置'));
  const first = client.command('diagnoseNode', {name: 'A'});
  assert.equal(client.getState().nodeDiagnosisLoading, true);
  await client.command('diagnoseNode', {name: 'B'}); await first;
  assert.equal(client.getState().nodeDiagnosisTarget, 'B'); assert.equal(client.getState().nodeDiagnosisError, 'B 已不在当前配置');
  release({ok: true, data: good('A')}); await Promise.resolve(); await Promise.resolve();
  assert.equal(client.getState().nodeDiagnosisTarget, 'B'); assert.equal(client.getState().nodeDiagnosis, undefined);
  assert.equal(client.getState().nodeDiagnosisError, 'B 已不在当前配置'); assert.equal(client.getState().nodeDiagnosisLoading, false);
  assertReadOnly(calls); client.dispose();
});

test('实例或代次变化立即变为可重试说明，不静默丢报告，旧同名回复不盖重试结果', async () => {
  const {client, calls, setDiagnosis, setCore} = await fixture(); let release!: (value: unknown) => void;
  setDiagnosis(() => new Promise(resolve => {release = resolve;}));
  const first = client.command('diagnoseNode', {name: 'A'});
  setCore({instanceId: 'instance-two', generation: 0, revision: 'revision-two'}); await client.command('refreshSnapshot'); await first;
  assert.equal(client.getState().nodeDiagnosisTarget, 'A'); assert.equal(client.getState().nodeDiagnosisLoading, false);
  assert.equal(client.getState().nodeDiagnosisErrorCode, 'STALE_OPERATION'); assert.match(client.getState().nodeDiagnosisError!, /重新诊断/);
  setDiagnosis(() => ({ok: true, data: good('A')})); await client.command('diagnoseNode', {name: 'A'});
  release({ok: true, data: {...good('A'), delay: 999}}); await Promise.resolve(); await Promise.resolve();
  assert.equal(client.getState().nodeDiagnosis?.delay, 12);
  setCore({generation: 1}); await client.command('refreshSnapshot');
  assert.equal(client.getState().nodeDiagnosis?.delay, 12); assert.equal(client.getState().nodeDiagnosisErrorCode, undefined);
  assertReadOnly(calls); client.dispose();
});

test('恢复诊断页面只读报告；再次点击相同节点创建新探测，失败时保留上次完整结果', async () => {
  const {client, reopen, calls, setDiagnosis, setCore} = await fixture();
  client.dispose();
  const original = await reopen('订阅一');
  const saved = good('A');
  saved.steps[4].message = 'Head "https://www.gstatic.com/[已隐藏路径]": context deadline exceeded';
  setDiagnosis(() => ({ok: true, data: {...saved, delay: 154}}));
  await original.command('diagnoseNode', {name: 'A'});
  assert.equal(original.getState().nodeDiagnosis?.delay, 154);
  original.dispose();
  setCore({instanceId: 'restarted', generation: 0});
  const restarted = await reopen('订阅一');
  try {
    await restarted.command('restoreNodeDiagnosis', {name: 'A'});
    await restarted.command('restoreNodeDiagnosis', {name: 'A'});
    assert.equal(restarted.getState().nodeDiagnosis?.delay, 154);
    assert.equal(restarted.getState().nodeDiagnosis?.steps[4].message,
      'Head "https://www.gstatic.com（旧版未记录路径）": context deadline exceeded');
    assert.equal(calls.filter(call => call.method === 'core.nodeDiagnosis').length, 1);
    setDiagnosis(() => ({ok: true, data: {...good('A'), delay: 31}}));
    await restarted.command('diagnoseNode', {name: 'A'});
    assert.equal(restarted.getState().nodeDiagnosis?.delay, 31);
    const probes = calls.filter(call => call.method === 'core.nodeDiagnosis');
    assert.equal(probes.length, 2);
    assert.notEqual(probes[0].payload.requestId, probes[1].payload.requestId);
    setDiagnosis(() => failure('NATIVE_TRANSPORT', '连接服务暂不可用'));
    await restarted.command('diagnoseNode', {name: 'A'});
    assert.equal(restarted.getState().nodeDiagnosis?.delay, 31);
    assert.equal(restarted.getState().nodeDiagnosisError, '连接服务暂不可用');
    const sameName = await reopen('订阅二');
    try {
      await sameName.command('restoreNodeDiagnosis', {name: 'A'});
      assert.equal(sameName.getState().nodeDiagnosis, undefined);
      assert.equal(calls.filter(call => call.method === 'core.nodeDiagnosis').length, 3);
    } finally {sameName.dispose();}
  } finally {restarted.dispose();}
});

test('永不返回的 IPC 有界结束，迟到成功不伪装超时之后已拿到报告', async context => {
  const {client, calls, setDiagnosis} = await fixture(); let release!: (value: unknown) => void;
  setDiagnosis(() => new Promise(resolve => {release = resolve;}));
  context.mock.timers.enable({apis: ['setTimeout']});
  try {
    const request = client.command('diagnoseNode', {name: 'A', timeout: 25});
    assert.equal(client.getState().nodeDiagnosisLoading, true);
    context.mock.timers.tick(5026); await request;
    assert.equal(client.getState().nodeDiagnosisLoading, false); assert.equal(client.getState().nodeDiagnosisErrorCode, 'DIAGNOSIS_TIMEOUT');
    assert.match(client.getState().nodeDiagnosisError!, /尚未获得结果/);
    release({ok: true, data: good('A')}); await Promise.resolve(); await Promise.resolve();
    assert.equal(client.getState().nodeDiagnosis, undefined); assert.equal(client.getState().nodeDiagnosisErrorCode, 'DIAGNOSIS_TIMEOUT');
    assert.equal(client.getState().core.nodes[0].failed, undefined); assertReadOnly(calls);
  } finally {context.mock.timers.reset(); client.dispose();}
});

test('非法参数也有本页原因，未发起任何原生探测或连接变更', async () => {
  const {client, calls} = await fixture();
  await client.command('diagnoseNode', {name: 'A', timeout: 0});
  assert.equal(client.getState().nodeDiagnosisErrorCode, 'INVALID_INPUT'); assert.equal(client.getState().nodeDiagnosisLoading, false);
  assert.match(client.getState().nodeDiagnosisError!, /诊断超时/); assert.equal(client.getState().nodeDiagnosisTarget, 'A');
  assert.equal(calls.some(call => call.method === 'core.nodeDiagnosis'), false); assertReadOnly(calls); client.dispose();
});
