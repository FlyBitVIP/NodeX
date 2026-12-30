import assert from 'node:assert/strict';
import test from 'node:test';
import type {ProfileDocument} from '@nodex/contracts';
import {afterDocumentClosed, createEditorNavigation, editorBackLabel, editorDocumentTitle, navigateTo, type PageRoute} from '../src/profile-route';

function deferredDocument() {
  let resolve!: (value: ProfileDocument) => void;
  const promise = new Promise<ProfileDocument>(done => {resolve = done;});
  return {promise, resolve};
}

test('关闭编辑器回到本次来源页，重复进入相同编辑页保留该来源', () => {
  for (const page of ['nodes', 'profiles', 'routing', 'routingScripts'] as const) {
    const opened = navigateTo({page}, 'profileEditor');
    assert.equal(opened.editorOrigin, page);
    assert.strictEqual(navigateTo(opened, 'profileEditor'), opened);
    assert.deepEqual(afterDocumentClosed(opened), {page});
  }
  const settings = navigateTo({page: 'profileEditor', editorOrigin: 'nodes'}, 'settings');
  assert.strictEqual(afterDocumentClosed(settings), settings);
});

test('脚本覆写按独立脚本标识打开共用编辑器，并返回脚本列表', async () => {
  const navigation = createEditorNavigation();
  const document = {profileId: 'script-1', kind: 'scriptOverride', content: 'function main(c) { return c; }'} as const;
  let route: PageRoute = {page: 'routingScripts'};
  const enter = () => {route = navigateTo(route, 'profileEditor');};
  await navigation.open(document.profileId, document.kind, async () => ({...document, profileId: 'script-2'}), enter);
  assert.equal(route.page, 'routingScripts');
  await navigation.open(document.profileId, document.kind, async () => document, enter);
  assert.equal(editorBackLabel(route.editorOrigin), '返回脚本覆写');
  assert.equal(editorDocumentTitle(document.kind), '脚本覆写');
  assert.deepEqual(afterDocumentClosed(route), {page: 'routingScripts'});
});

test('全局覆写复用编辑器，从规则页打开和返回，拒绝旧订阅内容', async () => {
  const navigation = createEditorNavigation();
  const document = {profileId: 'global-override', kind: 'globalOverride', content: 'log-level: warning'} as const;
  let route: PageRoute = {page: 'routing'};
  const enter = () => {route = navigateTo(route, 'profileEditor');};
  await navigation.open(document.profileId, document.kind, async () => ({...document, kind: 'override'}), enter);
  assert.equal(route.page, 'routing');
  await navigation.open(document.profileId, document.kind, async () => document, enter);
  assert.deepEqual(route, {page: 'profileEditor', editorOrigin: 'routing'});
  assert.equal(editorBackLabel(route.editorOrigin), '返回规则');
  assert.equal(editorDocumentTitle(document.kind), '全局覆写');
  assert.deepEqual(afterDocumentClosed(route), {page: 'routing'});
});

test('离开节点页再返回，迟到的原始订阅不会抢走当前页面；同页重试可打开', async () => {
  const navigation = createEditorNavigation();
  const pending = deferredDocument();
  const raw = {profileId: 'A', kind: 'raw'} as const;
  const opened: string[] = [];
  const first = navigation.open('A', 'raw', () => pending.promise, () => opened.push('旧请求'));
  navigation.cancel();
  navigation.cancel();
  pending.resolve(raw);
  await first;
  assert.equal(opened.length, 0);
  await navigation.open('A', 'raw', async () => raw, () => opened.push('新请求'));
  assert.deepEqual(opened, ['新请求']);
});

test('同页连点只进入最后选中的文档；不误用其他订阅、其他类型或失败结果', async () => {
  const navigation = createEditorNavigation();
  const pending = deferredDocument();
  const raw = {profileId: 'A', kind: 'raw'} as const;
  const final = {profileId: 'B', kind: 'final'} as const;
  const opened: string[] = [];
  const first = navigation.open('A', 'raw', () => pending.promise, () => opened.push('A'));
  await navigation.open('B', 'final', async () => final, () => opened.push('B'));
  pending.resolve(raw);
  await first;
  for (const other of [undefined, {...final, profileId: 'A'}, {...final, kind: 'raw' as const}]) {
    await navigation.open('B', 'final', async () => other, () => opened.push('不匹配'));
  }
  assert.deepEqual(opened, ['B']);
});

test('订阅用户中心直达使用订阅 ID；离开后正常进入我的不会使用上次的目标', () => {
  const target = navigateTo({page: 'nodes'}, 'account', 'subscription-B');
  assert.deepEqual(target, {page: 'account', accountProfileId: 'subscription-B'});
  assert.strictEqual(navigateTo(target, 'account'), target);
  assert.equal(navigateTo(target, 'account', 'subscription-A').accountProfileId, 'subscription-A');
  const otherPage: PageRoute = navigateTo(target, 'profiles');
  assert.deepEqual(navigateTo(otherPage, 'account'), {page: 'account'});
});

test('链式编辑从节点卡片或管理页进入后返回各自来源', () => {
  const direct = navigateTo({page: 'nodes'}, 'proxyChainEditor', 'chain-a');
  assert.deepEqual(direct, {page: 'proxyChainEditor', proxyChainId: 'chain-a', proxyChainOrigin: 'nodes'});
  assert.equal(navigateTo(direct, 'proxyChainEditor', 'chain-b').proxyChainOrigin, 'nodes');
  const manage = navigateTo({page: 'nodes'}, 'proxyChains');
  assert.deepEqual(navigateTo(manage, 'proxyChainEditor', 'chain-b'), {
    page: 'proxyChainEditor', proxyChainId: 'chain-b', proxyChainOrigin: 'proxyChains',
  });
});
