import assert from 'node:assert/strict';
import test from 'node:test';
import {defaultSubscriptionUserAgent, INITIAL_CORE, type ClientState, type NativeTransport, type SubscriptionProfile} from '@nodex/contracts';
import {createClient, subscriptionMetadata} from '../src/index';
import {createAccountPortal, fboardProfiles, normalizeClientApiUrl, portalBounds, portalSnapshot} from '../src/portal';
import {editProfileMetadata} from '../src/profiles';
import {parseInstallLink} from '../src/links';

const profile = (id: string, apiUrl = 'https://panel.example/prefix'): SubscriptionProfile => ({id, name: id, kind: 'subscription', url: `https://subscription.example/${id}?token=subscription-secret`,
  config: 'proxies: []', revision: 'r', createdAt: '2026-11-17T00:00:00Z', apiType: 'fboard', apiUrl});
const bounds = {x: 250, y: 90, width: 800, height: 600};
const snap = (session: unknown, url = 'https://panel.example/prefix/portal') => ({session, url, loading: false, canGoBack: false, canGoForward: false});
function fixture(profiles = [profile('a'), profile('b', 'https://other.example')]) {
  let state: ClientState = {ready: true, theme: 'dark', profiles, core: structuredClone(INITIAL_CORE), busy: {}, plans: [], orders: [], announcements: [], tutorials: [], tickets: [], logs: [], resources: [], dnsRecords: []};
  const calls: Array<{method: string; payload: Record<string, unknown>}> = [];
  let responder = async (method: string, payload: Record<string, unknown>): Promise<unknown> => method === 'portal.close' || method === 'platform.openUrl' ? {} : snap(payload.session);
  let errors = 0;
  const portal = createAccountPortal({getState: () => state, platform: 'windows', update: patch => {if (patch.error) errors++; state = {...state, ...patch};}, call: async (method, payload) => {
    calls.push({method, payload}); return responder(method, payload);
  }});
  return {portal, calls, state: () => state, errors: () => errors, respond: (value: typeof responder) => {responder = value;}, profiles: (value: SubscriptionProfile[]) => {state = {...state, profiles: value}; portal.reconcile();}};
}
async function until(condition: () => boolean) {for (let attempt = 0; attempt < 50 && !condition(); attempt++) await new Promise(resolve => setTimeout(resolve, 1)); assert.ok(condition());}

test('仅明确fboard头开放账号；api-url保留前缀但拒绝脚本、凭证与重写参数', () => {
  assert.deepEqual(subscriptionMetadata(new Headers({'api-type': ' fboard ', 'api-url': 'https://PANEL.example/prefix/'})), {apiType: 'fboard', apiUrl: 'https://panel.example/prefix'});
  assert.deepEqual(subscriptionMetadata(new Headers({'api-type': 'other', 'api-url': 'https://panel.example'})), {});
  assert.deepEqual(subscriptionMetadata(new Headers({'api-type': 'fboard', 'api-url': 'javascript:alert(1)'})), {apiType: 'fboard'});
  assert.deepEqual(subscriptionMetadata(new Headers({'api-type': 'fboard'})), {apiType: 'fboard'});
  for (const value of ['https://user:pass@panel.example', 'https://panel.example/?token=x', 'https://panel.example/#portal', 'file:///c:/data', 'https://panel.example/a%2Fb']) assert.throws(() => normalizeClientApiUrl(value));
  assert.equal(normalizeClientApiUrl('http://panel.example/base/'), 'http://panel.example/base');
  assert.equal(fboardProfiles([{...profile('legacy'), apiType: undefined, kind: 'fboard'}, profile('actual')]).length, 1);
  assert.equal(editProfileMetadata(profile('a'), {url: 'https://new.example/sub'}).apiType, undefined);
  assert.equal(editProfileMetadata(profile('a'), {name: 'new name'}).apiType, 'fboard');
  assert.throws(() => portalBounds({...bounds, width: 0}));
  assert.throws(() => portalSnapshot({...snap('old')}, {session: 'new', profileId: 'a', baseUrl: 'https://panel.example'}));
});

