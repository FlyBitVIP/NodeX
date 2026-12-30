import assert from 'node:assert/strict';
import test from 'node:test';
import type {SubscriptionProfile} from '@nodex/contracts';
import {profilePreview} from '../src/preview';
import {previewChainSelections} from '../src/preview-delay';
import {compiledProxyChains, proxyChainSources, readStoredProxyChains, subscriptionProxyChains} from '../src/proxy-chains';

const entry = {name: '东京入口', type: 'ss', server: 'entry.example', port: 443};
const exit = {name: '洛杉矶出口', type: 'socks5', server: 'exit.example', port: 443, 'dialer-proxy': '订阅原入口'};
const sourceGroup = {name: '手动入口', type: 'select', proxies: [entry.name, 'DIRECT']};
const chain = {id: 'first', name: '东京到洛杉矶', firstHop: sourceGroup.name, exit: exit.name, enabled: true};

test('识别订阅内的只读链路，并遵循内联代理集合的拨号覆盖顺序', () => {
  const data = {proxies: [entry, exit], 'proxy-providers': {
    inline: {type: 'inline', 'dialer-proxy': entry.name, payload: [{...exit, name: '继承集合入口'}]},
    override: {type: 'inline', 'dialer-proxy': entry.name,
      override: {'dialer-proxy': sourceGroup.name, 'additional-prefix': '前缀-'}, payload: [{...exit, name: '覆盖入口'}]},
    clear: {type: 'inline', 'dialer-proxy': entry.name,
      override: {'dialer-proxy': ''}, payload: [{...exit, name: '无入口'}]},
    remote: {type: 'http', 'dialer-proxy': entry.name},
  }};
  const imported = subscriptionProxyChains(data);
  assert.deepEqual(imported, [
    {name: exit.name, firstHop: '订阅原入口'},
    {name: '继承集合入口', firstHop: entry.name},
    {name: '前缀-覆盖入口', firstHop: sourceGroup.name},
  ]);
  assert.throws(() => readStoredProxyChains(imported), /名称、入口或出口无效/);
});

test('停核预览保留订阅和本地链式节点的入口协议，按当前策略组选择解析', () => {
  const profile: SubscriptionProfile = {id: 'current', revision: 'one', createdAt: '2026-11-30T00:00:00Z', kind: 'subscription', name: '测试订阅',
    config: `
proxies:
  - {name: A, type: anytls, server: entry.test, port: 443, password: test}
  - {name: B, type: http, server: alternate.test, port: 8080}
  - {name: RemoteChain, type: socks5, server: exit.test, port: 1080, dialer-proxy: Front}
proxy-groups:
  - {name: Front, type: select, proxies: [A, B]}
  - {name: Auto, type: url-test, proxies: [A, B]}
proxy-providers:
  Provided:
    type: inline
    dialer-proxy: Auto
    payload: [{name: ProvidedChain, type: socks5, server: exit.test, port: 1081}]
  Cleared:
    type: inline
    override: {dialer-proxy: ''}
    payload: [{name: Plain, type: socks5, server: exit.test, port: 1082, dialer-proxy: A}]
rules: ['MATCH,Front']
`,
    proxyChains: [{id: 'local', name: 'LocalChain', firstHop: 'External', firstHopProfileId: 'other', exit: '', enabled: true,
      customExit: {type: 'socks5', server: 'exit.test', port: 1083}}],
  };
  const other: SubscriptionProfile = {...profile, id: 'other', proxyChains: undefined,
    config: 'proxies: [{name: External, type: trojan, server: entry.test, port: 443, password: test}]'};
  const initial = profilePreview(profile, {}, [other]);
  assert.deepEqual(previewChainSelections(initial), {chainSelections: {Front: 'A'}});
  const nodes = new Map(initial.nodes.map(node => [node.name, node]));
  assert.equal(nodes.get('RemoteChain')?.dialerProxy, 'Front');
  assert.equal(nodes.get('RemoteChain')?.dialerProtocol, 'anytls');
  assert.equal(nodes.get('ProvidedChain')?.dialerProtocol, 'URLTest');
  assert.equal(nodes.get('Plain')?.dialerProxy, undefined);
  assert.equal(nodes.get('LocalChain')?.dialerProtocol, 'trojan');
  assert.deepEqual(initial.localChainNames, ['LocalChain']);
  assert.ok(initial.internalProxyNames?.length);
  assert.ok(initial.internalProxyNames.every(name => !nodes.has(name)));
  const changed = profilePreview(profile, {Front: 'B', Auto: 'A'}, [other]);
  assert.deepEqual(previewChainSelections(changed), {chainSelections: {Front: 'B', Auto: 'A'}});
  const selected = changed.nodes;
  assert.equal(selected.find(node => node.name === 'RemoteChain')?.dialerProtocol, 'http');
  assert.equal(selected.find(node => node.name === 'ProvidedChain')?.dialerProtocol, 'anytls');
});

