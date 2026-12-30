import assert from 'node:assert/strict';
import test from 'node:test';
import {DEFAULT_SUBSCRIPTION_USER_AGENT, GLOBAL_ROUTING_ID, INITIAL_CORE, NODEX_VERSION, type AccountSession, type CoreSettings, type CoreSnapshot, type NativeTransport, type ProxyChain, type RemoteRuleProvider, type RoutingRule} from '@nodex/contracts';
import {createClient, FBoardApi, parseSubscription} from '../src/index';
import {parse, parseAllDocuments, stringify} from 'yaml';
import {applyOverlay, previewOverlay} from '../src/profile-overlay';
import {initialPreferences, PREFERENCES_KEY} from '../src/preferences';

const CONFIG = `proxies:\n  - {name: test-node, type: ss, server: example.com, port: 443, cipher: aes-128-gcm, password: test}\nproxy-groups:\n  - {name: Proxy, type: select, proxies: [test-node]}\nrules: ["MATCH,Proxy"]\n`;

async function ruleSources(client: ReturnType<typeof createClient>, profileId: string) {
  return (await client.readRoutingRules!(profileId)).finalRules?.map(({raw, source}) => ({raw, source}));
}

test('全局脚本依次处理每份订阅，失败不会重连或替换已生效配置', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, platform: 'windows'});
  try {
    await client.initialize();
    await client.command('addProfile', {content: CONFIG, name: '测试脚本订阅'});
    const [previous] = client.getState().profiles;
    await client.command('addProfile', {content: CONFIG, name: '另一份订阅'});
    await client.command('start');
    const script = {id: 'script-one', name: '第一个', enabled: true, source: 'function main(config) { return config; }', options: {local: true}};
    const second = {...script, id: 'script-two', name: '第二个', source: 'function main(config) { return {...config}; }'};
    native.overrides.set('core.rules.scriptSyntax', () => ({valid: true}));
    native.overrides.set('core.rules.script', ({config, source}) => {
      const projected = config as ReturnType<typeof parse>;
      assert.deepEqual(projected.proxies, [{name: 'test-node', type: 'ss'}]);
      const rules = source === second.source ? [...projected.rules.slice(0, 1), 'DOMAIN,second.test,DIRECT', ...projected.rules.slice(1)] : ['DOMAIN,example.test,DIRECT', 'MATCH,Proxy'];
      return {groups: projected['proxy-groups'], providers: {}, rules};
    });
    await client.saveGlobalRoutingScript!(script);
    assert.equal(native.calls.filter(call => call.method === 'core.rules.script').length, 2);
    await client.saveGlobalRoutingScript!(second);
    assert.equal(native.calls.filter(call => call.method === 'core.rules.script').length, 6);
    for (const profile of client.getState().profiles) {
      const rules = await ruleSources(client, profile.id);
      assert.deepEqual(rules?.slice(0, 2), [{raw: 'DOMAIN,example.test,DIRECT', source: '脚本'}, {raw: 'DOMAIN,second.test,DIRECT', source: '脚本'}]);
    }
    const applied = client.getState().profiles[0];
    assert.equal(applied.rawContent, CONFIG);
    assert.equal(applied.config, previous.config);
    assert.equal(client.getState().core.revision, applied.revision);
    const started = native.calls.filter(call => call.method === 'core.start').at(-1);
    assert.deepEqual(renderNativeProfile(started!.payload).rules, ['DOMAIN,example.test,DIRECT', 'DOMAIN,second.test,DIRECT', 'MATCH,Proxy']);
    native.overrides.set('core.rules.script', () => {throw new Error('模拟脚本超时');});
    const bad = {...script, source: 'while (true) {}'};
    await assert.rejects(client.saveGlobalRoutingScript!(bad), /执行脚本「第一个」失败/);
    assert.equal(client.getState().profiles[0], applied);
    assert.equal(native.calls.filter(call => call.method === 'core.start').at(-1), started);
    await assert.rejects(client.saveGlobalRoutingScript!({...second, enabled: false}), /执行脚本「第一个」失败/);
    assert.deepEqual(client.getState().routingScripts, [script, second]);
    native.overrides.set('core.rules.script', ({config}) => {
      const projected = config as ReturnType<typeof parse>;
      return {groups: projected['proxy-groups'], providers: {}, rules: projected.rules};
    });
    await client.deleteGlobalRoutingScript!(second.id);
    await client.saveGlobalRoutingScript!({...script, enabled: false});
    assert.deepEqual(client.getState().routingScripts, [{...script, enabled: false}]);
    assert.deepEqual(await ruleSources(client, previous.id), [{raw: 'MATCH,Proxy', source: '订阅'}]);
  } finally {client.dispose();}
});

function probeChainConfig(entries = ['A', 'B']) {
  return stringify({
    proxies: [
      {name: 'A', type: 'socks5', server: 'a.invalid', port: 1080},
      {name: 'B', type: 'socks5', server: 'b.invalid', port: 1080},
      {name: 'exit', type: 'socks5', server: 'exit.invalid', port: 1080, 'dialer-proxy': 'entry'},
    ],
    'proxy-groups': [{name: 'entry', type: 'select', proxies: entries}, {name: 'main', type: 'select', proxies: ['exit']}],
    rules: ['MATCH,main'],
  });
}

for (const running of [false, true]) {
  test(`${running ? '在线' : '停核'}前置组快速 A → B → A，重测分别发起，迟到结果不覆盖最新成绩`, async () => {
    const native = nativeMock();
    const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, platform: 'windows'});
    const replies: ((delay: number) => void)[] = [];
    const probes: Promise<void>[] = [];
    try {
      await client.initialize();
      await client.command('addProfile', {name: '测试', content: probeChainConfig()});
      if (running) {
        await client.command('start');
        native.setCore({...native.getCore(), nodes: [{name: 'exit', type: 'socks5', dialerProxy: 'entry'}],
          groups: [{name: 'entry', type: 'Selector', all: ['A', 'B'], now: 'A'}]});
      }
      await client.command('refreshSnapshot');
      const method = running ? 'core.delay' : 'core.previewDelay';
      native.overrides.set(method, payload => new Promise(resolve => {
        replies.push(delay => resolve({name: payload.name, revision: payload.revision, delay}));
      }));
      const displayed = () => (running ? client.getState().core : client.getState().profilePreview)?.nodes.find(node => node.name === 'exit')?.delay;
      for (const node of [undefined, 'B', 'A']) {
        if (node) await client.command('selectProxy', {group: 'entry', node});
        probes.push(client.command('testDelay', {node: 'exit', all: false}));
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(replies.length, 3);
      if (!running) assert.deepEqual(native.calls.filter(call => call.method === method).map(call => call.payload.chainSelections),
        [{entry: 'A'}, {entry: 'B'}, {entry: 'A'}]);
      replies[2](19); await probes[2];
      replies[1](81); replies[0](203); await Promise.all(probes);
      assert.equal(displayed(), 19);
      assert.deepEqual(client.getState().delayTesting, []);
      const saved = native.stored('nodex.client.v1.delay-history') as {profiles: {nodes: unknown[]}[]};
      assert.deepEqual(saved.profiles[0].nodes, [['exit', 19]]);
      await client.command('selectProxy', {group: 'entry', node: 'B'});
      assert.equal(displayed(), undefined);
    } finally {
      for (const reply of replies) reply(500);
      client.dispose();
    }
  });
}

for (const change of ['前置组', '测速地址', '超时'] as const) {
  test(`修改${change}后，原生完整快照中的旧延迟和失败记录不能回灌，新测结果正常保存`, async () => {
    const native = nativeMock();
    const options = {pollIntervalMs: 0, autoUpdateIntervalMs: 0, platform: 'windows'};
    const client = createClient(native.transport, options);
    let finishOld!: () => void;
    try {
      await client.initialize();
      await client.command('addProfile', {name: '链路', content: probeChainConfig()});
      await client.command('start');
      const exit = {name: 'exit', type: 'socks5', dialerProxy: 'entry'};
      const direct = {name: 'A', type: 'socks5', delay: 48};
      native.setCore({...native.getCore(), nodes: [{...exit, delay: 22}, direct],
        groups: [{name: 'entry', type: 'Selector', all: ['A', 'B'], now: 'A'}]});
      await client.command('refreshSnapshot');
      const nodes = () => client.getState().core.nodes;
      assert.equal(nodes()[0].delay, 22);
      native.overrides.set('core.delay', () => new Promise(resolve => {finishOld = () => resolve({delay: 203});}));
      const old = client.command('testDelay', {node: 'exit'});
      await new Promise(resolve => setImmediate(resolve));
      if (change === '前置组') await client.command('selectProxy', {group: 'entry', node: 'B'});
      else await client.command('saveSettings', {patch: change === '超时' ? {testTimeout: 1800} : {testUrl: 'https://test.invalid/new'}});
      finishOld(); await old;
      assert.equal(nodes()[0].delay, undefined);
      // Mihomo 在原生调用返回前就可能更新历史。成功仅带 delay，失败则带 delayStatus。
      for (const measured of [{delay: 203}, {delayStatus: 'failed' as const}]) {
        native.setCore({...native.getCore(), nodes: [{...exit, ...measured, history: [{time: '2026-12-15T00:00:00Z', delay: 203}]}, direct]});
        await client.command('refreshSnapshot');
        assert.equal(nodes()[0].delay, undefined);
        assert.equal(nodes()[0].delayStatus, undefined);
        assert.equal(nodes()[0].history, undefined);
        assert.equal(nodes()[1].delay, change === '前置组' ? 48 : undefined);
      }
      // 界面重建时原生隧道仍在运行，首次测速前不应显示历史成绩。
      const attached = createClient(native.transport, options);
      try {
        await attached.initialize();
        await attached.command('refreshSnapshot');
        assert.equal(attached.getState().core.nodes[0].delayStatus, undefined);
        assert.equal(attached.getState().core.nodes[0].delay, undefined);
      } finally {attached.dispose();}
      native.overrides.set('core.delay', () => ({delay: 17}));
      await client.command('testDelay', {node: 'exit'});
      await client.command('refreshSnapshot');
      assert.equal(nodes()[0].delay, 17);
      assert.equal(nodes()[0].delayStatus, 'success');
      // UI 重建后仍以相同条件的持久化结果为准。
      client.dispose();
      const reopened = createClient(native.transport, options);
      try {
        await reopened.initialize();
        await reopened.command('refreshSnapshot');
        assert.equal(reopened.getState().core.nodes[0].delay, 17);
        assert.equal(reopened.getState().core.nodes[0].delayStatus, 'success');
      } finally {reopened.dispose();}
    } finally {finishOld?.(); client.dispose();}
  });
}

test('运行中修改测速地址和超时，旧整批结果不能覆盖新成绩或推迟自动重测', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, platform: 'windows'});
  let finishOld!: () => void;
  try {
    await client.initialize();
    await client.command('addProfile', {content: CONFIG});
    await client.command('start');
    native.setCore({...native.getCore(), nodes: [{name: 'test-node', type: 'ss'}]});
    await client.command('refreshSnapshot');
    native.overrides.set('core.delay', () => new Promise(resolve => {finishOld = () => resolve({delay: 203});}));
    const old = client.command('testDelay', {node: 'all'});
    await new Promise(resolve => setImmediate(resolve));
    const url = 'https://new.invalid/204?query=private';
    await client.command('saveSettings', {patch: {testUrl: url, testTimeout: 1555}});
    native.overrides.set('core.delay', () => ({delay: 23}));
    const latest = client.command('testDelay', {node: 'all'});
    await new Promise(resolve => setImmediate(resolve));
    finishOld();
    await Promise.all([old, latest]);
    const requests = () => native.calls.filter(call => call.method === 'core.delay');
    assert.equal(requests().length, 2);
    assert.equal(requests()[1].payload.url, url);
    assert.equal(requests()[1].payload.timeout, 1555);
    assert.equal(client.getState().core.nodes[0].delay, 23);
    assert.doesNotMatch(JSON.stringify(native.stored('nodex.client.v1.delay-history')), /new\.invalid|private/);
    await client.command('checkAutomaticDelay'); await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests().length, 2);
    await client.command('saveSettings', {patch: {testTimeout: 1666}});
    assert.equal(client.getState().core.nodes[0].delay, undefined);
    await client.command('checkAutomaticDelay'); await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests().length, 3);
    assert.equal(requests()[2].payload.timeout, 1666);
  } finally {finishOld?.(); client.dispose();}
});

test('脚本修改链路前置组后，停核测速、诊断和启动使用相同的基础配置', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, platform: 'windows'});
  try {
    await client.initialize();
    await client.command('addProfile', {name: '脚本链路', content: probeChainConfig(['A'])});
    native.overrides.set('core.rules.scriptSyntax', () => ({valid: true}));
    native.overrides.set('core.rules.script', () => ({groups: parse(probeChainConfig(['B']))['proxy-groups'], providers: {}, rules: ['MATCH,main']}));
    native.overrides.set('core.validate', p => ({valid: true, profileOverrideSupported: true, config: p.config}));
    native.overrides.set('core.previewDelay', p => ({name: p.name, delay: 1, revision: p.revision}));
    native.overrides.set('core.nodeDiagnosis', ({name}) => ({name, type: 'socks5', status: 'success',
      startedAt: '2026-11-18T00:00:00Z', finishedAt: '2026-11-18T00:00:01Z', steps: [{id: 'url_test', status: 'ok', message: 'HTTP 204'}]}));
    await client.saveGlobalRoutingScript!({id: 'swap', name: '切换', enabled: true, options: {},
      source: "function main(config) { config['proxy-groups'][0].proxies = ['B']; return config; }"});
    await client.command('testDelay', {node: 'exit', all: false});
    await client.command('diagnoseNode', {name: 'exit', profileId: client.getState().activeProfileId});
    await client.command('start');
    const started = native.calls.find(call => call.method === 'core.start')!.payload;
    assert.deepEqual(parse(String(started.config))['proxy-groups'][0].proxies, ['B']);
    for (const method of ['core.previewDelay', 'core.nodeDiagnosis']) {
      const probe = native.calls.find(call => call.method === method)!.payload;
      assert.equal(probe.config, started.config);
      assert.equal(probe.customOverride, started.customOverride);
      assert.deepEqual(probe.chainSelections, {entry: 'B'});
    }
    assert.deepEqual(parse(client.getState().profiles[0].config)['proxy-groups'][0].proxies, ['A']);
  } finally {client.dispose();}
});

test('非全局的旧脚本升级后保留为关闭的草稿，脚本编辑器可独立校验并保存', async () => {
  const legacy = {enabled: true, source: 'function main(config) { return config; }', options: {}};
  const [alpha, bravo] = ['a', 'b'].map(id => ({id, name: `订阅 ${id}`, kind: 'file', config: CONFIG, revision: `revision-${id}`}));
  const native = nativeMock({version: 1, activeProfileId: alpha.id, profiles: [
    {...alpha, routingScriptOverride: legacy, routingScriptOutput: {groups: [], providers: {}, rules: ['MATCH,DIRECT']}}, bravo,
  ]});
  native.overrides.set('core.rules.scriptSyntax', ({source}) => ({valid: source !== 'function ('}));
  const settings = {platform: 'windows' as const, pollIntervalMs: 0, autoUpdateIntervalMs: 0};
  const client = createClient(native.transport, settings);
  try {
    await client.initialize();
    const [script] = client.getState().routingScripts!;
    assert.deepEqual(script, {...legacy, id: 'old-script-1', name: '旧脚本 · 订阅 a', enabled: false});
    assert.deepEqual(await ruleSources(client, alpha.id), [{raw: 'MATCH,Proxy', source: '订阅'}]);
    const doc = {id: script.id, kind: 'scriptOverride'};
    await client.command('viewProfile', doc);
    assert.equal(client.getState().profileDocument?.title, script.name);
    await client.command('validateProfileConfig', {...doc, content: 'function ('});
    assert.equal(client.getState().profileValidation?.valid, false);
    const source = `// 草稿\n${legacy.source}`;
    await client.command('saveProfileConfig', {...doc, content: source});
    assert.equal(client.getState().profileDocument?.content, source);
    assert.equal(native.calls.filter(call => call.method === 'core.rules.script').length, 0);
    const reopened = createClient(native.transport, settings);
    try {
      await reopened.initialize();
      assert.deepEqual(reopened.getState().routingScripts, [{...script, source}]);
      assert.deepEqual(await ruleSources(reopened, bravo.id), [{raw: 'MATCH,Proxy', source: '订阅'}]);
    } finally {reopened.dispose();}
  } finally {client.dispose();}
});

test('原生已应用脚本候选时，重启客户端会恢复脚本和所有订阅的派生规则', async () => {
  const script = {id: 'script', name: '脚本', enabled: true, source: 'function main(config) { return config; }', options: {}};
  const alpha = {id: 'a', name: '订阅 A', kind: 'file', config: CONFIG, revision: 'before-a'};
  const bravo = {...alpha, id: 'b', name: '订阅 B', revision: 'before-b'};
  const output = {groups: [{name: 'Proxy', type: 'select', proxies: ['test-node']}], providers: {}, rules: ['DOMAIN,applied.test,DIRECT', 'MATCH,Proxy']};
  const native = nativeMock({version: 1, activeProfileId: alpha.id, profiles: [alpha, bravo], routingScripts: [],
    pendingCandidates: {a: {...alpha, revision: 'after-a', routingScriptOutput: output}},
    pendingGlobalOverride: {profileId: alpha.id, revision: 'after-a', scriptChange: {
      scripts: [script], profiles: [alpha, bravo].map(({id, revision}) => ({id, beforeRevision: revision, revision: `after-${id}`, output})),
    }},
  });
  native.setCore({...INITIAL_CORE, state: 'running', revision: 'after-a'});
  const client = createClient(native.transport, {platform: 'android', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    assert.deepEqual(client.getState().routingScripts, [script]);
    assert.deepEqual(client.getState().profiles.map(profile => profile.revision), ['after-a', 'after-b']);
    assert.equal((await ruleSources(client, bravo.id))?.[0].raw, 'DOMAIN,applied.test,DIRECT');
    assert.ok(!native.calls.some(call => call.method === 'core.start'));
  } finally {client.dispose();}
});

test('自定义节点组可作规则出口，改名同步规则，删除会停用关联规则', async () => {
  const native = nativeMock();
  native.overrides.set('core.validate', () => ({valid: true, profileOverrideSupported: true}));
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('addProfile', {content: CONFIG});
    const [profile] = client.getState().profiles;
    const group = {id: 'mine', name: '自定义', nodes: ['test-node']};
    await assert.rejects(client.saveRoutingNodeGroups!(profile.id, [{...group, nodes: ['非订阅节点']}]), /不在当前订阅/);
    await assert.rejects(client.saveRoutingNodeGroups!(profile.id, [{...group, name: 'Proxy'}]), /重名/);
    await client.saveRoutingNodeGroups!(profile.id, [group]);
    await client.saveRoutingRules!(profile.id, [{id: 'preset', type: 'RULE-SET', value: 'nodex-preset-youtube', target: group.name, enabled: true}]);
    await client.command('start');
    assert.equal(client.getState().core.state, 'running');
    const renamed = await client.saveRoutingNodeGroups!(profile.id, [{...group, name: '新名字'}]);
    assert.equal(renamed.rules[0].target, '新名字');
    const started = native.calls.filter(call => call.method === 'core.start').at(-1)!;
    const config = renderNativeProfile(started.payload);
    assert.deepEqual(config['proxy-groups'].map((group: {name: string}) => group.name), ['Proxy', '新名字']);
    assert.deepEqual(config.rules, ['RULE-SET,nodex-preset-youtube,新名字', 'MATCH,Proxy']);
    assert.equal(config['rule-providers']['nodex-preset-youtube'].type, 'inline');
    assert.ok(!native.calls.some(call => call.method === 'resources.prepareRule'));
    const deleted = await client.saveRoutingNodeGroups!(profile.id, []);
    assert.equal(deleted.rules[0].enabled, false);
    assert.deepEqual(deleted.finalRules?.map(rule => rule.raw), ['MATCH,Proxy']);
    assert.equal(client.getState().profiles[0].rawContent, CONFIG);
  } finally {client.dispose();}
});

for (const running of [false, true]) {
  test(`自定义节点组${running ? '运行中' : '停核时'}改为自动选择，失败保留手选，成功后重启不再固定`, async () => {
    const group = {id: 'mine', name: '本地分组', nodes: ['test-node', 'second']};
    const config = CONFIG.replace('proxy-groups:', '  - {name: second, type: socks5, server: example.com, port: 1080}\nproxy-groups:');
    const profile = {...resumeProfile, config, routingNodeGroups: [group]};
    const native = nativeMock({version: 1, profiles: [profile], activeProfileId: profile.id,
      profileSelections: {[profile.id]: {[group.name]: 'second', Proxy: 'test-node'}}});
    native.overrides.set('core.validate', () => ({valid: true, profileOverrideSupported: true}));
    const options = {pollIntervalMs: 0, autoUpdateIntervalMs: 0, separateSelections: true};
    const client = createClient(native.transport, options);
    const auto = {...group, selectionMode: 'auto' as const};
    try {
      await client.initialize();
      const preview = () => client.getState().profilePreview?.groups.find(item => item.name === group.name);
      assert.equal(preview()?.now, 'second');
      if (running) await client.command('start');
      const failure = running ? 'core.start' : 'storage.set';
      native.overrides.set(failure, () => {throw new Error('模拟保存失败');});
      await assert.rejects(client.saveRoutingNodeGroups!(profile.id, [auto]));
      native.overrides.delete(failure);
      assert.equal((await client.readRoutingRules!(profile.id)).nodeGroups?.at(-1)?.selectionMode, 'manual');
      if (!running) assert.equal(preview()?.now, 'second');
      const saved = await client.saveRoutingNodeGroups!(profile.id, [auto]);
      assert.equal(saved.nodeGroups?.at(-1)?.selectionMode, 'auto');
      if (running) {
        const start = native.calls.filter(request => request.method === 'core.start').at(-1)!.payload;
        assert.equal(renderNativeProfile(start)['proxy-groups'].at(-1).type, 'url-test');
        assert.deepEqual(start.selections, {Proxy: 'test-node'});
        await client.command('stop');
      }
      assert.equal(preview()?.type, 'URLTest');
      assert.equal(preview()?.now, '');
    } finally {client.dispose();}
    const restored = createClient(native.transport, options);
    try {
      await restored.initialize();
      const preview = restored.getState().profilePreview?.groups.find(item => item.name === group.name);
      assert.equal(preview?.type, 'URLTest');
      assert.equal(preview?.now, '');
      await restored.command('start');
      assert.deepEqual(native.calls.filter(request => request.method === 'core.start').at(-1)!.payload.selections, {Proxy: 'test-node'});
    } finally {restored.dispose();}
  });
}

function renderNativeProfile(payload: Record<string, unknown>, base = parse(String(payload.config))) {
  const docs = typeof payload.customOverride === 'string' ? parseAllDocuments(payload.customOverride) : [];
  for (const doc of docs) {
    assert.equal(doc.errors.length, 0);
    const layer = doc.toJS({maxAliasCount: 40});
    if (layer) base = applyOverlay(base, layer);
  }
  return base;
}

test('自定义订阅草稿通过校验和保存才加入列表，返回、空名称、损坏 YAML 均不产生订阅', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    const draft = {kind: 'create', id: 'new-profile-draft'};
    await client.command('viewProfile', draft);
    await client.command('closeProfileDocument');
    assert.equal(client.getState().profiles.length, 0);
    await client.command('viewProfile', draft);
    await client.command('validateProfileConfig', {...draft, content: 'proxies: ['});
    assert.equal(client.getState().profileValidation?.valid, false);
    await client.command('validateProfileConfig', {...draft, content: CONFIG});
    assert.equal(client.getState().profileValidation?.valid, true);
    await client.command('saveProfileConfig', {...draft, name: '  ', content: CONFIG});
    assert.match(client.getState().error!, /订阅名称/);
    assert.equal(client.getState().profiles.length, 0);
    await client.command('saveProfileConfig', {...draft, name: '自定义 A', content: CONFIG});
    const [profile] = client.getState().profiles;
    assert.equal(profile.name, '自定义 A');
    assert.equal(profile.rawContent, CONFIG);
    assert.equal(profile.kind, 'file');
    assert.equal(client.getState().activeProfileId, profile.id);
    assert.equal(client.getState().profileDocument?.profileId, profile.id);
    // 重复点击和离页后返回的请求不应创建重复记录。
    await client.command('saveProfileConfig', {...draft, name: '自定义 A', content: CONFIG});
    assert.equal(client.getState().profiles.length, 1);
    assert.equal(native.calls.filter(call => call.method === 'core.start').length, 0);
  } finally {client.dispose();}
});

test('系统文件选择在点击导入前保留为草稿，扫码支持 HTTPS 订阅并拒绝无效内容', async () => {
  const native = nativeMock(), requests: string[] = [];
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async input => {
    requests.push(String(input)); return new Response(CONFIG);
  }});
  try {
    await client.initialize();
    native.overrides.set('files.pick', () => ({name: 'fixture.yaml', content: CONFIG}));
    const file = await client.pickProfileFile();
    assert.deepEqual(file, {name: 'fixture.yaml', content: CONFIG});
    assert.equal(client.getState().profiles.length, 0);
    await client.command('addProfile', {name: '我的文件', content: file!.content});
    assert.equal(client.getState().profiles[0].name, '我的文件');
    native.overrides.set('files.pick', () => ({cancelled: true}));
    assert.equal(await client.pickProfileFile(), undefined);
    for (const scan of [{cancelled: true}, {text: 'vless://user@example.org'}, {text: 'plain-text'}]) {
      native.overrides.set('profiles.scanQr', () => scan);
      await client.command('scanSubscription');
      assert.equal(client.getState().profiles.length, 1);
    }
    assert.equal(requests.length, 0);
    const url = 'https://example.org/sub?token=fixture';
    native.overrides.set('profiles.scanQr', () => ({text: url}));
    await client.command('scanSubscription');
    assert.deepEqual(requests, [url]);
    assert.ok(client.getState().profiles.some(profile => profile.url === url));
    native.overrides.set('profiles.scanQr', () => ({cancelled: true}));
    assert.equal(await client.scanAndImportSubscription(), false);
    native.overrides.set('profiles.scanQr', () => ({text: 'invalid'}));
    assert.equal(await client.scanAndImportSubscription(), false);
    assert.match(client.getState().alerts?.at(-1)?.message ?? '', /请扫描有效/);
    native.overrides.set('profiles.scanQr', () => ({text: `nodex://install-config?url=${encodeURIComponent(url)}&name=快捷扫描`}));
    assert.equal(await client.scanAndImportSubscription(), true);
    assert.ok(client.getState().profiles.some(profile => profile.name === '快捷扫描'));
  } finally {client.dispose();}
});

test('手机扫码和粘贴将住宅代理分享链接转为可启动的本地订阅，不请求代理地址', async () => {
  const title = 'Demo-代理IP';
  const name = encodeURIComponent(title);
  const user = '测试用戶%';
  const password = '测试:secret /?@#%+';
  const socksData = Buffer.from(`${user}:${password}@[2001:db8::7]:1080`).toString('base64');
  const socks = `socks://${socksData}?method=auto&remarks=${name}#${name}`;
  const secureHTTP = `https://${encodeURIComponent(user)}:${encodeURIComponent(password)}@proxy.invalid:443#${name}`;
  const plainHTTP = `http://${encodeURIComponent(user)}:${encodeURIComponent(password)}@proxy.invalid:8080#${name}`;
  for (const platform of ['android', 'ios']) {
    const native = nativeMock();
    native.overrides.set('core.mode', ({mode}) => {
      native.setCore({...native.getCore(), mode: mode as CoreSnapshot['mode']});
      return native.getCore();
    });
    const requests: string[] = [];
    const client = createClient(native.transport, {platform, pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async input => {
      requests.push(String(input));
      return new Response(CONFIG);
    }});
    try {
      await client.initialize();
      native.overrides.set('profiles.scanQr', () => ({text: socks}));
      if (platform === 'android') assert.equal(await client.scanAndImportSubscription(), true);
      else await client.command('scanSubscription');
      await client.command('addProfile', {url: secureHTTP});
      await client.command('addProfile', {url: plainHTTP});
      const profiles = client.getState().profiles;
      const expected = [
        {type: 'socks5', server: '2001:db8::7', port: 1080},
        {type: 'http', server: 'proxy.invalid', port: 443, tls: true},
        {type: 'http', server: 'proxy.invalid', port: 8080},
      ];
      assert.equal(profiles.length, expected.length);
      for (const [index, profile] of profiles.entries()) {
        assert.equal(profile.name, title);
        assert.equal(profile.kind, 'file');
        assert.equal(profile.url, undefined);
        assert.equal(profile.autoUpdateEnabled, false);
        const config = parse(profile.config);
        assert.deepEqual(config.proxies, [{name: title, ...expected[index], udp: true, username: user, password}]);
        assert.deepEqual(config['proxy-groups'], [{name: 'PROXY', type: 'select', proxies: [title]}]);
      }
      await client.command('start');
      assert.equal(client.getState().core.state, 'running');
      assert.equal(renderNativeProfile(native.calls.find(call => call.method === 'core.start')!.payload).proxies[0].type, 'socks5');
      await client.command('setMode', {mode: 'global'});
      assert.equal(client.getState().core.mode, 'global');
      await client.command('activateProfile', {id: profiles[1].id});
      assert.equal(client.getState().activeProfileId, profiles[1].id);
      assert.equal(client.getState().core.mode, 'global');
      const restart = native.calls.filter(call => call.method === 'core.start').at(-1)!;
      assert.equal(restart.payload.profileId, profiles[1].id);
      assert.equal(renderNativeProfile(restart.payload).proxies[0].tls, true);
      await client.command('addProfile', {url: `https://test-user:should-not-leak@proxy.invalid/subscription#${name}`});
      assert.equal(client.getState().profiles.length, profiles.length);
      assert.match(client.getState().error ?? '', /代理链接无效/);
      assert.doesNotMatch(client.getState().error ?? '', /should-not-leak/);
      assert.deepEqual(requests, []);
      const subscriptionURL = 'https://proxy.invalid/subscription?token=fixture';
      await client.command('addProfile', {url: subscriptionURL});
      assert.deepEqual(requests, [subscriptionURL]);
      assert.ok(client.getState().profiles.some(profile => profile.url === subscriptionURL));
    } finally {client.dispose();}
  }
});

const SESSION: AccountSession = {baseUrl: 'https://panel.example', accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: '2099-01-01T00:00:00Z', user: {id: 1}};

test('导入新订阅保持静默，首份自动选中，失败或后续导入不改变当前选择', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async () => new Response(CONFIG)});
  try {
    await client.initialize();
    const mixed = 'trojan://demo@example.org:443#First\nunknown://ignored';
    await client.command('addProfile', {content: mixed});
    const first = client.getState().activeProfileId;
    assert.ok(first);
    assert.equal(client.getState().profilePreview?.groups[0].now, 'First');
    for (const [name, payload] of [
      ['importUrlScheme', {url: 'nodex://install-config?url=https%3A%2F%2Fexample.org%2Fsub'}],
      ['addProfile', {content: 'proxies: ['}],
      ['importUrlScheme', {url: 'invalid'}],
      ['scanSubscription', {}],
    ] as const) {
      await client.command(name, payload);
      assert.equal(client.getState().activeProfileId, first);
      assert.equal(client.getState().notice, undefined);
      assert.equal(client.getState().alerts?.length || 0, 0);
    }
    assert.equal(client.getState().profiles.length, 2);
    assert.ok(!native.calls.some(c => c.method === 'core.start' || c.method === 'core.stop'));
    native.overrides.set('storage.set', () => {throw new Error('测试写盘失败');});
    await client.command('addProfile', {content: CONFIG});
    assert.equal(client.getState().profiles.length, 2);
    assert.equal(client.getState().alerts?.length || 0, 0);
  } finally {client.dispose();}
});

test('点击订阅立即回显，切换被拒绝时回退，重试受理后等实际快照确认', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('addProfile', {name: '订阅 A', content: CONFIG});
    await client.command('addProfile', {name: '订阅 B', content: CONFIG.replace('example.com', 'second.example.com')});
    const [first, second] = client.getState().profiles;
    await client.command('start');

    native.overrides.set('core.start', () => {throw new Error('模拟重连失败');});
    const failed = client.command('activateProfile', {id: second.id});
    assert.equal(client.getState().requestedProfileId, second.id);
    assert.equal(client.getState().activeProfileId, first.id);
    await failed;
    const failedStart = native.calls.filter(call => call.method === 'core.start').at(-1)?.payload;
    assert.equal(failedStart?.profileId, second.id);
    assert.equal(failedStart?.confirmReconnect, true);
    assert.equal(failedStart?.switchProfile, true);
    assert.equal(client.getState().activeProfileId, first.id);
    assert.equal(client.getState().requestedProfileId, undefined);
    assert.equal(client.getState().core.revision, first.revision);
    assert.equal(client.getState().pendingActivation, undefined);
    assert.deepEqual(client.getState().alerts?.map(alert => alert.message), ['切换订阅失败，已回退']);

    native.overrides.set('core.start', payload => {
      assert.equal(payload.confirmReconnect, true);
      assert.equal(payload.switchProfile, true);
      native.setCore({...native.getCore(), state: 'starting', revision: String(payload.revision)});
      return native.getCore();
    });
    await client.command('activateProfile', {id: second.id});
    assert.equal(client.getState().activeProfileId, first.id);
    assert.equal(client.getState().requestedProfileId, second.id);
    assert.equal(client.getState().pendingActivation, undefined);
    native.setCore({...native.getCore(), state: 'running'});
    await client.command('refreshSnapshot');
    assert.equal(client.getState().activeProfileId, second.id);
    assert.equal(client.getState().requestedProfileId, undefined);
    assert.equal(client.getState().core.revision, second.revision);
    assert.equal(client.getState().pendingActivation, undefined);
    assert.equal(native.calls.some(call => call.method === 'core.stop'), false);
  } finally {client.dispose();}
});