test('通信前缀与面板及真实用户中心一致，拒绝被浏览器折叠的路径和二次解码', () => {
  for (const suffix of ['/prefix', '/deploy/prefix///', '/a+b/.hidden/a..b', '/中文', '/%E4%B8%AD%E6%96%87']) {
    assert.equal(normalizeClientApiUrl('https://panel.example'+suffix), new URL('https://panel.example'+suffix).href.replace(/\/+$/, ''));
  }
  for (const suffix of ['/a%20b','/a%25b','/a%3Fb','/a%23b','/a%2Fb','/a%5Cb','/a%00b','/a%09b','/a%C2%A0b','/a%EF%BB%BFb','/a%FFb','/a//b','/a/../b','/a/%2e%2e/b','/.','/%2e','?','#','/'+ 'a'.repeat(1024)]) {
    assert.throws(() => normalizeClientApiUrl('https://panel.example'+suffix), suffix);
    assert.deepEqual(subscriptionMetadata(new Headers({'api-type':'fboard','api-url':'https://panel.example'+suffix})), {apiType:'fboard'});
  }
  assert.throws(() => normalizeClientApiUrl('https:////panel.example/a'));
  assert.throws(() => normalizeClientApiUrl('https://panel.example\\a'));
});

test('真实FBoard带name的Clash导入经用户中心确认保留地址与名称，不自动连接', async () => {
  const target = 'https://subscription.example/download?token=a%2Bb&x=1';
  // FBoard 导入链接包含二次编码的查询参数和中文站点名。
  const link = 'clash://install-config?url=https%3A%2F%2Fsubscription.example%2Fdownload%3Ftoken%3Da%252Bb%26x%3D1&name=%E6%88%91%E7%9A%84%E7%AB%99%E7%82%B9%20%F0%9F%93%A6';
  assert.deepEqual(parseInstallLink(link, true), {url:target, name:'我的站点 📦'});
  for (const tail of ['&name=again','&command=stop','&name=%0Aevil']) {
    const source = tail.startsWith('&name=%0A') ? 'clash://install-config?url='+encodeURIComponent(target)+tail : link+tail;
    assert.throws(() => parseInstallLink(source, true));
  }
  let state: ClientState = {ready:true,theme:'dark',profiles:[profile('a')],core:structuredClone(INITIAL_CORE),busy:{},plans:[],orders:[],announcements:[],tutorials:[],tickets:[],logs:[],resources:[],dnsRecords:[]};
  const imports: string[] = [], calls: string[] = [];
  const portal = createAccountPortal({getState:()=>state,update:patch=>{state={...state,...patch};},call:async(method,payload)=>{calls.push(method);return {...snap(payload.session),externalUrl:link,externalKind:'import'};},importSubscription:async value=>{imports.push(value);}});
  await portal.run('openPortal',{session:'named',profileId:'a',bounds,dark:true});
  assert.equal(state.accountPortal?.error, undefined);assert.equal(imports.length,0);
  await portal.run('continuePortalExternal',{session:'named'});
  assert.deepEqual(imports,[link]);assert.equal(calls.some(name=>name.startsWith('core.')||name==='platform.openUrl'),false);
});

test('网页容器只使用声明基址，不传订阅token或旧账户凭据；不进入核心生命周期', async () => {
  const f = fixture();
  await f.portal.run('openPortal', {session: 'one', profileId: 'a', bounds, dark: true, url: 'https://evil.example'});
  assert.equal(f.calls[0].method, 'portal.open');
  assert.deepEqual(f.calls[0].payload, {session: 'one', profileId: 'a', baseUrl: 'https://panel.example/prefix',
    url: 'https://panel.example/prefix/portal?nodex-client=1', bounds, dark: true, userAgent: defaultSubscriptionUserAgent('windows')});
  await f.portal.run('readPortal', {session: 'one'});
  await f.portal.run('updatePortal', {session: 'one', visible: false});
  await f.portal.run('updatePortal', {session: 'one', visible: true, action: 'reload'});
  await f.portal.run('closePortal', {session: 'one'});
  assert.equal(f.state().accountPortal, undefined);
  assert.equal(f.calls.some(item => item.method.startsWith('core.')), false);
  assert.doesNotMatch(JSON.stringify(f.calls), /subscription-secret|accessToken|refreshToken/);
});

