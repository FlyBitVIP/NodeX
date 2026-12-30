import assert from 'node:assert/strict';
import test from 'node:test';
import {INITIAL_CORE, type NativeTransport} from '@nodex/contracts';
import {createClient} from '../src/index';
import {appearancePreferences} from '../src/appearance';
import {initialPreferences, PREFERENCES_KEY} from '../src/preferences';

const CLIENT_KEY = 'nodex.client.v1';
const LOCAL_IMAGE = {uri: 'file:///C:/Nodex/config/test-only/background.png', name: '测试图片.png'};
async function fixture(records = new Map<string, unknown>([[PREFERENCES_KEY, {version: 1, preferences: initialPreferences()}]])) {
  const calls: Array<{method: string; payload: Record<string, any>}> = [];
  let failWrite = false, picked: unknown = {cancelled: true};
  let nextClientWrite: {wait: Promise<void>; fail: boolean} | undefined;
  const core = {...structuredClone(INITIAL_CORE), instanceId: 'appearance-memory-only', generation: 7, revision: 'unchanged'};
  const transport: NativeTransport = {async invoke(method, raw) {
    const payload = JSON.parse(raw); calls.push({method, payload});
    if (method === 'storage.set' && payload.key === CLIENT_KEY && nextClientWrite) {
      const pending = nextClientWrite; nextClientWrite = undefined; await pending.wait;
      if (pending.fail) return JSON.stringify({ok: false, error: {code: 'STORAGE_FAILURE', message: '延迟的测试保存失败'}});
    }
    if (method === 'storage.set' && failWrite) return JSON.stringify({ok: false, error: {code: 'STORAGE_FAILURE', message: '测试存储不可写'}});
    let data: unknown = {};
    if (method === 'storage.get') data = {value: records.get(payload.key) ?? null};
    else if (method === 'storage.set') {records.set(payload.key, structuredClone(payload.value)); data = {saved: true};}
    else if (method === 'core.snapshot') data = structuredClone(core);
    else if (method === 'settings.sync') data = {settings: payload.settings, requiresReconnect: false, validationLevel: 'structure'};
    else if (method === 'links.poll') data = [];
    else if (method === 'appearance.background.pick') data = picked;
    return JSON.stringify({ok: true, data});
  }};
  const client = createClient(transport, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  await client.initialize();
  for (let i = 0; i < 100 && (!client.getState().coreObserved || client.getState().settingsSyncState !== 'synced'); i++) await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(client.getState().coreObserved, true); assert.equal(client.getState().settingsSyncState, 'synced');
  calls.length = 0;
  return {client, calls, records, setFailWrite: (value: boolean) => {failWrite = value;}, setPicked: (value: unknown) => {picked = value;},
    holdNextClientWrite: (fail = false) => {let release!: () => void; nextClientWrite = {wait: new Promise<void>(resolve => {release = resolve;}), fail}; return release;}};
}
function assertApplicationOnly(calls: Array<{method: string}>) {
  assert.equal(calls.some(call => /^(?:core\.|settings\.)/.test(call.method)), false, '外观操作不能调用核心、路由或偏好镜像');
}

test('外观设置验证色值、透明度、铺设方式和本地图片地址', () => {
  assert.deepEqual(appearancePreferences(undefined), {backgroundOpacity: .2});
  assert.deepEqual(appearancePreferences(null), {backgroundOpacity: .2});
  assert.deepEqual(appearancePreferences({accentColor: '#f4d35e', backgroundOpacity: 0, background: LOCAL_IMAGE}), {accentColor: '#F4D35E', backgroundOpacity: 0, background: LOCAL_IMAGE});
  assert.equal(appearancePreferences({backgroundOpacity: 1}).backgroundOpacity, 1);
  for (const backgroundFit of ['cover', 'contain', 'stretch', 'repeat']) {
    assert.equal(appearancePreferences({backgroundFit}).backgroundFit, backgroundFit);
  }
  for (const backgroundFit of ['center', 'invalid', null, 1]) {
    assert.throws(() => appearancePreferences({backgroundFit}), /背景图片铺设方式无效/);
  }
  for (const value of [[], 1, 'invalid', {unknown: true}, {accentColor: '#fff'}, {accentColor: 'red'}, {accentColor: 123}, ...[-1, 1.01, Number.NaN, Infinity, '0.5', true, null].map(backgroundOpacity => ({backgroundOpacity}))]) assert.throws(() => appearancePreferences(value));
  for (const uri of ['https://example.com/image.png', 'data:image/png;base64,a', 'javascript:alert(1)', 'file:///image\n.png', 'file:///image\0.png', 'file://' + 'a'.repeat(4096)]) assert.throws(() => appearancePreferences({background: {uri}}));
});

test('Linux 背景仅接受桌面协议中的导入资源', () => {
  const image = 'background-342530b3-1ee1-43a6-aa1c-381dd4daba8b.png';
  const uri = 'nodex-app://desktop/background/' + image;
  assert.equal(appearancePreferences({background: {uri}}).background?.uri, uri);
  for (const rejected of ['nodex-app://foreign/background/' + image,
    'nodex-app://desktop/assets/' + image, uri + '?alias=1', 'nodex-app://desktop/background/../local.png']) {
    assert.throws(() => appearancePreferences({background: {uri: rejected}}));
  }
});

test('旧客户端默认标准节点卡，切换紧凑独立落盘，退出可恢复且不改核心或与主题写入互相覆盖', async () => {
  const native = await fixture();
  try {
    assert.equal(native.client.getState().nodeDisplayMode ?? 'default', 'default');
    const resume = native.holdNextClientWrite(false);
    const layout = native.client.command('setNodeDisplayMode', {mode: 'compact'});
    const theme = native.client.command('setTheme', {theme: 'light'});
    resume(); await Promise.all([layout, theme]);
    const reopened = await fixture(native.records);
    try {
      assert.equal(reopened.client.getState().nodeDisplayMode, 'compact');
      assert.equal(reopened.client.getState().theme, 'light');
      reopened.setFailWrite(true);
      await reopened.client.command('setNodeDisplayMode', {mode: 'default'});
      assert.equal(reopened.client.getState().nodeDisplayMode, 'compact'); assert.ok(reopened.client.getState().error);
      reopened.setFailWrite(false);
      await reopened.client.command('setNodeDisplayMode', {mode: 'default'});
      assert.equal(reopened.client.getState().nodeDisplayMode, 'default');
      assertApplicationOnly(reopened.calls);
    } finally {reopened.client.dispose();}
    assertApplicationOnly(native.calls);
  } finally {native.client.dispose();}
});

test('节点排序和显示模式可并发保存，重启恢复上次成功保存的排序', async () => {
  const native = await fixture();
  try {
    assert.equal(native.client.getState().nodeSortMode ?? 'default', 'default');
    const resume = native.holdNextClientWrite();
    const sort = native.client.command('setNodeSortMode', {mode: 'name'});
    const layout = native.client.command('setNodeDisplayMode', {mode: 'compact'});
    const theme = native.client.command('setTheme', {theme: 'light'});
    resume();
    await Promise.all([sort, layout, theme]);
    assertApplicationOnly(native.calls);
  } finally {native.client.dispose();}

  const reopened = await fixture(native.records);
  try {
    assert.equal(reopened.client.getState().nodeSortMode, 'name');
    assert.equal(reopened.client.getState().nodeDisplayMode, 'compact');
    assert.equal(reopened.client.getState().theme, 'light');

    reopened.setFailWrite(true);
    await reopened.client.command('setNodeSortMode', {mode: 'delay'});
    assert.equal(reopened.client.getState().nodeSortMode, 'name');
    assert.match(reopened.client.getState().error!, /不可写/);

    reopened.setFailWrite(false);
    await reopened.client.command('setNodeSortMode', {mode: 'delay'});
    assert.equal(reopened.client.getState().nodeSortMode, 'delay');
    assertApplicationOnly(reopened.calls);
  } finally {reopened.client.dispose();}

  const restored = await fixture(native.records);
  try {assert.equal(restored.client.getState().nodeSortMode, 'delay');}
  finally {restored.client.dispose();}
});

test('旧配置没有节点排序或包含未知值时按订阅原始顺序打开', async () => {
  for (const saved of [{}, {nodeSortMode: 'unknown'}]) {
    const native = await fixture(new Map<string, unknown>([
      [PREFERENCES_KEY, {version: 1, preferences: initialPreferences()}],
      [CLIENT_KEY, {version: 1, theme: 'dark', profiles: [], ...saved}],
    ]));
    try {
      assert.equal(native.client.getState().nodeSortMode, 'default');
      assert.equal(native.client.getState().theme, 'dark');
      assert.equal(native.client.getState().storageLoadError, undefined);
    } finally {native.client.dispose();}
  }
});

test('setAppearance保存并可由新控制器重读，背景选择和清除不改变连接状态', async () => {
  const native = await fixture();
  try {
    const core = structuredClone(native.client.getState().core);
    await native.client.command('setAppearance', {patch: {accentColor: '#f4d35e', backgroundOpacity: .35, backgroundFit: 'contain'}});
    native.setPicked(LOCAL_IMAGE);
    await native.client.command('pickBackground');
    await native.client.command('setAppearance', {patch: {backgroundFit: 'repeat'}});
    const replacement = {uri: 'file:///C:/Nodex/config/test-only/new-background.png', name: '新背景.png'};
    native.setPicked(replacement);
    await native.client.command('pickBackground');
    const expected = {accentColor: '#F4D35E', backgroundOpacity: .35, backgroundFit: 'repeat', background: replacement};
    assert.deepEqual(native.client.getState().appearance, expected);
    assert.deepEqual((native.records.get(CLIENT_KEY) as {appearance: unknown}).appearance, expected);
    assert.deepEqual(native.client.getState().core, core); assertApplicationOnly(native.calls);
    const restored = await fixture(native.records);
    try {assert.deepEqual(restored.client.getState().appearance, expected);} finally {restored.client.dispose();}
    await native.client.command('setAppearance', {patch: {accentColor: null, background: null}});
    assert.deepEqual(native.client.getState().appearance, {backgroundOpacity: .35, backgroundFit: 'repeat'});
    assert.deepEqual(native.client.getState().core, core); assertApplicationOnly(native.calls);
  } finally {native.client.dispose();}
});

test('外观保存或选择图片落盘失败回滚状态与磁盘，取消选择无任何变化', async () => {
  const native = await fixture();
  try {
    await native.client.command('setAppearance', {patch: {accentColor: '#112233', backgroundOpacity: .2}});
    const previous = structuredClone(native.client.getState().appearance), stored = structuredClone(native.records.get(CLIENT_KEY)), core = structuredClone(native.client.getState().core);
    native.setFailWrite(true);
    await native.client.command('setAppearance', {patch: {accentColor: '#F4D35E'}});
    assert.match(native.client.getState().error!, /不可写/); assert.deepEqual(native.client.getState().appearance, previous); assert.deepEqual(native.records.get(CLIENT_KEY), stored);
    native.setPicked(LOCAL_IMAGE); await native.client.command('pickBackground');
    assert.match(native.client.getState().error!, /不可写/); assert.deepEqual(native.client.getState().appearance, previous); assert.deepEqual(native.records.get(CLIENT_KEY), stored);
    native.setFailWrite(false); native.setPicked({cancelled: true});
    const writes = native.calls.filter(call => call.method === 'storage.set').length;
    await native.client.command('pickBackground');
    assert.equal(native.calls.filter(call => call.method === 'storage.set').length, writes);
    assert.deepEqual(native.client.getState().appearance, previous); assert.deepEqual(native.records.get(CLIENT_KEY), stored);
    assert.deepEqual(native.client.getState().core, core); assertApplicationOnly(native.calls);
  } finally {native.client.dispose();}
});

test('非法外观更新不落盘、不覆盖既有偏好且不触及核心', async () => {
  const native = await fixture();
  try {
    const before = structuredClone(native.client.getState().appearance), core = structuredClone(native.client.getState().core), records = structuredClone(native.records);
    for (const patch of [{accentColor: '#12'}, {backgroundOpacity: -1}, {background: {uri: 'https://example.com/not-local.png'}}]) {
      await native.client.command('setAppearance', {patch});
      assert.ok(native.client.getState().error); assert.deepEqual(native.client.getState().appearance, before);
    }
    assert.equal(native.calls.some(call => call.method === 'storage.set'), false);
    assert.deepEqual(native.records, records); assert.deepEqual(native.client.getState().core, core); assertApplicationOnly(native.calls);
  } finally {native.client.dispose();}
});

test('颜色输入失焦与滑块松手的两次提交都保存，保持提交顺序', async () => {
  const native = await fixture();
  try {
    const release = native.holdNextClientWrite(false);
    const first = native.client.command('setAppearance', {patch: {accentColor: '#124356'}});
    const second = native.client.command('setAppearance', {patch: {backgroundOpacity: .58}});
    const third = native.client.command('setAppearance', {patch: {accentColor: '#192837'}});
    release();
    await Promise.all([first, second, third]);
    assert.deepEqual(native.client.getState().appearance, {accentColor: '#192837', backgroundOpacity: .58});
    assert.deepEqual((native.records.get(CLIENT_KEY) as {appearance: unknown}).appearance, native.client.getState().appearance);
  } finally {native.client.dispose();}
});

test('主题保存失败后才执行排队的图片选择，不让旧操作回滚覆盖新图片', async () => {
  const native = await fixture();
  try {
    const release = native.holdNextClientWrite(true);
    const save = native.client.command('setAppearance', {patch: {accentColor: '#123456'}});
    for (let i = 0; i < 30 && !native.calls.some(call => call.method === 'storage.set'); i++) await new Promise<void>(resolve => setImmediate(resolve));
    native.setPicked(LOCAL_IMAGE);
    const pick = native.client.command('pickBackground');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(native.calls.some(call => call.method === 'appearance.background.pick'), false);
    release(); await Promise.all([save, pick]);
    assert.deepEqual(native.client.getState().appearance, {backgroundOpacity: .2, background: LOCAL_IMAGE});
    assert.deepEqual((native.records.get(CLIENT_KEY) as {appearance: unknown}).appearance, native.client.getState().appearance);
    assertApplicationOnly(native.calls);
  } finally {native.client.dispose();}
});
