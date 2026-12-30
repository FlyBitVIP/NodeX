import assert from 'node:assert/strict';
import test from 'node:test';
import {INITIAL_CORE, type NativeTransport} from '@nodex/contracts';
import {createClient, parseInstallLink, profileAccountDestination, subscriptionMetadata} from '../src/index';

const CONFIG = 'proxies: [{name: Test, type: ss, server: example.invalid, port: 443, cipher: aes-128-gcm, password: test}]\nproxy-groups: [{name: Proxy, type: select, proxies: [Test]}]\nrules: ["MATCH,Proxy"]\n';
function host(seed?: unknown) {
  const records = new Map<string, unknown>();
  if (seed !== undefined) records.set('nodex.client.v1', seed);
  const calls: string[] = [], links: string[] = [];
  const openedUrls: unknown[] = [];
  const transport: NativeTransport = {async invoke(method, payload) {
    calls.push(method);
    const body = JSON.parse(payload);
    if (method === 'platform.openUrl') openedUrls.push(body);
    return JSON.stringify({ok: true, data: method === 'storage.get' ? {value: records.get(body.key) ?? null} : method === 'storage.set' ? (records.set(body.key, structuredClone(body.value)), {}) : method === 'settings.legacy.get' ? {present: false} : method === 'settings.sync' ? {settings: {...body.settings, requiresReconnect: false}, requiresReconnect: false, validationLevel: 'structure'} : method === 'core.snapshot' ? INITIAL_CORE : method === 'core.validate' ? {valid: true} : method === 'links.poll' ? links.splice(0, 8) : {}});
  }};
  return {transport, calls, links, openedUrls, stored: () => records.get('nodex.client.v1')};
}

test('官方响应头按 UTF8 filename 优先，兼容普通名称/title，损坏头不污染字段', () => {
  const metadata = subscriptionMetadata(new Headers({
    'content-disposition': `attachment; filename="fallback.yaml"; filename*=UTF-8''%E8%AE%A2%E9%98%85.yaml`,
    'profile-title': 'base64:dGl0bGU=', 'profile-update-interval': '24',
    'profile-web-page-url': 'https://example.com/account', 'subscription-userinfo': 'upload=1; download=2; total=3; expire=4',
  }));
  assert.deepEqual(metadata, {name: '订阅.yaml', autoUpdateHours: 24, homepage: 'https://example.com/account', upload: 1, download: 2, total: 3, expire: 4});
  assert.equal(subscriptionMetadata(new Headers({'content-disposition': `attachment; filename*=UTF-8''%ZZ; filename="plain.yaml"`})).name, 'plain.yaml');
  assert.equal(subscriptionMetadata(new Headers({'profile-title': 'base64:dGl0bGU='})).name, 'title');
  assert.deepEqual(subscriptionMetadata(new Headers({'profile-update-interval': '0', 'profile-web-page-url': 'javascript:alert(1)', 'subscription-userinfo': 'upload=-1;total=broken'})), {});
});

test('网络新订阅默认开一小时；有效头刷新元数据，无头保留，关闭不会被间隔头重新打开', async () => {
  const native = host();
  let headers: Record<string, string> = {};
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async () => new Response(CONFIG, {headers})});
  await client.initialize(); await client.command('addProfile', {url: 'https://source.example/sub'});
  const {id} = client.getState().profiles[0];
  assert.equal(client.getState().profiles[0].autoUpdateEnabled, true);
  assert.equal(client.getState().profiles[0].autoUpdateHours, 1);
  await client.command('editProfile', {id, name: '手动名称', autoUpdateEnabled: false, autoUpdateHours: 3});
  headers = {'content-disposition': 'attachment; filename="server.yaml"', 'profile-update-interval': '12', 'profile-web-page-url': 'https://example.com/portal'};
  await client.command('refreshProfile', {id});
  let profile = client.getState().profiles[0];
  assert.equal(profile.name, '手动名称'); assert.equal(profile.autoUpdateHours, 12);
  assert.equal(profile.autoUpdateEnabled, false); assert.equal(profile.homepage, 'https://example.com/portal');
  headers = {}; await client.command('refreshProfile', {id}); profile = client.getState().profiles[0];
  assert.equal(profile.name, '手动名称'); assert.equal(profile.autoUpdateHours, 12); assert.equal(profile.homepage, 'https://example.com/portal');
  client.dispose();
  const restored = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0,
    fetch: async () => new Response(CONFIG.replaceAll('Test', 'Updated'), {headers: {'profile-title': 'new-name'}})});
  await restored.initialize();
  await restored.command('refreshAllProfiles');
  assert.equal(restored.getState().profiles[0].name, '手动名称');
  assert.match(restored.getState().profiles[0].config, /Updated/);
  assert.equal(restored.getState().profiles[0].autoUpdateEnabled, false);
  assert.equal(native.calls.filter(method => method === 'core.start' || method === 'core.stop').length, 0);
  restored.dispose();
});