test('受理订阅切换后若内核回到旧配置，撤销待选订阅并提示一次', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    for (const name of ['first', 'next']) await client.command('addProfile', {name, content: CONFIG.replace('example.com', `${name}.example.com`)});
    const [first, next] = client.getState().profiles;
    await client.command('start');
    const previous = native.getCore();
    native.overrides.set('core.start', payload => {
      native.setCore({...previous, state: 'starting', revision: String(payload.revision)});
      return native.getCore();
    });
    await client.command('activateProfile', {id: next.id});
    assert.equal(client.getState().requestedProfileId, next.id);
    assert.equal(client.getState().alerts?.length ?? 0, 0);

    native.setCore({...previous, lastError: '模拟异步切换失败'});
    await client.command('refreshSnapshot');
    await client.command('refreshSnapshot');
    assert.equal(client.getState().requestedProfileId, undefined);
    assert.equal(client.getState().activeProfileId, first.id);
    assert.equal(client.getState().core.revision, first.revision);
    assert.equal((native.stored() as {activeProfileId: string}).activeProfileId, first.id);
    assert.deepEqual(client.getState().alerts?.map(alert => alert.message), ['切换订阅失败，已回退']);
  } finally {client.dispose();}
});

test('旧订阅切换已获系统受理时，下一次选择仍立即回显并等待已受理的切换确认', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    for (const name of ['first', 'second', 'third']) await client.command('addProfile', {name, content: CONFIG.replace('example.com', `${name}.example.com`)});
    const [first, second, third] = client.getState().profiles;
    await client.command('start');
    native.overrides.set('core.start', payload => {
      if (payload.profileId === third.id) throw new Error('切换失败');
      native.setCore({...native.getCore(), state: 'starting', revision: String(payload.revision)});
      return native.getCore();
    });
    await client.command('activateProfile', {id: second.id});
    const latest = client.command('activateProfile', {id: third.id});
    assert.equal(client.getState().requestedProfileId, third.id);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(client.getState().activeProfileId, first.id);
    assert.equal(native.calls.filter(call => call.method === 'core.start').at(-1)?.payload.profileId, second.id);
    native.setCore({...native.getCore(), state: 'running'});
    await client.command('refreshSnapshot');
    await latest;
    assert.equal(client.getState().requestedProfileId, undefined);
    assert.equal(client.getState().activeProfileId, second.id);
    assert.equal(client.getState().core.revision, second.revision);
    assert.deepEqual(client.getState().alerts?.map(alert => alert.message), ['切换订阅失败，已回退']);
  } finally {client.dispose();}
});

test('扩展调用超时后仅在不同目标版本被实际观察到时确认订阅切换', async () => {
  const native = nativeMock();
  let timeoutProfile: string | undefined;
  const transport: NativeTransport = {invoke(method, raw) {
    if (timeoutProfile && method === 'core.start' && JSON.parse(raw).profileId === timeoutProfile) {
      return Promise.resolve(JSON.stringify({ok: false, error: {code: 'PROVIDER_TIMEOUT', message: '扩展响应超时'}}));
    }
    return native.transport.invoke(method, raw);
  }};
  const client = createClient(transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    for (const name of ['first', 'second']) await client.command('addProfile', {name, content: CONFIG.replace('example.com', `${name}.example.com`)});
    const [first, next] = client.getState().profiles;
    await client.command('start');
    timeoutProfile = next.id;
    await client.command('activateProfile', {id: next.id});
    assert.equal(client.getState().requestedProfileId, undefined);
    assert.equal(client.getState().alerts?.length ?? 0, 0);
    assert.match(client.getState().notice ?? '', /核对/);
    await client.command('refreshSnapshot');
    assert.equal(client.getState().activeProfileId, first.id);
    assert.equal((native.stored() as {activeProfileId?: string}).activeProfileId, first.id);
    native.setCore({...native.getCore(), revision: next.revision, generation: native.getCore().generation + 1});
    await client.command('refreshSnapshot');
    assert.equal(client.getState().activeProfileId, next.id);
    assert.equal(client.getState().requestedProfileId, undefined);
    assert.equal((native.stored() as {activeProfileId?: string}).activeProfileId, next.id);
    assert.equal(client.getState().alerts?.length ?? 0, 0);
    assert.doesNotMatch(client.getState().notice ?? '', /核对/);
  } finally {client.dispose();}
});

async function startTestVpn(client: ReturnType<typeof createClient>, native: ReturnType<typeof nativeMock>) {
  await client.initialize();
  for (const name of ['first', 'second']) {
    await client.command('addProfile', {name, content: CONFIG.replace('example.com', `${name}.example.com`)});
  }
  const [first, next] = client.getState().profiles;
  await client.command('start');
  const before: CoreSnapshot = {...native.getCore(), profileId: first.id, tun: true};
  native.setCore(before);
  await client.command('refreshSnapshot');
  return {first, next, before};
}

for (const platform of ['ios', 'macos', 'android'] as const) {
  for (const result of ['恢复成功', '稍后失败再恢复', '恢复失败'] as const) {
    test(`${platform} 切换订阅重建隧道失败，${result}时只按实际连接报告`, async () => {
      const native = nativeMock();
      const client = createClient(native.transport, {platform, pollIntervalMs: 0, autoUpdateIntervalMs: 0});
      try {
        const {first, next, before} = await startTestVpn(client, native);
        const stopped: CoreSnapshot = {...before, state: 'stopped', tun: false, profileId: undefined, revision: ''};
        native.calls.length = 0;
        native.overrides.set('core.start', payload => {
          if (payload.profileId === next.id) {
            if (result === '稍后失败再恢复') {
              native.setCore({...stopped, state: 'starting'});
              return native.getCore();
            }
            native.setCore(stopped);
            throw new Error('系统网卡无法接管');
          }
          if (result === '恢复失败') throw new Error('旧订阅也无法恢复');
          native.setCore({...before, generation: before.generation + 1});
          return native.getCore();
        });
        await client.command('activateProfile', {id: next.id});
        if (result === '稍后失败再恢复') {
          assert.equal(client.getState().requestedProfileId, next.id);
          native.setCore(stopped);
          await client.command('refreshSnapshot');
        }
        const attempts = native.calls.filter(item => item.method === 'core.start');
        assert.deepEqual(attempts.map(item => item.payload.profileId), [next.id, first.id]);
        assert.equal(attempts[1].payload.restoreIfStopped, true);
        const state = client.getState();
        assert.equal(state.requestedProfileId, undefined);
        assert.equal(state.activeProfileId, first.id);
        assert.equal((native.stored() as {activeProfileId?: string}).activeProfileId, first.id);
        if (result === '恢复失败') {
          assert.equal(state.core.tun, false);
          assert.match(state.alerts?.at(-1)?.message ?? '', /未能/);
          assert.ok(!state.alerts?.some(item => item.message.includes('已回退')));
        } else {
          assert.equal(state.core.tun, true);
          assert.equal(state.core.profileId, first.id);
          assert.equal(state.core.revision, first.revision);
          assert.deepEqual(state.alerts?.map(item => item.message), ['切换订阅失败，已回退']);
        }
      } finally {client.dispose();}
    });
  }
}

// 在线刷新与切换订阅共用系统 VPN 的恢复逻辑，但同 ID 的新旧配置只能按 revision 区分。
for (const platform of ['ios', 'macos', 'android'] as const) {
  for (const scenario of ['同步失败', '先受理后失败', '恢复失败', '旧连接正常', '新版本生效'] as const) {
    test(`${platform} 刷新当前订阅，${scenario}时保留正确版本且最多恢复一次`, async () => {
      const native = nativeMock();
      const client = createClient(native.transport, {platform, pollIntervalMs: 0, autoUpdateIntervalMs: 0,
        fetch: async () => new Response(CONFIG.replace('example.com', 'new.example.com'))});
      try {
        const {first, before} = await startTestVpn(client, native);
        await client.command('editProfile', {id: first.id, url: 'https://mock.invalid/sub', name: '手动名称'});
        const stopped: CoreSnapshot = {...before, state: 'stopped', tun: false, profileId: undefined, revision: ''};
        native.calls.length = 0;
        native.overrides.set('core.start', payload => {
          if (payload.restoreIfStopped) {
            if (scenario === '恢复失败') throw new Error('无法恢复原连接');
            native.setCore({...before, generation: before.generation + 1});
          } else if (scenario === '先受理后失败' || scenario === '恢复失败') {
            native.setCore({...stopped, state: 'starting'});
          } else if (scenario === '新版本生效') {
            native.setCore({...before, revision: String(payload.revision), generation: before.generation + 1});
          } else {
            if (scenario === '同步失败') native.setCore(stopped);
            throw new Error('无法建立新隧道');
          }
          return native.getCore();
        });
        await client.command('refreshProfile', {id: first.id});
        if (scenario === '先受理后失败' || scenario === '恢复失败') {
          assert.equal(client.getState().profiles[0].revision, first.revision);
          native.setCore({...stopped, state: 'error', lastError: '系统隧道重建失败'});
        }
        for (let i = 0; i < 4; i++) await client.command('refreshSnapshot');
        const starts = native.calls.filter(c => c.method === 'core.start').map(c => c.payload);
        assert.equal(starts[0].profileId, first.id);
        assert.equal(starts[0].refreshRevision, first.revision);
        assert.notEqual(starts[0].revision, first.revision);
        assert.equal(starts[0].switchProfile, undefined);
        const repair = scenario !== '旧连接正常' && scenario !== '新版本生效';
        assert.equal(starts.length, repair ? 2 : 1);
        if (repair) {
          assert.equal(starts[1].restoreIfStopped, true);
          assert.equal(starts[1].revision, first.revision);
          assert.equal(starts[1].profileId, first.id);
          assert.equal(starts[1].refreshRevision, undefined);
        }
        const state = client.getState();
        const expected = scenario === '新版本生效' ? starts[0].revision : first.revision;
        assert.equal(state.activeProfileId, first.id);
        assert.equal(state.profiles[0].name, '手动名称');
        assert.equal(state.profiles[0].revision, expected);
        assert.equal((native.stored() as {profiles: {revision: string}[]}).profiles[0].revision, expected);
        assert.equal(state.core.tun, scenario !== '恢复失败');
        if (scenario === '恢复失败') assert.match(state.alerts?.at(-1)?.message || '', /未能恢复/);
        else assert.equal(state.core.revision, expected);
        if (scenario === '先受理后失败') assert.match(state.alerts?.at(-1)?.message || '', /已恢复原 VPN/);
      } finally {client.dispose();}
    });
  }
}

test('正在启动目标订阅时，元数据、配置正文和下载均不能抢先提交；确认后可继续保存', async () => {
  const native = nativeMock();
  let downloads = 0;
  const client = createClient(native.transport, {platform: 'ios', pollIntervalMs: 0, autoUpdateIntervalMs: 0,
    fetch: async () => {downloads++; return new Response(CONFIG);}});
  try {
    const {first, next, before} = await startTestVpn(client, native);
    const id = next.id;
    await client.command('editProfile', {id, url: 'https://old.example/sub', autoUpdateEnabled: true, autoUpdateHours: 2});
    native.overrides.set('core.start', () => {
      native.setCore({...before, state: 'starting', profileId: id, revision: next.revision});
      return native.getCore();
    });
    await client.command('activateProfile', {id});
    await client.command('viewProfile', {id, kind: 'final'});
    const document = client.getState().profileDocument!;
    const edit = {id, name: '自定义', url: 'https://new.example/sub', autoUpdateEnabled: false, autoUpdateHours: 45};
    await client.command('editProfile', edit);
    assert.match(client.getState().error || '', /正在启动/);
    await client.command('saveProfileConfig', {id, kind: 'final', content: CONFIG, sourceRevision: document.sourceRevision});
    assert.match(client.getState().error || '', /正在启动/);
    await client.command('refreshProfile', {id});
    assert.match(client.getState().error || '', /正在启动/);
    assert.equal(downloads, 0);
    assert.equal(client.getState().profileDocument, document);
    await client.command('editProfile', {id: first.id, name: '其他订阅'});
    assert.equal(client.getState().error, undefined);
    native.setCore({...native.getCore(), state: 'running'});
    await client.command('refreshSnapshot');
    const state = client.getState();
    assert.equal(state.activeProfileId, id);
    assert.equal(state.profiles[0].name, '其他订阅');
    assert.equal(state.profiles[1].url, 'https://old.example/sub');
    assert.equal(state.profiles[1].config, next.config);
    await client.command('editProfile', edit);
    assert.equal(client.getState().error, undefined);
    for (const profiles of [client.getState().profiles, (native.stored() as {profiles: typeof state.profiles}).profiles]) {
      assert.equal(profiles[1].url, edit.url);
      assert.equal(profiles[1].name, edit.name);
      assert.equal(profiles[1].autoUpdateEnabled, false);
      assert.equal(profiles[1].autoUpdateHours, 45);
    }
  } finally {client.dispose();}
});

for (const action of ['iOS 控制中心', 'Android 快捷开关', '应用按钮'] as const) {
  test(`${action} 在启动已受理后断开，清空订阅意图，旧快照不能触发自动重连`, async () => {
    const native = nativeMock(), client = createClient(native.transport, {
      platform: action === 'Android 快捷开关' ? 'android' : 'ios', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
    try {
      const {first, next, before} = await startTestVpn(client, native);
      native.calls.length = 0;
      native.overrides.set('core.start', () => {
        native.setCore({...before, state: 'starting', profileId: next.id, revision: next.revision});
        return native.getCore();
      });
      await client.command('activateProfile', {id: next.id});
      assert.equal(client.getState().requestedProfileId, next.id);
      // 模拟系统接受停止但仍返回上一帧 starting。
      native.overrides.set('core.stop', () => native.getCore());
      if (action === '应用按钮') await client.command('stop');
      else await client.setSystemVpnEnabled(false, action === 'iOS 控制中心' ? 'tile' : undefined);
      assert.equal(client.getState().requestedProfileId, undefined);
      native.setCore({...before, state: 'stopped', tun: false, profileId: undefined, revision: undefined});
      await client.command('refreshSnapshot');
      assert.equal(native.calls.filter(c => c.method === 'core.start').length, 1);
      assert.equal(client.getState().activeProfileId, first.id);
      native.overrides.delete('core.start');
      await client.command('start');
      assert.equal(client.getState().core.revision, first.revision);
      assert.equal(client.getState().requestedProfileId, undefined);
    } finally {client.dispose();}
  });
}

test('系统断开已排队时，正在更新的订阅失败也不能再启动 VPN', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {platform: 'ios', pollIntervalMs: 0, autoUpdateIntervalMs: 0,
    fetch: async () => new Response(CONFIG.replace('example.com', 'new.example.com'))});
  try {
    const {first, before} = await startTestVpn(client, native);
    await client.command('editProfile', {id: first.id, url: 'https://mock.invalid/sub'});
    let release!: () => void;
    const gate = new Promise<void>(resolve => {release = resolve;});
    native.calls.length = 0;
    native.overrides.set('core.start', async () => {
      await gate;
      native.setCore({...before, state: 'stopped', tun: false, profileId: undefined, revision: ''});
      throw new Error('系统断开');
    });
    const refreshing = client.command('refreshProfile', {id: first.id});
    await eventually(() => native.calls.some(c => c.method === 'core.start'));
    const stop = client.setSystemVpnEnabled(false, 'tile');
    release();
    await Promise.all([refreshing, stop]);
    assert.equal(native.calls.filter(c => c.method === 'core.start').length, 1);
    assert.equal(client.getState().core.state, 'stopped');
    assert.equal(client.getState().core.tun, false);
  } finally {client.dispose();}
});

test('系统设置已断开时宿主拒绝过期刷新，绝不自动重连', async () => {
  const native = nativeMock();
  let rejected = 0;
  const transport: NativeTransport = {async invoke(method, raw) {
    if (method === 'core.start' && JSON.parse(raw).refreshRevision) {
      rejected++;
      native.setCore({...native.getCore(), state: 'stopped', tun: false, profileId: undefined, revision: undefined});
      return JSON.stringify({ok: false, error: {code: 'PROFILE_CHANGED', message: '运行配置已改变，未应用过期的订阅刷新'}});
    }
    return native.transport.invoke(method, raw);
  }};
  const client = createClient(transport, {platform: 'macos', pollIntervalMs: 0, autoUpdateIntervalMs: 0,
    fetch: async () => new Response(CONFIG.replace('example.com', 'new.example.com'))});
  try {
    const {first} = await startTestVpn(client, native);
    await client.command('editProfile', {id: first.id, url: 'https://mock.invalid/sub'});
    native.calls.length = 0;
    await client.command('refreshProfile', {id: first.id});
    assert.equal(rejected, 1);
    assert.equal(client.getState().core.state, 'stopped');
    assert.equal(client.getState().profiles[0].revision, first.revision);
    assert.ok(!native.calls.some(c => c.method === 'core.start' || c.method === 'core.tun'));
  } finally {client.dispose();}
});

test('隧道已经运行但仍在恢复预选时，保护目标订阅直到配置提交完成', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {platform: 'ios', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  let release!: () => void;
  const gate = new Promise<void>(resolve => {release = resolve;});
  try {
    const {next, before} = await startTestVpn(client, native);
    native.overrides.set('core.start', () => {
      native.setCore({...before, state: 'starting', profileId: next.id, revision: next.revision});
      return native.getCore();
    });
    await client.command('activateProfile', {id: next.id});
    native.setCore({...native.getCore(), state: 'running', groups: [{name: 'Proxy', type: 'Selector', now: 'DIRECT', all: ['test-node', 'DIRECT']}]});
    native.overrides.set('core.select', async () => {await gate; return native.getCore();});
    const confirming = client.command('refreshSnapshot');
    await eventually(() => native.calls.some(c => c.method === 'core.select'));
    await client.command('editProfile', {id: next.id, name: '过早提交'});
    assert.match(client.getState().error || '', /正在启动/);
    release();
    await confirming;
    assert.equal(client.getState().activeProfileId, next.id);
    await client.command('editProfile', {id: next.id, name: '再次提交'});
    assert.equal(client.getState().profiles[1].name, '再次提交');
  } finally {release(); client.dispose();}
});

test('iOS 切换超时后系统才断开，重新接管原订阅一次，核实成功后再提示回退', async () => {
  const native = nativeMock();
  let timeout = false;
  const transport: NativeTransport = {async invoke(method, raw) {
    if (timeout && method === 'core.start' && !JSON.parse(raw).restoreIfStopped) {
      return JSON.stringify({ok: false, error: {code: 'PROVIDER_TIMEOUT', message: '扩展响应超时'}});
    }
    return native.transport.invoke(method, raw);
  }};
  const client = createClient(transport, {platform: 'ios', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    const {first, next, before} = await startTestVpn(client, native);
    timeout = true;
    await client.command('activateProfile', {id: next.id});
    assert.equal(client.getState().alerts?.length ?? 0, 0);
    native.setCore({...before, profileId: undefined, state: 'stopped', tun: false, revision: ''});
    native.overrides.set('core.start', () => {native.setCore(before); return before;});
    await client.command('refreshSnapshot');
    await client.command('refreshSnapshot');
    assert.deepEqual(native.calls.filter(c => c.method === 'core.start' && c.payload.restoreIfStopped).map(c => c.payload.profileId), [first.id]);
    assert.equal(client.getState().core.tun, true);
    assert.equal(client.getState().core.profileId, first.id);
    assert.deepEqual(client.getState().alerts?.map(item => item.message), ['切换订阅失败，已回退']);
  } finally {client.dispose();}
});

test('Android 已恢复原内核但没有接管网卡时只恢复 TUN', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {platform: 'android', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    const {first, next, before} = await startTestVpn(client, native);
    native.calls.length = 0;
    native.overrides.set('core.start', () => {
      native.setCore({...before, tun: false});
      throw new Error('恢复网卡失败');
    });
    native.overrides.set('core.tun', () => {native.setCore(before); return before;});
    await client.command('activateProfile', {id: next.id});
    assert.deepEqual(native.calls.filter(c => c.method === 'core.start' || c.method === 'core.tun').map(c => c.method), ['core.start', 'core.tun']);
    assert.equal(client.getState().core.tun, true);
    assert.equal(client.getState().core.profileId, first.id);
    assert.deepEqual(client.getState().alerts?.map(item => item.message), ['切换订阅失败，已回退']);
  } finally {client.dispose();}
});

test('连续选订阅时保留最新点击，已经执行的旧请求报错不覆盖最新选择', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    for (const name of ['first', 'second', 'queued', 'third']) await client.command('addProfile', {name, content: CONFIG.replace('example.com', `${name}.example.com`)});
    const [first, second, queued, third] = client.getState().profiles;
    await client.command('start');
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => {entered = resolve;});
    const slow = new Promise<void>(resolve => {release = resolve;});
    native.overrides.set('core.start', async payload => {
      if (payload.profileId === second.id) {entered(); await slow; throw new Error('旧切换失败');}
      native.setCore({...native.getCore(), state: 'running', revision: String(payload.revision), generation: native.getCore().generation + 1});
      return native.getCore();
    });
    const old = client.command('activateProfile', {id: second.id});
    await started;
    const superseded = client.command('activateProfile', {id: queued.id});
    const latest = client.command('activateProfile', {id: third.id});
    assert.equal(client.getState().requestedProfileId, third.id);
    assert.equal(client.getState().activeProfileId, first.id);
    release();
    await Promise.all([old, superseded, latest]);
    assert.equal(client.getState().requestedProfileId, undefined);
    assert.equal(client.getState().activeProfileId, third.id);
    assert.equal(client.getState().core.revision, third.revision);
    assert.equal(client.getState().alerts?.length ?? 0, 0);
    assert.deepEqual(native.calls.filter(call => call.method === 'core.start').map(call => call.payload.profileId), [first.id, second.id, third.id]);
  } finally {client.dispose();}
});

for (const separateSelections of [false, true]) {
  test(`切换已受理后重启界面，按实际来源恢复，节点选择和删除保护跟随新来源（独立选择记录=${separateSelections}）`, async () => {
    const config = probeChainConfig();
    // 同配置、同版本时仍应能按 profileId 区分。
    const profiles = ['first', 'second'].map(id => ({id, name: id, config, kind: 'file', revision: 'same'}));
    const native = nativeMock({version: 1, profiles, activeProfileId: 'first', selectionGeneration: 'before'});
    native.setCore({...INITIAL_CORE, state: 'running', generation: 4, tun: true, profileId: 'first', revision: 'same',
      groups: [{name: 'entry', type: 'Selector', now: 'A', all: ['A', 'B']}], nodes: [{name: 'A', type: 'socks5'}, {name: 'B', type: 'socks5'}]});
    const options = {platform: 'ios', pollIntervalMs: 0, autoUpdateIntervalMs: 0, separateSelections};
    const previous = createClient(native.transport, options);
    try {
      await previous.initialize(); await previous.command('refreshSnapshot');
      native.overrides.set('core.start', payload => {
        native.setCore({...native.getCore(), state: 'starting', profileId: String(payload.profileId)});
        return native.getCore();
      });
      await previous.command('activateProfile', {id: 'second'});
      assert.equal(previous.getState().requestedProfileId, 'second');
      assert.equal(previous.getState().activeProfileId, 'first');
    } finally {previous.dispose();}
    native.setCore({...native.getCore(), state: 'running', generation: 5});
    const client = createClient(native.transport, options);
    try {
      await client.initialize(); await client.command('refreshSnapshot');
      assert.equal(client.getState().activeProfileId, 'second');
      assert.equal(client.getState().profilePreview?.profileId, 'second');
      assert.equal(native.calls.filter(call => call.method === 'core.start').length, 1);
      await client.command('selectProxy', {group: 'entry', node: 'B'});
      assert.equal(native.calls.find(call => call.method === 'core.select')?.payload.expectedProfileId, 'second');
      const saved = native.stored(separateSelections ? 'nodex.client.v1.selection' : undefined) as {activeProfileId: string; profileSelections: object};
      assert.equal(saved.activeProfileId, 'second');
      assert.deepEqual(saved.profileSelections, {second: {entry: 'B'}});
      await client.command('removeProfile', {id: 'second'});
      assert.match(client.getState().error ?? '', /确认/);
      assert.equal(client.getState().profiles.length, 2);
      assert.equal(native.getCore().profileId, 'second');
    } finally {client.dispose();}
  });
}

test('运行来源的版本与本地不符时不猜测归属，不向错误订阅写选择或删除在用来源', async () => {
  const profiles = ['first', 'second'].map(id => ({id, name: id, config: CONFIG, kind: 'file', revision: id}));
  const native = nativeMock({version: 1, profiles, activeProfileId: 'first'});
  native.setCore({...INITIAL_CORE, state: 'running', profileId: 'second', revision: 'first',
    groups: [{name: 'Proxy', type: 'Selector', now: 'test-node', all: ['test-node']}]});
  const client = createClient(native.transport, {platform: 'android', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize(); await client.command('refreshSnapshot');
    assert.equal(client.getState().activeProfileId, 'first');
    await client.command('selectProxy', {group: 'Proxy', node: 'test-node'});
    assert.match(client.getState().error ?? '', /不一致/);
    await client.command('removeProfile', {id: 'second', confirm: true});
    assert.match(client.getState().error ?? '', /仍在内核中使用/);
    assert.equal(client.getState().profiles.length, 2);
    assert.equal(native.calls.some(call => ['core.start', 'core.stop', 'core.select'].includes(call.method)), false);
  } finally {client.dispose();}
});

test('删除已选订阅写入失败，连同候选、预选与编辑器保持不变，无关保存不再误删', async () => {
  const profile = {id: 'one', name: 'one', kind: 'file', config: CONFIG, revision: 'r1'};
  const pendingCandidates = {one: {...profile, revision: 'r2'}};
  const profileSelections = {one: {Proxy: 'test-node'}};
  const native = nativeMock({version: 1, profiles: [profile], activeProfileId: profile.id, pendingCandidates, profileSelections});
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('viewProfile', {id: profile.id, kind: 'final'});
    const before = client.getState();
    assert.equal(before.profileDocument?.pending, true);
    native.overrides.set('storage.set', () => {throw new Error('模拟磁盘已满');});
    await client.command('removeProfile', {id: profile.id, confirm: true});
    assert.ok(client.getState().error);
    assert.equal(client.getState().activeProfileId, profile.id);
    assert.equal(client.getState().profiles, before.profiles);
    assert.equal(client.getState().profileDocument, before.profileDocument);
    native.overrides.delete('storage.set');
    await client.command('setNodeSortMode', {mode: 'name'});
    const saved = native.stored() as {profiles: unknown[]; pendingCandidates: typeof pendingCandidates; profileSelections: object};
    assert.equal(saved.profiles.length, 1);
    assert.deepEqual(saved.profileSelections, profileSelections);
    assert.equal(saved.pendingCandidates.one.revision, 'r2');
    await client.command('removeProfile', {id: profile.id, confirm: true});
    assert.equal(client.getState().profiles.length, 0);
    assert.equal(client.getState().profileDocument, undefined);
    assert.deepEqual((native.stored() as typeof saved).profileSelections, {});
    assert.deepEqual((native.stored() as typeof saved).pendingCandidates, {});
  } finally {client.dispose();}
});

test('删除当前订阅按列表顺序切换，离线保留预选，运行中等待真实替代快照，末份确认停核', async () => {
  const native = nativeMock(), client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  const config = CONFIG.replace('proxy-groups:', '  - {name: Second, type: socks5, server: localhost, port: 9}\nproxy-groups:')
    .replace('[test-node]', '[DIRECT, Second, test-node]');
  try {
    await client.initialize();
    for (const name of ['A', 'B', 'C']) await client.command('addProfile', {content: config, name});
    const [a, b, c] = client.getState().profiles;
    assert.equal(client.getState().profilePreview?.groups[0].now, 'DIRECT');
    await client.command('activateProfile', {id: b.id});
    const beforeNotice = client.getState().notice;
    await client.command('selectProxy', {group: 'Proxy', node: 'test-node'});
    assert.equal(client.getState().notice, beforeNotice);
    await client.command('activateProfile', {id: a.id});
    await client.command('removeProfile', {id: a.id, confirm: true});
    assert.equal(client.getState().activeProfileId, b.id);
    assert.equal(client.getState().profilePreview?.groups[0].now, 'test-node');
    assert.equal(native.calls.some(x => x.method === 'core.start'), false);
    await client.command('start');
    native.overrides.set('core.validate', () => ({valid: false, message: '测试失败'}));
    await client.command('removeProfile', {id: b.id, confirm: true});
    assert.deepEqual(client.getState().profiles.map(p => p.id), [b.id, c.id]);
    assert.equal(client.getState().activeProfileId, b.id);
    native.overrides.delete('core.validate');
    native.overrides.set('core.start', () => {throw new Error('模拟替代订阅启动失败');});
    await client.command('removeProfile', {id: b.id, confirm: true});
    assert.deepEqual(client.getState().profiles.map(p => p.id), [b.id, c.id]);
    assert.equal(client.getState().core.revision, b.revision);
    native.overrides.set('core.start', p => {
      assert.equal(p.switchProfile, true);
      assert.equal(p.refreshRevision, b.revision);
      native.setCore({...native.getCore(), state: 'starting', revision: String(p.revision)});
      return native.getCore();
    });
    await client.command('removeProfile', {id: b.id, confirm: true});
    assert.equal(client.getState().activeProfileId, b.id);
    assert.equal(client.getState().profiles.length, 2);
    native.setCore({...native.getCore(), state: 'running', groups: [{name: 'Proxy', type: 'Selector', now: 'DIRECT', all: ['DIRECT', 'Second', 'test-node']}],
      nodes: [{name: 'Second', type: 'Socks5'}, {name: 'test-node', type: 'Shadowsocks'}]});
    await client.command('refreshSnapshot');
    assert.deepEqual(client.getState().profiles.map(p => p.id), [c.id]);
    assert.equal(client.getState().activeProfileId, c.id);
    assert.equal(client.getState().core.groups[0].now, 'DIRECT');
    assert.equal(native.calls.some(x => x.method === 'core.stop'), false);
    native.overrides.set('core.stop', () => ({}));
    await client.command('removeProfile', {id: c.id, confirm: true});
    assert.equal(client.getState().activeProfileId, c.id);
    native.overrides.delete('core.stop');
    await client.command('removeProfile', {id: c.id, confirm: true});
    assert.equal(client.getState().core.state, 'stopped');
    assert.equal(client.getState().activeProfileId, undefined);
    assert.deepEqual(client.getState().profiles, []);
  } finally {client.dispose();}
});
const ok = (data: unknown) => new Response(JSON.stringify({code: 0, data}), {status: 200});
const error = (status: number) => new Response(JSON.stringify({code: status * 100, message: '测试请求失败'}), {status});

test('订阅更新成功强制重测，失败不重测，未选中的订阅只在激活时补测', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {platform: 'windows', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  const measured: unknown[] = [];
  let failed = false;
  native.overrides.set('core.subscriptionDownload', ({url}) => failed ? {status: 503}
    : {status: 200, text: String(url).endsWith('/second') ? CONFIG.replaceAll('test-node', 'other-node') : CONFIG, headers: {}});
  native.overrides.set('core.previewDelay', ({name}) => {measured.push(name); return {name, delay: 15};});
  const settle = () => new Promise(resolve => setImmediate(resolve));
  try {
    await client.initialize();
    await client.command('addProfile', {url: 'https://example.org/first'});
    const first = client.getState().activeProfileId!;
    await client.command('addProfile', {url: 'https://example.org/second'});
    const second = client.getState().profiles.find(p => p.id !== first)!.id;
    await client.command('activateProfile', {id: first});
    await client.command('testDelay', {node: 'all'});
    assert.deepEqual(measured, ['test-node']);
    await client.command('refreshProfile', {id: second}); await settle();
    assert.deepEqual(measured, ['test-node']);
    await client.command('refreshProfile', {id: first}); await settle();
    assert.deepEqual(measured, ['test-node', 'test-node']);
    failed = true;
    await client.command('refreshProfile', {id: first});
    await client.command('checkAutomaticDelay'); await settle();
    assert.equal(measured.length, 2);
    await client.command('activateProfile', {id: second}); await settle();
    assert.deepEqual(measured, ['test-node', 'test-node', 'other-node']);
  } finally {client.dispose();}
});

function nativeMock(seed?: unknown) {
  const records = new Map<string, unknown>();
  if (seed !== undefined) records.set('nodex.client.v1', seed);
  let core: CoreSnapshot = structuredClone(INITIAL_CORE);
  const calls: Array<{method: string; payload: Record<string, unknown>}> = [];
  const overrides = new Map<string, (payload: Record<string, unknown>) => unknown>();
  const transport: NativeTransport = {async invoke(method, raw) {
    const payload = JSON.parse(raw);
    calls.push({method, payload});
    let data: unknown;
    if (overrides.has(method)) data = await overrides.get(method)!(payload);
    else if (method === 'storage.get') data = {value: records.get(String(payload.key)) ?? null};
    else if (method === 'storage.set') {records.set(String(payload.key), structuredClone(payload.value)); data = {};}
    else if (method === 'settings.legacy.get') data = {present: false};
    else if (method === 'settings.sync') data = {settings: {...payload.settings as object, requiresReconnect: false}, requiresReconnect: false, validationLevel: 'structure'};
    else if (method === 'core.desktopResume') data = {systemProxy: false, tun: false};
    else if (method === 'core.snapshot') data = structuredClone(core);
    else if (method === 'core.validate') data = {valid: true};
    else if (method === 'resources.prepareRule') data = {behavior: payload.behavior ?? 'domain', format: payload.format ?? 'yaml', size: 120};
    else if (method === 'core.start') {core = {...core, state: 'running', revision: String(payload.revision), generation: core.generation + 1}; data = core;}
    else if (method === 'core.stop') {core = {...core, state: 'stopped'}; data = core;}
    else if (method === 'core.select') {core = {...core, groups: core.groups.map(group => group.name === payload.group ? {...group, now: String(payload.name)} : group), nodes: core.nodes.map(node => ({...node, selected: node.name === payload.name}))}; data = core;}
    else data = {};
    return JSON.stringify({ok: true, data});
  }};
  return {transport, calls, overrides, stored: (key = 'nodex.client.v1') => records.get(key),
    setStored: (key: string, value: unknown) => {records.set(key, structuredClone(value));},
    getCore: () => core, setCore: (next: CoreSnapshot) => {core = next;}};
}

const resumeProfile = {id: 'resume-profile', name: '恢复连接', kind: 'file', config: CONFIG, revision: 'last-applied'};

