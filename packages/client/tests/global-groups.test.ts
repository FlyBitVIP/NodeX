import assert from 'node:assert/strict';
import test from 'node:test';
import {INITIAL_CORE, type CoreSnapshot, type NativeTransport, type ProxyGroup} from '@nodex/contracts';
import {createClient, parseSubscription} from '../src/index';
import {validateGlobalGroup} from '../src/global-groups';
import {initialPreferences, PREFERENCES_KEY} from '../src/preferences';
import {profilePreview} from '../src/preview';

test('停核预览保留直接成员顺序，自动组只恢复用户明确选择的成员', () => {
  const config = `
proxies:
  - {name: '节点 β ', type: ss, server: example.invalid, port: 443, cipher: aes-128-gcm, password: test}
  - {name: '节点 κ', type: ss, server: example.invalid, port: 443, cipher: aes-128-gcm, password: test}
proxy-groups:
  - {name: ' 海图 ', type: select, proxies: ['切换算法', '节点 β ', REJECT-DROP]}
  - {name: '切换算法', type: fallback, proxies: ['节点 κ', '节点 β ']}
  - {name: '别的分组', type: select, proxies: ['节点 κ']}
rules: ['MATCH, 海图 ']
`;
  const parsed = parseSubscription(config);
  const profile = {...parsed, id: 'preview', name: '测试订阅', kind: 'file' as const, createdAt: '2026-11-18T00:00:00Z'};
  const before = profilePreview(profile);
  assert.deepEqual(before.groups[0].members, [
    {name: '切换算法', kind: 'group', type: 'Fallback'},
    {name: '节点 β ', kind: 'node', type: 'ss'},
    {name: 'REJECT-DROP', kind: 'builtin', type: 'RejectDrop'},
  ]);
  assert.equal(before.groups[0].now, '切换算法');
  assert.equal(before.groups[1].now, '');
  assert.equal(before.groups[1].selectable, true);
  assert.equal(profilePreview(profile, {'切换算法': '节点 β '}).groups[1].now, '节点 β ');
  assert.equal(profilePreview(profile, {'切换算法': '失效成员'}).groups[1].now, '');
  assert.equal(profilePreview(profile, {' 海图 ': '节点 β '}).groups[0].now, '节点 β ');
  assert.equal(profilePreview(profile, {' 海图 ': '别的分组'}).groups[0].now, '切换算法');
});

const CONFIG = `
proxies:
  - {name: A, type: ss, server: example.invalid, port: 443, cipher: aes-128-gcm, password: test}
  - {name: B, type: ss, server: example.invalid, port: 443, cipher: aes-128-gcm, password: test}
proxy-groups:
  - {name: Manual, type: select, proxies: [A, B]}
  - {name: Auto, type: url-test, proxies: [A, B]}
  - {name: Fail, type: fallback, proxies: [A, B]}
  - {name: Balance, type: load-balance, proxies: [A, B]}
rules: ["MATCH,Manual"]
`;
const GROUPS: ProxyGroup[] = [
  {name: 'GLOBAL', type: 'Selector', now: 'DIRECT', all: ['Manual', 'Auto', 'Fail', 'Balance', 'A', 'B', 'DIRECT'], source: 'internal'},
  {name: 'Manual', type: 'Selector', now: 'A', all: ['A', 'B'], source: 'subscription'},
  {name: 'Auto', type: 'URLTest', now: 'B', all: ['A', 'B'], source: 'subscription', selectable: true, fixed: ''},
  {name: 'Fail', type: 'Fallback', now: 'A', all: ['A', 'B'], source: 'subscription', selectable: true, fixed: ''},
  {name: 'Balance', type: 'LoadBalance', now: '', all: ['A', 'B'], source: 'subscription', selectable: false},
];
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