test('只修改更新间隔不固定名称，手动改名后即使更换来源也保留名称', async () => {
  const native = host();
  let title = 'original';
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0,
    fetch: async () => new Response(CONFIG, {headers: {'profile-title': title}})});
  await client.initialize();
  await client.command('addProfile', {url: 'https://source.example/sub'});
  const {id, name} = client.getState().profiles[0];
  assert.equal(name, 'original');
  await client.command('editProfile', {id, name, autoUpdateHours: 6});
  title = 'renamed';
  await client.command('refreshProfile', {id});
  assert.equal(client.getState().profiles[0].name, 'renamed');
  await client.command('editProfile', {id, name: '自定义', url: 'https://other.example/sub'});
  await client.command('refreshProfile', {id});
  assert.equal(client.getState().profiles[0].name, '自定义');
  client.dispose();
});

test('升级后的旧订阅保留原名，缺省占位名可从响应头更新', async () => {
  const base = {kind: 'subscription', url: 'https://source.example/sub', config: CONFIG, revision: 'old', autoUpdateHours: 0, createdAt: '2026-11-16T00:00:00Z'};
  const native = host({version: 1, profiles: [{...base, id: 'a', name: '原来的别名'}, {...base, id: 'b', name: '新订阅'}]});
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0,
    fetch: async () => new Response(CONFIG, {headers: {'profile-title': 'server'}})});
  await client.initialize();
  await client.command('refreshAllProfiles');
  assert.deepEqual(client.getState().profiles.map(p => p.name), ['原来的别名', 'server']);
  client.dispose();
});

test('旧版零小时明确关闭，缺省网络订阅迁移一小时，文件订阅不发起自动请求', async () => {
  const base = {kind: 'subscription', name: 'legacy', url: 'https://example.com/sub', config: CONFIG, revision: 'old', createdAt: '2026-11-16T00:00:00Z'};
  const native = host({version: 1, profiles: [{...base, id: 'zero', autoUpdateHours: 0}, {...base, id: 'missing'}, {...base, id: 'file', url: undefined, kind: 'file'}]});
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0}); await client.initialize();
  assert.deepEqual(client.getState().profiles.map(({autoUpdateEnabled, autoUpdateHours}) => ({autoUpdateEnabled, autoUpdateHours})), [
    {autoUpdateEnabled: false, autoUpdateHours: 1}, {autoUpdateEnabled: true, autoUpdateHours: 1}, {autoUpdateEnabled: false, autoUpdateHours: 1},
  ]);
});

test('已允许的 HTTP 订阅可以原址改名，变更地址时不会继承原授权', async () => {
  const native = host();
  const client = createClient(native.transport, {platform: 'ios', pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async () => new Response(CONFIG)});
  try {
    await client.initialize();
    const url = 'http://example.invalid/sub';
    await client.command('importUrlScheme', {url: `clash://install-config?url=${encodeURIComponent(url)}`, allowHttp: true});
    const {id} = client.getState().profiles[0];
    await client.command('editProfile', {id, url, name: '我的订阅'});
    await client.command('refreshProfile', {id});
    assert.equal(client.getState().profiles[0].name, '我的订阅');
    await client.command('editProfile', {id, url: url + '/other', name: '其他'});
    assert.match(client.getState().error ?? '', /HTTPS/);
    assert.equal(client.getState().profiles[0].url, url);
    assert.equal(client.getState().profiles[0].name, '我的订阅');
  } finally {client.dispose();}
});