test('支持热切换的运行内核持有旧版本条件，订阅切换只提交一次完整配置', async () => {
  const next = {...resumeProfile, id: 'hot-next', revision: 'hot-next-revision', config: CONFIG.replace('example.com', 'next.example.com')};
  const native = nativeMock({version: 1, profiles: [resumeProfile, next], activeProfileId: resumeProfile.id});
  const instanceId = 'hot-core';
  native.setCore({...INITIAL_CORE, state: 'running', instanceId, generation: 2, revision: resumeProfile.revision,
    capabilities: {...INITIAL_CORE.capabilities, profileHotReload: true, startValidatesProfile: true}});
  native.overrides.set('settings.sync', payload => ({instanceId, settings: payload.settings, requiresReconnect: false, validationLevel: 'full'}));
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    native.calls.length = 0;
    native.overrides.set('core.start', payload => {
      native.setCore({...native.getCore(), revision: String(payload.revision)});
      return native.getCore();
    });
    await client.command('activateProfile', {id: next.id});
    const switches = native.calls.filter(call => ['core.start', 'core.validate', 'core.stop'].includes(call.method));
    assert.deepEqual(switches.map(call => call.method), ['core.start']);
    assert.equal(switches[0].payload.switchProfile, true);
    assert.equal(switches[0].payload.refreshRevision, resumeProfile.revision);
    assert.equal(switches[0].payload.profileId, next.id);
    assert.equal(client.getState().activeProfileId, next.id);
    assert.equal(client.getState().core.generation, 2);
  } finally {client.dispose();}
});

test('两份相同配置的订阅也要等待内核接收切换，旧快照不能提前提交选择', async () => {
  const other = {...resumeProfile, id: 'same-config', name: '相同配置的订阅'};
  const native = nativeMock({version: 1, profiles: [resumeProfile, other], activeProfileId: resumeProfile.id});
  native.setCore({...INITIAL_CORE, state: 'running', generation: 2, revision: resumeProfile.revision});
  let entered!: () => void, finish!: () => void;
  const applying = new Promise<void>(resolve => {entered = resolve;});
  const confirmed = new Promise<void>(resolve => {finish = resolve;});
  native.overrides.set('core.start', async () => {entered(); await confirmed; return native.getCore();});
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    const switching = client.command('activateProfile', {id: other.id});
    await applying;
    await client.command('refreshSnapshot');
    assert.equal(client.getState().activeProfileId, resumeProfile.id);
    assert.equal(client.getState().requestedProfileId, other.id);
    finish();
    await switching;
    assert.equal(client.getState().activeProfileId, other.id);
    assert.equal(client.getState().requestedProfileId, undefined);
  } finally {finish(); client.dispose();}
});