test('链式代理作为普通内核节点加入手动组，自动组仍只使用原订阅节点', () => {
  const auto = {name: '自动选择', type: 'url-test', 'include-all': true, filter: '(?i)东京', use: ['不生效的集合名']};
  const providerOnly = {name: '仅代理集合', type: 'fallback', 'include-all-providers': true, 'include-all-proxies': false};
  const normal = {name: '选出口', type: 'select', proxies: [entry.name]};
  const data = {proxies: [entry, exit], 'proxy-groups': [sourceGroup, auto, providerOnly, normal], rules: ['MATCH,选出口'],
    'proxy-providers': {外部: {type: 'http', url: 'https://example.com/proxies.yaml'}}};
  const initial = JSON.stringify(data);
  const result = compiledProxyChains(data, [chain]);
  assert.equal(JSON.stringify(data), initial);
  assert.deepEqual(result.targets, [chain.name]);
  assert.deepEqual(result.proxies, [entry, exit, {...exit, name: chain.name, 'dialer-proxy': sourceGroup.name}]);
  assert.deepEqual(result.providers, {});
  assert.equal(result.groups[0], sourceGroup);
  assert.equal(result.groups[2], providerOnly);
  assert.deepEqual(result.groups[1], {...auto, filter: '\\A(?!(?:东京到洛杉矶)\\z)[\\s\\S]*?(?:(?i)东京)'});
  assert.deepEqual(result.groups[3], {...normal, proxies: [...normal.proxies, chain.name]});
  assert.deepEqual(result.groups[4], {name: 'GLOBAL', type: 'select', proxies: [
    'DIRECT', 'REJECT', entry.name, exit.name, sourceGroup.name, auto.name, providerOnly.name, normal.name, chain.name,
  ]});
  assert.deepEqual(result.normalizedGroups, [auto.name, normal.name, 'GLOBAL']);
  assert.equal(result.fallbackRule, undefined);
  assert.equal(result.syntheticGlobal, true);
});