test('我的可打开订阅声明的网页，刷新使用新地址，改订阅来源后撤销旧入口', async () => {
  const native = host();
  let headers: Record<string, string> = {'profile-web-page-url': 'https://portal.example/member?view=profile#billing'};
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0,
    fetch: async () => new Response(CONFIG, {headers})});
  const profile = () => client.getState().profiles[0];
  await client.initialize();
  await client.command('addProfile', {url: 'https://source.example/sub'});
  const {id} = profile();
  assert.deepEqual(profileAccountDestination(profile()), {kind: 'homepage', url: headers['profile-web-page-url']});
  assert.equal(profileAccountDestination({...profile(), homepage: 'javascript:alert(1)'}), undefined);
  assert.equal(profileAccountDestination({...profile(), homepage: 'https://user:pass@portal.example/'}), undefined);
  assert.equal(native.openedUrls.length, 0);
  await client.command('openProfileHomepage', {id, url: 'https://ignored.example/'});
  assert.deepEqual(native.openedUrls, [{url: headers['profile-web-page-url']}]);

  headers = {'profile-web-page-url': 'http://portal.example/moved'};
  await client.command('refreshProfile', {id});
  await client.command('openProfileHomepage', {id});
  assert.deepEqual(native.openedUrls[1], {url: headers['profile-web-page-url'], allowHttp: true});
  await client.command('openExternal', {url: headers['profile-web-page-url']});
  assert.equal(native.openedUrls.length, 2);

  headers = {...headers, 'api-type': 'fboard', 'api-url': 'https://api.example/prefix'};
  await client.command('refreshProfile', {id});
  assert.deepEqual(profileAccountDestination(profile()), {kind: 'fboard'});
  await client.command('openProfileHomepage', {id});
  assert.equal(native.openedUrls.length, 2);
  await client.command('openProfileHomepage', {id, source: 'subscription', url: 'http://ignored.invalid/'});
  assert.deepEqual(native.openedUrls[2], {url: headers['profile-web-page-url'], allowHttp: true});

  await client.command('editProfile', {id, url: 'https://new-source.example/sub'});
  assert.equal(profileAccountDestination(profile()), undefined);
  await client.command('openProfileHomepage', {id, source: 'subscription'});
  assert.equal(native.openedUrls.length, 3);
  client.dispose();
});

test('Scheme 只接受唯一编码 HTTP(S) 目标，不执行路径、重连、脚本或嵌套命令', () => {
  const target = 'https://example.com/sub?token=redacted&flag=meta';
  for (const scheme of ['nodex', 'clash']) assert.deepEqual(parseInstallLink(`${scheme}://install-config?url=${encodeURIComponent(target)}`), {url: target});
  for (const value of [
    'nodex://stop', 'nodex://install-config?url=file%3A%2F%2F%2Fetc%2Fpasswd',
    'nodex://install-config?url=javascript%3Aalert(1)', 'nodex://install-config?url=nodex%3A%2F%2Fstop',
    'nodex://install-config?url=https%253A%252F%252Fexample.com', 'nodex://install-config?url=https://example.com&command=stop',
    'nodex://install-config?url=https://example.com&url=https://evil.example', 'file://install-config?url=https://example.com',
  ]) assert.throws(() => parseInstallLink(value));
  assert.throws(() => parseInstallLink('clash://install-config?url=http%3A%2F%2Fexample.com'));
  assert.equal(parseInstallLink('clash://install-config?url=http%3A%2F%2Fexample.com', true).url, 'http://example.com/');
});

test('原生冷启动队列逐个真实导入，不自动连接或回显敏感 URL，旧通道失败不影响探针', async () => {
  const native = host();
  native.links.push('nodex://install-config?url=https%3A%2F%2Fsource.example%2Fsub%3Ftoken%3Dsecret-one', 'clash://install-config?url=https%3A%2F%2Fother.example%2Fsub');
  const fetched: string[] = [];
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async url => {fetched.push(String(url)); return new Response(CONFIG);}});
  await client.initialize();
  for (let i = 0; i < 20 && client.getState().profiles.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(client.getState().profiles.length, 2); assert.equal(fetched.length, 2);
  assert.equal(client.getState().core.state, 'stopped'); assert.doesNotMatch(client.getState().notice || '', /secret-one/);
  assert.equal(native.calls.filter(method => method === 'core.start' || method === 'core.stop').length, 0);
  client.dispose();
});

test('连续外部导入不会被按钮 busy 去重吞掉，也不阻塞停止命令', async () => {
  const native = host();
  let release!: (value: Response) => void, requests = 0;
  const client = createClient(native.transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async () => ++requests === 1 ? new Promise(resolve => {release = resolve;}) : new Response(CONFIG)});
  await client.initialize();
  const first = client.command('importUrlScheme', {url: 'nodex://install-config?url=https%3A%2F%2Fone.example%2Fsub'});
  for (let i = 0; i < 20 && !release; i++) await new Promise(resolve => setTimeout(resolve, 1));
  const second = client.command('importUrlScheme', {url: 'clash://install-config?url=https%3A%2F%2Ftwo.example%2Fsub'});
  await client.command('stop');
  assert.equal(native.calls.includes('core.stop'), true);
  release(new Response(CONFIG)); await Promise.all([first, second]);
  assert.equal(requests, 2); assert.equal(client.getState().profiles.length, 2);
});