test('系统面板冷启动读取当前订阅，重复开启和关闭只执行一次，打开界面后才启动前台任务', async () => {
  const selected = {...resumeProfile, id: 'other-profile', revision: 'changed-offline', config: CONFIG.replace('example.com', 'current.example')};
  const native = nativeMock({version: 1, profiles: [resumeProfile, selected], activeProfileId: selected.id});
  native.overrides.set('core.tun', () => {
    native.setCore({...native.getCore(), tun: true});
    return native.getCore();
  });
  const client = createClient(native.transport, {platform: 'android', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await Promise.all([client.setSystemVpnEnabled(true, 'first-tap'), client.setSystemVpnEnabled(true, 'second-tap')]);
    const starts = native.calls.filter(call => call.method === 'core.start');
    assert.equal(starts.length, 1);
    assert.equal(starts[0].payload.profileId, selected.id);
    assert.equal(starts[0].payload.revision, selected.revision);
    assert.equal(starts[0].payload.controlTileId, 'first-tap');
    assert.equal(native.calls.find(call => call.method === 'core.tun')?.payload.controlTileId, 'second-tap');
    assert.match(String(starts[0].payload.config), /current\.example/);
    await Promise.all([client.setSystemVpnEnabled(false), client.setSystemVpnEnabled(false)]);
    assert.equal(native.calls.filter(call => call.method === 'core.stop').length, 1);
    assert.equal(native.calls.some(call => call.method === 'links.poll' || call.method.startsWith('update.')), false);
    await Promise.all([client.initialize(), client.initialize()]);
    assert.equal(native.calls.filter(call => call.method === 'links.poll').length, 1);
  } finally {client.dispose();}
});

test('iOS 小组件断开及重复开启不依赖活动扩展的快照，断开后按所选订阅启动', async () => {
  const native = nativeMock({version: 1, profiles: [resumeProfile], activeProfileId: resumeProfile.id});
  let status = 'connected';
  native.overrides.set('vpnControl.state', () => status);
  native.overrides.set('core.snapshot', () => {
    if (status === 'connected' || status === 'connecting') throw new Error('扩展暂时没有回应');
    return native.getCore();
  });
  native.overrides.set('core.stop', () => {
    status = 'disconnected';
    native.setCore({...INITIAL_CORE});
    return native.getCore();
  });
  const client = createClient(native.transport, {platform: 'ios', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.setSystemVpnEnabled(true, 'already-on');
    status = 'connecting';
    await client.setSystemVpnEnabled(true, 'starting');
    assert.deepEqual(native.calls.map(call => call.method), ['vpnControl.state', 'vpnControl.state']);
    await client.setSystemVpnEnabled(false, 'turn-off');
    assert.equal(native.calls[2].method, 'core.stop');
    assert.equal(native.calls[2].payload.controlTileId, 'turn-off');
    await client.setSystemVpnEnabled(true, 'turn-on');
    const starts = native.calls.filter(call => call.method === 'core.start');
    assert.equal(starts.length, 1);
    assert.equal(starts[0].payload.profileId, resumeProfile.id);
    assert.equal(starts[0].payload.controlTileId, 'turn-on');
  } finally {client.dispose();}
});

for (const [platform, code, action] of [
  ['ios', 'VPN_PERMISSION_REQUIRED', 'retryIosVpnPermission'],
  ['macos', 'VPN_PERMISSION_REQUIRED', 'openMacVpnSettings'],
  ['macos', 'SYSTEM_EXTENSION_APPROVAL', 'openMacExtensionSettings'],
] as const) {
  test(`${platform} 每次连接遇到 ${code} 都给出对应的授权按钮`, async () => {
    const native = nativeMock({version: 1, profiles: [resumeProfile], activeProfileId: resumeProfile.id});
    const transport: NativeTransport = {invoke: (method, payload) => method === 'core.start'
      ? Promise.resolve(JSON.stringify({ok: false, error: {code, message: '请允许 Nodex VPN'}}))
      : native.transport.invoke(method, payload)};
    const client = createClient(transport, {platform, pollIntervalMs: 0, autoUpdateIntervalMs: 0});
    try {
      await client.initialize();
      for (let attempt = 0; attempt < 2; attempt++) {
        await client.command('start');
        const alert = client.getState().alerts?.find(item => item.action === action);
        assert.ok(alert);
        await client.command('dismissAlert', {id: alert.id});
      }
    } finally {client.dispose();}
  });
}

test('系统面板在未导入订阅或原生启动失败时返回错误，下一次点击可以重试', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {platform: 'android', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await assert.rejects(client.setSystemVpnEnabled(true), /导入并选择订阅/);
    assert.equal(native.calls.some(call => call.method === 'core.start'), false);
    await client.command('addProfile', {content: CONFIG});
    native.overrides.set('core.start', () => {throw new Error('启动失败');});
    await assert.rejects(client.setSystemVpnEnabled(true), /原生服务通信失败/);
    native.overrides.delete('core.start');
    await client.setSystemVpnEnabled(true);
    assert.equal(client.getState().core.state, 'running');
  } finally {client.dispose();}
});

test('快捷菜单仅切换已确认的 VPN 模式，并在队列内过滤断开和重复点击', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {platform: 'android', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  const switchMode = (mode: CoreSnapshot['mode']) => client.command('setMode', {mode, onlyWhileConnected: true});
  native.overrides.set('core.mode', ({mode}) => {
    native.setCore({...native.getCore(), mode: mode as CoreSnapshot['mode']});
    return native.getCore();
  });
  try {
    await client.initialize();
    await switchMode('global');
    native.setCore({...native.getCore(), state: 'running', tun: false});
    await switchMode('global');
    assert.equal(native.calls.filter(call => call.method === 'core.mode').length, 0);

    native.setCore({...native.getCore(), tun: true});
    await switchMode('global');
    await switchMode('global');
    assert.equal(client.getState().core.mode, 'global');
    native.setCore({...native.getCore(), state: 'stopped', tun: false});
    await switchMode('rule');
    assert.deepEqual(native.calls.filter(call => call.method === 'core.mode').map(call => call.payload.mode), ['global']);
  } finally {client.dispose();}
});

function macDesktopMock(seed: unknown) {
  const native = nativeMock(seed);
  native.setCore({...native.getCore(), capabilities: {systemProxy: true, tun: true}});
  for (const key of ['systemProxy', 'tun'] as const) {
    native.overrides.set(`core.${key}`, ({enabled, allowElevation}) => {
      assert.equal(native.getCore().state, 'running');
      assert.equal(allowElevation, undefined);
      native.setCore({...native.getCore(), [key]: enabled === true});
      return native.getCore();
    });
  }
  native.overrides.set('core.stop', () => {
    native.setCore({...native.getCore(), state: 'stopped', systemProxy: false, tun: false});
    return native.getCore();
  });
  return native;
}

const macOptions = {platform: 'macos', pollIntervalMs: 0, autoUpdateIntervalMs: 0};
const desktopKey = 'nodex.desktop-network.v1';

test('Mac 新安装和旧版升级只预选系统代理，首次连接不启用虚拟网卡', async () => {
  for (const seed of [undefined, {version: 1, profiles: [resumeProfile]}]) {
    const native = macDesktopMock(seed);
    const client = createClient(native.transport, macOptions);
    const networkCalls = () => native.calls.filter(({method}) => ['core.start', 'core.tun', 'core.systemProxy'].includes(method));
    try {
      await client.initialize();
      assert.deepEqual(client.getState().desktopNetworkPreferences, {systemProxy: true, tun: false});
      assert.deepEqual(native.stored(desktopKey), {version: 1, systemProxy: true, tun: false});
      assert.deepEqual(networkCalls(), []);
      if (!seed) await client.command('addProfile', {content: CONFIG});
      await client.command('start');
      assert.deepEqual(networkCalls().map(({method}) => method), ['core.start', 'core.systemProxy']);
      assert.equal(networkCalls()[0].payload.tun, undefined);
      assert.equal(client.getState().core.systemProxy, true);
      assert.equal(client.getState().core.tun, false);
      assert.equal(client.getState().error, undefined);
    } finally {client.dispose();}
  }
});

test('Mac 独立开关可同时开启或关闭，停核预选和正常退出后分别记忆', async () => {
  const native = macDesktopMock({version: 1, profiles: [resumeProfile]});
  const client = createClient(native.transport, macOptions);
  try {
    await client.initialize();
    await client.command('setSystemProxy', {enabled: false});
    await client.command('setTun', {enabled: true});
    assert.equal(native.calls.some(({method}) => ['core.start', 'core.tun', 'core.systemProxy'].includes(method)), false);
    await client.command('start');
    const check = (systemProxy: boolean, tun: boolean) => {
      assert.equal(client.getState().core.systemProxy, systemProxy);
      assert.equal(client.getState().core.tun, tun);
      assert.deepEqual(native.stored(desktopKey), {version: 1, systemProxy, tun});
    };
    check(false, true);
    await client.command('setSystemProxy', {enabled: true});
    check(true, true);
    await Promise.all([client.command('setTun', {enabled: false}), client.command('setSystemProxy', {enabled: false})]);
    check(false, false);
    await client.command('stop');
    await client.command('start');
    check(false, false);
    await client.command('setTun', {enabled: true});
    check(false, true);
    await client.command('stop');
    assert.deepEqual(client.getState().desktopNetworkPreferences, {systemProxy: false, tun: true});
  } finally {client.dispose();}

  native.calls.length = 0;
  native.overrides.set('core.desktopResume', () => ({systemProxy: false, tun: true}));
  const reopened = createClient(native.transport, macOptions);
  try {
    await reopened.initialize();
    assert.equal(reopened.getState().core.state, 'running');
    assert.equal(reopened.getState().core.tun, true);
    assert.equal(reopened.getState().core.systemProxy, false);
    assert.equal(native.calls.some(({method}) => method === 'core.systemProxy'), false);
  } finally {reopened.dispose();}
});

test('Mac 运行中开启 TUN 失败时保留已生效的系统代理和上次成功的预选', async () => {
  const native = macDesktopMock({version: 1, profiles: [resumeProfile]});
  native.overrides.set('core.tun', () => {throw new Error('模拟创建网卡失败');});
  const client = createClient(native.transport, macOptions);
  try {
    await client.initialize();
    await client.command('start');
    await client.command('setTun', {enabled: true});
    assert.ok(client.getState().error);
    assert.equal(client.getState().core.systemProxy, true);
    assert.equal(client.getState().core.tun, false);
    assert.deepEqual(native.stored(desktopKey), {version: 1, systemProxy: true, tun: false});
  } finally {client.dispose();}
});

test('Mac 独立版切换订阅由内核接续开关，内核报告回退失败时不再重复申请 TUN', async () => {
  const next = {...resumeProfile, id: 'next-profile', revision: 'next-revision', config: CONFIG.replace('example.com', 'next.example.com')};
  const native = macDesktopMock({version: 1, profiles: [resumeProfile, next], activeProfileId: resumeProfile.id});
  let failed = 0;
  const transport: NativeTransport = {invoke(method, raw) {
    if (method === 'core.start' && native.getCore().revision === next.revision) {
      failed++;
      native.setCore({...native.getCore(), state: 'error', systemProxy: false, tun: false});
      return Promise.resolve(JSON.stringify({ok: false, error: {code: 'RESTORE_FAILED', message: '模拟内核回退失败'}}));
    }
    return native.transport.invoke(method, raw);
  }};
  const client = createClient(transport, macOptions);
  try {
    await client.initialize();
    await client.command('start');
    await client.command('setTun', {enabled: true});
    native.calls.length = 0;
    await client.command('activateProfile', {id: next.id});
    assert.equal(client.getState().activeProfileId, next.id);
    assert.equal(client.getState().core.systemProxy, true);
    assert.equal(client.getState().core.tun, true);
    await client.command('activateProfile', {id: resumeProfile.id});
    assert.match(client.getState().error || '', /内核回退失败/);
    await client.command('refreshSnapshot');
    assert.equal(failed, 1);
    assert.deepEqual(native.calls.filter(({method}) => ['core.start', 'core.tun', 'core.systemProxy'].includes(method))
      .map(({payload}) => payload.profileId), [next.id]);
    assert.equal(client.getState().core.state, 'error');
    assert.deepEqual(native.stored(desktopKey), {version: 1, systemProxy: true, tun: true});
  } finally {client.dispose();}
});

test('iOS 和使用系统 VPN 的旧 Mac 不读取独立网络开关和桌面退出状态', async () => {
  for (const platform of ['ios', 'macos']) {
    const native = nativeMock({version: 1, profiles: [resumeProfile]});
    const client = createClient(native.transport, {...macOptions, platform});
    try {
      await client.initialize();
      await client.command('start');
      assert.equal(client.getState().desktopNetworkPreferences, undefined);
      assert.equal(native.calls.some(({method, payload}) => payload.key === desktopKey ||
        ['core.desktopResume', 'core.systemProxy', 'core.tun'].includes(method)), false);
    } finally {client.dispose();}
  }
});

test('桌面停止时保留开关预选，可离线修改，重开后按预选恢复实际开关', async () => {
  const native = nativeMock({version: 1, profiles: [resumeProfile]});
  const options = {platform: 'windows', pollIntervalMs: 0, autoUpdateIntervalMs: 0};
  for (const key of ['systemProxy', 'tun'] as const) {
    native.overrides.set(`core.${key}`, ({enabled}) => {
      assert.equal(native.getCore().state, 'running');
      native.setCore({...native.getCore(), [key]: enabled === true});
      return native.getCore();
    });
  }
  native.overrides.set('core.stop', () => {
    // 停核必须释放真实系统资源，断开页因此不能用这些 false 作为开关预选。
    native.setCore({...native.getCore(), state: 'stopped', systemProxy: false, tun: false});
    return native.getCore();
  });

  const oldClient = createClient(native.transport, options);
  try {
    await oldClient.initialize();
    await oldClient.command('start');
    await oldClient.command('setSystemProxy', {enabled: true});
    await oldClient.command('setTun', {enabled: true});
    assert.equal(oldClient.getState().core.systemProxy, true);
    assert.equal(oldClient.getState().core.tun, true);
    await oldClient.command('stop');
    assert.equal(oldClient.getState().core.systemProxy, false);
    assert.equal(oldClient.getState().core.tun, false);
    assert.deepEqual(oldClient.getState().desktopNetworkPreferences, {systemProxy: true, tun: true});

    native.calls.length = 0;
    await oldClient.command('setSystemProxy', {enabled: false});
    await oldClient.command('setTun', {enabled: false});
    await oldClient.command('setTun', {enabled: true});
    assert.deepEqual(oldClient.getState().desktopNetworkPreferences, {systemProxy: false, tun: true});
    assert.equal(native.calls.some(({method}) => ['core.systemProxy', 'core.tun', 'core.start'].includes(method)), false);
  } finally {oldClient.dispose();}

  const reopened = createClient(native.transport, options);
  try {
    native.calls.length = 0;
    await reopened.initialize();
    assert.equal(reopened.getState().core.state, 'stopped');
    assert.deepEqual(reopened.getState().desktopNetworkPreferences, {systemProxy: false, tun: true});
    assert.equal(native.calls.some(({method}) => method === 'core.start'), false);

    native.overrides.set('core.start', () => {throw new Error('模拟端口占用');});
    await reopened.command('start');
    assert.equal(reopened.getState().core.state, 'stopped');
    assert.deepEqual(reopened.getState().desktopNetworkPreferences, {systemProxy: false, tun: true});
    assert.equal(native.calls.some(({method}) => ['core.systemProxy', 'core.tun'].includes(method)), false);
    native.overrides.delete('core.start');

    native.calls.length = 0;
    await reopened.command('start');
    const operations = native.calls.filter(({method}) => ['core.start', 'core.systemProxy', 'core.tun'].includes(method));
    assert.deepEqual(operations.map(({method}) => method), ['core.start', 'core.tun']);
    assert.equal(reopened.getState().core.tun, true);
    assert.equal(reopened.getState().core.systemProxy, false);
  } finally {reopened.dispose();}
});

test('桌面重开时先启动上次订阅，再恢复两个已确认开关，并保留手工待应用配置', async () => {
  const pending = {...resumeProfile, revision: 'unconfirmed-edit', config: CONFIG.replace('example.com', 'changed.example.com')};
  const native = nativeMock({version: 1, profiles: [resumeProfile], activeProfileId: resumeProfile.id,
    pendingCandidates: {[resumeProfile.id]: pending}, pendingActivation: {profileId: resumeProfile.id, reason: '用户未确认的编辑'}});
  native.setCore({...native.getCore(), instanceId: 'initial-host', capabilities: {tun: true, tunRequiresAuthorization: false}});
  native.overrides.set('core.desktopResume', () => ({tun: true, systemProxy: true}));
  native.overrides.set('core.tun', ({enabled}) => {
    native.setCore({...native.getCore(), tun: enabled === true});
    return native.getCore();
  });
  native.overrides.set('core.systemProxy', ({enabled}) => {
    native.setCore({...native.getCore(), systemProxy: enabled === true});
    return native.getCore();
  });
  const client = createClient(native.transport, {platform: 'windows', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await Promise.all([client.initialize(), client.initialize()]);
    const operations = native.calls.filter(({method}) => ['core.desktopResume', 'core.start', 'core.tun', 'core.systemProxy'].includes(method));
    assert.deepEqual(operations.map(call => call.method), ['core.desktopResume', 'core.start', 'core.systemProxy', 'core.tun']);
    assert.equal(operations[1].payload.revision, resumeProfile.revision);
    assert.equal(operations[3].payload.allowElevation, false);
    assert.equal(client.getState().core.instanceId, 'initial-host');
    assert.equal(client.getState().core.tun, true);
    assert.equal(client.getState().core.systemProxy, true);
    assert.equal(client.getState().pendingActivation, undefined);
    assert.equal((native.stored() as {pendingCandidates: Record<string, typeof pending>}).pendingCandidates[resumeProfile.id].revision, pending.revision);
    assert.equal(client.getState().error, undefined);
  } finally {client.dispose();}
});

test('Windows 冷启动恢复系统代理和虚拟网卡预选，管理员授权只由用户操作发起', async () => {
  const native = nativeMock({version: 1, profiles: [resumeProfile]});
  native.setCore({...native.getCore(), capabilities: {tun: true, tunRequiresAuthorization: true, systemProxy: true}});
  native.overrides.set('core.desktopResume', () => ({tun: true, systemProxy: true}));
  native.overrides.set('core.systemProxy', ({enabled}) => {
    native.setCore({...native.getCore(), systemProxy: enabled === true});
    return native.getCore();
  });
  native.overrides.set('core.tun', ({enabled}) => {
    native.setCore({...native.getCore(), tun: enabled === true, capabilities: {...native.getCore().capabilities, tunRequiresAuthorization: false}});
    return native.getCore();
  });
  const client = createClient(native.transport, {platform: 'windows', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await Promise.all([client.initialize(), client.initialize()]);
    await client.command('refreshSnapshot');
    assert.equal(client.getState().core.state, 'running');
    assert.equal(client.getState().core.systemProxy, true);
    assert.equal(client.getState().core.tun, false);
    assert.equal(client.getState().desktopNetworkPreferences?.tun, true);
    assert.equal(native.calls.filter(call => call.method === 'core.tun').length, 0);
    await client.command('setTun', {enabled: true});
    assert.equal(client.getState().core.tun, true);
    const requests = native.calls.filter(call => call.method === 'core.tun');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].payload.allowElevation, true);
  } finally {client.dispose();}
});

test('Windows 拒绝 TUN 授权后保留预选与连接，停核再启动不重复弹窗，可主动再次开启', async () => {
  const native = nativeMock({version: 1, profiles: [resumeProfile]});
  native.setStored('nodex.desktop-network.v1', {version: 1, systemProxy: false, tun: true});
  native.setCore({...native.getCore(), capabilities: {tun: true, tunRequiresAuthorization: true}});
  let elevationRequests = 0;
  const transport: NativeTransport = {invoke(method, raw) {
    if (method !== 'core.tun') return native.transport.invoke(method, raw);
    const payload = JSON.parse(raw);
    assert.equal(payload.allowElevation, true);
    if (++elevationRequests === 1) return Promise.resolve(JSON.stringify({ok: false, error: {code: 'ELEVATION_CANCELLED', message: '已取消管理员授权'}}));
    native.setCore({...native.getCore(), tun: true});
    return Promise.resolve(JSON.stringify({ok: true, data: native.getCore()}));
  }};
  const client = createClient(transport, {platform: 'windows', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('start');
    assert.equal(elevationRequests, 1);
    assert.equal(client.getState().core.state, 'running');
    assert.equal(client.getState().core.tun, false);
    assert.equal(client.getState().desktopNetworkPreferences?.tun, true);
    assert.equal(client.getState().error, undefined);
    await client.command('stop');
    await client.command('start');
    assert.equal(elevationRequests, 1);
    await client.command('setTun', {enabled: true});
    assert.equal(elevationRequests, 2);
    assert.equal(client.getState().core.tun, true);
  } finally {client.dispose();}
});

test('桌面恢复开关相互独立，一项失败时仍报告另一项的内核实际状态', async () => {
  for (const [failed, title] of [['tun', '虚拟网卡'], ['systemProxy', '系统代理']] as const) {
    const native = nativeMock({version: 1, profiles: [resumeProfile]});
    native.overrides.set('core.desktopResume', () => ({tun: true, systemProxy: true}));
    const working = failed === 'tun' ? 'systemProxy' : 'tun';
    native.overrides.set(`core.${working}`, ({enabled}) => {
      native.setCore({...native.getCore(), [working]: enabled === true});
      return native.getCore();
    });
    const transport: NativeTransport = {invoke: (method, raw) => method === `core.${failed}`
      ? Promise.resolve(JSON.stringify({ok: false, error: {code: 'NETWORK_PERMISSION_DENIED', message: '系统拒绝授权'}}))
      : native.transport.invoke(method, raw)};
    const client = createClient(transport, {platform: 'linux', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
    try {
      await client.initialize();
      assert.equal(client.getState().core.state, 'running');
      assert.equal(client.getState().core[failed], false);
      assert.equal(client.getState().core[working], true);
      assert.deepEqual(client.getState().desktopNetworkPreferences, {systemProxy: true, tun: true});
      assert.match(client.getState().error ?? '', new RegExp(`${title}：系统拒绝授权`));
    } finally {client.dispose();}
  }
});

test('桌面重开不会在开关全关、旧宿主缺少接口或已连接时启动并改动网络', async () => {
  for (const scenario of ['disabled', 'old-host', 'running']) {
    const native = nativeMock({version: 1, profiles: [resumeProfile]});
    if (scenario === 'running') {
      native.setCore({...native.getCore(), state: 'running', revision: 'other-running'});
      native.overrides.set('core.desktopResume', () => ({tun: true, systemProxy: true}));
    }
    const transport: NativeTransport = {invoke: (method, raw) => method === 'core.desktopResume' && scenario === 'old-host'
      ? Promise.resolve(JSON.stringify({ok: false, error: {code: 'UNKNOWN_METHOD', message: '未知方法'}}))
      : native.transport.invoke(method, raw)};
    const client = createClient(transport, {platform: 'windows', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
    try {
      await client.initialize();
      assert.equal(native.calls.some(({method}) => ['core.start', 'core.tun', 'core.systemProxy'].includes(method)), false);
      assert.equal(client.getState().error, undefined);
    } finally {client.dispose();}
  }
});

test('Android 本地订阅读取失败时保持待恢复，重试成功后才能使用和保存原有订阅', async () => {
  const profile = {id: 'retained-profile', name: '原有订阅', kind: 'file', config: CONFIG, revision: 'r1'};
  const stored = {version: 1, profiles: [profile], activeProfileId: profile.id};
  const native = nativeMock(stored);
  let failedReads = 0;
  const transport: NativeTransport = {invoke(method, payload) {
    if (method === 'storage.get' && JSON.parse(payload).key === 'nodex.client.v1') {
      ++failedReads;
      if (failedReads <= 2) {
        const code = failedReads === 1 ? 'STORAGE_READ_FAILED' : 'NATIVE_UNAVAILABLE';
        return Promise.resolve(JSON.stringify({ok: false, error: {code, message: '无法读取本地状态，已保留原文件'}}));
      }
    }
    return native.transport.invoke(method, payload);
  }};
  const client = createClient(transport, {platform: 'android', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await Promise.all([client.initialize(), client.initialize()]);
    assert.equal(failedReads, 1);
    assert.equal(client.getState().ready, false);
    assert.match(client.getState().storageLoadError!, /保留原文件/);
    await assert.rejects(client.command('addProfile', {content: CONFIG}), {code: 'STORAGE_READ_REQUIRED'});
    await assert.rejects(client.command('setTheme', {theme: 'dark'}), {code: 'STORAGE_READ_REQUIRED'});
    await client.initialize();
    assert.equal(client.getState().ready, false);
    assert.equal(native.calls.length, 0);
    assert.deepEqual(native.stored(), stored);

    await client.initialize();
    assert.equal(client.getState().ready, true);
    assert.equal(client.getState().storageLoadError, undefined);
    assert.equal(client.getState().activeProfileId, profile.id);
    assert.deepEqual(client.getState().profiles.map(item => item.id), [profile.id]);
    await client.command('setTheme', {theme: 'dark'});
    const saved = native.stored() as typeof stored & {theme: string};
    assert.equal(saved.theme, 'dark');
    assert.deepEqual(saved.profiles.map(item => item.id), [profile.id]);
  } finally {client.dispose();}
});

const UPGRADE_CLIENT_KEY = 'nodex.client.v1';
const upgradeOptions = {pollIntervalMs: 0, autoUpdateIntervalMs: 0};
const upgradeProfile = {id: 'upgrade-profile', name: '旧版本订阅', kind: 'file', config: CONFIG, revision: 'r1'};
const upgradeState = {version: 1, theme: 'dark', profiles: [upgradeProfile], activeProfileId: upgradeProfile.id};
const upgradeSettings = {version: 1, preferences: {...initialPreferences(), testConcurrency: 11, logLevel: 'error', autoUpdateApp: false}};

function upgradeReadError(code: string) {
  return Promise.resolve(JSON.stringify({ok: false, error: {code, message: '模拟本地状态读取失败，已保留原文件'}}));
}

test('各端升级后直接保留兼容的订阅与设置记录', async () => {
  for (const platform of ['windows', 'android', 'linux', 'macos', 'ios']) {
    const native = nativeMock(upgradeState);
    native.setStored(PREFERENCES_KEY, upgradeSettings);
    const client = createClient(native.transport, {...upgradeOptions, platform});
    try {
      await client.initialize();
      const state = client.getState();
      assert.equal(state.ready, true);
      assert.equal(state.activeProfileId, upgradeProfile.id);
      assert.equal(state.profiles[0]?.config, CONFIG);
      assert.equal(state.theme, 'dark');
      assert.equal(state.settings?.testConcurrency, 11);
      assert.equal(state.settings?.logLevel, 'error');
      assert.equal(state.settings?.autoUpdateApp, false);
      assert.equal(state.storageLoadError, undefined);
      assert.equal(native.calls.some(({method}) => method === 'storage.recover'), false);
      assert.deepEqual(native.stored(), upgradeState);
      assert.deepEqual(native.stored(PREFERENCES_KEY), upgradeSettings);
    } finally {client.dispose();}
  }
});

test('部分旧客户端配置损坏时备份原记录，保留能兼容的订阅、主题与设置', async () => {
  const malformedProfile = {...upgradeProfile, id: 'malformed-profile', name: '损坏订阅', config: 24};
  const scenarios = [
    {platform: 'windows', stored: {...upgradeState, appearance: {backgroundOpacity: 'invalid'}}, opacity: .2},
    ...['android', 'linux', 'macos', 'ios'].map(platform => ({platform,
      stored: {...upgradeState, profiles: [malformedProfile, upgradeProfile],
        activeProfileId: malformedProfile.id, appearance: {backgroundOpacity: .45}}, opacity: .45})),
  ];
  for (const {platform, stored, opacity} of scenarios) {
    const native = nativeMock(stored);
    native.setStored(PREFERENCES_KEY, upgradeSettings);
    const backupPath = platform === 'windows' ? 'C:\\Nodex\\config\\client-recovery' : `/nodex-${platform}/client-recovery`;
    native.overrides.set('storage.recover', ({key, value}) => {
      assert.equal(key, UPGRADE_CLIENT_KEY);
      assert.deepEqual(native.stored(), stored);
      native.setStored(UPGRADE_CLIENT_KEY, value);
      return {backupPath};
    });
    const client = createClient(native.transport, {...upgradeOptions, platform});
    try {
      await client.initialize();
      const state = client.getState();
      assert.equal(state.ready, true, platform);
      assert.deepEqual(state.profiles.map(profile => profile.id), [upgradeProfile.id], platform);
      assert.equal(state.profiles[0]?.config, CONFIG, platform);
      assert.equal(state.activeProfileId, upgradeProfile.id, platform);
      assert.equal(state.theme, 'dark', platform);
      assert.equal(state.appearance?.backgroundOpacity, opacity, platform);
      assert.deepEqual(native.stored(PREFERENCES_KEY), upgradeSettings, platform);
      assert.equal(native.calls.filter(({method}) => method === 'storage.recover').length, 1, platform);
      assert.ok(state.alerts?.some(alert => alert.level === 'warning' && alert.message.includes(backupPath)), platform);
    } finally {client.dispose();}

    // 重新启动应直接读取修复后的记录，不反复创建备份。
    const reopened = createClient(native.transport, {...upgradeOptions, platform});
    try {
      await reopened.initialize();
      assert.equal(reopened.getState().ready, true, platform);
      assert.equal(reopened.getState().activeProfileId, upgradeProfile.id, platform);
      assert.equal(reopened.getState().appearance?.backgroundOpacity, opacity, platform);
      assert.equal(native.calls.filter(({method}) => method === 'storage.recover').length, 1, platform);
    } finally {reopened.dispose();}
  }
});

test('明确读取故障重读一次，第二次读到旧配置时保留状态且无需恢复', async () => {
  const native = nativeMock(upgradeState);
  native.setStored(PREFERENCES_KEY, upgradeSettings);
  let reads = 0;
  const transport: NativeTransport = {invoke(method, raw) {
    if (method === 'storage.get' && JSON.parse(raw).key === UPGRADE_CLIENT_KEY && ++reads === 1) {
      return upgradeReadError('STORAGE_DECRYPT_FAILED');
    }
    return native.transport.invoke(method, raw);
  }};
  const client = createClient(transport, {...upgradeOptions, platform: 'android'});
  try {
    await client.initialize();
    assert.equal(reads, 2);
    assert.equal(client.getState().ready, true);
    assert.equal(client.getState().activeProfileId, upgradeProfile.id);
    assert.equal(client.getState().storageLoadError, undefined);
    assert.equal(native.calls.some(({method}) => method === 'storage.recover'), false);
    assert.deepEqual(native.stored(), upgradeState);
  } finally {client.dispose();}
});

test('二次读取遇到暂时故障时保留旧文件，不将第一次故障当成清理依据', async () => {
  const native = nativeMock(upgradeState);
  native.setStored(PREFERENCES_KEY, upgradeSettings);
  let reads = 0;
  const transport: NativeTransport = {invoke(method, raw) {
    if (method === 'storage.get' && JSON.parse(raw).key === UPGRADE_CLIENT_KEY) {
      ++reads;
      if (reads === 1) return upgradeReadError('STORAGE_DECRYPT_FAILED');
      if (reads === 2) return upgradeReadError('NATIVE_UNAVAILABLE');
    }
    return native.transport.invoke(method, raw);
  }};
  const client = createClient(transport, {...upgradeOptions, platform: 'windows'});
  try {
    await client.initialize();
    assert.equal(reads, 2);
    assert.equal(client.getState().ready, false);
    assert.ok(client.getState().storageLoadError);
    assert.equal(native.calls.length, 0);
    assert.deepEqual(native.stored(), upgradeState);

    await client.initialize();
    assert.equal(client.getState().ready, true);
    assert.equal(client.getState().activeProfileId, upgradeProfile.id);
    assert.equal(native.calls.some(({method}) => method === 'storage.recover'), false);
  } finally {client.dispose();}
});

test('持续损坏、解密失败、密钥不可用或过大的旧状态先备份后继续启动', async () => {
  const cases = ['STORAGE_CORRUPT', 'STORAGE_DECRYPT_FAILED', 'STORAGE_KEY_UNAVAILABLE', 'STORAGE_TOO_LARGE'];
  for (const [index, code] of cases.entries()) {
    const native = nativeMock(upgradeState);
    native.setStored(PREFERENCES_KEY, upgradeSettings);
    let reads = 0;
    const transport: NativeTransport = {invoke(method, raw) {
      if (method === 'storage.get' && JSON.parse(raw).key === UPGRADE_CLIENT_KEY && ++reads <= 2) {
        return upgradeReadError(code);
      }
      return native.transport.invoke(method, raw);
    }};
    const platform = index % 2 ? 'android' : 'windows';
    const backupPath = platform === 'android' ? '/data/user/0/com.nodex/files/client-recovery' : 'C:\\Nodex\\config\\client-recovery';
    native.overrides.set('storage.recover', ({key, value}) => {
      assert.equal(reads, 2, code);
      assert.equal(key, UPGRADE_CLIENT_KEY, code);
      assert.deepEqual(native.stored(), upgradeState, code);
      native.setStored(UPGRADE_CLIENT_KEY, value);
      return {backupPath};
    });
    const client = createClient(transport, {...upgradeOptions, platform});
    try {
      await client.initialize();
      const state = client.getState();
      assert.equal(state.ready, true, code);
      assert.equal(state.storageLoadError, undefined, code);
      assert.deepEqual(state.profiles, [], code);
      assert.equal(state.settings?.testConcurrency, 11, code);
      assert.deepEqual(native.stored(PREFERENCES_KEY), upgradeSettings, code);
      assert.equal((native.stored() as {version?: unknown}).version, 1, code);
      assert.equal(native.calls.filter(({method}) => method === 'storage.recover').length, 1, code);
      const notice = state.alerts?.find(alert => alert.level === 'warning' && alert.message.includes(backupPath));
      assert.ok(notice, code);
      assert.match(notice.message, /继续/);
      assert.match(notice.message, /导入/);
    } finally {client.dispose();}
  }
});

test('只恢复版本不兼容的本地设置，保留原有订阅及选中状态', async () => {
  const native = nativeMock(upgradeState);
  const incompatible = {...upgradeSettings, version: 2};
  native.setStored(PREFERENCES_KEY, incompatible);
  const backupPath = 'C:\\Nodex\\config\\settings-recovery';
  native.overrides.set('storage.recover', ({key, value}) => {
    assert.equal(key, PREFERENCES_KEY);
    assert.deepEqual(native.stored(PREFERENCES_KEY), incompatible);
    native.setStored(PREFERENCES_KEY, value);
    return {backupPath};
  });
  const client = createClient(native.transport, {...upgradeOptions, platform: 'windows'});
  try {
    await client.initialize();
    const state = client.getState();
    assert.equal(state.ready, true);
    assert.equal(state.activeProfileId, upgradeProfile.id);
    assert.deepEqual(state.profiles.map(profile => profile.id), [upgradeProfile.id]);
    assert.equal(state.settings?.testConcurrency, 16);
    assert.deepEqual(native.stored(), upgradeState);
    assert.deepEqual(native.stored(PREFERENCES_KEY), {version: 1, preferences: initialPreferences('windows')});
    assert.equal(native.calls.filter(({method}) => method === 'storage.recover').length, 1);
    assert.ok(state.alerts?.some(alert => alert.level === 'warning' && alert.message.includes(backupPath)));
  } finally {client.dispose();}
});

test('备份失败不进入空状态，读取恢复后可重试加载原有记录', async () => {
  const incompatible = {...upgradeState, version: 2};
  const native = nativeMock(incompatible);
  native.setStored(PREFERENCES_KEY, upgradeSettings);
  let attempts = 0;
  native.overrides.set('storage.recover', () => {
    if (++attempts === 1) throw new Error('模拟备份目录不可写');
    return {};
  });
  const client = createClient(native.transport, {...upgradeOptions, platform: 'windows'});
  try {
    await client.initialize();
    assert.equal(client.getState().ready, false);
    assert.ok(client.getState().storageLoadError);
    assert.equal(native.calls.filter(({method}) => method === 'storage.recover').length, 1);
    assert.equal(native.calls.some(({method}) => method === 'storage.set'), false);
    assert.equal(native.calls.some(({method}) => method.startsWith('core.')), false);
    assert.deepEqual(native.stored(), incompatible);
    await assert.rejects(client.command('setTheme', {theme: 'light'}), {code: 'STORAGE_READ_REQUIRED'});

    // 原生没有回传备份位置时仍须等待重试。
    await client.initialize();
    assert.equal(client.getState().ready, false);
    assert.ok(client.getState().storageLoadError);
    assert.deepEqual(native.stored(), incompatible);

    native.setStored(UPGRADE_CLIENT_KEY, upgradeState);
    await client.initialize();
    assert.equal(client.getState().ready, true);
    assert.equal(client.getState().storageLoadError, undefined);
    assert.equal(client.getState().activeProfileId, upgradeProfile.id);
    assert.equal(native.calls.filter(({method}) => method === 'storage.recover').length, 2);
    assert.deepEqual(native.stored(), upgradeState);
  } finally {client.dispose();}
});

test('最终规则重复行独立保留开关，重启与订阅变更按新序号交给内核', async () => {
  const native = nativeMock();
  native.setStored(PREFERENCES_KEY, {version: 1, preferences: {...initialPreferences(), updateSubscriptionsOnStartup: false}});
  const same = 'DOMAIN,fixture.example,DIRECT';
  const base = CONFIG.replace(/rules:.*/, `rules: ["${same}", "${same}", "MATCH,Proxy"]`);
  let remote = base;
  const options = {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async () => new Response(remote)};
  const client = createClient(native.transport, options);
  try {
    await client.initialize();
    await client.command('addProfile', {url: 'https://fixture.example/subscription'});
    const [profile] = client.getState().profiles;
    const initial = (await client.readRoutingRules!(profile.id)).finalRules!;
    assert.notEqual(initial[0].id, initial[1].id);
    await client.setFinalRuleEnabled!(profile.id, initial[1].id, false);
    assert.equal(client.getState().profiles[0].config, profile.config);
    assert.equal(native.calls.some(call => call.method === 'core.rules.set'), false);
    const restarted = createClient(native.transport, options);
    try {
      await restarted.initialize();
      assert.deepEqual((await restarted.readRoutingRules!(profile.id)).finalRules!.map(rule => rule.enabled), [true, false, true]);
      remote = base.replace('rules: [', 'rules: ["DST-PORT,80,DIRECT", ');
      await restarted.command('refreshProfile', {id: profile.id});
      await restarted.command('start');
      assert.deepEqual(native.calls.filter(call => call.method === 'core.start').at(-1)?.payload.disabledRuleIndices, [2]);
    } finally {restarted.dispose();}
  } finally {client.dispose();}
});

test('读取真实规则计数并仅热改当前内核，存盘失败时撤销首次开关', async () => {
  const native = nativeMock();
  const count = '18446744073709551615';
  let fail = false, disabled = false;
  const transport: NativeTransport = {invoke(method, json) {
    if (method === 'storage.set' && fail && JSON.parse(json).key === 'nodex.client.v1') {
      return Promise.resolve(JSON.stringify({ok: false, error: {code: 'WRITE_FAILED', message: '模拟落盘失败'}}));
    }
    return native.transport.invoke(method, json);
  }};
  native.overrides.set('core.rules.set', payload => {
    disabled = payload.disabled === true;
    return {index: payload.index, disabled, hits: count};
  });
  native.overrides.set('core.rules.get', () => [{index: 0, disabled, hits: count}]);
  const client = createClient(transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('addProfile', {content: CONFIG});
    native.setCore({...native.getCore(), capabilities: {...native.getCore().capabilities, routingRuleControl: true}});
    await client.command('start');
    const [profile] = client.getState().profiles;
    const [rule] = (await client.readRoutingRules!(profile.id)).finalRules!;
    assert.deepEqual(await client.readRoutingRuleHits!(profile.id, profile.revision, 1), [{index: 0, disabled: false, hits: count}]);
    fail = true;
    await assert.rejects(client.setFinalRuleEnabled!(profile.id, rule.id, false), /模拟落盘失败/);
    assert.equal(disabled, false);
    assert.equal((await client.readRoutingRules!(profile.id)).finalRules![0].enabled, true);
    fail = false;
    await client.setFinalRuleEnabled!(profile.id, rule.id, false);
    assert.equal(disabled, true);
    assert.equal((await client.readRoutingRules!(profile.id)).finalRules![0].enabled, false);
    assert.equal(native.calls.filter(call => call.method === 'core.start').length, 1);
    assert.equal(native.calls.some(call => call.method === 'core.stop'), false);
    assert.ok(native.calls.filter(call => call.method.startsWith('core.rules')).every(({payload}) =>
      payload.profileId === profile.id && payload.revision === profile.revision));
  } finally {client.dispose();}
});

test('订阅覆写按订阅独立保存，并贯穿预览、离线测速、最终编辑、刷新与启动', async () => {
  const native = nativeMock();
  let remote = CONFIG;
  const options = {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async () => new Response(remote)};
  const client = createClient(native.transport, options);
  const patch = "tcp-concurrent: false\nproxies: [{name: Custom, type: direct}]\nproxy-groups: [{name: Proxy, type: select, proxies: [Custom]}]\n";
  native.overrides.set('core.validate', payload => {
    const system = {...parse(String(payload.config)), 'tcp-concurrent': true, 'mixed-port': 7990};
    return {valid: !payload.renderOnly, level: payload.renderOnly ? 'rendered' : 'full', profileOverrideSupported: true,
      config: stringify(previewOverlay(system, payload.customOverride as string | undefined))};
  });
  native.overrides.set('core.previewDelay', payload => ({name: payload.name, revision: payload.revision, delay: 12}));
  try {
    await client.initialize();
    await client.command('addProfile', {url: 'https://example.org/sub'});
    const first = client.getState().profiles[0];
    await client.command('addProfile', {content: CONFIG, name: '另一份'});
    await client.command('viewProfile', {id: first.id, kind: 'override'});
    assert.equal(client.getState().profileDocument?.content, '');
    await client.command('saveProfileConfig', {id: first.id, kind: 'override', content: patch});
    const saved = client.getState().profiles.find(p => p.id === first.id)!;
    assert.equal(saved.config, first.config);
    assert.equal(saved.rawContent, first.rawContent);
    assert.notEqual(saved.revision, first.revision);
    assert.equal(saved.customOverride, patch);
    assert.equal(client.getState().profiles.find(p => p.id !== first.id)?.customOverride, undefined);
    assert.deepEqual(client.getState().profilePreview?.nodes.map(node => node.name), ['Custom']);
    await client.command('testDelay', {node: 'Custom'});
    assert.equal(native.calls.find(call => call.method === 'core.previewDelay')?.payload.customOverride, patch);
    await client.command('viewProfile', {id: first.id, kind: 'raw'});
    assert.equal(client.getState().profileDocument?.content, CONFIG);
    await client.command('viewProfile', {id: first.id, kind: 'final'});
    const final = parse(client.getState().profileDocument!.content!);
    assert.equal(final['tcp-concurrent'], false);
    assert.equal(final['mixed-port'], 7990);
    final['tcp-concurrent'] = true;
    await client.command('saveProfileConfig', {id: first.id, kind: 'final', content: stringify(final)});
    const edited = client.getState().profiles.find(p => p.id === first.id)!;
    assert.equal(parse(edited.customOverride!)['tcp-concurrent'], true);
    assert.equal(parse(edited.config)['mixed-port'], parse(first.config)['mixed-port']);
    await client.command('start');
    assert.equal(native.calls.find(call => call.method === 'core.start')?.payload.customOverride, edited.customOverride);
    remote = CONFIG.replace('example.com', 'refreshed.example.com');
    await client.command('refreshProfile', {id: first.id});
    assert.equal(client.getState().profiles.find(p => p.id === first.id)?.customOverride, edited.customOverride);
    await client.command('stop');
    const restored = createClient(native.transport, options);
    try {
      await restored.initialize();
      await restored.command('viewProfile', {id: first.id, kind: 'override'});
      assert.equal(restored.getState().profileDocument?.content, edited.customOverride);
      await restored.command('saveProfileConfig', {id: first.id, kind: 'override', content: ''});
      assert.equal(restored.getState().profiles.find(p => p.id === first.id)?.customOverride, undefined);
      assert.deepEqual(restored.getState().profilePreview?.nodes.map(node => node.name), ['test-node']);
      await restored.command('viewProfile', {id: first.id, kind: 'final'});
      assert.equal(parse(restored.getState().profileDocument!.content!)['tcp-concurrent'], true);
    } finally {restored.dispose();}
  } finally {client.dispose();}
});

test('分流独立持久化，订阅自定义覆写替换规则列表并贯穿最终编辑与刷新', async () => {
  const native = nativeMock();
  let remote = CONFIG;
  const options = {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async () => new Response(remote)};
  const client = createClient(native.transport, options);
  const rules: RoutingRule[] = [
    {id: 'first', type: 'DOMAIN', value: 'Example.org.', target: 'DIRECT', enabled: true},
    {id: 'second', type: 'IP-CIDR', value: '192.0.2.0/24', target: 'Proxy', enabled: true, noResolve: true},
    {id: 'disabled', type: 'DOMAIN-SUFFIX', value: 'testing.example', target: 'REJECT', enabled: false},
  ];
  native.overrides.set('core.validate', payload => ({
    valid: !payload.renderOnly, level: payload.renderOnly ? 'rendered' : 'full', profileOverrideSupported: true,
    config: stringify(renderNativeProfile(payload)),
  }));
  try {
    await client.initialize();
    await client.command('addProfile', {url: 'https://example.org/sub'});
    await client.command('addProfile', {content: CONFIG, name: '另一份订阅'});
    const [first, second] = client.getState().profiles;
    await client.saveRoutingRules!(first.id, rules);
    await client.command('viewProfile', {id: first.id, kind: 'final'});
    const originalFinal = parse(client.getState().profileDocument!.content!);
    assert.deepEqual(originalFinal.rules, ['DOMAIN,example.org,DIRECT', 'IP-CIDR,192.0.2.0/24,Proxy,no-resolve', 'MATCH,Proxy']);
    await client.command('saveProfileConfig', {id: first.id, kind: 'final', content: stringify({...originalFinal, rules: originalFinal.rules.slice(1)})});
    assert.match(client.getState().error!, /规则页面/);
    await client.command('closeProfileDocument');
    const patch = 'rules: ["DOMAIN,legacy.example,REJECT", "MATCH,Proxy"]\n';
    await client.command('saveProfileConfig', {id: first.id, kind: 'override', content: patch});
    const routing = await client.readRoutingRules!(first.id);
    assert.deepEqual(routing.subscriptionRules, ['MATCH,Proxy']);
    assert.equal(routing.rules[0].value, 'example.org');
    assert.deepEqual((await client.readRoutingRules!(second.id)).rules, []);
    assert.equal(client.getState().profiles[0].customOverride, patch);
    assert.equal(client.getState().profiles[0].rawContent, CONFIG);

    await client.command('viewProfile', {id: first.id, kind: 'final'});
    const final = parse(client.getState().profileDocument!.content!);
    assert.deepEqual(final.rules, ['DOMAIN,legacy.example,REJECT', 'MATCH,Proxy']);
    assert.deepEqual(routing.finalRules?.map(rule => rule.source), ['自定义覆写', '自定义覆写']);
    final['tcp-concurrent'] = true;
    await client.command('saveProfileConfig', {id: first.id, kind: 'final', content: stringify(final)});
    assert.equal(parse(client.getState().profiles[0].config)['tcp-concurrent'], true);
    assert.deepEqual(parse(client.getState().profiles[0].customOverride!).rules, final.rules);

    remote = CONFIG.replace('example.com', 'new.example.com');
    await client.command('refreshProfile', {id: first.id});
    assert.deepEqual((await client.readRoutingRules!(first.id)).rules, routing.rules);
    await client.command('start');
    assert.deepEqual(renderNativeProfile(native.calls.filter(call => call.method === 'core.start').at(-1)!.payload).rules, final.rules);
    assert.match(client.getState().profiles[0].rawContent!, /new\.example\.com/);
    assert.equal(native.calls.filter(call => call.method === 'core.stop').length, 0);
  } finally {client.dispose();}
});

test('全局覆写可在空订阅保存，参与所有订阅合成，清空后恢复下层规则', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  const global = {id: 'global-override', kind: 'globalOverride'};
  const text = '# 全局规则示例\n---\nrules: ["MATCH,REJECT"]\nrule-providers: {Shared: null}\n...\n';
  native.overrides.set('core.validate', payload => ({
    valid: !payload.renderOnly, level: payload.renderOnly ? 'rendered' : 'full', profileOverrideSupported: true,
    config: stringify(renderNativeProfile(payload, {...parse(String(payload.config)), 'tcp-concurrent': false})),
  }));
  try {
    await client.initialize();
    await client.command('viewProfile', global);
    await client.command('validateProfileConfig', {...global, content: '- invalid'});
    assert.equal(client.getState().profileValidation?.valid, false);
    await client.command('saveProfileConfig', {...global, content: text});
    assert.equal(client.getState().profileDocument?.content, text);
    assert.equal(client.getState().profiles.length, 0);
    assert.ok(!native.calls.some(call => call.method === 'core.start'));
    await client.command('closeProfileDocument');

    const base = CONFIG + "rule-providers: {Shared: {type: http, behavior: domain, url: 'https://fixtures.example/original', interval: 300}}\n";
    await client.command('addProfile', {content: base});
    await client.command('addProfile', {content: CONFIG, name: '第二份订阅'});
    const [first, second] = client.getState().profiles;
    const shared: RemoteRuleProvider = {name: 'Shared', url: 'https://fixtures.example/remote', behavior: 'domain', format: 'yaml', interval: 86400};
    await client.saveRemoteRuleProviders!(first.id, [shared]);
    await client.saveRoutingRules!(first.id, [{id: 'local', type: 'RULE-SET', value: 'Shared', target: 'Proxy', enabled: true}]);
    assert.deepEqual(await ruleSources(client, second.id), [{raw: 'MATCH,REJECT', source: '全局覆写'}]);

    const custom = "rules: ['MATCH,DIRECT']\nrule-providers: {Shared: {type: inline, behavior: domain, payload: ['+fixture.example']}}";
    await client.command('saveProfileConfig', {id: first.id, kind: 'override', content: custom});
    await client.command('viewProfile', {id: first.id, kind: 'final'});
    const final = parse(client.getState().profileDocument!.content!);
    assert.deepEqual(final.rules, ['MATCH,DIRECT']);
    assert.deepEqual(final['rule-providers'].Shared, {type: 'inline', behavior: 'domain', payload: ['+fixture.example']});
    final.rules = ['MATCH,Proxy'];
    await client.command('saveProfileConfig', {id: first.id, kind: 'final', content: stringify(final)});
    assert.deepEqual(await ruleSources(client, first.id), [{raw: 'MATCH,Proxy', source: '自定义覆写'}]);
    assert.deepEqual(await ruleSources(client, second.id), [{raw: 'MATCH,REJECT', source: '全局覆写'}]);
    assert.equal(client.getState().profiles[0].rawContent, base);

    await client.command('saveProfileConfig', {id: first.id, kind: 'override', content: ''});
    await client.command('viewProfile', global);
    assert.equal(client.getState().profileDocument?.content, text);
    await client.command('saveProfileConfig', {...global, content: ''});
    assert.equal(client.getState().profileDocument?.content, '');
    assert.deepEqual(await ruleSources(client, first.id), [
      {raw: 'RULE-SET,Shared,Proxy', source: '本地'}, {raw: 'MATCH,Proxy', source: '订阅'},
    ]);
    assert.ok(!native.calls.some(call => call.method === 'core.start'));
  } finally {client.dispose();}
});

test('全局规则对后添加的订阅生效，单订阅优先，跨订阅不会复制或误用缺失的策略组', async () => {
  const native = nativeMock();
  native.overrides.set('core.validate', () => ({valid: true, profileOverrideSupported: true}));
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  const rule: RoutingRule = {id: 'common', type: 'DOMAIN', value: 'test.example', target: 'REJECT', enabled: true};
  const group = {...rule, id: 'group', value: 'other.example', target: 'Proxy'};
  try {
    await client.initialize();
    await client.saveRoutingRules!(GLOBAL_ROUTING_ID, [rule]);
    await client.command('addProfile', {content: CONFIG, name: '甲'});
    const [first] = client.getState().profiles;
    await client.command('addProfile', {content: CONFIG.replaceAll('Proxy', 'Other'), name: '乙'});
    const second = client.getState().profiles.find(p => p.id !== first.id)!;
    const all = await client.readRoutingRules!(GLOBAL_ROUTING_ID);
    assert.ok(all.policyTargets?.includes('Proxy') && all.policyTargets.includes('Other'));
    await client.saveRoutingRules!(first.id, [{...rule, target: 'DIRECT'}]);
    await client.saveRoutingRules!(GLOBAL_ROUTING_ID, [rule, group, {...rule, id: 'off', enabled: false}]);
    assert.deepEqual(await ruleSources(client, first.id), [
      {raw: 'DOMAIN,test.example,DIRECT', source: '本地'},
      {raw: 'DOMAIN,test.example,REJECT', source: '全局规则'},
      {raw: 'DOMAIN,other.example,Proxy', source: '全局规则'},
      {raw: 'MATCH,Proxy', source: '订阅'},
    ]);
    assert.deepEqual(await ruleSources(client, second.id), [
      {raw: 'DOMAIN,test.example,REJECT', source: '全局规则'}, {raw: 'MATCH,Other', source: '订阅'},
    ]);
    assert.equal((await client.readRoutingRules!(first.id)).rules.length, 1);
    assert.deepEqual((await client.readRoutingRules!(second.id)).rules, []);
    assert.ok(!native.calls.some(call => call.method === 'core.start'));
    await client.command('activateProfile', {id: first.id});
    await client.command('start');
    const launch = () => native.calls.filter(c => c.method === 'core.start').at(-1)!.payload;
    assert.equal(launch().localRuleCount, 3);
    assert.deepEqual(renderNativeProfile(launch()).rules, (await ruleSources(client, first.id))!.map(r => r.raw));
    await client.command('activateProfile', {id: second.id});
    assert.equal(launch().localRuleCount, 1);
    assert.deepEqual(renderNativeProfile(launch()).rules, ['DOMAIN,test.example,REJECT', 'MATCH,Other']);
    await client.saveRoutingRules!(GLOBAL_ROUTING_ID, []);
    assert.deepEqual(renderNativeProfile(launch()).rules, ['MATCH,Other']);
    assert.deepEqual((await ruleSources(client, first.id))!.map(r => r.source), ['本地', '订阅']);
  } finally {client.dispose();}
});

test('全局规则热更新失败不会提交候选，重启后只恢复成功版本', async () => {
  const native = nativeMock();
  native.overrides.set('core.validate', () => ({valid: true, profileOverrideSupported: true}));
  let fail = false;
  const transport: NativeTransport = {invoke(method, raw) {
    if (fail && method === 'core.start') return Promise.resolve(JSON.stringify({ok: false, error: {code: 'CORE_START', message: '模拟应用失败'}}));
    return native.transport.invoke(method, raw);
  }};
  const options = {pollIntervalMs: 0, autoUpdateIntervalMs: 0};
  const client = createClient(transport, options);
  const rule: RoutingRule = {id: 'g', type: 'DOMAIN-KEYWORD', value: 'speedtest', target: 'Proxy', enabled: true};
  try {
    await client.initialize();
    await client.command('addProfile', {content: CONFIG});
    await client.command('start');
    await client.saveRoutingRules!(GLOBAL_ROUTING_ID, [rule]);
    const applied = client.getState().profiles[0];
    fail = true;
    await assert.rejects(client.saveRoutingRules!(GLOBAL_ROUTING_ID, []), /模拟应用失败/);
    assert.equal(client.getState().core.revision, applied.revision);
    assert.deepEqual((await client.readRoutingRules!(GLOBAL_ROUTING_ID)).rules, [rule]);
    assert.equal((native.stored() as {pendingGlobalOverride?: unknown}).pendingGlobalOverride, undefined);
    const reopened = createClient(native.transport, options);
    try {
      await reopened.initialize();
      assert.deepEqual((await reopened.readRoutingRules!(GLOBAL_ROUTING_ID)).rules, [rule]);
      assert.deepEqual(await ruleSources(reopened, applied.id), [
        {raw: 'DOMAIN-KEYWORD,speedtest,Proxy', source: '全局规则'}, {raw: 'MATCH,Proxy', source: '订阅'},
      ]);
    } finally {reopened.dispose();}
  } finally {client.dispose();}
});

test('全局覆写热更新成功才落盘，启动失败保留生效的原文和订阅版本', async () => {
  const native = nativeMock();
  let fail = false;
  const transport: NativeTransport = {invoke(method, raw) {
    if (fail && method === 'core.start') return Promise.resolve(JSON.stringify({ok: false, error: {code: 'CORE_START', message: '模拟热更新失败'}}));
    return native.transport.invoke(method, raw);
  }};
  const client = createClient(transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  const global = {id: 'global-override', kind: 'globalOverride'};
  native.overrides.set('core.validate', () => ({valid: true, profileOverrideSupported: true}));
  try {
    await client.initialize();
    await client.command('addProfile', {content: CONFIG});
    await client.command('start');
    await client.command('viewProfile', global);
    const old = client.getState().profiles[0];
    const activeText = 'rules: ["MATCH,DIRECT"]';
    await client.command('saveProfileConfig', {...global, content: activeText});
    const applied = client.getState().profiles[0];
    assert.notEqual(applied.revision, old.revision);
    assert.equal(client.getState().core.revision, applied.revision);
    assert.equal(native.calls.filter(call => call.method === 'core.start').at(-1)?.payload.refreshRevision, old.revision);
    assert.equal((native.stored() as {globalOverride?: string}).globalOverride, activeText);

    fail = true;
    await client.command('saveProfileConfig', {...global, content: 'rules: ["MATCH,REJECT"]'});
    assert.match(client.getState().error!, /模拟热更新失败/);
    assert.equal(client.getState().core.revision, applied.revision);
    assert.equal((native.stored() as {globalOverride?: string}).globalOverride, activeText);
    assert.equal((native.stored() as {pendingGlobalOverride?: unknown}).pendingGlobalOverride, undefined);
    assert.deepEqual(await ruleSources(client, old.id), [{raw: 'MATCH,DIRECT', source: '全局覆写'}]);
    const reopened = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
    try {
      await reopened.initialize();
      await reopened.command('viewProfile', global);
      assert.equal(reopened.getState().profileDocument?.content, activeText);
      assert.deepEqual(await ruleSources(reopened, old.id), [{raw: 'MATCH,DIRECT', source: '全局覆写'}]);
    } finally {reopened.dispose();}
  } finally {client.dispose();}
});

test('运行中分流改动自动应用，重连确实失败时保留当前运行与已保存规则', async () => {
  const native = nativeMock();
  let rejected = false;
  const failing: NativeTransport = {async invoke(method, raw) {
    const payload = JSON.parse(raw);
    if (method === 'core.start' && payload.refreshRevision && !rejected) {
      assert.equal(payload.confirmReconnect, true);
      rejected = true;
      return JSON.stringify({ok: false, error: {code: 'PORT_BUSY', message: '端口不可用，已保留原连接'}});
    }
    return native.transport.invoke(method, raw);
  }};
  const client = createClient(failing, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  native.overrides.set('core.validate', () => ({valid: true, profileOverrideSupported: true}));
  try {
    await client.initialize();
    await client.command('addProfile', {content: CONFIG});
    await client.command('start');
    const previous = client.getState().profiles[0];
    const rules: RoutingRule[] = [{id: 'one', type: 'DOMAIN', value: 'example.org', target: 'DIRECT', enabled: true}];
    await assert.rejects(client.saveRoutingRules!(previous.id, rules), {code: 'PORT_BUSY'});
    assert.deepEqual((await client.readRoutingRules!(previous.id)).rules, []);
    assert.equal(client.getState().core.revision, previous.revision);
    assert.equal(client.getState().pendingActivation, undefined);
    const persisted = native.stored() as {pendingCandidates: object};
    assert.deepEqual(persisted.pendingCandidates, {});
    await assert.rejects(client.saveRoutingRules!(previous.id, [{...rules[0], target: '丢失的策略'}]), {code: 'INVALID_ROUTE'});
    await client.saveRoutingRules!(previous.id, rules);
    const applied = client.getState().profiles[0];
    assert.notEqual(applied.revision, previous.revision);
    assert.equal(client.getState().core.revision, applied.revision);
    assert.equal(native.calls.filter(call => call.method === 'core.start').at(-1)?.payload.refreshRevision, previous.revision);
    assert.equal(native.calls.filter(call => call.method === 'core.stop').length, 0);
  } finally {client.dispose();}
});

test('远程规则与链式出口按订阅保存，离线可更新，运行中手动更新验证订阅版本', async () => {
  const native = nativeMock(), client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  const config = CONFIG.replace('proxy-groups:', '  - {name: Exit, type: socks5, server: 127.0.0.1, port: 1080}\nproxy-groups:');
  const remote: RemoteRuleProvider = {name: 'Stash', url: 'https://fixtures.example/rule.txt', behavior: 'ipcidr', format: 'text', interval: 86400};
  const chain: ProxyChain = {id: 'chain', name: '双跳', firstHop: 'test-node', exit: 'Exit', enabled: true};
  const resource = {id: 'rule:Stash', name: 'Stash', kind: 'rule', vehicleType: 'HTTP', count: 1, size: 12, canUpdate: true, updating: false};
  native.overrides.set('core.validate', payload => ({
    valid: !payload.renderOnly, level: payload.renderOnly ? 'rendered' : 'full', profileOverrideSupported: true,
    config: stringify(previewOverlay(parse(String(payload.config)), payload.customOverride as string | undefined)),
  }));
  native.overrides.set('resources.update', () => resource);
  try {
    await client.initialize();
    await client.command('addProfile', {content: config});
    await client.command('addProfile', {content: CONFIG});
    const [profile, other] = client.getState().profiles;
    await client.saveRemoteRuleProviders!(profile.id, [remote]);
    await client.saveProxyChains!(profile.id, [chain]);
    await client.saveRoutingRules!(profile.id, [{id: 'remote', type: 'RULE-SET', value: remote.name, target: chain.name, enabled: true, noResolve: true}]);
    assert.deepEqual((await client.readRoutingRules!(other.id)).remoteProviders, []);
    assert.deepEqual((await client.readRoutingRules!(other.id)).chains, []);
    assert.equal(client.getState().profiles[0].rawContent, config);
    assert.equal(client.getState().profiles[0].customOverride, undefined);
    await assert.rejects(client.saveRemoteRuleProviders!(profile.id, []), {code: 'INVALID_ROUTE'});
    const offline = await client.refreshRemoteRuleProvider!(profile.id, remote.name);
    assert.equal(offline.id, 'rule:Stash');
    assert.equal(offline.size, 120);
    assert.equal(native.calls.some(call => call.method === 'resources.update'), false);

    await client.command('viewProfile', {id: profile.id, kind: 'final'});
    const final = parse(client.getState().profileDocument!.content!);
    assert.deepEqual(final.rules, ['RULE-SET,Stash,双跳,no-resolve', 'MATCH,Proxy']);
    assert.equal(final['rule-providers'].Stash.interval, 86400);
    assert.equal(final.proxies[1]['dialer-proxy'], undefined);
    const generated = final.proxies.find((node: {name: string}) => node.name === chain.name);
    assert.equal(generated['dialer-proxy'], 'test-node');
    assert.ok(final['proxy-groups'].find((group: {name: string}) => group.name === 'Proxy').proxies.includes(chain.name));
    final['rule-providers'].Stash.interval = 120;
    await client.command('saveProfileConfig', {id: profile.id, kind: 'final', content: stringify(final)});
    assert.match(client.getState().error!, /规则页编辑远程规则集/);
    final['rule-providers'].Stash.interval = 86400;
    final['tcp-concurrent'] = true;
    await client.command('saveProfileConfig', {id: profile.id, kind: 'final', content: stringify(final)});
    const saved = client.getState().profiles[0];
    assert.equal(parse(saved.config)['tcp-concurrent'], true);
    assert.equal(parse(saved.config)['rule-providers'], undefined);
    assert.equal(parse(saved.config)['proxy-groups'].length, 1);

    await client.command('start');
    assert.deepEqual(await client.refreshRemoteRuleProvider!(profile.id, remote.name), resource);
    assert.deepEqual(native.calls.filter(call => call.method === 'resources.update').map(call => call.payload),
      [{id: 'rule:Stash', profileId: profile.id, expectedRevision: saved.revision}]);
    const existingAlerts = client.getState().alerts;
    native.overrides.set('resources.list', () => {throw new Error('模拟后台读取失败');});
    await client.command('loadResources', {background: true});
    assert.deepEqual(client.getState().resources, [resource]);
    assert.deepEqual(client.getState().alerts, existingAlerts);
    assert.ok(!native.calls.some(call => call.method === 'core.stop'));

    await client.saveProxyChains!(profile.id, []);
    const remaining = await client.readRoutingRules!(profile.id);
    assert.deepEqual(remaining.rules.map(rule => [rule.target, rule.enabled]), [[chain.name, false]]);
    assert.deepEqual(remaining.chains, []);
  } finally {client.dispose();}
});

test('远程规则下载期间出站操作继续执行，保存识别结果，失败保留旧规则', async () => {
  const native = nativeMock(), client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  let finish!: (result: unknown) => void;
  native.overrides.set('core.validate', () => ({valid: true, profileOverrideSupported: true}));
  native.overrides.set('core.mode', ({mode}) => {
    native.setCore({...native.getCore(), mode: mode as CoreSnapshot['mode']});
    return native.getCore();
  });
  native.overrides.set('resources.prepareRule', () => new Promise(resolve => {finish = resolve;}));
  try {
    await client.initialize(); await client.command('addProfile', {content: CONFIG}); await client.command('start');
    const profile = client.getState().profiles[0];
    const input = {name: 'Telegram', url: 'https://fixtures.example/telegramcidr.txt', behavior: 'classical', format: 'yaml', interval: 0, detect: true} as const;
    const saving = client.saveRemoteRuleProviders!(profile.id, [input]);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(client.getState().remoteRuleDownloads?.[profile.id], ['Telegram']);
    assert.equal(native.calls.find(call => call.method === 'resources.prepareRule')?.payload.behavior, undefined);
    assert.equal(native.calls.find(call => call.method === 'resources.prepareRule')?.payload.format, undefined);
    const switching = client.command('setMode', {mode: 'direct'});
    await new Promise<void>(resolve => setImmediate(resolve));
    try {
      assert.equal(client.getState().core.mode, 'direct');
      assert.equal(client.getState().profiles[0].revision, profile.revision);
    } finally {finish({behavior: 'ipcidr', format: 'yaml', size: 120});}
    await switching; await saving;
    const stored = client.getState().profiles[0];
    assert.deepEqual(stored.remoteRuleProviders, [{name: input.name, url: input.url, behavior: 'ipcidr', format: 'yaml', interval: 0}]);
    assert.equal(client.getState().remoteRuleDownloads?.[profile.id], undefined);
    native.overrides.set('resources.prepareRule', () => {throw new Error('网络暂不可用');});
    await assert.rejects(client.saveRemoteRuleProviders!(profile.id, [{...input, url: 'https://fixtures.example/unavailable.txt'}]));
    assert.equal(client.getState().profiles[0].revision, stored.revision);
    assert.equal(client.getState().remoteRuleDownloads?.[profile.id], undefined);
    assert.equal(client.getState().pendingActivation, undefined);
  } finally {client.dispose();}
});

test('未引用的目录规则可同时单独更新，完成与失败只清除各自的下载标记', async () => {
  const native = nativeMock(), client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  const tasks = new Map<string, {resolve(value: unknown): void; reject(reason: Error): void}>();
  native.overrides.set('resources.prepareRule', ({name}) => new Promise((resolve, reject) => tasks.set(String(name), {resolve, reject})));
  try {
    await client.initialize(); await client.command('addProfile', {content: CONFIG}); await client.command('start');
    const profile = client.getState().profiles[0];
    const first = 'nodex-bett-geosite-openai', second = 'nodex-bett-geoip-openai';
    const site = client.refreshRemoteRuleProvider!(profile.id, first);
    const ip = client.refreshRemoteRuleProvider!(profile.id, second);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(client.getState().remoteRuleDownloads?.[profile.id], [first, second]);
    await assert.rejects(client.refreshRemoteRuleProvider!(profile.id, first), {code: 'RESOURCE_BUSY'});
    tasks.get(first)!.resolve({format: 'mrs', behavior: 'domain', size: 100});
    assert.equal((await site).size, 100);
    assert.deepEqual(client.getState().remoteRuleDownloads?.[profile.id], [second]);
    tasks.get(second)!.reject(new Error('网络错误'));
    await assert.rejects(ip);
    assert.equal(client.getState().remoteRuleDownloads?.[profile.id], undefined);
    assert.equal(native.calls.filter(call => call.method === 'resources.update').length, 0);
  } finally {client.dispose();}
});

test('批量更新覆盖完整内置目录，复用单项下载，失败后继续并允许单独重试', async () => {
  const native = nativeMock(), client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  const attempts = new Map<string, number>();
  let active = 0, peak = 0;
  const failed = 'nodex-bett-geosite-cn', inFlight = 'nodex-bett-geoip-zw';
  native.overrides.set('resources.prepareRule', async ({name, format, behavior}) => {
    const key = String(name);
    attempts.set(key, (attempts.get(key) ?? 0) + 1);
    peak = Math.max(peak, ++active);
    await new Promise<void>(resolve => setImmediate(resolve));
    active--;
    if (key === failed && attempts.get(key) === 1) throw new Error('下载失败');
    return {format, behavior, size: 80};
  });
  native.overrides.set('resources.ruleStatus', ({providers}) => (providers as RemoteRuleProvider[]).map(({name}) =>
    ({id: 'rule:' + name, name, kind: 'rule', vehicleType: 'HTTP', count: 1, size: 80, canUpdate: true, updating: false})));
  try {
    await client.initialize(); await client.command('addProfile', {content: CONFIG});
    const profile = client.getState().profiles[0];
    const items = (await client.readRoutingRules!(profile.id)).builtInProviders!;
    const single = client.refreshRemoteRuleProvider!(profile.id, inFlight);
    const batch = client.refreshAllBuiltInRuleProviders!(profile.id);
    await assert.rejects(client.refreshAllBuiltInRuleProviders!(profile.id), {code: 'RESOURCE_BUSY'});
    await Promise.all([single, batch]);
    const result = client.getState().builtInRuleUpdate!;
    assert.equal(peak, 4);
    assert.equal(result.total, items.length);
    assert.equal(result.results.size, items.length);
    assert.equal(result.running, false);
    assert.equal(result.failed, 1);
    assert.match(String(result.results.get(failed)), /原生服务通信失败/);
    assert.deepEqual(new Set(attempts.keys()), new Set(items.map(item => item.name)));
    assert.ok([...attempts.values()].every(count => count === 1));
    await client.refreshRemoteRuleProvider!(profile.id, failed);
    assert.equal(client.getState().builtInRuleUpdate!.failed, 0);
    assert.equal(client.getState().remoteRuleDownloads?.[profile.id], undefined);
    assert.equal(client.getState().profiles[0].revision, profile.revision);
  } finally {client.dispose();}
});

test('同时编辑不同规则集，后点击的先下载完，重开后仍保留两项的完整元数据', async () => {
  const native = nativeMock(), options = {pollIntervalMs: 0, autoUpdateIntervalMs: 0};
  native.overrides.set('core.validate', () => ({valid: true, profileOverrideSupported: true}));
  let client = createClient(native.transport, options);
  try {
    await client.initialize(); await client.command('addProfile', {content: CONFIG});
    const profileId = client.getState().profiles[0].id;
    const a = {name: 'A', behavior: 'domain', format: 'yaml', url: 'https://example.test/a.yaml', interval: 0} as const;
    const b = {...a, name: 'B', url: 'https://example.test/b.yaml'};
    await client.saveRemoteRuleProviders!(profileId, [a, b]);
    const nextA = {...a, url: 'https://example.test/domains.mrs', format: 'mrs', interval: 3600} as const;
    const nextB = {...b, url: 'https://example.test/ips.txt', behavior: 'ipcidr', format: 'text', headers: {'x-fixture': 'b'}} as const;
    const tasks = new Map<string, () => void>();
    native.overrides.set('resources.prepareRule', ({name, format, behavior}) => new Promise(resolve =>
      tasks.set(String(name), () => resolve({format, behavior, size: 10}))));
    const first = client.saveRemoteRuleProviders!(profileId, [nextA, b]);
    const second = client.saveRemoteRuleProviders!(profileId, [a, nextB]);
    await new Promise<void>(resolve => setImmediate(resolve));
    tasks.get('B')!(); await second;
    tasks.get('A')!(); await first;
    client.dispose();
    client = createClient(native.transport, options);
    await client.initialize();
    assert.deepEqual(JSON.parse(JSON.stringify(client.getState().profiles[0].remoteRuleProviders)), [nextA, nextB]);
  } finally {client.dispose();}
});

test('编辑运行中的链式节点自动重连，未使用的编辑跨重开保存到选用时', async () => {
  const native = nativeMock();
  const options = {pollIntervalMs: 0, autoUpdateIntervalMs: 0};
  let client = createClient(native.transport, options);
  const initial: ProxyChain = {id: 'edit-chain', name: '链式出口', firstHop: 'test-node', exit: '', enabled: true,
    customExit: {type: 'http', server: 'original.example', port: 8080}};
  native.overrides.set('core.validate', () => ({valid: true, profileOverrideSupported: true}));
  native.overrides.set('core.start', payload => {
    const current = native.getCore();
    const config = previewOverlay(parse(String(payload.config)), payload.customOverride as string | undefined);
    const groups = (config['proxy-groups'] as {name: string; proxies: string[]}[]).map(entry => ({
      name: entry.name, type: 'Selector', now: entry.proxies[0], all: entry.proxies,
    }));
    native.setCore({...current, state: 'running', generation: current.generation + 1, revision: String(payload.revision), groups,
      nodes: (config.proxies as {name: string; type: string}[]).map(node => ({name: node.name, type: node.type}))});
    return native.getCore();
  });
  const starts = () => native.calls.filter(call => call.method === 'core.start');
  try {
    await client.initialize();
    await client.command('addProfile', {content: CONFIG});
    const id = client.getState().profiles[0].id;
    await client.saveProxyChains!(id, [initial]);
    await client.command('start');
    await client.command('selectProxy', {group: 'Proxy', node: initial.name});

    const renamed = {...initial, name: '改名后的链路'};
    await client.saveProxyChains!(id, [renamed], false, initial.id);
    assert.equal(starts().length, 2);
    assert.equal(starts().at(-1)?.payload.confirmReconnect, true);
    assert.equal(client.getState().core.groups.find(group => group.name === 'Proxy')?.now, renamed.name);
    assert.equal(client.getState().pendingActivation, undefined);

    await client.command('selectProxy', {group: 'Proxy', node: 'test-node'});
    const revised = {...renamed, name: '新的链路', customExit: {type: 'http' as const, server: 'edited.example', port: 8080}};
    await client.saveProxyChains!(id, [revised], false, renamed.id);
    assert.equal(starts().length, 2);
    assert.equal(client.getState().pendingActivation, undefined);
    assert.equal((await client.readProxyChains!(id)).chains[0].name, revised.name);

    client.dispose();
    client = createClient(native.transport, options);
    await client.initialize();
    assert.equal(client.getState().pendingActivation, undefined);
    assert.equal((await client.readProxyChains!(id)).chains[0].name, revised.name);
    await client.command('selectProxy', {group: 'Proxy', node: 'test-node'});
    assert.equal(starts().length, 2);
    await client.command('selectProxy', {group: 'Proxy', node: renamed.name});
    assert.equal(starts().length, 3);
    assert.equal(starts().at(-1)?.payload.confirmReconnect, true);
    const applied = parse(String(starts().at(-1)?.payload.customOverride));
    assert.equal(applied.proxies.find((node: {name: string}) => node.name === revised.name).server, 'edited.example');
    assert.equal(client.getState().core.groups.find(group => group.name === 'Proxy')?.now, revised.name);
    assert.equal(client.getState().error, undefined);
    assert.equal(client.getState().notice, undefined);
    assert.deepEqual(client.getState().alerts ?? [], []);

    await client.command('selectProxy', {group: 'Proxy', node: 'test-node'});
    const coldStartEdit = {...revised, name: '下次连接使用的链路'};
    await client.saveProxyChains!(id, [coldStartEdit], false, revised.id);
    assert.equal(starts().length, 3);
    await client.command('stop');
    await client.command('start');
    assert.equal(starts().length, 4);
    assert.equal(client.getState().profiles[0].proxyChains?.[0].name, coldStartEdit.name);
    assert.equal(client.getState().pendingActivation, undefined);
  } finally {client.dispose();}
});

test('手动前置跨重启保存，节点预览和启动配置仅公开完整链路', async () => {
  const native = nativeMock();
  const options = {pollIntervalMs: 0, autoUpdateIntervalMs: 0};
  native.overrides.set('core.validate', () => ({valid: true, profileOverrideSupported: true}));
  let client = createClient(native.transport, options);
  try {
    await client.initialize();
    await client.command('addProfile', {content: CONFIG});
    const id = client.getState().profiles[0].id;
    const chain: ProxyChain = {
      id: 'manual-entry', name: '自定义前置', firstHop: '', exit: 'test-node', enabled: true,
      customFirstHop: {type: 'http', server: 'entry.example', port: 8080, username: 'entry', password: 'fixture'},
    };
    await client.saveProxyChains!(id, [chain]);
    client.dispose();
    client = createClient(native.transport, options);
    await client.initialize();
    assert.deepEqual((await client.readProxyChains!(id)).chains, [chain]);
    const preview = client.getState().profilePreview;
    assert.deepEqual(preview?.nodes.map(node => node.name), ['test-node', chain.name]);
    assert.equal(preview?.nodes.find(node => node.name === chain.name)?.dialerProtocol, 'http');
    await client.command('start');
    const start = native.calls.filter(call => call.method === 'core.start').at(-1)!;
    const config = parse(String(start.payload.customOverride));
    const alias = config.proxies.find((item: {name: string}) => item.name === chain.name)['dialer-proxy'];
    assert.deepEqual(config.proxies.find((item: {name: string}) => item.name === alias), {...chain.customFirstHop, name: alias});
    assert.ok(config['proxy-groups'].every((group: {proxies: string[]}) => !group.proxies.includes(alias)));
  } finally {client.dispose();}
});

test('跨订阅链式节点可离线预选，无需本地规则且启动使用正确的同名入口和出口', async () => {
  const native = nativeMock(), client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  native.overrides.set('core.validate', payload => ({
    valid: !payload.renderOnly, level: payload.renderOnly ? 'rendered' : 'full', profileOverrideSupported: true,
    config: stringify(previewOverlay(parse(String(payload.config)), payload.customOverride as string | undefined)),
  }));
  native.overrides.set('core.start', payload => {
    const data = previewOverlay(parse(String(payload.config)), payload.customOverride as string | undefined);
    const current = native.getCore();
    const groups = (data['proxy-groups'] as {name: string; proxies: string[]}[]).map(group => ({
      name: group.name, type: 'Selector', now: group.proxies[0], all: group.proxies, source: 'subscription' as const,
    }));
    native.setCore({...current, state: 'running', revision: String(payload.revision), generation: current.generation + 1, groups,
      nodes: (data.proxies as {name: string; type: string}[]).map(node => ({name: node.name, type: node.type}))});
    return native.getCore();
  });
  try {
    await client.initialize();
    await client.command('addProfile', {name: '宿主订阅', content: CONFIG});
    await client.command('addProfile', {name: '入口订阅', content: CONFIG.replace('example.com', 'entry.example')});
    await client.command('addProfile', {name: '出口订阅', content: CONFIG.replace('example.com', 'exit.example')});
    const [host, entry, exit] = client.getState().profiles;
    const cross: ProxyChain = {
      id: 'cross', name: '跨订阅', firstHop: 'test-node', firstHopProfileId: entry.id,
      exit: 'test-node', exitProfileId: exit.id, enabled: true,
    };
    const manual: ProxyChain = {
      id: 'manual', name: '手动 HTTP', firstHop: 'test-node', firstHopProfileId: entry.id, exit: '', enabled: true,
      customExit: {type: 'http', server: 'manual.example', port: 8080, username: 'fixture', password: 'fixture'},
    };
    assert.deepEqual((await client.readProxyChains!(host.id)).profiles.map(profile => [profile.id, profile.nodes]),
      [[host.id, ['test-node']], [entry.id, ['test-node']], [exit.id, ['test-node']]]);
    await client.saveProxyChains!(host.id, [cross, manual]);
    assert.deepEqual(client.getState().profilePreview?.nodes.map(node => node.name), ['test-node', cross.name, manual.name]);
    await client.command('selectProxy', {group: 'Proxy', node: cross.name});
    assert.equal(client.getState().profilePreview?.groups.find(group => group.name === 'Proxy')?.now, cross.name);
    assert.deepEqual((await client.readRoutingRules!(host.id)).rules, []);

    await client.command('start');
    const patch = parse(String(native.calls.filter(call => call.method === 'core.start').at(-1)?.payload.customOverride));
    const node = patch.proxies.find((item: {name: string}) => item.name === cross.name);
    assert.equal(node.server, 'exit.example');
    assert.equal(patch.proxies.find((item: {name: string}) => item.name === node['dialer-proxy']).server, 'entry.example');
    const custom = patch.proxies.find((item: {name: string}) => item.name === manual.name);
    assert.equal(custom.type, 'http');
    assert.equal(custom.server, 'manual.example');
    assert.equal(patch.rules, undefined);
    assert.equal(client.getState().core.groups.find(group => group.name === 'Proxy')?.now, cross.name);
    assert.deepEqual(client.getState().core.nodes.map(item => item.name), ['test-node', cross.name, manual.name]);

    const firstRevision = client.getState().core.revision;
    const sourcePatch = "proxies: [{name: test-node, type: ss, server: updated-entry.example, port: 443, cipher: aes-128-gcm, password: test}]";
    await client.command('saveProfileConfig', {id: entry.id, kind: 'override', content: sourcePatch});
    await client.command('setMode', {mode: 'rule'}); // 经过同一队列，等待跨订阅刷新提交。
    const refresh = native.calls.filter(call => call.method === 'core.start').at(-1)!.payload;
    assert.equal(refresh.profileId, host.id);
    assert.equal(refresh.refreshRevision, firstRevision);
    assert.notEqual(client.getState().core.revision, firstRevision);
    assert.match(String(refresh.customOverride), /updated-entry\.example/);
    assert.equal(client.getState().core.groups.find(group => group.name === 'Proxy')?.now, cross.name);
    assert.ok(!native.calls.some(call => call.method === 'core.stop'));

    await client.command('stop');
    await client.command('removeProfile', {id: exit.id});
    assert.deepEqual(client.getState().profilePreview?.nodes.map(item => item.name), ['test-node', manual.name]);
    const remaining = await client.readProxyChains!(host.id);
    assert.ok(remaining.unavailable?.[cross.id]);
    assert.equal(remaining.chains.length, 2);
    assert.deepEqual(client.getState().alerts ?? [], []);
  } finally {client.dispose();}
});

test('系统隧道先受理后失败时分流保留草稿原版本并允许再保存', async () => {
  const native = nativeMock(), client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  native.overrides.set('core.validate', () => ({valid: true, profileOverrideSupported: true}));
  try {
    await client.initialize();
    await client.command('addProfile', {content: CONFIG});
    await client.command('start');
    const original = client.getState().profiles[0];
    const rule: RoutingRule = {id: 'tunnel', type: 'DOMAIN', value: 'tunnel.example', target: 'DIRECT', enabled: true};
    native.overrides.set('core.start', () => {
      const starting: CoreSnapshot = {...native.getCore(), state: 'starting', revision: undefined};
      native.setCore(starting);
      let snapshots = 0;
      native.overrides.set('core.snapshot', () => ++snapshots === 1 ? starting :
        {...starting, state: 'error', lastError: '系统隧道启动失败'});
      return starting;
    });
    await assert.rejects(client.saveRoutingRules!(original.id, [rule], true), /系统隧道启动失败/);
    assert.equal(client.getState().profiles[0].revision, original.revision);
    assert.deepEqual((native.stored() as {pendingCandidates: object}).pendingCandidates, {});
    native.overrides.delete('core.snapshot');
    native.overrides.delete('core.start');
    native.setCore({...native.getCore(), state: 'stopped'});
    await client.saveRoutingRules!(original.id, [rule]);
    assert.deepEqual((await client.readRoutingRules!(original.id)).rules, [rule]);
    assert.equal(native.getCore().state, 'stopped');
  } finally {client.dispose();}
});

test('无订阅首次启动为空状态；主题持久化不调用核心变更', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize();
  assert.equal(client.getState().profiles.length, 0);
  assert.equal(client.getState().core.nodes.length, 0);
  await client.command('setTheme', {theme: 'dark'});
  assert.equal(client.getState().theme, 'dark');
  assert.deepEqual(native.calls.filter(item => item.method.startsWith('core.')).map(item => item.method), ['core.snapshot']);
  const restored = createClient(native.transport, {pollIntervalMs: 0});
  await restored.initialize();
  assert.equal(restored.getState().theme, 'dark');
});

test('订阅 HTTP 失败保留旧配置、版本和已建立服务', async () => {
  let failed = false;
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, fetch: async () => failed ? error(503) : new Response(CONFIG)});
  await client.initialize();
  await client.command('addProfile', {url: 'https://subscription.example/config'});
  const old = client.getState().profiles[0];
  await client.command('start');
  failed = true;
  await client.command('refreshProfile', {id: old.id});
  assert.equal(client.getState().profiles[0].config, old.config);
  assert.equal(client.getState().profiles[0].revision, old.revision);
  assert.equal(client.getState().core.state, 'running');
  assert.equal(client.getState().error, '更新订阅失败\n服务器返回 HTTP 503');
  assert.equal(client.getState().alerts?.at(-1)?.message, client.getState().error);
  assert.equal(native.calls.filter(item => item.method === 'core.start').length, 1);
  assert.equal(native.calls.filter(item => item.method === 'core.stop').length, 0);
});

test('单独更新订阅只请求指定来源并标记该来源，其他订阅仍能独立更新', async () => {
  const native = nativeMock();
  const first = 'https://first.example/sub', second = 'https://second.example/sub';
  const pending = new Map<string, (response: Response) => void>();
  let holdRequests = false;
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async input => holdRequests
    ? new Promise(resolve => {pending.set(String(input), resolve);}) : new Response(CONFIG)});
  try {
    await client.initialize();
    await client.command('addProfile', {url: first, name: '第一条'});
    await client.command('addProfile', {url: second, name: '第二条'});
    const [a, b] = client.getState().profiles;
    holdRequests = true;
    const firstRefresh = client.command('refreshProfile', {id: a.id});
    await eventually(() => pending.has(first));
    assert.deepEqual([...pending.keys()], [first]);
    assert.equal(client.getState().busy[`refreshProfile:${a.id}`], true);
    assert.equal(Boolean(client.getState().busy[`refreshProfile:${b.id}`]), false);
    assert.equal(Boolean(client.getState().busy.refreshProfile), false);
    assert.equal(client.getState().profiles[1], b);

    const secondRefresh = client.command('refreshProfile', {id: b.id});
    await eventually(() => pending.has(second));
    assert.equal(client.getState().busy[`refreshProfile:${b.id}`], true);
    pending.get(second)!(new Response(CONFIG.replace('example.com', 'second-updated.example')));
    await secondRefresh;
    assert.equal(client.getState().busy[`refreshProfile:${a.id}`], true);
    assert.equal(client.getState().busy[`refreshProfile:${b.id}`], false);
    pending.get(first)!(new Response(CONFIG.replace('example.com', 'first-updated.example')));
    await firstRefresh;
    assert.match(client.getState().profiles[0].config, /first-updated\.example/);
    assert.match(client.getState().profiles[1].config, /second-updated\.example/);
  } finally {client.dispose();}
});

test('全部更新包括关闭自动更新的远程订阅，跳过本地配置，有部分失败也继续更新', async () => {
  const native = nativeMock();
  const first = 'https://unavailable.example/sub', second = 'https://available.example/sub';
  let updating = false;
  native.overrides.set('core.subscriptionDownload', ({url, route}) => updating && url === first
    ? {status: route === 'direct' ? 503 : 502}
    : {status: 200, text: updating ? CONFIG.replace('example.com', 'available.example') : CONFIG, headers: {}});
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('addProfile', {url: first, name: '服务一'});
    await client.command('addProfile', {url: second, name: '服务二', autoUpdateEnabled: false});
    await client.command('addProfile', {content: CONFIG, name: '本地配置'});
    const [failed, available, local] = client.getState().profiles;
    const start = native.calls.length;
    updating = true;
    const batch = client.command('refreshAllProfiles');
    assert.equal(client.getState().busy.refreshAllProfiles, true);
    await batch;
    assert.equal(client.getState().busy.refreshAllProfiles, false);
    const downloads = native.calls.slice(start).filter(item => item.method === 'core.subscriptionDownload');
    // 不同来源允许并行，同一来源必须保持直连失败后才尝试系统代理。
    assert.equal(downloads.length, 3);
    const routes = (url: string) => downloads.filter(item => item.payload.url === url).map(item => item.payload.route);
    assert.deepEqual(routes(first), ['direct', 'system-proxy']);
    assert.deepEqual(routes(second), ['direct']);
    assert.equal(client.getState().profiles[0].config, failed.config);
    assert.match(client.getState().profiles[1].config, /available\.example/);
    assert.equal(client.getState().profiles[1].id, available.id);
    assert.equal(client.getState().profiles[1].autoUpdateEnabled, false);
    assert.equal(client.getState().profiles[2], local);
    const alerts = client.getState().alerts ?? [];
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].message, /服务一[\s\S]*直连：服务器返回 HTTP 503[\s\S]*系统代理：服务器返回 HTTP 502/);
  } finally {client.dispose();}
});