async function fixture(mode: CoreSnapshot['mode'] = 'global', options: {state?: CoreSnapshot['state']; selections?: Record<string, string>; startGroups?: ProxyGroup[]} = {}) {
  const parsed = parseSubscription(CONFIG);
  const profile = {id: 'profile', name: 'Local', kind: 'file', config: parsed.config, revision: parsed.revision, createdAt: '2026-11-18T00:00:00Z'};
  const records = new Map<string, unknown>([
    [PREFERENCES_KEY, {version: 1, preferences: initialPreferences()}],
    ['nodex.client.v1', {version: 1, profiles: [profile], activeProfileId: profile.id, profileSelections: {profile: options.selections || {}}, orderRequests: {}}],
  ]);
  let core: CoreSnapshot = {...structuredClone(INITIAL_CORE), state: options.state || 'running', mode, instanceId: 'fixture', generation: 7, revision: parsed.revision, groups: structuredClone(GROUPS), nodes: [{name: 'A', type: 'ss'}, {name: 'B', type: 'ss'}]};
  let failure: ((method: string, payload: Record<string, unknown>) => string | undefined) | undefined;
  const calls: Array<{method: string; payload: Record<string, unknown>}> = [];
  const transport: NativeTransport = {async invoke(method, raw) {
    const payload = JSON.parse(raw); calls.push({method, payload});
    const error = failure?.(method, payload);
    if (error) return JSON.stringify({ok: false, error: {code: 'FIXTURE_REJECTED', message: error}});
    let data: unknown = {};
    if (method === 'storage.get') data = {value: records.get(String(payload.key)) ?? null};
    else if (method === 'storage.set') records.set(String(payload.key), structuredClone(payload.value));
    else if (method === 'core.snapshot') data = structuredClone(core);
    else if (method === 'core.select') {
      const group = core.groups.find(item => item.name === payload.group);
      if (!group || !['Selector', 'URLTest', 'Fallback'].includes(group.type) || !group.all.includes(String(payload.name))) return JSON.stringify({ok: false, error: {code: 'INVALID_SELECTION', message: '原生拒绝无效组选择'}});
      const name = String(payload.name);
      core = {...core, groups: core.groups.map(item => item === group
        ? {...item, now: name, ...(item.fixed !== undefined && {fixed: name})} : item)};
    }
    else if (method === 'core.mode') core = {...core, mode: payload.mode as CoreSnapshot['mode'],
      groups: core.groups.map(group => group.name === 'GLOBAL' && payload.group ? {...group, now: String(payload.group)} : group)};
    else if (method === 'core.validate') data = {valid: true};
    else if (method === 'core.start') core = {...core, state: 'running', generation: core.generation + 1, revision: String(payload.revision), groups: structuredClone(options.startGroups || GROUPS)};
    else if (method === 'settings.sync') data = {settings: payload.settings, requiresReconnect: false, validationLevel: 'structure'};
    else if (method === 'links.poll') data = [];
    return JSON.stringify({ok: true, data});
  }};
  const client = createClient(transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await client.initialize(); await settle(); await client.command('refreshSnapshot');
  calls.length = 0;
  return {client, calls, records, setCore: (patch: Partial<CoreSnapshot>) => {core = {...core, ...patch};}, setFailure: (handler: typeof failure) => {failure = handler;}};
}
const mutations = (calls: Array<{method: string; payload: Record<string, unknown>}>) => calls.filter(call => ['core.mode', 'core.select', 'core.start', 'core.stop'].includes(call.method));

test('全局选择原自动/回退/均衡组仅设置GLOBAL，不将Now固定或重启核心', async () => {
  const {client, calls, records} = await fixture();
  try {
    for (const name of ['Auto', 'Fail', 'Balance']) {
      const before = structuredClone(client.getState().core.groups.filter(group => group.name !== 'GLOBAL'));
      calls.length = 0;
      await client.command('selectGlobalGroup', {group: name});
      assert.equal(client.getState().error, undefined);
      assert.deepEqual(mutations(calls).map(call => [call.method, call.payload.group, call.payload.name]), [['core.select', 'GLOBAL', name]]);
      assert.deepEqual(client.getState().core.groups.filter(group => group.name !== 'GLOBAL'), before);
      assert.equal(client.getState().core.generation, 7);
      const persisted = records.get('nodex.client.v1') as {profileSelections: Record<string, Record<string, string>>};
      assert.deepEqual(persisted.profileSelections.profile, {GLOBAL: name});
    }
  } finally {client.dispose();}
});

test('进入全局先指向原组，切回规则保留组内与GLOBAL选择', async () => {
  const {client, calls} = await fixture('rule');
  try {
    const before = structuredClone(client.getState().core.groups.filter(group => group.name !== 'GLOBAL'));
    await client.command('setMode', {mode: 'global', group: 'Auto'});
    assert.equal(client.getState().error, undefined);
    assert.deepEqual(mutations(calls).map(call => [call.method, call.payload.group, call.payload.name, call.payload.mode]), [
      ['core.select', 'GLOBAL', 'Auto', undefined], ['core.mode', undefined, undefined, 'global'],
    ]);
    calls.length = 0;
    await client.command('setMode', {mode: 'rule'});
    assert.deepEqual(mutations(calls).map(call => call.method), ['core.mode']);
    assert.equal(client.getState().core.groups.find(group => group.name === 'GLOBAL')?.now, 'Auto');
    assert.deepEqual(client.getState().core.groups.filter(group => group.name !== 'GLOBAL'), before);
  } finally {client.dispose();}
});

test('模式和出口在同一次请求中生效；首次快照失败后按第二次观测确认，不重复切换', async () => {
  const {client, calls, setCore, setFailure, records} = await fixture('rule');
  try {
    setCore({capabilities: {...client.getState().core.capabilities, atomicRouteMode: true}, profileId: 'profile'});
    await client.command('refreshSnapshot');
    let reads = 0;
    setFailure(method => method === 'core.snapshot' && ++reads === 1 ? '首次快照超时' : undefined);
    await client.command('setMode', {mode: 'global', group: 'Auto'});
    const writes = mutations(calls);
    assert.deepEqual(writes.map(call => call.method), ['core.mode']);
    assert.deepEqual(writes[0].payload, {mode: 'global', group: 'Auto', expectedRevision: client.getState().core.revision,
      expectedInstanceId: 'fixture', expectedProfileId: 'profile', expectedGeneration: 7});
    assert.equal(reads, 2);
    assert.equal(client.getState().error, undefined);
    assert.equal(client.getState().core.mode, 'global');
    assert.equal(client.getState().core.groups.find(group => group.name === 'GLOBAL')?.now, 'Auto');
    const store = records.get('nodex.client.v1') as {profileSelections: {profile: {GLOBAL?: string}}};
    assert.equal(store.profileSelections.profile.GLOBAL, 'Auto');
  } finally {client.dispose();}
});

for (const atomicRouteMode of [true, false]) {
  test(`模式写入失败后，运行出口和持久化选择均不改变（${atomicRouteMode ? '新' : '旧'}内核）`, async () => {
    const {client, calls, setCore, setFailure, records} = await fixture('rule', {selections: {GLOBAL: 'Manual'}});
    try {
      setCore({capabilities: {...client.getState().core.capabilities, atomicRouteMode},
        groups: GROUPS.map(item => item.name === 'GLOBAL' ? {...item, now: 'Manual'} : item)});
      await client.command('refreshSnapshot');
      setFailure(method => method === 'core.mode' ? '模式保存失败' : undefined);
      await client.command('setMode', {mode: 'global', group: 'Fail'});
      assert.equal(client.getState().error, '模式保存失败');
      assert.equal(client.getState().core.mode, 'rule');
      assert.equal(client.getState().core.groups.find(group => group.name === 'GLOBAL')?.now, 'Manual');
      const store = records.get('nodex.client.v1') as {profileSelections: {profile: {GLOBAL?: string}}};
      assert.equal(store.profileSelections.profile.GLOBAL, 'Manual');
      assert.deepEqual(mutations(calls).map(item => item.method), atomicRouteMode ? ['core.mode'] : ['core.select', 'core.mode', 'core.select']);
    } finally {client.dispose();}
  });
}

test('全局模式下修改手动组成员不提升该组为全局出口', async () => {
  const {client, calls, records} = await fixture();
  try {
    await client.command('selectProxy', {group: 'Manual', node: 'B', globalGroup: true});
    assert.equal(client.getState().error, undefined);
    assert.deepEqual(mutations(calls).map(call => [call.method, call.payload.group, call.payload.name]), [['core.select', 'Manual', 'B']]);
    assert.equal(client.getState().core.groups.find(group => group.name === 'GLOBAL')?.now, 'DIRECT');
    assert.equal(client.getState().core.groups.find(group => group.name === 'Auto')?.now, 'B');
    const persisted = records.get('nodex.client.v1') as {profileSelections: Record<string, Record<string, string>>};
    assert.deepEqual(persisted.profileSelections.profile, {Manual: 'B'});
    assert.equal(client.getState().core.generation, 7);
  } finally {client.dispose();}
});

test('规则和全局模式可以分别手动切换自动选择及故障转移组的成员', async () => {
  for (const mode of ['rule', 'global'] as const) {
    const {client, calls, records} = await fixture(mode);
    try {
      if (mode === 'global') await client.command('selectGlobalGroup', {group: 'Fail'});
      calls.length = 0;
      await client.command('selectProxy', {group: 'Auto', node: 'A', globalGroup: mode === 'global'});
      assert.equal(client.getState().error, undefined);
      await client.command('selectProxy', {group: 'Fail', node: 'B', globalGroup: mode === 'global'});
      assert.equal(client.getState().error, undefined);
      assert.deepEqual(mutations(calls).map(call => [call.payload.group, call.payload.name]), [['Auto', 'A'], ['Fail', 'B']]);
      assert.deepEqual(client.getState().core.groups.filter(group => group.fixed).map(group => [group.name, group.now, group.fixed]),
        [['Auto', 'A', 'A'], ['Fail', 'B', 'B']]);
      assert.equal(client.getState().core.groups[0].now, mode === 'global' ? 'Fail' : 'DIRECT');
      const stored = records.get('nodex.client.v1') as {profileSelections: Record<string, Record<string, string>>};
      assert.deepEqual(stored.profileSelections.profile, mode === 'global' ? {GLOBAL: 'Fail', Auto: 'A', Fail: 'B'} : {Auto: 'A', Fail: 'B'});
    } finally {client.dispose();}
  }
});

test('停核时仅提交明确预选的自动组成员，启动时保留其他组的自动选择', async () => {
  const {client, calls} = await fixture('rule', {state: 'stopped'});
  try {
    await client.command('selectProxy', {group: 'Fail', node: 'B'});
    assert.equal(client.getState().profilePreview?.groups.find(group => group.name === 'Fail')?.now, 'B');
    assert.deepEqual(mutations(calls), []);
    await client.command('start');
    assert.equal(client.getState().error, undefined);
    assert.deepEqual(calls.find(call => call.method === 'core.start')?.payload.selections, {Fail: 'B'});
    assert.deepEqual(mutations(calls).filter(call => call.method === 'core.select').map(call => [call.payload.group, call.payload.name]), [['Fail', 'B']]);
    assert.equal(client.getState().core.groups.find(group => group.name === 'Auto')?.fixed, '');
  } finally {client.dispose();}
});

test('全局出口已指向父组时，只切换父组出站至子组本身', async () => {
  const {client, calls, records, setCore} = await fixture();
  try {
    setCore({groups: GROUPS.map(group => group.name === 'Manual' ? {...group, all: ['A', 'Auto', 'B']} : group)});
    await client.command('refreshSnapshot');
    await client.command('selectGlobalGroup', {group: 'Manual'});
    calls.length = 0;
    await client.command('selectProxy', {group: 'Manual', node: 'Auto', globalGroup: true});
    assert.equal(client.getState().error, undefined);
    assert.deepEqual(mutations(calls).map(call => [call.method, call.payload.group, call.payload.name]), [['core.select', 'Manual', 'Auto']]);
    assert.equal(client.getState().core.groups.find(group => group.name === 'GLOBAL')?.now, 'Manual');
    const persisted = records.get('nodex.client.v1') as {profileSelections: Record<string, Record<string, string>>};
    assert.deepEqual(persisted.profileSelections.profile, {Manual: 'Auto', GLOBAL: 'Manual'});
  } finally {client.dispose();}
});

test('customGLOBAL缺成员或原组潜在循环均在任何mutation前拒绝', async () => {
  for (const groups of [
    GROUPS.map(group => group.name === 'GLOBAL' ? {...group, all: ['DIRECT']} : group),
    GROUPS.map(group => group.name === 'Auto' ? {...group, all: ['A', 'Loop']} : group).concat({name: 'Loop', type: 'Fallback', now: 'A', all: ['A', 'GLOBAL']}),
  ]) {
    const {client, calls, setCore} = await fixture();
    try {
      setCore({groups}); await client.command('refreshSnapshot'); calls.length = 0;
      await client.command('selectGlobalGroup', {group: 'Auto'});
      assert.match(client.getState().error || '', /不包含|循环/); assert.deepEqual(mutations(calls), []);
    } finally {client.dispose();}
  }
});

test('无效目标/节点及非全局模式拒绝，不出现GLOBAL自引用', async () => {
  const {client, calls, setCore} = await fixture();
  try {
    for (const group of ['GLOBAL', 'missing']) {
      await client.command('selectGlobalGroup', {group}); assert.ok(client.getState().error); assert.deepEqual(mutations(calls), []);
    }
    await client.command('selectProxy', {group: 'Manual', node: 'missing', globalGroup: true});
    assert.match(client.getState().error || '', /无法手动选择/); assert.deepEqual(mutations(calls), []);
    await client.command('selectProxy', {group: 'Balance', node: 'A', globalGroup: true});
    assert.match(client.getState().error || '', /无法手动选择/); assert.deepEqual(mutations(calls), []);
    setCore({mode: 'rule'}); await client.command('refreshSnapshot'); calls.length = 0;
    await client.command('selectGlobalGroup', {group: 'Manual'}); assert.match(client.getState().error || '', /不是全局/);
    await client.command('selectProxy', {group: 'Manual', node: 'B', globalGroup: true}); assert.match(client.getState().error || '', /不是全局/);
    assert.deepEqual(mutations(calls), []);
  } finally {client.dispose();}
});

test('GLOBAL原生拒绝时不切模式，之后编辑手动组无需写全局出口', async () => {
  const {client, calls, setCore, setFailure} = await fixture('rule');
  try {
    setFailure((method, payload) => method === 'core.select' && payload.group === 'GLOBAL' ? '全局选择被拒绝' : undefined);
    await client.command('setMode', {mode: 'global', group: 'Auto'});
    assert.equal(client.getState().error, '全局选择被拒绝'); assert.equal(client.getState().core.mode, 'rule');
    assert.equal(calls.some(call => call.method === 'core.mode'), false);
    setCore({mode: 'global'}); await client.command('refreshSnapshot'); calls.length = 0;
    await client.command('selectProxy', {group: 'Manual', node: 'B', globalGroup: true});
    assert.equal(client.getState().error, undefined);
    assert.equal(client.getState().core.groups.find(group => group.name === 'Manual')?.now, 'B');
    assert.equal(client.getState().core.groups.find(group => group.name === 'GLOBAL')?.now, 'DIRECT');
    assert.deepEqual(mutations(calls).map(call => [call.payload.group, call.payload.name]), [['Manual', 'B']]);
  } finally {client.dispose();}
});

test('自定义GLOBAL旧用法和重复全局组选择不触发自引用/额外原组写入', async () => {
  const {client, calls, setCore} = await fixture();
  try {
    setCore({groups: GROUPS.map(group => group.name === 'GLOBAL' ? {...group, source: 'subscription'} : group)});
    await client.command('refreshSnapshot'); calls.length = 0;
    await client.command('selectProxy', {group: 'GLOBAL', node: 'A'});
    assert.equal(client.getState().error, undefined);
    assert.deepEqual(mutations(calls).map(call => [call.payload.group, call.payload.name]), [['GLOBAL', 'A']]);
    await client.command('setMode', {mode: 'global'});
    assert.equal(calls.some(call => call.method === 'core.select' && call.payload.name === 'GLOBAL'), false);
    await client.command('selectGlobalGroup', {group: 'Auto'}); calls.length = 0;
    await client.command('selectGlobalGroup', {group: 'Auto'});
    assert.deepEqual(mutations(calls), []);
  } finally {client.dispose();}
});

test('环路预检为纯读取，非GLOBAL内部循环也能有界结束', () => {
  const core = {...structuredClone(INITIAL_CORE), state: 'running' as const, groups: structuredClone(GROUPS)};
  core.groups.push({name: 'Cycle', type: 'Selector', now: 'Cycle', all: ['Cycle']});
  core.groups[0].all.push('Cycle'); const before = structuredClone(core);
  assert.equal(validateGlobalGroup(core, 'Cycle').name, 'GLOBAL'); assert.deepEqual(core, before);
});

test('连续全局组选择按顺序完成，不被busy吞掉；排队期间切回规则不再写全局组', async () => {
  const {client, calls} = await fixture();
  try {
    await Promise.all([client.command('selectGlobalGroup', {group: 'Auto'}), client.command('selectGlobalGroup', {group: 'Fail'})]);
    assert.deepEqual(mutations(calls).map(call => [call.payload.group, call.payload.name]), [['GLOBAL', 'Auto'], ['GLOBAL', 'Fail']]);
    assert.equal(client.getState().core.groups.find(group => group.name === 'GLOBAL')?.now, 'Fail');
    assert.equal(client.getState().busy.selectGlobalGroup, false);
    calls.length = 0;
    await Promise.all([client.command('selectGlobalGroup', {group: 'Auto'}), client.command('setMode', {mode: 'rule'}), client.command('selectGlobalGroup', {group: 'Manual'})]);
    assert.deepEqual(mutations(calls).map(call => [call.method, call.payload.group, call.payload.name]), [['core.select', 'GLOBAL', 'Auto'], ['core.mode', undefined, undefined]]);
    assert.equal(client.getState().core.mode, 'rule'); assert.match(client.getState().error || '', /不是全局/);
    assert.equal(client.getState().busy.selectGlobalGroup, false);
  } finally {client.dispose();}
});

test('启动恢复GLOBAL组选择时重查新订阅依赖图，循环或缺成员只警告跳过', async () => {
  for (const variant of ['cycle', 'missing', 'valid', 'leaf'] as const) {
    let groups = structuredClone(GROUPS);
    if (variant === 'cycle') groups = groups.map(group => group.name === 'Auto' ? {...group, all: ['A', 'GLOBAL']} : group);
    if (variant === 'missing') groups = groups.map(group => group.name === 'GLOBAL' ? {...group, all: ['Manual', 'DIRECT']} : group);
    const target = variant === 'leaf' ? 'A' : 'Auto';
    const {client, calls} = await fixture('global', {state: 'stopped', selections: {GLOBAL: target}, startGroups: groups});
    try {
      await client.command('start');
      assert.equal(client.getState().error, undefined, variant);
      assert.equal(client.getState().core.state, 'running', variant);
      assert.equal(calls.filter(call => call.method === 'core.start').length, 1, variant);
      assert.equal(calls.some(call => call.method === 'core.stop'), false, variant);
      const selects = calls.filter(call => call.method === 'core.select');
      if (variant === 'cycle' || variant === 'missing') {
        assert.deepEqual(selects, [], variant);
        assert.equal(client.getState().core.groups.find(group => group.name === 'GLOBAL')?.now, 'DIRECT');
        assert.equal(client.getState().noticeLevel, 'warning');
        assert.match(client.getState().notice || '', variant === 'cycle' ? /循环/ : /不在当前配置/);
      } else {
        assert.deepEqual(selects.map(call => [call.payload.group, call.payload.name]), [['GLOBAL', target]], variant);
        assert.equal(client.getState().core.groups.find(group => group.name === 'GLOBAL')?.now, target);
        assert.equal(client.getState().core.groups.find(group => group.name === 'Auto')?.now, 'B', '不能为了恢复GLOBAL而固定自动组Now');
      }
    } finally {client.dispose();}
  }
});