test('订阅 ID 区分同名节点，跨订阅入口保留原拨号依赖，出口使用所选入口', () => {
  const original = {proxies: [{name: '同名', type: 'http', server: 'host-original.test', port: 8081}],
    'proxy-groups': [{name: '选节点', type: 'select', 'include-all-proxies': true}], rules: ['MATCH,选节点']};
  const first = {proxies: [
    {name: '同名', type: 'socks5', server: 'host-entry.test', port: 1080, username: '入口用户', 'dialer-proxy': '远端前置'},
    {name: '远端前置', type: 'http', server: 'host-relay.test', port: 8080},
  ]};
  const last = {'proxy-providers': {候选: {type: 'inline', payload: [
    {name: '同名', type: 'http', server: 'host-exit.test', port: 8888, tls: true, 'dialer-proxy': '不应沿用'},
  ]}}};
  const ref = {...chain, name: '跨订阅链', firstHop: '同名', firstHopProfileId: 'first', exit: '同名', exitProfileId: 'last'};
  const output = compiledProxyChains(original, [ref], {profileId: 'here', sourceProfiles: new Map<string, Record<string, unknown>>([['first', first], ['last', last]])});
  assert.deepEqual(proxyChainSources(last), {firstHops: ['同名'], exitNodes: ['同名']});
  assert.equal(output.hiddenProxyNames.length, 2);
  const [relay, imported, compiled] = output.proxies.slice(1);
  assert.deepEqual([relay.name, imported.name], output.hiddenProxyNames);
  assert.equal(relay.server, 'host-relay.test');
  assert.equal(imported.server, 'host-entry.test');
  assert.equal(imported['dialer-proxy'], relay.name);
  assert.deepEqual(compiled, {name: '跨订阅链', type: 'http', server: 'host-exit.test', port: 8888, tls: true, 'dialer-proxy': imported.name});
  assert.deepEqual(output.groups[0].proxies, ['同名', '跨订阅链']);
  assert.ok(!output.hiddenProxyNames.some(name => (output.groups[1].proxies as string[]).includes(name)));
});

test('纯代理集合选择组将链式候选追加到底部，自动组不纳入生成的集合', () => {
  const selector = {name: '纯集合选择', type: 'select', use: ['Existing'], filter: '(?i)普通'};
  const automatic = {name: '自动回退', type: 'fallback', 'include-all': true};
  const data = {proxies: [entry, exit], 'proxy-groups': [sourceGroup, selector, automatic],
    'proxy-providers': {Existing: {type: 'inline', payload: [{...entry, name: '普通节点'}]}}, rules: ['MATCH,纯集合选择']};
  const output = compiledProxyChains(data, [chain]);
  const generated = 'nodex-chain-choices-1';
  assert.deepEqual(output.groups[1], {...selector, 'include-all': false, 'include-all-proxies': false,
    'include-all-providers': false, use: ['Existing', generated], filter: '(?i)普通\x60\\A(?:东京到洛杉矶)\\z'});
  assert.deepEqual(output.providers[generated], {type: 'inline', payload: [output.proxies.at(-1)]});
  assert.deepEqual(output.groups[2], {...automatic, 'include-all': false, 'include-all-proxies': true,
    'include-all-providers': false, use: ['Existing'], filter: '\\A(?!(?:东京到洛杉矶)\\z)'});
});

test('手动 HTTP 与 SOCKS5 出口解析地址和凭据，IPv6 存为无方括号主机', () => {
  const data = {proxies: [entry]};
  const custom = {type: 'socks5' as const, server: '[2001:db8::1]', port: 1080, username: 'user', password: 'example-secret'};
  const newChain = {...chain, firstHop: entry.name, exit: '', customExit: custom};
  const [{customExit}] = readStoredProxyChains([newChain]);
  assert.equal(customExit?.server, '2001:db8::1');
  const result = compiledProxyChains(data, [newChain]);
  assert.deepEqual(result.proxies.at(-1), {...customExit, name: chain.name, 'dialer-proxy': entry.name});
  assert.equal(result.fallbackRule, 'MATCH,链式代理');
  assert.deepEqual(result.groups[0], {name: '链式代理', type: 'select', proxies: ['DIRECT', entry.name, chain.name]});
  const http = {...newChain, customExit: {type: 'http' as const, server: 'proxy.example', port: 8080}};
  assert.equal(compiledProxyChains(data, [http]).proxies.at(-1)?.type, 'http');
  for (const changed of [{port: 65536}, {server: 'http://example.test'}, {server: '[1234:::1]'}, {username: ''}, {type: 'http', username: 'first:last'}]) {
    assert.throws(() => readStoredProxyChains([{...newChain, customExit: {...custom, ...changed}}]), /手动出口地址、端口或认证信息无效/);
  }
});