test('活动订阅相同内容只更新元数据；新配置自动应用且绑定当前运行版本', async () => {
  let content = CONFIG;
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, fetch: async () => new Response(content)});
  await client.initialize();
  await client.command('addProfile', {url: 'https://subscription.example/config'});
  await client.command('start');
  const old = client.getState().profiles[0];
  await client.command('refreshProfile', {id: old.id});
  assert.equal(client.getState().profiles[0].revision, old.revision);
  assert.equal(native.calls.filter(item => item.method === 'core.start').length, 1);
  content = CONFIG.replace('example.com', 'new.example.com');
  await client.command('refreshProfile', {id: old.id});
  assert.notEqual(client.getState().profiles[0].revision, old.revision);
  assert.equal(native.calls.filter(item => item.method === 'core.start').at(-1)?.payload.refreshRevision, old.revision);
  assert.equal(client.getState().pendingActivation, undefined);
  assert.match(client.getState().profiles[0].config, /new.example.com/);
  assert.equal(native.calls.filter(item => item.method === 'core.start').length, 2);
  assert.equal(native.calls.filter(item => item.method === 'core.stop').length, 0);
});

test('无效 YAML 候选不会覆盖成功配置或停止核心', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize();
  await client.command('addProfile', {content: CONFIG});
  const old = client.getState().profiles[0];
  await client.command('start');
  await client.command('refreshProfile', {id: old.id, content: 'proxies: [broken'});
  assert.equal(client.getState().profiles[0].config, old.config);
  assert.equal(client.getState().core.state, 'running');
  assert.match(client.getState().error!, /YAML/);
});

test('升级后处理旧版待应用的订阅刷新；停用状态只保存，运行状态以原版本提交', async () => {
  for (const running of [true, false]) {
    const old = {id: 'source', revision: 'old', name: 'Panel', kind: 'subscription', url: 'https://panel.invalid/sub',
      config: parseSubscription(CONFIG).config, rawContent: CONFIG, createdAt: '2026-11-01T00:00:00Z'};
    const updated = {...old, revision: 'new', config: parseSubscription(CONFIG.replace('example.com', 'next.invalid')).config};
    const native = nativeMock({version: 1, profiles: [old], activeProfileId: old.id, pendingCandidates: {source: updated},
      pendingActivation: {profileId: old.id, reason: '新配置已校验，应用需要确认重连；当前连接继续使用旧配置', automatic: false}});
    if (running) native.setCore({...native.getCore(), state: 'running', revision: old.revision, generation: 1});
    const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
    await client.initialize();
    assert.equal(client.getState().profiles[0].revision, 'new');
    assert.equal(client.getState().pendingActivation, undefined);
    const starts = native.calls.filter(item => item.method === 'core.start');
    assert.equal(starts.length, running ? 1 : 0);
    if (running) assert.equal(starts[0].payload.refreshRevision, 'old');
    client.dispose();
  }
});

test('旧 FBoard 自动格式返回通用分享链接时请求原生 YAML；明确格式和通用订阅只请求一次', async () => {
  // 首尾节点包含分享链接无法完整表达的参数，需用 Mihomo YAML 验证分组和参数。
  const input = 'hysteria2://test@one.invalid:443?allowInsecure=1#HY\nanytls://test@two.invalid:443#AnyTLS\nvless://id@three.invalid:443?type=xhttp#VLESS';
  const yaml = 'proxies:\n  - {name: HY, type: hysteria2, server: one.invalid, port: 443, password: test, skip-cert-verify: true}\n  - {name: AnyTLS, type: anytls, server: two.invalid, port: 443, password: test}\n  - {name: VLESS, type: vless, server: three.invalid, port: 443, uuid: 166843d2-807f-4a68-9b4e-d1d99e83d0d6}\nproxy-groups:\n  - {name: RealGroup, type: select, proxies: [HY, AnyTLS, VLESS]}\nrules: ["MATCH,RealGroup"]\n';
  for (const base64 of [true, false]) {
    const called: string[] = [];
    const native = nativeMock();
    const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async (url, init) => {
      called.push(String(url));
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('user-agent'), `mihomo.nodex/${NODEX_VERSION} (clash.meta)`);
      assert.equal(headers.get('sec-app-name'), 'nodex');
      return new Response(new URL(String(url)).searchParams.get('format') === 'clash_meta' ? yaml : base64 ? Buffer.from(input).toString('base64') : input,
        {headers: {'api-type': 'fboard', 'profile-title': 'Local panel'}});
    }});
    await client.initialize();
    const original = 'https://panel.example/sub?token=fixture&format=auto';
    await client.command('addProfile', {url: original});
    assert.deepEqual(called, [original, 'https://panel.example/sub?token=fixture&format=clash_meta']);
    assert.equal(client.getState().profiles[0].url, original);
    assert.equal(client.getState().profiles[0].rawContent, input);
    assert.match(client.getState().profiles[0].config, /RealGroup/);
    assert.equal(client.getState().noticeLevel, undefined);
    await client.command('addProfile', {url: 'https://panel.example/sub?format=general'});
    assert.equal(called.length, 3);
    client.dispose();
  }
  const external = nativeMock(); let requests = 0;
  const client = createClient(external.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async () => {requests++; return new Response('anytls://test@two.invalid:443#AnyTLS');}});
  await client.initialize(); await client.command('addProfile', {url: 'https://other.example/sub'});
  assert.equal(requests, 1); assert.equal(client.getState().profiles.length, 1);
  client.dispose();
});

test('安全覆盖控制面与 provider 路径，拒绝脚本和外部文件 provider', () => {
  const parsed = parseSubscription(CONFIG + '\nexternal-controller: 0.0.0.0:9090\nsecret: leaked\nallow-lan: true\ntun: {enable: true}\n');
  assert.doesNotMatch(parsed.config, /leaked|0\.0\.0\.0:9090/);
  assert.match(parsed.config, /allow-lan: false/);
  assert.throws(() => parseSubscription(CONFIG + '\nscript: {code: bad}\n'), /脚本/);
  assert.throws(() => parseSubscription(CONFIG + '\nproxy-providers: {bad: {type: file, path: ../../secret}}\n'), /外部文件/);
});

test('URI/Base64 导入真实节点，不支持全部节点时明确失败', () => {
  const uri = 'vless://00000000-0000-0000-0000-000000000001@example.com:443?security=tls&sni=example.com#Node';
  assert.match(parseSubscription(Buffer.from(uri).toString('base64')).config, /type: vless/);
  assert.throws(() => parseSubscription('unsupported://secret@example.com:443'), /没有可导入/);
});

test('并发 401 合并为一次续签，之后请求使用轮换后的凭据', async () => {
  let session: AccountSession | undefined = {...SESSION};
  let refreshCount = 0;
  const api = new FBoardApi({getSession: () => session, setSession: async next => {session = next;}}, {fetch: async (url, init) => {
    if (String(url).endsWith('/refresh')) {
      refreshCount++;
      await new Promise(resolve => setTimeout(resolve, 15));
      return ok({access_token: 'new-access', refresh_token: 'new-refresh', expires_at: SESSION.expiresAt, user: {id: 1}});
    }
    return new Headers(init?.headers).get('Authorization') === 'Bearer old-access' ? error(401) : ok({id: 1});
  }});
  await Promise.all([api.request('/api/user/account'), api.request('/api/user/plans')]);
  assert.equal(refreshCount, 1);
  assert.equal(session?.refreshToken, 'new-refresh');
});

test('续签超时不登出、不无限重放可能已消费的旧刷新凭据', async () => {
  let session: AccountSession | undefined = {...SESSION, expiresAt: '2000-01-01T00:00:00Z'};
  let requests = 0;
  const api = new FBoardApi({getSession: () => session, setSession: async next => {session = next;}}, {timeoutMs: 15, fetch: async () => {requests++; return new Promise<Response>(() => {});}});
  await assert.rejects(api.request('/api/user/account'), /超时/);
  assert.equal(session?.refreshToken, SESSION.refreshToken);
  await assert.rejects(api.request('/api/user/account'), /上次刷新响应未确认/);
  assert.equal(requests, 1);
});

test('旧账户迟到响应不能写入新的账户会话', async () => {
  let session: AccountSession | undefined = {...SESSION};
  let resolveResponse!: (value: Response) => void;
  const api = new FBoardApi({getSession: () => session, setSession: async next => {session = next;}}, {fetch: async () => new Promise<Response>(resolve => {resolveResponse = resolve;})});
  const pending = api.request('/api/user/account');
  session = {...SESSION, user: {id: 2}, accessToken: 'other'};
  resolveResponse(ok({id: 1}));
  await assert.rejects(pending, /旧账户响应/);
});

test('下单失败后重试与重启恢复复用同一请求 ID', async () => {
  const ids: string[] = [];
  const native = nativeMock({version: 1, theme: 'system', profiles: [], session: SESSION});
  const fetcher: typeof fetch = async (_url, init) => {
    const input = JSON.parse(String(init?.body)); ids.push(input.request_id);
    return ids.length === 1 ? error(503) : ok({id: 10, status: 0});
  };
  const client = createClient(native.transport, {pollIntervalMs: 0, fetch: fetcher});
  await client.initialize();
  await client.command('createOrder', {plan_id: 1, period: 'monthly'});
  assert.match(client.getState().error!, /失败/);
  const restored = createClient(native.transport, {pollIntervalMs: 0, fetch: fetcher});
  await restored.initialize();
  await restored.command('createOrder', {plan_id: 1, period: 'monthly'});
  assert.equal(ids[0], ids[1]);
  assert.equal(restored.getState().orders[0].id, 10);
});