test('迟到A不能覆盖B；删除、移除声明或改基址立即关闭旧身份且不能复活', async () => {
  for (const change of ['switch', 'delete', 'header', 'base'] as const) {
    const f = fixture();
    let release!: (value: unknown) => void;
    f.respond(async (method, input) => method === 'portal.open' && input.session === 'old' ? new Promise(resolve => {release = resolve;}) : method === 'portal.close' ? {} : snap(input.session, 'https://other.example/portal'));
    const opening = f.portal.run('openPortal', {session: 'old', profileId: 'a', bounds, dark: true});
    await until(() => !!release);
    let next: Promise<void> | undefined;
    if (change === 'switch') next = f.portal.run('openPortal', {session: 'new', profileId: 'b', bounds, dark: false});
    else {
      f.profiles(change === 'delete' ? [profile('b')] : [change === 'header' ? {...profile('a'), apiType: undefined} : profile('a', 'https://changed.example'), profile('b')]);
      assert.equal(f.state().accountPortal, undefined);
    }
    release(snap('old')); await opening; if (next) await next;
    if (change === 'switch') assert.equal(f.state().accountPortal?.session, 'new');
    else {await until(() => f.calls.some(item => item.method === 'portal.close' && item.payload.session === 'old')); assert.equal(f.state().accountPortal, undefined);}
    assert.equal(f.calls.some(item => item.method.startsWith('core.')), false);
  }
});

test('同一订阅更换apiUrl得到新的原生身份；普通订阅不能伪造openPortal能力', async () => {
  const f = fixture();
  await f.portal.run('openPortal', {session: 'old', profileId: 'a', bounds, dark: true});
  f.profiles([profile('a', 'https://changed.example/base')]);
  await f.portal.run('openPortal', {session: 'new', profileId: 'a', bounds, dark: true});
  const opens = f.calls.filter(item => item.method === 'portal.open');
  assert.deepEqual(opens.map(item => [item.payload.profileId, item.payload.baseUrl]), [['a', 'https://panel.example/prefix'], ['a', 'https://changed.example/base']]);
  const g = fixture([{...profile('plain'), apiType: undefined}]);
  await g.portal.run('openPortal', {session: 'fake', profileId: 'plain', bounds, dark: true});
  assert.equal(g.calls.length, 0); assert.match(g.state().error || '', /声明/);
});

test('读取失败只提示一次并暂停轮询；更新窗口状态可恢复，不累积弹窗', async () => {
  const f = fixture();
  await f.portal.run('openPortal', {session: 'one', profileId: 'a', bounds, dark: true});
  f.respond(async method => {if (method === 'portal.read') throw new Error('webview unavailable'); return snap('one');});
  await f.portal.run('readPortal', {session: 'one'});
  for (let index = 0; index < 10; index++) await f.portal.run('readPortal', {session: 'one'});
  assert.equal(f.errors(), 1);
  assert.equal(f.calls.filter(item => item.method === 'portal.read').length, 1);
  await f.portal.run('updatePortal', {session: 'one', action: 'reload'});
  assert.equal(f.state().accountPortal?.error, undefined);
});

test('外部继续只接受原生待确认URL，忽略命令传入任意URL，不自动执行外跳', async () => {
  const f = fixture();
  f.respond(async (method, payload) => method === 'platform.openUrl' ? {} : {...snap(payload.session), externalUrl: 'https://pay.example/checkout?order=one'});
  await f.portal.run('openPortal', {session: 'one', profileId: 'a', bounds, dark: true});
  assert.equal(f.calls.some(item => item.method === 'platform.openUrl'), false);
  await f.portal.run('continuePortalExternal', {session: 'one', url: 'file:///c:/secret'});
  assert.deepEqual(f.calls.at(-1), {method: 'platform.openUrl', payload: {url: 'https://pay.example/checkout?order=one'}});
});

test('窗口更新阻塞时读取仍按会话去重，不因前一个命令完成而重复排队', async () => {
  const f = fixture();
  await f.portal.run('openPortal', {session: 'one', profileId: 'a', bounds, dark: true});
  let releaseUpdate!: (value: unknown) => void, releaseRead!: (value: unknown) => void;
  f.respond(async (method, payload) => method === 'portal.update' ? new Promise(resolve => {releaseUpdate = resolve;}) : method === 'portal.read' ? new Promise(resolve => {releaseRead = resolve;}) : snap(payload.session));
  const updating = f.portal.run('updatePortal', {session: 'one', visible: false});
  await until(() => !!releaseUpdate);
  const reading = f.portal.run('readPortal', {session: 'one'});
  releaseUpdate(snap('one')); await updating;
  await until(() => !!releaseRead);
  for (let index = 0; index < 10; index++) await f.portal.run('readPortal', {session: 'one'});
  assert.equal(f.calls.filter(item => item.method === 'portal.read').length, 1);
  releaseRead(snap('one')); await reading;
});