test('手动 HTTP 与 SOCKS5 前置只用于拨号，隐藏名称避开订阅重名，前置凭据互不覆盖', () => {
  const occupied = {...entry, name: 'nodex-chain-hop-1'};
  const data = {proxies: [occupied, exit], 'proxy-groups': [{name: '手动', type: 'select', 'include-all': true}]};
  const http = {type: 'http' as const, server: 'entry.test', port: 8080, username: 'first', password: 'one'};
  const socks = {type: 'socks5' as const, server: 'entry.test', port: 1080, username: 'second', password: 'two'};
  const a = {...chain, firstHop: '', customFirstHop: http};
  const b = {...chain, firstHop: '', customFirstHop: socks, id: 'second', name: '双手动', exit: '', customExit: http};
  const result = compiledProxyChains(data, [a, b]);
  assert.deepEqual(result.hiddenProxyNames, ['nodex-chain-hop-2', 'nodex-chain-hop-3']);
  const [first, second] = result.hiddenProxyNames;
  assert.deepEqual(result.proxies.slice(2), [
    {...http, name: first}, {...socks, name: second, udp: true},
    {...exit, name: a.name, 'dialer-proxy': first}, {...http, name: b.name, 'dialer-proxy': second},
  ]);
  assert.deepEqual(result.targets, [a.name, b.name]);
  for (const group of result.groups) {
    assert.ok(result.hiddenProxyNames.every(name => !(group.proxies as string[]).includes(name)));
  }
  assert.deepEqual(compiledProxyChains(data, [{...a, enabled: false}]).proxies, data.proxies);
});

test('手动前置与订阅引用互斥，配置无效或跨订阅出口丢失时不留下可拨号的前置节点', () => {
  const customFirstHop = {type: 'http' as const, server: 'example.test', port: 8080};
  const saved = {...chain, firstHop: '', customFirstHop, exitProfileId: 'other'};
  assert.throws(() => readStoredProxyChains([{...saved, firstHop: entry.name}]), /入口或出口无效/);
  assert.throws(() => readStoredProxyChains([{...saved, firstHopProfileId: 'old'}]), /入口或出口无效/);
  for (const bad of [null, {port: 0}, {type: 'https'}, {username: 'unpaired'}, {server: 'host:443'},
    {type: 'socks5', username: 'user', password: '长'.repeat(86)}]) {
    assert.throws(() => readStoredProxyChains([{...saved, customFirstHop: bad && {...customFirstHop, ...bad}}]), /手动前置/);
  }
  const ctx = {profileId: 'here', sourceProfiles: new Map([['other', {proxies: [exit]}]]), strict: false};
  const result = compiledProxyChains({}, [saved], ctx);
  assert.deepEqual(result.proxies[1], {...exit, name: saved.name, 'dialer-proxy': result.hiddenProxyNames[0]});
  ctx.sourceProfiles.clear();
  const missing = compiledProxyChains({}, [saved], ctx);
  assert.ok(missing.unavailable[saved.id]);
  assert.deepEqual(missing.proxies, []);
});

test('链式入口不能递归，兼容旧版的入口组和以另一条链作前置', () => {
  const two = {...chain, id: 'second', firstHop: chain.name, name: '二段链'};
  const data = {proxies: [entry, exit, {name: '伪直连', type: 'direct'}], 'proxy-groups': [sourceGroup]};
  assert.deepEqual(proxyChainSources(data, [chain, {...two, enabled: false}]),
    {firstHops: [entry.name, exit.name, sourceGroup.name, chain.name], exitNodes: [entry.name, exit.name]});
  const output = compiledProxyChains(data, [chain, two]);
  assert.deepEqual(output.targets, [chain.name, two.name]);
  assert.equal(output.proxies.at(-1)?.['dialer-proxy'], chain.name);
  assert.throws(() => compiledProxyChains(data, [{...chain, firstHop: two.name}, two]), /循环依赖/);
  const indirect = {...data, 'proxy-groups': [{...sourceGroup, proxies: [entry.name, two.name]}]};
  assert.throws(() => compiledProxyChains(indirect, [chain, two]), /循环依赖/);
  const existingDialer = {...data, proxies: [{...entry, 'dialer-proxy': chain.name}, exit]};
  assert.throws(() => compiledProxyChains(existingDialer, [chain]), /循环依赖/);
});