test('手动更新一次点击完成下载、验证和安装，重复点击不并发启动安装器', async () => {
  const native = nativeMock();
  native.overrides.set('updates.check', () => ({available: true, verified: true}));
  native.overrides.set('updates.download', () => ({verified: true}));
  native.overrides.set('updates.install', () => ({started: true}));
  const client = createClient(native.transport, {pollIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('checkUpdate');
    await Promise.all([client.command('installUpdate'), client.command('installUpdate')]);
    assert.equal(client.getState().update?.status, 'installing');
    assert.deepEqual(native.calls.filter(call => ['updates.download', 'updates.install'].includes(call.method))
      .map(call => call.method), ['updates.download', 'updates.install']);
  } finally {client.dispose();}
});

test('一键更新下载未通过验证时不调用安装器', async () => {
  const native = nativeMock();
  native.overrides.set('updates.check', () => ({available: true, verified: true}));
  native.overrides.set('updates.download', () => ({verified: false}));
  const client = createClient(native.transport, {pollIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('checkUpdate');
    await client.command('installUpdate');
    assert.equal(client.getState().update?.status, 'error');
    assert.equal(native.calls.some(call => call.method === 'updates.install'), false);
  } finally {client.dispose();}
});

test('离开日志页释放展示副本，迟到的分页结果不重新占用内存，内核历史保留', async () => {
  const native = nativeMock();
  const rows = [{time: '2026-01-01T00:00:00Z', level: 'info', message: 'first'}];
  native.overrides.set('logs.get', () => rows);
  const client = createClient(native.transport, {pollIntervalMs: 0});
  try {
    await client.initialize();
    const show = (page: string) => client.command('setViewActivity', {page});
    await show('logs');
    await client.command('loadLogs');
    assert.deepEqual(client.getState().logs, rows);
    await show('home');
    assert.equal(client.getState().logs.length, 0);
    await show('logs');
    const load = client.command('loadLogs');
    await show('home');
    await load;
    assert.equal(client.getState().logs.length, 0);
    await show('logs');
    await client.command('loadLogs');
    assert.deepEqual(client.getState().logs, rows);
    assert.equal(native.calls.some(call => call.method === 'logs.clear'), false);
  } finally {client.dispose();}
});

test('手动分流的有效规则排在订阅直连之前，原文规则不纳入本地保护', async () => {
  const config = CONFIG.replace(/rules:.*/, 'rules: ["DOMAIN-SUFFIX,speedtest.net,DIRECT", "MATCH,DIRECT"]');
  const profile = {id: 'local', name: 'test', kind: 'file', revision: 'initial', config};
  const native = nativeMock({version: 1, activeProfileId: profile.id, profiles: [profile]});
  native.overrides.set('core.validate', () => ({valid: true, profileOverrideSupported: true}));
  const client = createClient(native.transport, {pollIntervalMs: 0});
  try {
    await client.initialize();
    await client.saveRoutingRules!(profile.id, [
      {id: 'disabled', type: 'DOMAIN', value: 'a.invalid', enabled: false, target: 'DIRECT'},
      {id: 'keyword', type: 'DOMAIN-KEYWORD', value: 'speedtest', enabled: true, target: 'Proxy'},
    ]);
    await client.command('start');
    const started = native.calls.filter(item => item.method === 'core.start').at(-1)!;
    assert.equal(started.payload.localRuleCount, 1);
    assert.deepEqual(parse(String(started.payload.customOverride)).rules, [
      'DOMAIN-KEYWORD,speedtest,Proxy', 'DOMAIN-SUFFIX,speedtest.net,DIRECT', 'MATCH,DIRECT',
    ]);
  } finally {client.dispose();}
});

test('未签名更新清单与安装包不能产生假成功或调用安装器', async () => {
  const native = nativeMock();
  native.overrides.set('updates.check', () => ({available: true, version: '2.0'}));
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize(); await client.command('checkUpdate'); await client.command('downloadUpdate'); await client.command('installUpdate');
  assert.equal(client.getState().update?.status, 'error');
  assert.equal(native.calls.some(item => item.method === 'updates.download' || item.method === 'updates.install'), false);
  native.overrides.set('updates.check', () => ({available: true, verified: true, version: '2.0'}));
  native.overrides.set('updates.download', () => ({verified: false}));
  await client.command('checkUpdate'); await client.command('downloadUpdate');
  assert.notEqual(client.getState().update?.status, 'ready');
});

test('系统安装器未确认启动时不能宣称正在安装', async () => {
  const native = nativeMock();
  native.overrides.set('updates.check', () => ({available: true, verified: true}));
  native.overrides.set('updates.download', () => ({verified: true}));
  native.overrides.set('updates.install', () => ({started: false}));
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize(); await client.command('checkUpdate'); await client.command('downloadUpdate'); await client.command('installUpdate');
  assert.equal(client.getState().update?.status, 'error');
  assert.match(client.getState().error!, /安装器/);
});

test('Android 补充安装来源权限或取消系统安装后，可直接重试已验证的更新包', async () => {
  const native = nativeMock();
  native.overrides.set('updates.check', () => ({available: true, verified: true}));
  native.overrides.set('updates.download', () => ({verified: true}));
  const baseInvoke = native.transport.invoke.bind(native.transport);
  const attempts = [
    {ok: false, error: {code: 'INSTALL_PERMISSION_REQUIRED', message: '请允许安装来源'}},
    {ok: false, error: {code: 'UPDATE_INSTALL_CANCELLED', message: '已取消安装'}},
    {ok: true, data: {started: true}},
  ];
  native.transport.invoke = async (method, payload) => method === 'updates.install'
    ? JSON.stringify(attempts.shift()) : baseInvoke(method, payload);
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize(); await client.command('checkUpdate'); await client.command('downloadUpdate'); await client.command('installUpdate');
  assert.equal(client.getState().update?.status, 'ready');
  assert.match(client.getState().error!, /安装来源/);
  await client.command('installUpdate');
  assert.equal(client.getState().update?.status, 'ready');
  assert.match(client.getState().error!, /取消安装/);
  await client.command('installUpdate');
  assert.equal(client.getState().update?.status, 'installing');
  assert.equal(native.calls.filter(call => call.method === 'updates.download').length, 1);
  client.dispose();
});

const desktopUpdatePlatforms = ['windows', 'macos', 'linux'] as const;
const updateDayMs = 24 * 60 * 60 * 1000;

for (const platform of desktopUpdatePlatforms) test(`${platform} 恢复时发现新版自动下载安装，合并重叠的恢复、定时和手动请求`, async context => {
  context.mock.timers.enable({apis: ['setInterval']});
  const native = nativeMock();
  const client = createClient(native.transport, {platform, pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  const calls = () => native.calls.filter(({method}) => method.startsWith('updates.'));
  const release = {verified: true, available: true, build: 20, sha256: 'a'.repeat(64)};
  native.overrides.set('updates.check', () => ({verified: true, available: false}));
  try {
    await client.initialize();
    await new Promise(setImmediate);
    assert.deepEqual(calls().map(({method}) => method), ['updates.check']);
    assert.equal(client.getState().update?.status, 'upToDate');

    let finishCheck!: (value: typeof release) => void;
    native.overrides.set('updates.check', () => new Promise(resolve => {finishCheck = resolve;}));
    native.overrides.set('updates.download', () => release);
    native.overrides.set('updates.install', () => ({started: true}));
    const first = client.command('checkAppUpdateOnResume');
    const overlapping = client.command('checkAppUpdateOnResume');
    context.mock.timers.tick(updateDayMs);
    await Promise.all([client.command('checkUpdate'), client.command('installUpdate')]);
    finishCheck(release);
    await Promise.all([first, overlapping]);
    assert.deepEqual(calls().map(({method}) => method), ['updates.check', 'updates.check', 'updates.download', 'updates.progress', 'updates.install']);
    assert.deepEqual(calls().at(-1)?.payload, {automatic: true});
    assert.equal(client.getState().update?.status, 'installing');
    assert.equal(client.getState().error, undefined);
    assert.equal(client.getState().alerts?.length ?? 0, 0);
    await client.command('checkAppUpdateOnResume');
    assert.equal(calls().length, 5);
  } finally {
    client.dispose();
    context.mock.timers.reset();
  }
});

for (const platform of desktopUpdatePlatforms) test(`${platform} 首次启动只检查一次，隐藏期间每满 24 小时检查并安装新版`, async context => {
  context.mock.timers.enable({apis: ['setInterval']});
  const native = nativeMock();
  const client = createClient(native.transport, {platform, pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  const checks = () => native.calls.filter(({method}) => method === 'updates.check').length;
  native.overrides.set('updates.check', () => ({verified: true, available: checks() === 3}));
  native.overrides.set('updates.download', () => ({verified: true}));
  native.overrides.set('updates.install', () => ({started: true}));
  try {
    await Promise.all([client.initialize(), client.initialize()]);
    await new Promise(setImmediate);
    assert.equal(client.getState().settings?.autoUpdateApp, true);
    assert.equal(checks(), 1);
    await client.command('setViewActivity', {visible: false});
    context.mock.timers.tick(updateDayMs - 1);
    assert.equal(checks(), 1);
    context.mock.timers.tick(1);
    await new Promise(setImmediate);
    assert.equal(checks(), 2);
    assert.equal(client.getState().update?.status, 'upToDate');
    context.mock.timers.tick(updateDayMs);
    await new Promise(setImmediate);
    assert.equal(checks(), 3);
    assert.equal(client.getState().update?.status, 'installing');
    assert.deepEqual(native.calls.filter(({method}) => method === 'updates.install').map(call => call.payload), [{automatic: true}]);
  } finally {
    client.dispose();
    context.mock.timers.reset();
  }
});

test('手动和自动更新均显示实时字节，切换直连后重新计数，下载结束后清除', {timeout: 5000}, async () => {
  for (const automatic of [false, true]) {
    const native = nativeMock();
    native.setStored(PREFERENCES_KEY, {version: 1, preferences: {...initialPreferences(), autoUpdateApp: automatic}});
    const release = {verified: true, available: true, build: 20, sha256: 'a'.repeat(64)};
    native.overrides.set('updates.check', () => release);
    native.overrides.set('updates.install', () => ({started: true}));
    let finishDownload!: (value: typeof release) => void;
    const downloaded = new Promise<typeof release>(resolve => {finishDownload = resolve;});
    native.overrides.set('updates.download', () => downloaded);
    const samples = [
      {receivedBytes: 400, totalBytes: 1000, route: 'proxy'},
      {receivedBytes: 32, totalBytes: 1000, route: 'direct'},
    ];
    let polls = 0;
    native.overrides.set('updates.progress', () => ({active: true, ...samples[Math.min(polls++, 1)]}));
    const client = createClient(native.transport, {platform: 'windows', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
    const observed: unknown[] = [];
    let reachedFallback!: () => void;
    let reachedCompletion!: () => void;
    const sawFallback = new Promise<void>(resolve => {reachedFallback = resolve;});
    const completed = new Promise<void>(resolve => {reachedCompletion = resolve;});
    const finishedStatus = automatic ? 'installing' : 'ready';
    const unsubscribe = client.subscribe(() => {
      const update = client.getState().update;
      if (update?.status === finishedStatus) reachedCompletion();
      const progress = update?.downloadProgress;
      if (!progress || observed.at(-1) === progress) return;
      observed.push(progress);
      if (progress.route === 'direct') reachedFallback();
    });
    try {
      await client.initialize();
      if (!automatic) {
        await client.command('checkUpdate');
        void client.command('downloadUpdate');
      }
      await sawFallback;
      assert.deepEqual(observed, samples);
      const transfers = native.calls.filter(call => ['updates.download', 'updates.progress'].includes(call.method));
      assert.ok(transfers.length >= 3);
      assert.equal(transfers[0].method, 'updates.download');
      assert.equal(typeof transfers[0].payload.id, 'string');
      assert.ok(transfers.every(call => call.payload.id === transfers[0].payload.id));
      finishDownload(release);
      await completed;
      assert.equal(client.getState().update?.downloadProgress, undefined);
    } finally {
      finishDownload(release);
      unsubscribe();
      client.dispose();
    }
  }
});

test('关闭自动更新后启动、恢复和定时均不请求清单，仍可手动检查', async context => {
  context.mock.timers.enable({apis: ['setInterval']});
  for (const platform of [...desktopUpdatePlatforms, 'android', 'ios']) {
    const native = nativeMock();
    native.setStored(PREFERENCES_KEY, {version: 1, preferences: {...initialPreferences(), autoUpdateApp: false}});
    native.overrides.set('updates.check', () => ({verified: true, available: true, build: 20}));
    const client = createClient(native.transport, {platform, pollIntervalMs: 0, autoUpdateIntervalMs: 0});
    const updateCalls = () => native.calls.filter(({method}) => method.startsWith('updates.')).map(({method}) => method);
    try {
      await client.initialize();
      await client.command('checkAppUpdateOnResume');
      context.mock.timers.tick(updateDayMs);
      await new Promise(setImmediate);
      assert.deepEqual(updateCalls(), []);
      assert.equal(client.getState().update, undefined);

      await client.command('checkUpdate');
      assert.deepEqual(updateCalls(), ['updates.check']);
      assert.equal(client.getState().update?.status, 'available', platform);
    } finally {
      client.dispose();
    }
  }
});

test('iOS 启动和恢复只检查 App Store，不定时检查、不自动下载或安装', async context => {
  context.mock.timers.enable({apis: ['setInterval']});
  const native = nativeMock();
  const storeUrl = 'https://apps.apple.com/app/id6846163339';
  native.overrides.set('updates.check', () => ({verified: true, available: true, storeUrl}));
  const client = createClient(native.transport, {platform: 'ios', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await new Promise(setImmediate);
    context.mock.timers.tick(2 * updateDayMs);
    await new Promise(setImmediate);
    await client.command('checkAppUpdateOnResume');
    assert.deepEqual(native.calls.filter(({method}) => method.startsWith('updates.')).map(({method}) => method),
      ['updates.check', 'updates.check']);
    assert.equal(client.getState().update?.status, 'available');
    assert.equal(client.getState().update?.storeUrl, storeUrl);
  } finally {
    client.dispose();
    context.mock.timers.reset();
  }
});

for (const platform of desktopUpdatePlatforms) test(`${platform} 关闭自动更新仍可一键下载安装，包验证失败时不启动安装器`, async () => {
  const native = nativeMock();
  native.setStored(PREFERENCES_KEY, {version: 1, preferences: {...initialPreferences(platform), autoUpdateApp: false}});
  const release = {available: true, verified: true, build: 20, sha256: 'a'.repeat(64)};
  native.overrides.set('updates.check', () => release);
  native.overrides.set('updates.download', () => release);
  native.overrides.set('updates.install', () => ({started: true}));
  const client = createClient(native.transport, {platform, pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('checkUpdate');
    assert.equal(client.getState().update?.status, 'available');
    await client.command('installUpdate');
    assert.equal(client.getState().update?.status, 'installing');
    const calls = native.calls.map(({method}) => method).filter(name => /^updates\.(check|download|install)$/.test(name));
    assert.deepEqual(calls, ['updates.check', 'updates.download', 'updates.install']);
    assert.deepEqual(native.calls.find(({method}) => method === 'updates.install')?.payload, {});
    native.overrides.set('updates.download', () => ({verified: false}));
    await client.command('checkUpdate');
    await client.command('installUpdate');
    assert.equal(client.getState().update?.status, 'error');
    assert.equal(native.calls.filter(({method}) => method === 'updates.install').length, 1);
  } finally {
    client.dispose();
  }
});

for (const platform of ['macos', 'linux']) test(`${platform} 自动安装失败后保留已验证的包，恢复时复核清单再重试`, async () => {
  const native = nativeMock();
  const release = {available: true, verified: true, build: 20, sha256: 'a'.repeat(64)};
  native.overrides.set('updates.check', () => release);
  native.overrides.set('updates.download', () => release);
  const invoke = native.transport.invoke.bind(native.transport);
  const installs: unknown[] = [];
  native.transport.invoke = async (method, raw) => {
    if (method !== 'updates.install') return invoke(method, raw);
    installs.push(JSON.parse(raw));
    return JSON.stringify(installs.length === 1
      ? {ok: false, error: {code: 'UPDATE_INSTALL_FAILED', message: '目录不可写'}}
      : {ok: true, data: {started: true}});
  };
  const client = createClient(native.transport, {platform, pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await new Promise(setImmediate);
    assert.equal(client.getState().update?.status, 'ready');
    assert.equal(client.getState().update?.errorCode, 'UPDATE_INSTALL_FAILED');
    assert.equal(client.getState().alerts?.length ?? 0, 0);
    await client.command('checkAppUpdateOnResume');
    assert.equal(native.calls.filter(call => call.method === 'updates.check').length, 2);
    assert.equal(native.calls.filter(call => call.method === 'updates.download').length, 1);
    assert.deepEqual(installs, [{automatic: true}, {automatic: true}]);
    assert.equal(client.getState().update?.status, 'installing');
    assert.equal(client.getState().update?.error, undefined);
  } finally {client.dispose();}
});

test('Android 恢复后重查清单，复用待授权的 APK，并跳过需要确认的同一安装', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {platform: 'android', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  let release = {verified: true, available: true, build: 20, sha256: 'a'.repeat(64)};
  native.overrides.set('updates.check', () => release);
  native.overrides.set('updates.download', () => release);
  const baseInvoke = native.transport.invoke.bind(native.transport);
  const failures = ['INSTALL_PERMISSION_REQUIRED', 'UPDATE_INSTALL_CONFIRMATION_REQUIRED'];
  const installRequests: unknown[] = [];
  native.transport.invoke = async (method, raw) => {
    if (method !== 'updates.install') return baseInvoke(method, raw);
    installRequests.push(JSON.parse(raw));
    const code = failures.shift();
    return JSON.stringify(code ? {ok: false, error: {code, message: code}} : {ok: true, data: {started: true}});
  };
  const count = (method: string) => native.calls.filter(call => call.method === method).length;
  try {
    await client.initialize();
    await new Promise(setImmediate);
    assert.equal(client.getState().update?.errorCode, 'INSTALL_PERMISSION_REQUIRED');

    await client.command('checkAppUpdateOnResume');
    assert.equal(client.getState().update?.errorCode, 'UPDATE_INSTALL_CONFIRMATION_REQUIRED');
    await client.command('checkAppUpdateOnResume');
    assert.equal(client.getState().update?.status, 'ready');
    assert.equal(count('updates.check'), 3);
    assert.equal(count('updates.download'), 1);
    assert.equal(installRequests.length, 2);
    assert.equal(client.getState().error, undefined);

    release = {...release, build: 21, sha256: 'b'.repeat(64)};
    await client.command('checkAppUpdateOnResume');
    assert.equal(count('updates.download'), 2);
    assert.deepEqual(installRequests, [{automatic: true}, {automatic: true}, {automatic: true}]);
    assert.equal(client.getState().update?.status, 'installing');
  } finally {
    client.dispose();
  }
});

test('网页支付只打开订单路径，不把原生凭据放进浏览器 URL', async () => {
  const native = nativeMock({version: 1, theme: 'system', profiles: [], session: SESSION});
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize(); await client.command('payOrder', {id: 123});
  const open = native.calls.find(item => item.method === 'platform.openUrl');
  assert.equal(open?.payload.url, 'https://panel.example/my-orders/123');
  assert.doesNotMatch(String(open?.payload.url), /access|refresh|token/);
  assert.match(client.getState().notice!, /独立登录/);
});

test('策略组选择和测速使用实际 Go name 字段，不顺带停止核心', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize();
  await client.command('addProfile', {content: CONFIG});
  await client.command('start');
  await client.command('selectProxy', {group: 'Proxy', node: 'Node'});
  await client.command('testDelay', {node: 'Node'});
  assert.equal(native.calls.find(item => item.method === 'core.select')?.payload.name, 'Node');
  assert.equal(native.calls.find(item => item.method === 'core.delay')?.payload.name, 'Node');
  assert.equal(native.calls.some(item => item.method === 'core.stop'), false);
});

test('节点立即回显最近点击，轻量回包作废旧轮询，真实拒绝时回退为最后确认的节点', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('addProfile', {content: CONFIG});
    await client.command('start');
    const initial = {...native.getCore(), instanceId: 'selector-runtime',
      groups: [{name: 'Proxy', type: 'Selector', now: 'A', all: ['A', 'B', 'C']}],
      nodes: [{name: 'A', type: 'ss', selected: true}, {name: 'B', type: 'ss'}, {name: 'C', type: 'ss'}]};
    native.setCore(initial);
    await client.command('refreshSnapshot');
    let returnOldSnapshot!: () => void, finishB!: () => void, selectBEntered!: () => void;
    const oldSnapshot = new Promise<void>(resolve => {returnOldSnapshot = resolve;});
    const selectB = new Promise<void>(resolve => {finishB = resolve;});
    const inSelectB = new Promise<void>(resolve => {selectBEntered = resolve;});
    native.calls.length = 0;
    native.overrides.set('core.snapshot', async () => {await oldSnapshot; return initial;});
    native.overrides.set('core.select', async payload => {
      assert.equal(payload.selectionOnly, true);
      if (payload.name === 'B') {selectBEntered(); await selectB;}
      const now = String(payload.name);
      native.setCore({...initial, groups: [{...initial.groups[0], now}]});
      return {group: payload.group, now, instanceId: initial.instanceId, revision: initial.revision, generation: initial.generation};
    });
    const oldRead = client.command('refreshSnapshot');
    const first = client.command('selectProxy', {group: 'Proxy', node: 'B'});
    assert.equal(client.getState().requestedProxySelections?.[0].member, 'B');
    assert.equal(client.getState().core.groups[0].now, 'A');
    await inSelectB;
    const superseded = client.command('selectProxy', {group: 'Proxy', node: 'A'});
    const latest = client.command('selectProxy', {group: 'Proxy', node: 'C'});
    assert.equal(client.getState().requestedProxySelections?.[0].member, 'C');
    finishB();
    await Promise.all([first, superseded, latest]);
    assert.equal(client.getState().requestedProxySelections, undefined);
    assert.equal(client.getState().core.groups[0].now, 'C');
    assert.equal(client.getState().core.nodes.find(node => node.selected)?.name, 'C');
    returnOldSnapshot();
    await oldRead;
    assert.equal(client.getState().core.groups[0].now, 'C');
    assert.equal(native.calls.filter(call => call.method === 'core.snapshot').length, 1);
    assert.deepEqual(native.calls.filter(call => call.method === 'core.select').map(call => call.payload.name), ['B', 'C']);
    native.overrides.delete('core.snapshot');
    native.overrides.set('core.select', () => {throw new Error('模拟拒绝');});
    const failed = client.command('selectProxy', {group: 'Proxy', node: 'A'});
    assert.equal(client.getState().requestedProxySelections?.[0].member, 'A');
    await failed;
    assert.equal(client.getState().requestedProxySelections, undefined);
    assert.equal(client.getState().core.groups[0].now, 'C');
    assert.equal((native.stored() as {profileSelections: Record<string, Record<string, string>>}).profileSelections[client.getState().activeProfileId!].Proxy, 'C');
    assert.deepEqual(client.getState().alerts?.map(alert => alert.message), ['切换节点失败，已回退']);
    native.setCore({...initial, groups: [{...initial.groups[0], now: 'A'}]});
    await client.command('refreshSnapshot');
    assert.equal(client.getState().requestedProxySelections, undefined);
    assert.equal(client.getState().core.groups[0].now, 'A');
  } finally {client.dispose();}
});

test('节点选择回包丢失后读取到内核已切换，保留新选择并保存', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('addProfile', {content: CONFIG});
    await client.command('start');
    const profileId = client.getState().activeProfileId!;
    const group = {name: 'Proxy', type: 'Selector', now: 'A', all: ['A', 'B']};
    const previous = {...native.getCore(), groups: [group]};
    native.setCore(previous);
    await client.command('refreshSnapshot');
    native.overrides.set('core.select', payload => {
      assert.equal(payload.name, 'B');
      native.setCore({...previous, groups: [{...group, now: 'B'}]});
      throw new Error('模拟回包丢失');
    });

    await client.command('selectProxy', {group: 'Proxy', node: 'B'});
    assert.equal(client.getState().requestedProxySelections, undefined);
    assert.equal(client.getState().core.groups[0].now, 'B');
    assert.equal(client.getState().error, undefined);
    assert.equal(client.getState().alerts?.length ?? 0, 0);
    assert.equal((native.stored() as {profileSelections: Record<string, Record<string, string>>}).profileSelections[profileId].Proxy, 'B');
  } finally {client.dispose();}
});

test('未实现 DNS 历史时不把活动连接冒充为查询记录', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize(); await client.command('loadRecords', {kind: 'dns'});
  assert.deepEqual(client.getState().records, []);
  assert.equal(native.calls.some(item => item.method === 'records.get'), false);
  assert.match(client.getState().notice!, /未采集/);
});

test('下载期间删除来源后，迟到的刷新不能恢复已删除的订阅', async () => {
  const native = nativeMock();
  let release!: (response: Response) => void;
  let defer = false;
  const client = createClient(native.transport, {pollIntervalMs: 0, fetch: async () => defer ? new Promise<Response>(resolve => {release = resolve;}) : new Response(CONFIG)});
  await client.initialize(); await client.command('addProfile', {url: 'https://subscription.example/config'});
  const id = client.getState().profiles[0].id;
  defer = true;
  const refreshing = client.command('refreshProfile', {id});
  await client.command('removeProfile', {id});
  release(new Response(CONFIG)); await refreshing;
  assert.equal(client.getState().profiles.length, 0);
  assert.match(client.getState().error!, /过期结果/);
});

test('网络不可达时仍可明确清除本机登录，不停止通用订阅', async () => {
  const native = nativeMock({version: 1, theme: 'system', profiles: [], session: SESSION});
  const client = createClient(native.transport, {pollIntervalMs: 0, fetch: async () => {throw new Error('offline');}});
  await client.initialize(); await client.command('logout');
  assert.equal(client.getState().session, undefined);
  assert.match(client.getState().notice!, /本机登录已清除/);
  assert.equal(native.calls.some(item => item.method === 'core.stop'), false);
});

test('静态配置预览与离线预选不假装核心运行；持久化后启动真实提交预选', async () => {
  const native = nativeMock();
  const content = CONFIG.replace('proxy-groups:', '  - {name: second-node, type: ss, server: second.example.com, port: 443, cipher: aes-128-gcm, password: secret}\nproxy-groups:').replace('proxies: [test-node]', 'proxies: [test-node, second-node]');
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize(); await client.command('addProfile', {content});
  assert.equal(client.getState().profilePreview?.nodes.length, 2);
  assert.equal(client.getState().core.nodes.length, 0);
  assert.equal(client.getState().core.state, 'stopped');
  assert.doesNotMatch(JSON.stringify(client.getState().profilePreview), /password|secret|second.example.com/);
  await client.command('selectProxy', {group: 'Proxy', node: 'second-node'});
  assert.equal(client.getState().profilePreview?.groups[0].now, 'second-node');
  assert.equal(native.calls.some(item => item.method === 'core.select' || item.method === 'core.start' || item.method === 'core.stop'), false);
  const restored = createClient(native.transport, {pollIntervalMs: 0});
  await restored.initialize();
  assert.equal(restored.getState().profilePreview?.groups[0].now, 'second-node');
  native.overrides.set('core.start', payload => {
    native.setCore({...structuredClone(INITIAL_CORE), state: 'running', generation: 1, revision: String(payload.revision), groups: [{name: 'Proxy', type: 'Selector', now: 'test-node', all: ['test-node', 'second-node']}], nodes: [{name: 'test-node', type: 'Shadowsocks'}, {name: 'second-node', type: 'Shadowsocks'}]});
    return native.getCore();
  });
  await restored.command('start');
  assert.equal(restored.getState().error, undefined);
  assert.equal(restored.getState().core.groups[0].now, 'second-node');
  assert.equal(restored.getState().core.state, 'running');
  const started = native.calls.findIndex(item => item.method === 'core.start');
  const selected = native.calls.findIndex(item => item.method === 'core.select');
  assert.ok(selected > started, '预选必须在实际启动确认后提交到内核');
  assert.equal(native.calls.some(item => item.method === 'core.stop'), false);
});

test('停核时切换订阅或节点写盘失败，恢复原订阅及预选，并可再次提交', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    const content = CONFIG.replace('proxies: [test-node]', 'proxies: [test-node, DIRECT]');
    await client.command('addProfile', {name: '旧订阅', content});
    await client.command('addProfile', {name: '新订阅', content: content.replace('example.com', 'next.example.com')});
    const [first, next] = client.getState().profiles;
    const previous = native.stored();
    native.overrides.set('storage.set', () => {throw new Error('模拟落盘失败');});

    const switchProfile = client.command('activateProfile', {id: next.id});
    assert.equal(client.getState().requestedProfileId, next.id);
    await switchProfile;
    assert.equal(client.getState().requestedProfileId, undefined);
    assert.equal(client.getState().activeProfileId, first.id);
    assert.equal(client.getState().profilePreview?.profileId, first.id);
    assert.deepEqual(native.stored(), previous);

    const switchNode = client.command('selectProxy', {group: 'Proxy', node: 'DIRECT'});
    assert.equal(client.getState().requestedProxySelections?.[0].member, 'DIRECT');
    await switchNode;
    assert.equal(client.getState().requestedProxySelections, undefined);
    assert.equal(client.getState().profilePreview?.groups[0].now, 'test-node');
    assert.deepEqual(native.stored(), previous);
    assert.deepEqual(client.getState().alerts?.map(alert => alert.message), ['切换订阅失败，已回退', '切换节点失败，已回退']);
    assert.equal(native.calls.some(item => item.method === 'core.select' || item.method === 'core.start' || item.method === 'core.stop'), false);

    native.overrides.delete('storage.set');
    await client.command('selectProxy', {group: 'Proxy', node: 'DIRECT'});
    await client.command('activateProfile', {id: next.id});
    assert.equal(client.getState().activeProfileId, next.id);
    const saved = native.stored() as {activeProfileId: string; profileSelections: Record<string, Record<string, string>>};
    assert.equal(saved.activeProfileId, next.id);
    assert.equal(saved.profileSelections[first.id].Proxy, 'DIRECT');
  } finally {client.dispose();}
});

test('尚未下载的 provider 明确待加载，不凭空生成预览节点', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize();
  await client.command('addProfile', {content: 'proxy-providers:\n  Remote: {type: http, url: https://provider.example/nodes.yaml}\nproxy-groups:\n  - {name: Proxy, type: select, use: [Remote]}\nrules: ["MATCH,Proxy"]\n'});
  assert.equal(client.getState().profilePreview?.providerPending, true);
  assert.deepEqual(client.getState().profilePreview?.nodes, []);
  assert.deepEqual(client.getState().core.nodes, []);
  assert.equal(client.getState().core.state, 'stopped');
});

const SETTINGS: CoreSettings = {testConcurrency: 8, testUrl: 'https://www.gstatic.com/generate_204', testTimeout: 5000, logLevel: 'info', ipv6: null, tcpConcurrent: null, unifiedDelay: null, findProcessMode: null, dns: null, overrides: null, tun: null, ports: {mixed: 7890, http: 0, socks: 0, redir: 0, tproxy: 0}, portsConfigured: false, subscriptionUserAgent: DEFAULT_SUBSCRIPTION_USER_AGENT, subscriptionTimeout: 5000, updateSubscriptionsOnStartup: false, startupPage: 'home', autoUpdateApp: true, requiresReconnect: false};
const RESOURCE = {id: 'proxy:Remote', name: 'Remote', kind: 'proxy', vehicleType: 'HTTP', count: 2, size: 120, updating: false, canUpdate: true};
const DNS_RECORD = {domain: 'example.com', type: 'A', initiator: 'diagnostic', cached: false, answers: ['example.com. 30 IN A 192.0.2.1'], rcode: 'NOERROR', delay: 4, time: '2026-11-16T10:00:00Z'};

test('设置以独立本地主源为准，宿主回包不能覆盖偏好，保存不触发核心重启', async () => {
  const native = nativeMock();
  native.setCore({...structuredClone(INITIAL_CORE), capabilities: {settings: true}});
  native.overrides.set('settings.get', () => {throw new Error('设置页面不能读取运行宿主');});
  native.overrides.set('settings.sync', () => ({settings: {...SETTINGS, testTimeout: 1000}, requiresReconnect: false, validationLevel: 'structure'}));
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize();
  assert.equal(client.getState().settings?.testTimeout, 5000);
  await client.command('saveSettings', {patch: {testTimeout: 8000, logLevel: 'warning'}});
  assert.equal(client.getState().settings?.testTimeout, 8000);
  assert.equal(native.calls.some(item => item.method === 'core.start' || item.method === 'core.stop' || item.method === 'settings.get' || item.method === 'settings.set'), false);
  const writes = native.calls.filter(item => item.method === 'storage.set' && item.payload.key === 'nodex.settings.v1').length;
  assert.ok(writes >= 2);
  await client.command('saveSettings', {patch: {requiresReconnect: false}});
  assert.match(client.getState().error!, /只读/);
  assert.equal(native.calls.filter(item => item.method === 'storage.set' && item.payload.key === 'nodex.settings.v1').length, writes);
  await client.command('saveSettings', {patch: {logLevel: 'silent'}});
  assert.equal(client.getState().settings?.logLevel, 'silent');
  assert.equal(client.getState().settings?.testTimeout, 8000);
  const persisted = native.stored('nodex.settings.v1') as {preferences: Record<string, unknown>};
  assert.equal(persisted.preferences.requiresReconnect, undefined);
});

test('保存需重连的设置自动应用到当前订阅，保留已有连接直到原生接管', async () => {
  const native = nativeMock();
  let requiresReconnect = false;
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await client.initialize(); await client.command('addProfile', {content: CONFIG}); await client.command('start');
  const profile = client.getState().profiles[0];
  native.overrides.set('settings.sync', () => ({requiresReconnect, validationLevel: 'full'}));
  native.overrides.set('core.start', payload => {
    requiresReconnect = false;
    native.setCore({...native.getCore(), state: 'running', generation: 2, revision: String(payload.revision)});
    return native.getCore();
  });
  requiresReconnect = true;
  await client.command('saveSettings', {patch: {ports: {mixed: 7901, http: 0, socks: 0, redir: 0, tproxy: 0}}});
  await new Promise<void>(resolve => setImmediate(resolve));
  const applied = native.calls.filter(item => item.method === 'core.start').at(-1)!;
  assert.equal(applied.payload.config, profile.config);
  assert.equal(applied.payload.confirmReconnect, true);
  assert.equal(applied.payload.refreshRevision, profile.revision);
  assert.equal(client.getState().pendingActivation, undefined);
  assert.equal(client.getState().profiles[0].revision, profile.revision);
  assert.equal(client.getState().settingsRequiresReconnect, false);
  assert.equal(native.calls.some(item => item.method === 'core.stop'), false);
  client.dispose();
});

test('资源更新失败保留列表，inline 禁止更新，旧代次迟到结果不进入新配置', async () => {
  const native = nativeMock();
  native.overrides.set('resources.list', () => [RESOURCE, {...RESOURCE, id: 'proxy:Inline', name: 'Inline', canUpdate: false}]);
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize(); await client.command('loadResources');
  await client.command('updateResource', {id: 'proxy:Inline'});
  assert.equal(native.calls.some(item => item.method === 'resources.update'), false);
  native.overrides.set('resources.update', () => {throw new Error('download failed');});
  await client.command('updateResource', {id: RESOURCE.id});
  assert.deepEqual(client.getState().resources[0], RESOURCE);
  const failure = client.getState().resourceUpdateFailure;
  assert.equal(failure?.id, RESOURCE.id);
  assert.match(failure!.message, /更新失败/);
  assert.ok(client.getState().alerts?.some(alert => alert.level === 'error' && alert.message === failure!.message));
  await client.command('loadResources');
  assert.deepEqual(client.getState().resourceUpdateFailure, failure);
  let release!: (value: unknown) => void;
  native.overrides.set('resources.update', () => new Promise(resolve => {release = resolve;}));
  const updating = client.command('updateResource', {id: RESOURCE.id});
  native.setCore({...native.getCore(), generation: 1, revision: 'new'});
  await client.command('refreshSnapshot');
  release({...RESOURCE, count: 3}); await updating;
  assert.deepEqual(client.getState().resources, []);
  assert.match(client.getState().error!, /旧资源/);
  assert.equal(native.calls.some(item => item.method === 'core.stop' || item.method === 'core.start'), false);
});

test('DNS 主动查询与观测记录分开，清空需原生确认，非法网址不发起查询', async () => {
  const native = nativeMock();
  native.overrides.set('dns.query', () => DNS_RECORD);
  native.overrides.set('dns.records', () => [DNS_RECORD]);
  native.overrides.set('dns.clear', () => ({cleared: false}));
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize(); await client.command('queryDns', {domain: 'EXAMPLE.com.', type: 'a'});
  assert.deepEqual(client.getState().dnsResult, DNS_RECORD);
  assert.deepEqual(client.getState().dnsRecords, []);
  assert.deepEqual(native.calls.find(item => item.method === 'dns.query')?.payload, {domain: 'example.com', type: 'A'});
  await client.command('loadDnsRecords'); await client.command('clearDnsRecords');
  assert.deepEqual(client.getState().dnsRecords, [DNS_RECORD]);
  assert.match(client.getState().error!, /未确认/);
  native.overrides.set('dns.clear', () => ({cleared: true}));
  await client.command('clearDnsRecords');
  assert.deepEqual(client.getState().dnsRecords, []);
  await client.command('queryDns', {domain: 'https://example.com/private'});
  assert.equal(native.calls.filter(item => item.method === 'dns.query').length, 1);
  assert.equal(client.getState().dnsResult, undefined);
  assert.match(client.getState().error!, /域名/);
  assert.equal(native.calls.some(item => item.method === 'core.stop'), false);
});

test('窗口控制和状态读取只走明确白名单，不透传任意宿主动作或停止核心', async () => {
  const native = nativeMock();
  native.overrides.set('window.maximize', () => ({maximized: true}));
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize(); await client.command('window.maximize', {command: 'ignored'});
  assert.equal(client.getState().windowMaximized, true);
  assert.deepEqual(native.calls.find(item => item.method === 'window.maximize')?.payload, {});
  native.overrides.set('window.state', () => ({maximized: false}));
  await client.command('window.state');
  assert.equal(client.getState().windowMaximized, false);
  await client.command('window.shell', {command: 'bad'});
  assert.equal(native.calls.some(item => item.method === 'window.shell' || item.method === 'core.stop'), false);
  assert.match(client.getState().error!, /不支持/);
});

test('测速沿用本地应用偏好，只有真实探测失败标为 failed 并保留具体原因', async () => {
  const native = nativeMock();
  native.setCore({...structuredClone(INITIAL_CORE), state: 'running', generation: 1, revision: 'active', nodes: [{name: 'busy', type: 'ss'}, {name: 'failed', type: 'ss'}, {name: 'good', type: 'ss'}]});
  const invoke = native.transport.invoke.bind(native.transport);
  native.transport.invoke = async (method, raw) => {
    if (method !== 'core.delay') return invoke(method, raw);
    const payload = JSON.parse(raw); native.calls.push({method, payload});
    if (payload.name === 'good') return JSON.stringify({ok: true, data: {delay: 18}});
    return JSON.stringify({ok: false, error: {code: payload.name === 'busy' ? 'DELAY_BUSY' : 'DELAY_FAILED', message: payload.name === 'busy' ? '探测队列忙' : '目标连接超时'}});
  };
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize();
  await client.command('saveSettings', {patch: {testUrl: 'https://local-probe.example/204', testTimeout: 8000}});
  await client.command('testDelay', {node: 'all'});
  const nodes = client.getState().core.nodes;
  assert.equal(nodes.find(node => node.name === 'busy')?.failed, undefined);
  assert.equal(nodes.find(node => node.name === 'failed')?.failed, true);
  assert.equal(nodes.find(node => node.name === 'failed')?.error, '目标连接超时');
  assert.equal(nodes.find(node => node.name === 'good')?.delay, 18);
  assert.doesNotMatch(client.getState().notice || '', /测速|目标连接超时/);
  assert.equal(client.getState().alerts?.length || 0, 0);
  assert.ok(native.calls.filter(item => item.method === 'core.delay').every(item => item.payload.timeout === 8000 && item.payload.url === 'https://local-probe.example/204'));
});

test('在线点测共享所设并发，批量期间优先执行点中的排队节点，已测完的节点可立即复测', async () => {
  const native = nativeMock();
  const names = ['A', 'B', 'C', 'D', 'E'];
  native.setCore({...structuredClone(INITIAL_CORE), state: 'running', generation: 1, revision: 'r', nodes: names.map(name => ({name, type: 'ss'}))});
  const order: string[] = [], finish = new Map<string, () => void>();
  native.overrides.set('core.delay', payload => new Promise(resolve => {
    const name = String(payload.name);
    order.push(name); finish.set(name, () => resolve({name, delay: 17}));
  }));
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('saveSettings', {patch: {testConcurrency: 2}});
    const batch = client.command('testDelay', {node: 'all'});
    const manual = client.command('testDelay', {node: 'D'});
    const same = client.command('testDelay', {node: 'A'});
    assert.deepEqual(order, ['A', 'B']); assert.deepEqual(client.getState().delayTesting, names);
    finish.get('A')!(); await same; await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(order, ['A', 'B', 'D']);
    const repeat = client.command('testDelay', {node: 'A'});
    finish.get('B')!(); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(order, ['A', 'B', 'D', 'A']);
    finish.get('D')!(); await manual; finish.get('A')!(); await repeat;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(order, ['A', 'B', 'D', 'A', 'C', 'E']);
    finish.get('C')!(); finish.get('E')!(); await batch;
    assert.deepEqual(client.getState().delayTesting, []); assert.equal(client.getState().busy.testDelayAll, false);
  } finally {client.dispose();}
});

test('批量测速超时跨快照保留，系统代理和虚拟网卡沿用已确认的开关状态', async () => {
  const native = nativeMock();
  const active: CoreSnapshot = {...structuredClone(INITIAL_CORE), state: 'running', generation: 1, revision: 'current',
    instanceId: 'core-1', systemProxy: true, tun: true, nodes: [{name: '慢节点', type: 'ss'}]};
  native.setCore(active);
  const invoke = native.transport.invoke;
  native.transport.invoke = (method, payload) => method === 'core.delay'
    ? Promise.resolve(JSON.stringify({ok: false, error: {code: 'DELAY_TIMEOUT', message: '节点超时'}}))
    : invoke(method, payload);
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('testDelay', {node: 'all'});
    assert.equal(client.getState().core.nodes[0].delayStatus, 'failed');
    assert.equal(client.getState().core.nodes[0].delayErrorCode, 'DELAY_TIMEOUT');
    assert.equal(client.getState().core.systemProxy, true);
    assert.equal(client.getState().core.tun, true);

    // 原生暂缺系统信息时不能把未知的字段当作关闭；明确的 false 仍应用。
    native.overrides.set('core.snapshot', () => ({...active, systemProxy: null, tun: null}));
    await client.command('refreshSnapshot');
    assert.equal(client.getState().core.nodes[0].delayStatus, 'failed');
    assert.equal(client.getState().core.nodes[0].delayErrorCode, 'DELAY_TIMEOUT');
    assert.equal(client.getState().core.systemProxy, true);
    assert.equal(client.getState().core.tun, true);
    assert.equal(native.calls.some(call => ['core.stop', 'core.systemProxy', 'core.tun'].includes(call.method)), false);
    native.overrides.delete('core.snapshot');
    native.setCore({...active, systemProxy: false, tun: false});
    await client.command('refreshSnapshot');
    assert.equal(client.getState().core.systemProxy, false);
    assert.equal(client.getState().core.tun, false);
  } finally {client.dispose();}
});