test('站点导入仅确认后走现有导入器，不交给系统Shell，不自动连接', async () => {
  let state: ClientState = {ready: true, theme: 'dark', profiles: [profile('a')], core: structuredClone(INITIAL_CORE), busy: {}, plans: [], orders: [], announcements: [], tutorials: [], tickets: [], logs: [], resources: [], dnsRecords: []};
  const calls: string[] = [], imports: string[] = [];
  const uri = 'clash://install-config?url=https%3A%2F%2Fsub.example%2Fsub%3Ftoken%3Dsecret';
  const portal = createAccountPortal({getState: () => state, update: patch => {state = {...state, ...patch};}, call: async (method, payload) => {calls.push(method); return {...snap(payload.session), externalUrl: uri, externalKind: 'import'};}, importSubscription: async url => {imports.push(url);}});
  await portal.run('openPortal', {session: 'one', profileId: 'a', bounds, dark: true});
  assert.equal(imports.length, 0);
  await portal.run('continuePortalExternal', {session: 'one', url: 'file:///ignored'});
  assert.deepEqual(imports, [uri]);
  assert.equal(calls.some(name => name === 'platform.openUrl' || name === 'core.start' || name === 'core.stop'), false);
  assert.throws(() => portalSnapshot({...snap('one'), externalUrl: 'file:///secret', externalKind: 'import'}, {session: 'one', profileId: 'a', baseUrl: 'https://panel.example'}));
});

test('真实共享客户端持久化headers，成功响应撤销能力；改url撤销，失败响应保留原能力', async () => {
  const config = 'proxies: [{name: Test, type: ss, server: example.invalid, port: 443, cipher: aes-128-gcm, password: test}]\nproxy-groups: [{name: Proxy, type: select, proxies: [Test]}]\nrules: ["MATCH,Proxy"]';
  const stored = new Map<string, unknown>();
  const methods: string[] = [];
  const portalAgents: unknown[] = [];
  const downloadAgents: Array<string | null> = [];
  let headers: Record<string, string> = {'api-type': 'fboard', 'api-url': 'https://panel.example/prefix'};
  let status = 200;
  const transport: NativeTransport = {async invoke(method, raw) {
    methods.push(method); const input = JSON.parse(raw);
    if (method === 'portal.open') portalAgents.push(input.userAgent);
    return JSON.stringify({ok: true, data: method === 'storage.get' ? {value: stored.get(input.key) ?? null} : method === 'storage.set' ? (stored.set(input.key, structuredClone(input.value)), {}) : method === 'settings.legacy.get' ? {present: false} : method === 'settings.sync' ? {settings: {...input.settings, requiresReconnect: false}, requiresReconnect: false, validationLevel: 'structure'} : method === 'core.snapshot' ? INITIAL_CORE : method === 'core.validate' ? {valid: true} : method === 'links.poll' ? [] : method.startsWith('portal.') ? method === 'portal.close' ? {} : snap(input.session) : {}});
  }};
  const client = createClient(transport, {platform: 'windows', pollIntervalMs: 0, autoUpdateIntervalMs: 0, fetch: async (_url, init) => {
    downloadAgents.push(new Headers(init?.headers).get('User-Agent'));
    return new Response(config, {headers, status});
  }});
  await client.initialize(); await client.command('addProfile', {url: 'https://sub.example/one'});
  assert.equal(client.getState().error, undefined);
  const id = client.getState().profiles[0].id;
  assert.equal(client.getState().profiles[0].apiUrl, 'https://panel.example/prefix');
  const restored = createClient(transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0}); await restored.initialize();
  assert.equal(restored.getState().profiles[0].apiType, 'fboard'); restored.dispose();
  const customAgent = 'SavedSubscriptionAgent/2';
  await client.command('saveSettings', {patch: {subscriptionUserAgent: customAgent}});
  await client.command('refreshProfile', {id});
  assert.equal(downloadAgents.at(-1), customAgent);
  status = 503; headers = {}; await client.command('refreshProfile', {id});
  assert.equal(client.getState().profiles[0].apiType, 'fboard');
  await client.command('openPortal', {session: 'real', profileId: id, bounds, dark: true, userAgent: 'IgnoredHeader/1'});
  assert.deepEqual(portalAgents, [customAgent]);
  status = 200; await client.command('refreshProfile', {id});
  assert.equal(client.getState().profiles[0].apiType, undefined);
  assert.equal(client.getState().accountPortal, undefined);
  await until(() => methods.includes('portal.close'));
  assert.equal(methods.some(method => method === 'core.start' || method === 'core.stop'), false);
  client.dispose();
});