test('给多个选择组添加链式节点时，不引入跨组的间接循环', () => {
  const first = {name: '入口甲', type: 'select', proxies: [entry.name]};
  const second = {name: '入口乙', type: 'select', proxies: [entry.name]};
  const two = {...chain, id: 'second', name: '链乙', firstHop: second.name};
  const data = {proxies: [entry, exit], 'proxy-groups': [first, second], rules: ['MATCH,入口甲']};
  const result = compiledProxyChains(data, [{...chain, firstHop: first.name}, two]);
  assert.deepEqual(result.groups[0].proxies, [entry.name, two.name]);
  assert.deepEqual(result.groups[1].proxies, [entry.name]);
  const fallback = result.groups.find(group => group.name === '链式代理');
  assert.deepEqual(fallback?.proxies, ['DIRECT', entry.name, exit.name, chain.name, two.name]);
  assert.equal(result.fallbackRule, undefined);
});

test('检查 inline 代理集合的拨号依赖，拒绝无法锁定的动态分组', () => {
  const data = {proxies: [entry, exit], 'proxy-groups': [{name: sourceGroup.name, type: 'select', use: ['入口集合']}],
    'proxy-providers': {'入口集合': {type: 'inline', payload: [{name: '独立入口', type: 'ss', 'dialer-proxy': entry.name}]}}};
  assert.deepEqual(compiledProxyChains(data, [chain]).targets, [chain.name]);
  const baseProvider = data['proxy-providers']['入口集合'];
  const changed = (provider: Record<string, unknown>) => ({...data, 'proxy-providers': {'入口集合': provider}});
  assert.throws(() => compiledProxyChains(changed({...baseProvider, override: {'dialer-proxy': chain.name}}), [chain]), /循环依赖/);
  assert.throws(() => compiledProxyChains(changed({type: 'http', url: 'https://example.com/remote.yaml'}), [chain]), /动态代理集合/);
});

test('拒绝重复和冒名，订阅失效时跳过有关链式节点且不影响其他节点', () => {
  const data = {proxies: [entry, exit], 'proxy-groups': [sourceGroup]};
  assert.throws(() => readStoredProxyChains([chain, {...chain, id: 'duplicate'}]), /名称、入口或出口无效/);
  assert.throws(() => readStoredProxyChains([{...chain, name: 'DIRECT'}]), /名称、入口或出口无效/);
  assert.throws(() => readStoredProxyChains([{...chain, firstHop: chain.exit}]), /名称、入口或出口无效/);
  assert.throws(() => compiledProxyChains(data, [{...chain, name: entry.name}]), /名称冲突/);
  assert.throws(() => compiledProxyChains(data, [{...chain, firstHop: '移除入口'}]), /入口节点或分组不存在/);
  const duplicate = {...data, 'proxy-groups': [sourceGroup, {...sourceGroup, name: exit.name}]};
  assert.throws(() => compiledProxyChains(duplicate, [chain]), /出口需要唯一有效的订阅节点/);
  const gone = {...chain, id: 'gone', name: '失效的一条链', firstHopProfileId: 'deleted'};
  const dependent = {...chain, id: 'dependent', name: '依赖失效的一条链', firstHop: gone.name};
  const runtime = compiledProxyChains(data, [chain, gone, dependent], {profileId: 'valid', sourceProfiles: new Map(), strict: false});
  assert.deepEqual(runtime.targets, [chain.name]);
  assert.deepEqual(Object.keys(runtime.unavailable), [gone.id, dependent.id]);
  assert.deepEqual(compiledProxyChains(data, [{...gone, enabled: false}]), {
    groups: [sourceGroup], providers: {}, proxies: [entry, exit], targets: [], normalizedGroups: [], hiddenProxyNames: [], unavailable: {},
  });
});