test('核心代次改变后，旧测速结果不会污染同名新节点', async () => {
  const native = nativeMock();
  native.setCore({...structuredClone(INITIAL_CORE), state: 'running', generation: 1, revision: 'old', nodes: [{name: 'same', type: 'ss'}]});
  let release!: (value: unknown) => void;
  native.overrides.set('core.delay', () => new Promise(resolve => {release = resolve;}));
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize();
  const testing = client.command('testDelay', {node: 'all'});
  assert.deepEqual(client.getState().delayTesting, ['same']);
  native.setCore({...native.getCore(), generation: 2, revision: 'new'});
  await client.command('refreshSnapshot');
  assert.deepEqual(client.getState().delayTesting, [], '新代次快照到达时立即取消旧转圈，不等旧请求结束');
  release({delay: 99}); await testing;
  assert.equal(client.getState().core.nodes[0].delay, undefined);
  assert.equal(client.getState().notice, undefined);
  assert.deepEqual(client.getState().delayTesting, []);
  assert.equal(native.calls.some(item => item.method === 'core.stop'), false);
});

test('单节点重测只标记该节点，旧成绩保留至结果返回，进度不持久化也不弹总结', async () => {
  const native = nativeMock();
  native.setCore({...structuredClone(INITIAL_CORE), state: 'running', generation: 1, revision: 'r', nodes: [{name: 'A', type: 'ss', delay: 37}, {name: 'B', type: 'ss', failed: true, error: 'timeout'}]});
  let release!: (value: unknown) => void;
  native.overrides.set('core.delay', () => new Promise(resolve => {release = resolve;}));
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await client.initialize();
  const testing = client.command('testDelay', {node: 'A'});
  assert.deepEqual(client.getState().delayTesting, ['A']);
  assert.equal(client.getState().core.nodes[0].delay, 37);
  assert.equal(client.getState().core.nodes[1].failed, true);
  release({delay: 5}); await testing;
  assert.deepEqual(client.getState().delayTesting, []);
  assert.equal(client.getState().core.nodes[0].delay, 5);
  assert.equal(client.getState().core.nodes[1].failed, true);
  assert.equal(client.getState().alerts?.length || 0, 0);
  assert.equal(client.getState().notice, undefined);
  assert.doesNotMatch(JSON.stringify(native.stored() ?? {}), /delayTesting/);
  client.dispose();
});

test('批量在线测速逐个公布成绩，快节点结束转圈不等待同批慢节点', async () => {
  const native = nativeMock();
  native.setCore({...structuredClone(INITIAL_CORE), state: 'running', generation: 1, revision: 'r', nodes: [{name: 'A', type: 'ss'}, {name: 'B', type: 'ss'}], uploadTotal: 123, downloadTotal: 456});
  const replies = new Map<string, (value: unknown) => void>();
  native.overrides.set('core.delay', payload => new Promise(resolve => replies.set(String(payload.name), resolve)));
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await client.initialize();
  const testing = client.command('testDelay', {node: 'all'});
  assert.deepEqual(client.getState().delayTesting, ['A', 'B']);
  replies.get('A')!({delay: 12}); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(client.getState().delayTesting, ['B']);
  assert.equal(client.getState().core.nodes[0].delay, 12);
  replies.get('B')!({delay: 45}); await testing;
  assert.deepEqual(client.getState().core.nodes.map(node => node.delay), [12, 45]);
  assert.deepEqual(client.getState().delayTesting, []);
  assert.equal(client.getState().core.uploadTotal, 123); assert.equal(client.getState().core.downloadTotal, 456);
  assert.equal(native.calls.some(call => ['core.start', 'core.stop', 'core.select'].includes(call.method)), false);
  assert.equal(client.getState().alerts?.length || 0, 0); client.dispose();
});

test('资源更新成功后，先前迟到的列表不会覆盖真实更新结果', async () => {
  const native = nativeMock();
  native.overrides.set('resources.list', () => [RESOURCE]);
  native.overrides.set('resources.update', () => ({...RESOURCE, count: 7, size: 420}));
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize(); await client.command('loadResources');
  let release!: (value: unknown) => void;
  native.overrides.set('resources.list', () => new Promise(resolve => {release = resolve;}));
  const listing = client.command('loadResources');
  await client.command('updateResource', {id: RESOURCE.id});
  release([RESOURCE]); await listing;
  assert.equal(client.getState().resources[0].count, 7);
  assert.equal(client.getState().resources[0].size, 420);
  assert.equal(client.getState().notice, undefined);
  assert.equal(client.getState().alerts?.length || 0, 0);
});

test('资源更新自行重载内核时刷新实际列表，不弹出成功或退出程序提示', async () => {
  const native = nativeMock();
  const row = {...RESOURCE, id: 'geo:ASN', name: 'ASN', kind: 'geo' as const};
  const client = createClient(native.transport, {pollIntervalMs: 0});
  native.overrides.set('resources.list', () => [row]);
  await client.initialize(); await client.command('loadResources');
  native.overrides.set('resources.update', () => {
    native.setCore({...native.getCore(), generation: 3, state: 'running', revision: 'active'});
    native.overrides.set('resources.list', () => [{...row, size: 2048}]);
    return {...row, reloadedGeneration: 3};
  });
  await client.command('updateResource', {id: row.id});
  assert.equal(client.getState().core.generation, 3);
  assert.equal(client.getState().resources[0].size, 2048);
  assert.equal(client.getState().notice, undefined);
  assert.equal(client.getState().error, undefined);
  assert.equal(client.getState().alerts?.length || 0, 0);
  client.dispose();
});

test('清空 DNS 记录后，先前的慢查询和慢列表不能恢复已清除内容', async () => {
  const native = nativeMock();
  let releaseList!: (value: unknown) => void, releaseQuery!: (value: unknown) => void;
  native.overrides.set('dns.records', () => new Promise(resolve => {releaseList = resolve;}));
  native.overrides.set('dns.query', () => new Promise(resolve => {releaseQuery = resolve;}));
  native.overrides.set('dns.clear', () => ({cleared: true}));
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize();
  const listing = client.command('loadDnsRecords');
  const querying = client.command('queryDns', {domain: 'example.com'});
  await client.command('clearDnsRecords');
  releaseList([DNS_RECORD]); releaseQuery(DNS_RECORD);
  await Promise.all([listing, querying]);
  assert.deepEqual(client.getState().dnsRecords, []);
  assert.equal(client.getState().dnsResult, undefined);
});

test('连续快照中缺少程序内存时，清除上次读数，恢复采样后同时更新两项内存', async () => {
  const native = nativeMock();
  const core = {...INITIAL_CORE, instanceId: 'memory-test'};
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  native.setCore({...core, memory: 32, applicationMemory: 275});
  await client.command('refreshSnapshot');
  assert.equal(client.getState().core.applicationMemory, 275);

  native.setCore({...core, memory: 48});
  await client.command('refreshSnapshot');
  assert.equal(client.getState().core.memory, 48);
  assert.equal(client.getState().core.applicationMemory, undefined);

  native.setCore({...core, memory: 64, applicationMemory: 290});
  await client.command('refreshSnapshot');
  assert.equal(client.getState().core.memory, 64);
  assert.equal(client.getState().core.applicationMemory, 290);
  client.dispose();
});

test('首页和设置分别读取 DNS 历史；常规快照刷新所有统计，不拉取后台标签明细', async () => {
  const native = nativeMock();
  const counts = {connections: 501, tcp: 500, udp: 1, requests: 24, dns: 149};
  native.setCore({...INITIAL_CORE, recordCounts: counts});
  const cached = {...DNS_RECORD, category: 'node', cached: true};
  let release!: (value: unknown) => void;
  native.overrides.set('dns.records', payload => payload.category === 'all'
    ? new Promise(resolve => {release = resolve;}) : [cached]);
  native.overrides.set('dns.clear', () => ({cleared: true}));
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await client.initialize();
  await client.command('refreshSnapshot');
  assert.deepEqual(client.getState().core.recordCounts, counts);
  assert.equal(native.calls.filter(call => call.method === 'dns.records' || call.method === 'records.get').length, 0);

  const home = client.command('loadHomeDnsRecords');
  await client.command('loadDnsRecords', {category: 'node'});
  release([DNS_RECORD, cached]);
  await home;
  assert.equal(client.getState().dnsCategory, 'node');
  assert.deepEqual(client.getState().dnsRecords, [cached]);
  assert.deepEqual(client.getState().homeDnsRecords, [DNS_RECORD, cached]);

  const stale = client.command('loadHomeDnsRecords');
  await client.command('clearDnsRecords', {category: 'cache'});
  release([DNS_RECORD, cached]);
  await stale;
  assert.deepEqual(client.getState().dnsRecords, []);
  assert.deepEqual(client.getState().homeDnsRecords, [DNS_RECORD]);
});

test('首页后台轮询复用正在进行的请求，失败保留列表和前台操作反馈', async () => {
  const native = nativeMock();
  native.setCore({...INITIAL_CORE, capabilities: {requestHistory: true, dnsRecords: true}});
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await client.initialize();
  await client.command('refreshSnapshot');
  await client.command('setTheme', {theme: 'invalid'});
  const operationError = client.getState().error;
  assert.ok(operationError);
  let release!: (value: unknown) => void;
  native.overrides.set('records.get', () => new Promise(resolve => {release = resolve;}));
  const first = client.command('loadRecords', {kind: 'requests', background: true});
  const second = client.command('loadRecords', {kind: 'requests', background: true});
  assert.equal(native.calls.filter(call => call.method === 'records.get').length, 1);
  assert.equal(client.getState().busy.loadRecords, undefined);
  release([{destination: 'kept.test:443'}]);
  await Promise.all([first, second]);
  native.overrides.set('records.get', () => {throw new Error('fixture disconnected');});
  await client.command('loadRecords', {kind: 'requests', background: true});
  assert.deepEqual(client.getState().records, [{destination: 'kept.test:443'}]);
  assert.equal(client.getState().error, operationError);
});

test('旧实例高代次切换新实例零代次可接受，并清除旧测速及可选运行状态', async () => {
  const native = nativeMock();
  native.setCore({...structuredClone(INITIAL_CORE), instanceId: 'old-instance', state: 'running', generation: 9, revision: 'old-revision', startedAt: '2026-11-16T10:00:00Z', nodes: [{name: 'same', type: 'ss'}]});
  native.overrides.set('core.delay', () => ({delay: 42}));
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize(); await client.command('testDelay', {node: 'same'});
  assert.equal(client.getState().core.nodes[0].delay, 42);
  native.setCore({...structuredClone(INITIAL_CORE), instanceId: 'new-instance', generation: 0});
  await client.command('refreshSnapshot');
  assert.equal(client.getState().core.instanceId, 'new-instance');
  assert.equal(client.getState().core.generation, 0);
  assert.equal(client.getState().core.state, 'stopped');
  assert.equal(client.getState().core.revision, undefined);
  assert.equal(client.getState().core.startedAt, undefined);
  native.setCore({...native.getCore(), state: 'running', generation: 1, nodes: [{name: 'same', type: 'ss'}]});
  await client.command('refreshSnapshot');
  assert.equal(client.getState().core.nodes[0].delay, undefined);
});

test('已退出旧实例的迟到高代次不能覆盖新实例，旧无标识宿主仍遵循原代次规则', async () => {
  const native = nativeMock();
  native.setCore({...structuredClone(INITIAL_CORE), instanceId: 'retired', state: 'running', generation: 12});
  const client = createClient(native.transport, {pollIntervalMs: 0});
  await client.initialize();
  native.setCore({...structuredClone(INITIAL_CORE), instanceId: 'current', generation: 0});
  await client.command('refreshSnapshot');
  native.setCore({...structuredClone(INITIAL_CORE), instanceId: 'retired', state: 'running', generation: 999});
  await client.command('refreshSnapshot');
  assert.equal(client.getState().core.instanceId, 'current');
  assert.equal(client.getState().core.state, 'stopped');
  assert.equal(client.getState().core.generation, 0);
  const legacy = nativeMock();
  legacy.setCore({...structuredClone(INITIAL_CORE), generation: 4, state: 'running'});
  const legacyClient = createClient(legacy.transport, {pollIntervalMs: 0});
  await legacyClient.initialize();
  legacy.setCore({...structuredClone(INITIAL_CORE), generation: 1});
  await legacyClient.command('refreshSnapshot');
  assert.equal(legacyClient.getState().core.generation, 4);
  assert.equal(legacyClient.getState().core.state, 'running');
});

async function eventually(predicate: () => boolean) {
  const deadline = Date.now() + 1500;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('预期的异步业务状态未在期限内出现');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('原始下载完整保留，与最终编辑分离；旧来源不会把转换后 YAML 冒充原文', async () => {
  const native = nativeMock();
  const raw = `\n# original source comment\n${CONFIG}\n`;
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async () => new Response(raw)});
  await client.initialize(); await client.command('addProfile', {url: 'https://source.example/raw'});
  const old = client.getState().profiles[0];
  assert.equal(old.rawContent, raw);
  await client.command('viewProfile', {id: old.id, kind: 'raw'});
  assert.equal(client.getState().profileDocument?.content, raw);
  await client.command('saveProfileConfig', {id: old.id, content: CONFIG.replace('example.com', 'edited.example.com')});
  assert.equal(client.getState().profiles[0].rawContent, raw);
  assert.match(client.getState().profiles[0].config, /edited.example.com/);
  const legacy = nativeMock({version: 1, theme: 'system', profiles: [{...old, rawContent: undefined}], activeProfileId: old.id});
  const restored = createClient(legacy.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await restored.initialize(); await restored.command('viewProfile', {id: old.id, kind: 'raw'});
  assert.equal(restored.getState().profileDocument?.content, undefined);
  assert.match(restored.getState().profileDocument?.error || '', /未保存原始/);
  assert.equal(legacy.calls.some(item => item.method === 'core.start' || item.method === 'core.stop'), false);
  client.dispose(); restored.dispose();
});

test('最终编辑活动配置自动应用，校验失败保留原文、配置和旧连接', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await client.initialize(); await client.command('addProfile', {content: CONFIG}); await client.command('start');
  const old = client.getState().profiles[0];
  await client.command('saveProfileConfig', {id: old.id, content: 'proxies: [broken'});
  assert.equal(client.getState().profiles[0].config, old.config);
  assert.equal(client.getState().profiles[0].rawContent, CONFIG);
  await client.command('saveProfileConfig', {id: old.id, content: CONFIG.replace('example.com', 'final.example.com')});
  assert.match(client.getState().profiles[0].config, /final.example.com/);
  assert.equal(client.getState().profiles[0].rawContent, CONFIG);
  assert.equal(client.getState().profileDocument?.pending, false);
  assert.equal(native.calls.filter(item => item.method === 'core.start').length, 2);
  assert.equal(native.calls.filter(item => item.method === 'core.start').at(-1)?.payload.confirmReconnect, true);
  assert.equal(native.calls.some(item => item.method === 'core.stop'), false);
  client.dispose();
});

test('下载期间改 URL、名称和间隔，旧 URL 迟到响应不能覆盖任何新元数据或内容', async () => {
  const native = nativeMock();
  let release!: (value: Response) => void, deferred = false;
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async () => deferred ? new Promise(resolve => {release = resolve;}) : new Response(CONFIG)});
  await client.initialize(); await client.command('addProfile', {url: 'https://old.example/sub', name: 'old'});
  const old = client.getState().profiles[0];
  deferred = true;
  const updating = client.command('refreshProfile', {id: old.id});
  await client.command('editProfile', {id: old.id, name: 'renamed', url: 'https://new.example/sub', autoUpdateHours: 2});
  release(new Response(CONFIG.replace('example.com', 'stale.example.com'))); await updating;
  const current = client.getState().profiles[0];
  assert.equal(current.name, 'renamed'); assert.equal(current.url, 'https://new.example/sub'); assert.equal(current.autoUpdateHours, 2);
  assert.equal(current.config, old.config); assert.equal(current.rawContent, old.rawContent);
  assert.match(client.getState().error!, /过期结果/);
  assert.equal(native.calls.some(item => item.method === 'core.start' || item.method === 'core.stop'), false);
  client.dispose();
});

test('自动更新使用实际计时器；失败记检查时间且不在每个 tick 重试', async () => {
  const native = nativeMock();
  let clock = Date.parse('2026-11-16T00:00:00Z'), calls = 0;
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 10, now: () => clock, fetch: async () => ++calls === 1 ? new Response(CONFIG) : error(503)});
  try {
    await client.initialize(); await client.command('addProfile', {url: 'https://auto.example/sub'});
    const old = client.getState().profiles[0];
    await client.command('editProfile', {id: old.id, autoUpdateHours: 1});
    clock += 3600000;
    await eventually(() => !!client.getState().profiles[0].error);
    assert.equal(calls, 3);
    assert.equal(client.getState().profiles[0].lastCheckAt, new Date(clock).toISOString());
    await new Promise(resolve => setTimeout(resolve, 35));
    assert.equal(calls, 3);
    assert.equal(client.getState().profiles[0].config, old.config);
    assert.equal(client.getState().error, undefined);
    assert.match(client.getState().profiles[0].error!, /HTTP 503/);
    assert.deepEqual(client.getState().alerts ?? [], []);
    assert.equal(native.calls.some(item => item.method === 'core.stop'), false);
  } finally {client.dispose();}
});

test('自动与手动刷新同一来源共享请求及应用，新的活动版本直接保存', async () => {
  const native = nativeMock();
  let clock = Date.parse('2026-11-16T00:00:00Z'), calls = 0, release!: (value: Response) => void;
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, now: () => clock, fetch: async () => ++calls === 1 ? new Response(CONFIG) : new Promise(resolve => {release = resolve;})});
  await client.initialize(); await client.command('addProfile', {url: 'https://auto.example/sub'}); await client.command('start');
  const old = client.getState().profiles[0];
  await client.command('editProfile', {id: old.id, autoUpdateHours: 1}); clock += 3600000;
  const automatic = client.command('checkProfileUpdates');
  const manual = client.command('refreshProfile', {id: old.id});
  await eventually(() => calls === 2);
  release(new Response(CONFIG.replace('example.com', 'fresh.example.com'))); await Promise.all([automatic, manual]);
  assert.equal(calls, 2);
  assert.notEqual(client.getState().profiles[0].config, old.config);
  assert.match(client.getState().profiles[0].rawContent!, /fresh.example.com/);
  assert.equal(client.getState().pendingActivation, undefined);
  assert.equal(native.calls.filter(item => item.method === 'core.start').length, 2);
  const restored = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await restored.initialize();
  assert.equal(restored.getState().pendingActivation, undefined);
  assert.equal(restored.getState().profiles[0].revision, native.getCore().revision);
  client.dispose(); restored.dispose();
});

test('最终编辑或删除后，旧自动下载结果不能恢复旧最终配置或复活来源', async () => {
  for (const action of ['edit', 'delete'] as const) {
    const native = nativeMock();
    let clock = Date.parse('2026-11-16T00:00:00Z'), calls = 0, release!: (value: Response) => void;
    const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, now: () => clock, fetch: async () => ++calls === 1 ? new Response(CONFIG) : new Promise(resolve => {release = resolve;})});
    await client.initialize(); await client.command('addProfile', {url: 'https://auto.example/sub'});
    const profile = client.getState().profiles[0];
    await client.command('editProfile', {id: profile.id, autoUpdateHours: 1}); clock += 3600000;
    const automatic = client.command('checkProfileUpdates');
    await eventually(() => calls === 2);
    if (action === 'edit') await client.command('saveProfileConfig', {id: profile.id, content: CONFIG.replace('example.com', 'edited.example.com')});
    else await client.command('removeProfile', {id: profile.id});
    release(new Response(CONFIG.replace('example.com', 'stale.example.com'))); await automatic;
    if (action === 'edit') {
      assert.match(client.getState().profiles[0].config, /edited.example.com/);
      assert.equal(client.getState().profiles[0].rawContent, CONFIG);
    } else assert.equal(client.getState().profiles.length, 0);
    assert.equal(native.calls.some(item => item.method === 'core.stop'), false);
    client.dispose();
  }
});

test('自定义或清空订阅 UA 从下一次请求生效；端口保存和非法值均不暗中重启', async () => {
  const native = nativeMock();
  let settings = structuredClone(SETTINGS);
  const headers: string[] = [];
  native.setCore({...structuredClone(INITIAL_CORE), capabilities: {settings: true}});
  native.overrides.set('settings.get', () => settings);
  native.overrides.set('settings.set', payload => {
    settings = {...settings, ...payload.patch as Partial<CoreSettings>, portsConfigured: !!(payload.patch as Record<string, unknown>).ports};
    return {settings, requiresReconnect: false, validationLevel: 'full'};
  });
  const client = createClient(native.transport, {platform: 'windows', pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async (_url, init) => {headers.push(new Headers(init?.headers).get('User-Agent') || ''); return new Response(CONFIG);}});
  await client.initialize(); await client.command('addProfile', {url: 'https://ua.example/sub'});
  const profile = client.getState().profiles[0];
  await client.command('saveSettings', {patch: {subscriptionUserAgent: 'Custom，Sub/2（备）'}});
  assert.equal(headers.length, 1);
  await client.command('refreshProfile', {id: profile.id});
  const defaultAgent = `mihomo.nodex/Windows/${NODEX_VERSION} (clash.meta)`;
  assert.deepEqual(headers, [defaultAgent, 'CustomSub/2']);
  await client.command('saveSettings', {patch: {ports: {mixed: 0, http: 0, socks: 0, redir: 0, tproxy: 0}}});
  const accepted = native.calls.filter(item => item.method === 'settings.set').length;
  await client.command('saveSettings', {patch: {subscriptionUserAgent: 'bad\r\nInjected: true'}});
  assert.equal(native.calls.filter(item => item.method === 'settings.set').length, accepted);
  await client.command('saveSettings', {patch: {ports: {mixed: 7890, http: 7890, socks: 0, redir: 0, tproxy: 0}}});
  assert.equal(native.calls.filter(item => item.method === 'settings.set').length, accepted);
  assert.equal(client.getState().settings?.subscriptionUserAgent, 'CustomSub/2');
  await client.command('saveSettings', {patch: {subscriptionUserAgent: ''}, automatic: true});
  assert.equal(client.getState().settings?.subscriptionUserAgent, '');
  await client.command('refreshProfile', {id: profile.id});
  assert.deepEqual(headers, [defaultAgent, 'CustomSub/2', defaultAgent]);
  const filledAgent = `mihomo.nodex/Windows/${NODEX_VERSION} (clash.meta)`;
  await client.command('saveSettings', {patch: {subscriptionUserAgent: filledAgent}, automatic: true});
  await client.command('loadSettings');
  assert.equal(client.getState().settings?.subscriptionUserAgent, filledAgent);
  await client.command('refreshProfile', {id: profile.id});
  assert.equal(headers.at(-1), defaultAgent);
  assert.equal(native.calls.some(item => item.method === 'core.start' || item.method === 'core.stop'), false);
  client.dispose();
});

test('首次导入也使用常规设置中的订阅超时，覆盖等待响应正文的时间', async () => {
  const native = nativeMock();
  let signal: AbortSignal | null | undefined;
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async (_url, init) => {
    signal = init?.signal;
    return new Response(new ReadableStream());
  }});
  try {
    await client.initialize();
    await client.command('saveSettings', {patch: {subscriptionTimeout: 10}});
    await client.command('addProfile', {url: 'https://timeout.invalid/sub'});
    assert.equal(signal?.aborted, true);
    assert.match(client.getState().error ?? '', /超时/);
    assert.deepEqual(client.getState().profiles, []);
  } finally {client.dispose();}
});

test('自启动状态仅接受系统真实返回，待授权不伪装为已启用', async () => {
  const native = nativeMock();
  native.overrides.set('startup.get', () => ({enabled: false, supported: false}));
  native.overrides.set('startup.set', () => ({enabled: false, supported: true, requiresApproval: true}));
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await client.command('loadStartup');
  assert.deepEqual(client.getState().startup, {enabled: false, supported: false});
  await client.command('setStartup', {enabled: true});
  assert.equal(client.getState().startup?.enabled, false);
  assert.equal(client.getState().startup?.requiresApproval, true);
  assert.match(client.getState().notice!, /系统设置/);
  assert.equal(native.calls.some(item => item.method.startsWith('core.')), false);
  client.dispose();
});

for (const separateSelections of [false, true]) {
  test(`订阅编辑写盘失败时网址、更新计划、草稿和文档都保留，并发主题保存不会夹带失败内容（独立预选存储 ${separateSelections}）`, async () => {
    const active = {...resumeProfile, kind: 'subscription', rawContent: CONFIG, url: 'https://old.example/sub',
      autoUpdateEnabled: true, autoUpdateHours: 2};
    const pending = {...active, revision: 'draft', config: CONFIG.replace('example.com', 'draft.example.com')};
    const native = nativeMock({version: 1, profiles: [active], activeProfileId: active.id, pendingCandidates: {[active.id]: pending}});
    const client = createClient(native.transport, {separateSelections, pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async () => new Response(CONFIG)});
    try {
      await client.initialize();
      await client.command('viewProfile', {id: active.id, kind: 'final'});
      const document = client.getState().profileDocument!;
      assert.ok(document.pending);
      let release!: () => void;
      const gate = new Promise<void>(resolve => {release = resolve;});
      let writing = false;
      native.overrides.set('storage.set', async () => {
        writing = true;
        await gate;
        throw new Error('磁盘空间不足');
      });
      const edit = {id: active.id, name: '修改后的订阅', url: 'https://new.example/sub', autoUpdateHours: 45, autoUpdateEnabled: false};
      const saving = client.command('editProfile', edit);
      await eventually(() => writing);
      assert.equal(client.getState().profiles[0].url, active.url);
      const theme = client.command('setTheme', {theme: 'dark'});
      native.overrides.delete('storage.set');
      release();
      await Promise.all([saving, theme]);
      const stored = native.stored() as {profiles: typeof active[]; pendingCandidates: Record<string, typeof active>; theme: string};
      assert.equal(stored.theme, 'dark');
      for (const profile of [client.getState().profiles[0], stored.profiles[0], stored.pendingCandidates[active.id]]) {
        assert.equal(profile.url, active.url);
        assert.equal(profile.name, active.name);
        assert.equal(profile.autoUpdateEnabled, true);
        assert.equal(profile.autoUpdateHours, 2);
      }
      assert.equal(stored.pendingCandidates[active.id].revision, pending.revision);
      assert.equal(client.getState().profileDocument, document);
      assert.ok(client.getState().alerts?.some(alert => alert.level === 'error'));
      await client.command('editProfile', edit);
      assert.equal(client.getState().error, undefined);
      assert.equal(client.getState().profiles[0].url, edit.url);
      assert.equal(client.getState().profileDocument, undefined);
      assert.deepEqual((native.stored() as {pendingCandidates: object}).pendingCandidates, {});
    } finally {client.dispose();}
  });
}

test('旧版离线候选保留元数据编辑，换 URL 丢弃旧候选，删除后旧文档不能复活', async () => {
  const active = {...resumeProfile, kind: 'subscription', rawContent: CONFIG, url: 'https://old.example/sub'};
  const candidate = {...active, revision: 'older-edit', config: CONFIG.replace('example.com', 'stale-source.example.com')};
  const native = nativeMock({version: 1, profiles: [active], activeProfileId: active.id, pendingCandidates: {[active.id]: candidate}});
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async () => new Response(CONFIG)});
  await client.initialize();
  const id = client.getState().profiles[0].id;
  await client.command('editProfile', {id, name: 'renamed', autoUpdateHours: 3});
  assert.equal(client.getState().profiles[0].name, 'renamed');
  assert.equal(client.getState().profiles[0].autoUpdateHours, 3);
  await client.command('viewProfile', {id, kind: 'final'});
  assert.equal(client.getState().profileDocument?.pending, true);
  assert.match(client.getState().profileDocument?.content ?? '', /stale-source.example.com/);
  const starts = native.calls.filter(item => item.method === 'core.start').length;
  await client.command('editProfile', {id, name: 'new-source', url: 'https://new.example/sub', autoUpdateHours: 5});
  assert.equal(client.getState().pendingActivation, undefined);
  assert.equal(client.getState().profileDocument, undefined);
  await client.command('activateProfile', {id});
  assert.equal(native.calls.filter(item => item.method === 'core.start').length, starts);
  assert.equal(client.getState().profiles[0].url, 'https://new.example/sub');
  assert.equal(client.getState().profiles[0].config, active.config);
  await client.command('viewProfile', {id, kind: 'final'});
  await client.command('removeProfile', {id, confirm: true});
  assert.equal(client.getState().profileDocument, undefined);
  await client.command('saveProfileConfig', {id, content: CONFIG});
  assert.equal(client.getState().profiles.length, 0);
  assert.match(client.getState().error!, /订阅来源/);
  client.dispose();
});

test('删除无关来源保留已应用的活动配置，退出账户清除账户来源的原文窗口', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await client.initialize(); await client.command('addProfile', {content: CONFIG, name: 'active'});
  const activeId = client.getState().profiles[0].id;
  await client.command('addProfile', {content: CONFIG, name: 'other'});
  const otherId = client.getState().profiles[1].id;
  await client.command('start');
  await client.command('saveProfileConfig', {id: activeId, content: CONFIG.replace('example.com', 'pending.example.com')});
  await client.command('removeProfile', {id: otherId});
  assert.equal(client.getState().pendingActivation, undefined);
  assert.match(client.getState().profiles[0].config, /pending.example.com/);
  const profile = {...client.getState().profiles[0], kind: 'fboard' as const};
  const accountNative = nativeMock({version: 1, theme: 'system', profiles: [profile], activeProfileId: profile.id, session: SESSION});
  const accountClient = createClient(accountNative.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async () => ok({})});
  await accountClient.initialize(); await accountClient.command('viewProfile', {id: profile.id, kind: 'raw'});
  assert.equal(accountClient.getState().profileDocument?.content, CONFIG);
  await accountClient.command('logout');
  assert.equal(accountClient.getState().profiles.length, 0);
  assert.equal(accountClient.getState().profileDocument, undefined);
  assert.equal(accountNative.calls.some(item => item.method === 'core.stop'), false);
  client.dispose(); accountClient.dispose();
});

test('节点诊断保留不可观测阶段；分类 DNS 和清日志不会停止核心，慢列表不能复活清除内容', async () => {
  const native = nativeMock();
  const entry = {domain: 'example.com', type: 'A', initiator: 'direct', cached: false, category: 'direct', answers: ['192.0.2.1'], delay: 1, time: '2026-11-16T00:00:00Z'};
  native.overrides.set('dns.records', () => [entry, {...entry, category: 'node'}]);
  native.overrides.set('dns.clear', () => ({cleared: true}));
  native.overrides.set('logs.get', () => [{time: entry.time, level: 'info', message: 'test'}]);
  native.overrides.set('logs.clear', () => ({cleared: true}));
  native.overrides.set('core.nodeDiagnosis', () => ({name: 'Test', type: 'AnyTLS', status: 'success', startedAt: entry.time, finishedAt: entry.time, steps: [{id: 'node_tls', status: 'not_observable', message: '连接池复用，不暴露本次 TLS 阶段'}, {id: 'url_test', status: 'proven_by_request', message: '实际请求成功'}]}));
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0}); await client.initialize();
  await client.command('diagnoseNode', {name: 'Test'});
  assert.equal(client.getState().nodeDiagnosis?.steps[0].status, 'not_observable');
  await client.command('loadDnsRecords'); await client.command('clearDnsRecords', {category: 'node'});
  assert.deepEqual(client.getState().dnsRecords.map(item => item.category), ['direct']);
  assert.equal(native.calls.find(item => item.method === 'dns.clear')?.payload.category, 'node');
  await client.command('loadLogs');
  let release!: (value: unknown) => void;
  native.overrides.set('logs.get', () => new Promise(resolve => {release = resolve;}));
  const pending = client.command('loadLogs'); await client.command('clearLogs');
  release([{time: entry.time, level: 'info', message: 'stale'}]); await pending;
  assert.deepEqual(client.getState().logs, []);
  assert.equal(native.calls.some(item => item.method === 'core.stop' || item.method === 'core.start'), false);
});

test('日志按固定快照分页，超过200条完整可读，清空作废后续页', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  const records = Array.from({length: 290}, (_, i) => ({id: i + 1, time: '', level: 'info', message: String(i)}));
  let waiting!: () => void;
  const entered = new Promise<void>(resolve => {waiting = resolve;});
  let finish!: (value: unknown) => void;
  let delay = false;
  native.overrides.set('logs.get', payload => {
    const after = Number(payload.after), tail = records.length;
    assert.equal(payload.through, after ? tail : 0);
    assert.equal(payload.pageSize, 128);
    const rows = records.slice(after, after + Number(payload.pageSize));
    if (delay && after > 0) {
      waiting();
      return new Promise(resolve => {finish = resolve;});
    }
    return {rows, through: tail, next: after + rows.length, more: after + rows.length < tail};
  });
  native.overrides.set('logs.clear', () => ({cleared: true}));
  try {
    await client.initialize();
    await client.command('loadLogs');
    assert.deepEqual(client.getState().logs, records);
    delay = true;
    const pending = client.command('loadLogs');
    await entered;
    await client.command('clearLogs');
    finish({rows: records.slice(128, 256), next: 256, through: 290, more: true});
    await pending;
    assert.deepEqual(client.getState().logs, []);
    native.overrides.set('logs.get', () => ({rows: [], next: 1, through: 4, more: true}));
    await client.command('loadLogs');
    assert.match(client.getState().error!, /无效的日志分页/);
  } finally {client.dispose();}
});

test('内网地址跟随原生快照更新，网卡断开后清除旧地址', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    for (const address of ['192.168.1.15', 'fd00::15', undefined]) {
      native.setCore({...INITIAL_CORE, localIp: address});
      await client.command('refreshSnapshot');
      assert.equal(client.getState().core.localIp, address);
    }
  } finally {client.dispose();}
});

test('忙碌测速不阻塞 JS 实时快照，速率和核心内存读取原生最新值', async () => {
  const native = nativeMock();
  let observed = 0, release!: (value: unknown) => void;
  native.overrides.set('core.snapshot', () => ({...INITIAL_CORE, state: 'running', generation: 1, up: ++observed * 10, down: observed * 20, memory: observed * 1024, nodes: [{name: 'Test', type: 'ss'}]}));
  native.overrides.set('core.delay', () => new Promise(resolve => {release = resolve;}));
  const client = createClient(native.transport, {pollIntervalMs: 5, autoUpdateIntervalMs: 0});
  try {
    await client.initialize(); const initial = observed;
    const delay = client.command('testDelay', {node: 'Test'});
    const deadline = Date.now() + 2_000;
    while (observed <= initial + 1 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(client.getState().busy.testDelay, true);
    assert.ok(observed > initial + 1);
    assert.equal(client.getState().core.up, observed * 10);
    assert.equal(client.getState().core.memory, observed * 1024);
    release({delay: 10}); await delay;
  } finally {client.dispose();}
});

test('出口查询晚于模式变化时丢弃旧出口，合法结果只展示真实返回 IP', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0}); await client.initialize();
  let release!: (value: unknown) => void;
  native.overrides.set('core.egress', () => new Promise(resolve => {release = resolve;}));
  const pending = client.command('loadEgress', {group: 'Proxy'});
  native.setCore({...INITIAL_CORE, mode: 'direct'}); await client.command('refreshSnapshot');
  release({status: 'ok', ip: '192.0.2.1', mode: 'rule', kind: 'proxy', cached: false}); await pending;
  assert.equal(client.getState().egress, undefined);
  const running = {...INITIAL_CORE, state: 'running' as const, generation: 1, revision: 'same-version', groups: [{name: 'Proxy', type: 'Selector', now: 'A', all: ['A', 'B']}]};
  native.setCore(running); await client.command('refreshSnapshot');
  const oldSelection = client.command('loadEgress', {group: 'Proxy'});
  native.setCore({...running, groups: [{...running.groups[0], now: 'B'}]}); await client.command('refreshSnapshot');
  release({status: 'ok', ip: '192.0.2.3', mode: 'rule', kind: 'proxy', group: 'Proxy', cached: false}); await oldSelection;
  assert.equal(client.getState().egress, undefined);
  native.setCore({...running, mode: 'direct'}); await client.command('refreshSnapshot');
  native.overrides.set('core.egress', () => ({status: 'ok', ip: '192.0.2.2', mode: 'direct', kind: 'direct', cached: true}));
  await client.command('loadEgress');
  assert.equal(client.getState().egress?.ip, '192.0.2.2');
  assert.equal(native.calls.some(item => item.method === 'core.stop' || item.method === 'core.start'), false);
});

test('最终订阅的独立检查不保存、不替换候选，也不停止或重建活动连接', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0}); await client.initialize();
  await client.command('addProfile', {content: CONFIG}); const profile = client.getState().profiles[0];
  await client.command('start');
  const writes = native.calls.filter(item => item.method === 'storage.set').length;
  await client.command('validateProfileConfig', {id: profile.id, content: CONFIG.replace('example.com', 'other.example.com')});
  assert.equal(client.getState().profileValidation?.valid, true);
  assert.equal(client.getState().profiles[0].config, profile.config); assert.equal(client.getState().pendingActivation, undefined);
  await client.command('validateProfileConfig', {id: profile.id, content: 'proxies: [broken'});
  assert.equal(client.getState().profileValidation?.valid, false);
  assert.match(client.getState().profileValidation?.error || '', /YAML/);
  assert.equal(native.calls.filter(item => item.method === 'storage.set').length, writes);
  assert.equal(native.calls.filter(item => item.method === 'core.start').length, 1);
  assert.equal(native.calls.filter(item => item.method === 'core.stop').length, 0);
});

test('原生编辑器独立串行、无全文读取保留内容，旧会话慢回复和关闭不能覆盖新文档', async () => {
  const native = nativeMock(), rect = {x: 0, y: 30, width: 800, height: 600};
  native.overrides.set('editor.open', payload => ({session: payload.session, version: 0}));
  native.overrides.set('editor.read', payload => ({session: payload.session, version: 0}));
  native.overrides.set('editor.close', payload => ({session: payload.session, closed: true}));
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await client.command('openEditor', {session: 'first', content: 'old config', readOnly: false, dark: true, rect});
  await client.command('readEditor', {session: 'first', version: 0});
  assert.equal(client.getState().editor?.content, 'old config');
  let release!: (value: unknown) => void;
  native.overrides.set('editor.read', () => new Promise(resolve => {release = resolve;}));
  const slow = client.command('readEditor', {session: 'first'});
  for (let i = 0; i < 20 && !release; i++) await new Promise(resolve => setTimeout(resolve, 1));
  const newer = client.command('openEditor', {session: 'second', content: 'new config', readOnly: true, dark: false, rect});
  const closeOld = client.command('closeEditor', {session: 'first'});
  await client.command('stop'); // 编辑器队列不占核心生命周期队列。
  release({session: 'first', version: 9, content: 'late old text'}); await Promise.all([slow, newer, closeOld]);
  assert.deepEqual(client.getState().editor, {session: 'second', version: 0, content: 'new config'});
  assert.equal(native.calls.some(item => item.method === 'core.start'), false);
  assert.equal(native.calls.some(item => item.method === 'storage.set'), false);
  native.overrides.set('editor.read', payload => ({session: payload.session, version: 0}));
  await client.command('readEditor', {session: 'second'});
  assert.match(client.getState().error || '', /最新全文/);
  assert.equal(client.getState().editor?.content, 'new config');
  await client.command('closeEditor', {session: 'second'}); assert.equal(client.getState().editor, undefined);
});

test('附加覆盖只允许固定字段，保留 false/0/空继承，平台控制与修改系统时间被拒绝', async () => {
  const native = nativeMock();
  native.overrides.set('settings.get', () => SETTINGS);
  native.overrides.set('settings.set', payload => ({settings: {...SETTINGS, ...payload.patch as object}, requiresReconnect: false}));
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await client.command('saveSettings', {patch: {overrides: {'disable-keep-alive': false, 'keep-alive-idle': 0, hosts: {}, sniffer: null}}});
  assert.equal(client.getState().error, undefined);
  assert.equal(client.getState().settings?.overrides?.['disable-keep-alive'], false);
  assert.equal(client.getState().settings?.overrides?.['keep-alive-idle'], 0);
  const writes = native.calls.filter(item => item.method === 'settings.set').length;
  for (const overrides of [{'bind-address': '0.0.0.0'}, {'proxies': []}, {ntp: {'write-to-system': true}}]) {
    await client.command('saveSettings', {patch: {overrides}}); assert.ok(client.getState().error);
  }
  assert.equal(native.calls.filter(item => item.method === 'settings.set').length, writes);
  assert.equal(native.calls.some(item => item.method === 'core.stop' || item.method === 'core.start'), false);
});

test('Base64 通用订阅的 UTF-8 原文和实际节点在首次导入、旧数据读取、刷新后均一致', async () => {
  const original = '\uFEFF# 分享链接\r\n' + 'hysteria2://test-only@edge.invalid:443?insecure=1&sni=cert.invalid#香港\r\n'
    + 'anytls://test-only@edge.invalid:443?sni=cert.invalid#大阪\r\n';
  const base64 = Buffer.from(original).toString('base64url').replace(/(.{20})/g, '$1\r\n');
  const native = nativeMock();
  const initial = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async () => new Response(base64)});
  await initial.initialize();
  await initial.command('addProfile', {url: 'https://example.invalid/sub'});
  const profile = initial.getState().profiles[0];
  assert.equal(profile.rawContent, original);
  assert.match(profile.config, /香港/);
  assert.match(profile.config, /大阪/);
  assert.equal(initial.getState().noticeLevel, undefined);
  initial.dispose();

  const legacy = nativeMock({version: 1, profiles: [{...profile, rawContent: base64}], activeProfileId: profile.id});
  legacy.setStored(PREFERENCES_KEY, {version: 1, preferences: {...initialPreferences(), updateSubscriptionsOnStartup: false}});
  const client = createClient(legacy.transport, {platform: 'linux', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await client.initialize();
  try {
    await client.command('viewProfile', {id: profile.id, kind: 'raw'});
    assert.equal(client.getState().profileDocument?.content, original);
    let directStatus = 502;
    legacy.overrides.set('core.subscriptionDownload', ({route}) => (route === 'direct' && directStatus !== 200) || directStatus === 403
      ? {status: directStatus} : {status: 200, text: base64, headers: {'profile-title': 'base64:' + Buffer.from('真实元数据').toString('base64')}});
    const routes = () => legacy.calls.filter(v => v.method === 'core.subscriptionDownload').map(v => v.payload.route);
    await client.command('refreshProfile', {id: profile.id});
    assert.deepEqual(routes(), ['direct', 'system-proxy']);
    assert.ok(legacy.calls.filter(call => call.method === 'core.subscriptionDownload').every(call =>
      call.payload.userAgent === `mihomo.nodex/Linux/${NODEX_VERSION} (clash.meta)`));
    assert.equal(client.getState().profiles[0].name, '真实元数据');
    assert.equal(client.getState().profiles[0].rawContent, original);
    directStatus = 200;
    await client.command('refreshProfile', {id: profile.id});
    assert.deepEqual(routes(), ['direct', 'system-proxy', 'direct']);
    directStatus = 403;
    await client.command('refreshProfile', {id: profile.id});
    assert.deepEqual(routes(), ['direct', 'system-proxy', 'direct', 'direct', 'system-proxy']);
    assert.equal(client.getState().error, '更新订阅失败\n直连：服务器拒绝访问（HTTP 403）\n系统代理：服务器拒绝访问（HTTP 403）');
    assert.equal(client.getState().profiles[0].rawContent, original);
  } finally {client.dispose();}
});

test('导入远程订阅首选直连，失败后用系统代理并为跳转地址重新解析路由', async () => {
  for (const originalStatus of [200, 401, 403, 502]) {
    const native = nativeMock();
    const source = 'https://example.invalid/sub';
    const moved = 'https://other.invalid/final';
    native.overrides.set('core.subscriptionDownload', ({url, route}) => {
      if (route === 'direct') return {status: originalStatus, text: CONFIG, headers: {}};
      if (originalStatus === 401) return {status: 401};
      if (url === source) return {status: 302, redirect: moved};
      return {status: 200, text: CONFIG, headers: {}};
    });
    const client = createClient(native.transport, {platform: 'windows', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
    try {
      await client.initialize();
      await client.command('addProfile', {url: source});
      assert.deepEqual(native.calls.filter(({method}) => method === 'core.subscriptionDownload').map(({payload}) => [payload.url, payload.route]),
        [[source, 'direct'], ...(originalStatus === 200 ? [] : [[source, 'system-proxy']]),
          ...(originalStatus === 403 || originalStatus === 502 ? [[moved, 'system-proxy']] : [])]);
      assert.equal(client.getState().profiles.length, originalStatus === 401 ? 0 : 1);
      if (originalStatus === 401) {
        assert.match(client.getState().error!, /401/);
        assert.equal(client.getState().alerts?.at(-1)?.message, client.getState().error);
      } else assert.deepEqual(client.getState().alerts ?? [], []);
    } finally {client.dispose();}
  }
});

test('远程订阅拉取失败弹窗标明各路由的原因且不暴露订阅令牌', async () => {
  const secretUrl = 'https://example.invalid/sub/private-token';
  for (const direct of [
    {code: 'SUBSCRIPTION_TIMEOUT', message: `超时：${secretUrl}`, reason: '请求超时', hint: ''},
    {code: 'SUBSCRIPTION_NETWORK', message: 'DNS 解析失败', reason: 'DNS 解析失败', hint: '\n请检查订阅域名，或切换网络后重试。'},
    {code: 'SUBSCRIPTION_NO_DNS', message: secretUrl, reason: '物理网络没有提供可用的 DNS 解析结果', hint: '\n请检查订阅域名，或切换网络后重试。'},
  ]) {
    const native = nativeMock();
    const realInvoke = native.transport.invoke;
    native.transport.invoke = async (method, raw) => {
      if (method !== 'core.subscriptionDownload') return realInvoke(method, raw);
      const error = JSON.parse(raw).route === 'direct' ? {code: direct.code, message: direct.message}
        : {code: 'SUBSCRIPTION_NO_SYSTEM_PROXY', message: `无代理：${secretUrl}`};
      return JSON.stringify({ok: false, error});
    };
    const client = createClient(native.transport, {platform: 'windows', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
    try {
      await client.initialize();
      await client.command('addProfile', {url: secretUrl});
      const alerts = client.getState().alerts ?? [];
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0].message, `拉取订阅失败\n直连：${direct.reason}\n系统代理：该订阅地址没有可用的系统代理${direct.hint}`);
      assert.equal(alerts[0].level, 'error');
      assert.equal(client.getState().profiles.length, 0);
    } finally {client.dispose();}
  }
});

test('服务器返回空订阅时显示可操作的失败原因', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async () => new Response('')});
  try {
    await client.initialize();
    await client.command('addProfile', {url: 'https://example.invalid/sub'});
    assert.match(client.getState().alerts?.at(-1)?.message ?? '', /订阅内容为空/);
  } finally {client.dispose();}
});

test('兼容协商不可用时可保留完整原始通用订阅，但拒绝响应不能转作授权成功', async () => {
  const raw = 'hy2://test-only@edge.invalid:443#分组';
  for (const status of [404, 403]) {
    const native = nativeMock();
    const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async input =>
      new URL(String(input)).searchParams.has('format') ? new Response('', {status})
        : new Response(Buffer.from(raw).toString('base64'), {headers: {'api-type': 'fboard', 'profile-title': 'base64:' + Buffer.from('分组 A').toString('base64')}})});
    try {
      await client.initialize(); await client.command('addProfile', {url: 'https://example.invalid/sub'});
      if (status === 404) {
        assert.equal(client.getState().profiles[0].rawContent, raw);
        assert.equal(client.getState().profiles[0].name, '分组 A');
      } else {
        assert.equal(client.getState().profiles.length, 0);
        assert.match(client.getState().error!, /403/);
      }
    } finally {client.dispose();}
  }
});

test('同一站点的 401 迟到时，切换用户或同用户重新登录都不能重放旧操作', async () => {
  for (const id of [1, 2]) {
    let session: AccountSession | undefined = {...SESSION};
    let reply!: (value: Response) => void;
    let requests = 0;
    const api = new FBoardApi({getSession: () => session, setSession: async value => {session = value;}}, {
      fetch: async () => ++requests === 1 ? new Promise<Response>(resolve => {reply = resolve;}) : ok({}),
    });
    const pending = api.request('/api/user/orders', {request_id: 'old'});
    await api.acceptLogin(SESSION.baseUrl, {access_token: 'other', refresh_token: 'other-token', user: {id}, expires_at: SESSION.expiresAt});
    reply(error(401));
    await assert.rejects(pending, /旧账户响应/);
    assert.equal(requests, 1);
    assert.equal(session?.accessToken, 'other');
  }
});

test('旧账户正在续签时，新账户的续签独立执行且旧响应不覆盖新令牌', async () => {
  let session: AccountSession | undefined = {...SESSION, expiresAt: '2000-01-01T00:00:00Z'};
  let reply!: (value: Response) => void;
  const issued = (id: number) => ({access_token: 'new-' + id, refresh_token: 'rotated-' + id, user: {id}, expires_at: SESSION.expiresAt});
  const api = new FBoardApi({getSession: () => session, setSession: async value => {session = value;}}, {
    fetch: async (url, init) => {
      if (!String(url).endsWith('/refresh')) return ok({id: 2});
      if (JSON.parse(String(init?.body)).refresh_token === SESSION.refreshToken) return new Promise<Response>(resolve => {reply = resolve;});
      return ok(issued(2));
    },
  });
  const pending = api.request('/api/user/account');
  await api.acceptLogin(SESSION.baseUrl, {...issued(2), refresh_token: 'fresh', expires_at: '2000-01-01T00:00:00Z'});
  const next = api.request('/api/user/account');
  reply(ok(issued(1)));
  await assert.rejects(pending, /旧续签响应/);
  assert.deepEqual(await next, {id: 2});
  assert.equal(session?.accessToken, 'new-2');
});

test('独立节点选择记录跨重启恢复，全量更新后旧记录和损坏记录均不再生效', async () => {
  const native = nativeMock();
  const create = () => createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, separateSelections: true});
  const key = 'nodex.client.v1.selection';
  let client = create();
  try {
    await client.initialize();
    const config = CONFIG.replace('proxy-groups:', '  - {name: B, type: ss, server: b.example, port: 443, cipher: aes-128-gcm, password: test}\nproxy-groups:').replace('[test-node]', '[test-node, B]');
    await client.command('addProfile', {content: config});
    const main = native.stored();
    await client.command('selectProxy', {group: 'Proxy', node: 'B'});
    await Promise.all([client.command('setNodeSortMode', {mode: 'delay'}), client.command('setNodeDisplayMode', {mode: 'compact'})]);
    assert.equal(native.stored(), main);
    const saved = native.stored(key);
    assert.doesNotMatch(JSON.stringify(saved), /example|config|password/);
    client.dispose();
    client = create();
    await client.initialize();
    assert.equal(client.getState().profilePreview?.groups[0].now, 'B');
    assert.equal(client.getState().nodeSortMode, 'delay');
    assert.equal(client.getState().nodeDisplayMode, 'compact');
    await client.command('setNodeSortMode', {mode: 'name'});
    await client.command('setTheme', {theme: 'dark'});
    assert.notEqual(native.stored(), main);
    for (const stale of [saved, {version: 1, generation: 'bad'}, null]) {
      native.setStored(key, stale);
      client.dispose();
      client = create();
      await client.initialize();
      assert.equal(client.getState().profilePreview?.groups[0].now, 'B');
      assert.equal(client.getState().nodeSortMode, 'name');
    }
  } finally {client.dispose();}
});

test('完整模式回执免二次读取，过期的 DNS 结果不会进入下一代内核', async () => {
  const native = nativeMock();
  native.setCore({...INITIAL_CORE, state: 'running', generation: 1, instanceId: 'host', revision: 'r'});
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('refreshSnapshot');
    native.calls.length = 0;
    native.overrides.set('core.mode', ({mode}) => {
      native.setCore({...native.getCore(), mode: mode as CoreSnapshot['mode']});
      return native.getCore();
    });
    for (const mode of ['global', 'direct', 'rule']) {
      await client.command('setMode', {mode});
      assert.equal(client.getState().core.mode, mode);
    }
    assert.equal(native.calls.filter(c => c.method === 'core.snapshot').length, 0);
    assert.deepEqual(native.calls.filter(c => c.method === 'core.mode').map(c => c.payload.expectedGeneration), [1, 1, 1]);
    let respond!: () => void;
    const wait = new Promise<void>(resolve => {respond = resolve;});
    native.overrides.set('dns.query', async () => {
      await wait;
      return {domain: 'example.invalid', type: 'A', initiator: 'manual', time: '2026-12-01T00:00:00Z', cached: false, answers: ['192.0.2.1'], delay: 5};
    });
    const query = () => client.command('queryDns', {domain: 'example.invalid', type: 'A'});
    const late = query();
    await new Promise(resolve => setImmediate(resolve));
    native.setCore({...native.getCore(), generation: 2});
    await client.command('refreshSnapshot');
    respond();
    await late;
    assert.equal(client.getState().dnsResult, undefined);
    await query();
    assert.deepEqual(client.getState().dnsResult?.answers, ['192.0.2.1']);
    native.setCore({...native.getCore(), profileId: 'other'});
    await client.command('refreshSnapshot');
    assert.equal(client.getState().dnsResult, undefined);
  } finally {client.dispose();}
});

test('隐藏后恢复立即采样，增量仅在同一个实例和订阅版本复用节点', async () => {
  const native = nativeMock();
  native.setCore({...INITIAL_CORE, instanceId: 'first', state: 'running', topologyVersion: 'v1', nodes: [{name: 'A', type: 'ss'}]});
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('refreshSnapshot');
    const initial = client.getState().core.nodes;
    native.overrides.set('core.snapshot', payload => payload.knownTopologyVersion ?
      {...native.getCore(), up: 88, nodes: [], groups: [], topologyUnchanged: true} : native.getCore());
    native.calls.length = 0;
    async function restore(page: string) {
      await client.command('setViewActivity', {visible: false});
      await client.command('setViewActivity', {visible: true, page});
      await new Promise(resolve => setImmediate(resolve));
    }
    await restore('profiles');
    assert.equal(client.getState().core.nodes, initial);
    assert.equal(client.getState().core.up, 88);
    assert.equal(native.calls.find(item => item.method === 'core.snapshot')?.payload.omitConnections, true);
    native.setCore({...native.getCore(), instanceId: 'second', nodes: [{name: 'B', type: 'ss'}]});
    await restore('home');
    assert.equal(client.getState().core.nodes[0].name, 'B');
    const reads = native.calls.filter(item => item.method === 'core.snapshot');
    assert.equal(reads[1].payload.omitConnections, false);
    assert.equal(reads[2].payload.knownTopologyVersion, undefined);
  } finally {client.dispose();}
});

test('全部更新优先当前订阅，并发下载上限为三，同一配置复用校验，运行代次变化重新校验', async () => {
  const profiles = Array.from({length: 9}, (_, i) => ({...resumeProfile, kind: 'subscription', id: 's' + i, url: 'https://example.invalid/' + i}));
  const native = nativeMock({version: 1, profiles, activeProfileId: 's8'});
  const instanceId = 'runtime';
  native.setCore({...INITIAL_CORE, generation: 1, instanceId});
  native.setStored(PREFERENCES_KEY, {version: 1, preferences: {...initialPreferences(), updateSubscriptionsOnStartup: false}});
  native.overrides.set('settings.sync', payload => ({instanceId, settings: payload.settings, requiresReconnect: false, validationLevel: 'full'}));
  let active = 0, peak = 0;
  const order: unknown[] = [];
  native.overrides.set('core.subscriptionDownload', async ({url}) => {
    order.push(url);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    --active;
    return {status: 200, text: CONFIG, headers: {}};
  });
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await client.command('refreshSnapshot');
    const validations = () => native.calls.filter(item => item.method === 'core.validate').length;
    await client.command('refreshAllProfiles');
    assert.equal(peak, 3);
    assert.equal(order[0], profiles[8].url);
    assert.equal(order.length, 9);
    assert.equal(validations(), 9);
    await client.command('refreshAllProfiles');
    assert.equal(validations(), 9);
    native.setCore({...native.getCore(), generation: 2});
    await client.command('refreshSnapshot');
    await client.command('refreshAllProfiles');
    assert.equal(validations(), 18);
  } finally {client.dispose();}
});

test('订阅流量更新仅写小记录，重启恢复，账号能力撤销必须落主配置', async () => {
  const native = nativeMock();
  const create = () => createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, separateSelections: true});
  let upload = 1, expose = true;
  native.overrides.set('core.subscriptionDownload', () => ({
    status: 200, text: CONFIG, headers: {
      'subscription-userinfo': 'upload=' + upload + '; download=1024; total=4096',
      ...(expose ? {'api-type': 'fboard', 'api-url': 'https://panel.example'} : {}),
    },
  }));
  let client = create();
  try {
    await client.initialize();
    await client.command('saveSettings', {patch: {updateSubscriptionsOnStartup: false}});
    await client.command('addProfile', {url: 'https://example.invalid/source'});
    const main = native.stored();
    const id = client.getState().activeProfileId;
    upload = 44;
    await client.command('refreshProfile', {id});
    assert.equal(client.getState().profiles[0].upload, 44);
    assert.equal(native.stored(), main);
    await client.command('setNodeSortMode', {mode: 'delay'});
    assert.doesNotMatch(JSON.stringify(native.stored('nodex.client.v1.selection')), /password|panel\.example|source/);
    client.dispose();
    client = create();
    await client.initialize();
    assert.equal(client.getState().profiles[0].upload, 44);
    assert.equal(client.getState().profiles[0].apiType, 'fboard');
    expose = false;
    await client.command('refreshProfile', {id});
    assert.notEqual(native.stored(), main);
    assert.equal(client.getState().profiles[0].apiType, undefined);
    client.dispose();
    client = create();
    await client.initialize();
    assert.equal(client.getState().profiles[0].apiUrl, undefined);
    assert.equal(client.getState().nodeSortMode, 'delay');
  } finally {client.dispose();}
});


test('纯切换当前订阅只写选择记录，停核和热切换均可跨重启恢复，删除订阅后旧选择失效', async () => {
  const native = nativeMock();
  const create = () => createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, separateSelections: true});
  let client = create();
  try {
    await client.initialize();
    for (const name of ['A', 'B']) await client.command('addProfile', {content: CONFIG, name});
    const [a, b] = client.getState().profiles;
    const main = native.stored();
    await client.command('activateProfile', {id: b.id});
    assert.equal(client.getState().activeProfileId, b.id);
    assert.equal(native.stored(), main);
    client.dispose();
    client = create();
    await client.initialize();
    assert.equal(client.getState().activeProfileId, b.id);
    await client.command('start');
    assert.equal(client.getState().core.state, 'running');
    const connected = native.stored();
    await client.command('activateProfile', {id: a.id});
    assert.equal(client.getState().activeProfileId, a.id);
    assert.equal(native.stored(), connected);
    const choice = native.stored('nodex.client.v1.selection');
    await client.command('stop');
    client.dispose();
    client = create();
    await client.initialize();
    assert.equal(client.getState().activeProfileId, a.id);
    await client.command('removeProfile', {id: a.id, confirm: true});
    native.setStored('nodex.client.v1.selection', choice);
    client.dispose();
    client = create();
    await client.initialize();
    assert.equal(client.getState().activeProfileId, b.id);
  } finally {client.dispose();}
});

test('后台恢复时独立消费新链接，不依赖下一次定时采样', async () => {
  const native = nativeMock();
  native.overrides.set('links.poll', () => []);
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.initialize();
    await new Promise(resolve => setImmediate(resolve));
    native.calls.length = 0;
    await client.command('setViewActivity', {visible: false});
    assert.equal(native.calls.some(item => item.method === 'links.poll'), false);
    await client.command('setViewActivity', {visible: true});
    await client.command('setViewActivity', {visible: true});
    assert.equal(native.calls.filter(item => item.method === 'links.poll').length, 1);
  } finally {client.dispose();}
});


test('流量统计按需下发区间和页码，兼容原汇总并拒绝无效的应用明细', async () => {
  const native = nativeMock();
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  const summary = {retentionDays: 7, today: '2026-12-15', rows: [{date: '2026-12-15', upload: 33, download: 22}]};
  const breakdown = {kind: 'app', days: 1, page: 1, pageSize: 10, total: 1,
    rows: [{name: 'com.example.demo', label: '示例', upload: 33, download: 22}]};
  try {
    await client.initialize();
    native.overrides.set('traffic.get', () => summary);
    assert.deepEqual(await client.readTrafficStatistics!([]), summary);
    assert.deepEqual(native.calls.filter(call => call.method === 'traffic.get').at(-1)?.payload, {profileIds: []});
    native.overrides.set('traffic.get', () => ({...summary, breakdown}));
    const data = await client.readTrafficStatistics!(['test'], {days: 1, page: 1});
    assert.deepEqual(data.breakdown, breakdown);
    assert.deepEqual(native.calls.filter(call => call.method === 'traffic.get').at(-1)?.payload, {profileIds: ['test'], days: 1, page: 1});
    native.overrides.set('traffic.get', () => ({...summary, breakdown: {...breakdown, rows: [{name: 'invalid', upload: -1, download: 1}]}}));
    await assert.rejects(client.readTrafficStatistics!(['test'], {days: 1, page: 1}), /明细格式无效/);
  } finally {client.dispose();}
});
