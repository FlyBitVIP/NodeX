import assert from 'node:assert/strict';
import test from 'node:test';
import {INITIAL_CORE, type AppAccessPolicy, type NativeTransport} from '@nodex/contracts';
import {createClient} from '../src';

test('应用访问控制仅在 Android 发出原生命令', async () => {
  const transport: NativeTransport = {async invoke() {throw new Error('非 Android 不应请求本机应用');}};
  for (const platform of ['ios', 'windows', 'linux', 'macos']) {
    const client = createClient(transport, {platform});
    try {
      await client.command('loadAppAccess');
      await client.command('saveAppAccess', {mode: 'all', allow: [], deny: []});
      assert.equal(client.getState().appAccessPolicy, undefined);
      assert.equal(client.getState().appAccessError, undefined);
    } finally {client.dispose();}
  }
});

test('白名单校验与失败保留现有状态，保存和重新读取按顺序同步两份名单', async () => {
  const initial: AppAccessPolicy = {mode: 'all', allow: [], deny: []};
  const wanted: AppAccessPolicy = {mode: 'allow', allow: ['test.browser'], deny: ['test.mail']};
  let saved = initial;
  const calls: string[] = [];
  let failure = true;
  const transport: NativeTransport = {async invoke(method, raw) {
    calls.push(method);
    const reply = (data: unknown) => JSON.stringify({ok: true, data});
    if (method === 'appAccess.load') return reply(saved);
    if (method === 'appAccess.list') return reply({apps: [{packageName: 'test.browser', name: '测试浏览器', system: false}]});
    if (method === 'appAccess.save') {
      if (failure) return JSON.stringify({ok: false, error: {code: 'APP_ACCESS_NOT_INSTALLED', message: '选中的应用已卸载。'}});
      saved = JSON.parse(raw);
      return reply(saved);
    }
    assert.equal(method, 'core.snapshot');
    return reply({...INITIAL_CORE, state: 'running', generation: 8, tun: true});
  }};
  const client = createClient(transport, {platform: 'android'});
  try {
    await client.command('loadAppAccess');
    assert.deepEqual(client.getState().appAccessPolicy, initial);
    assert.equal(client.getState().appAccessApps?.[0]?.name, '测试浏览器');

    await client.command('saveAppAccess', {...initial, mode: 'allow'});
    assert.match(client.getState().appAccessError!, /至少选择/);
    assert.equal(calls.includes('appAccess.save'), false);

    await client.command('saveAppAccess', {...wanted});
    assert.equal(client.getState().appAccessError, '选中的应用已卸载。');
    assert.deepEqual(client.getState().appAccessPolicy, initial);
    assert.equal(client.getState().alerts, undefined);

    failure = false;
    const apply = client.command('saveAppAccess', {...wanted});
    const reload = client.command('loadAppAccess');
    await Promise.all([apply, reload]);
    assert.deepEqual(calls.slice(-4), ['appAccess.save', 'core.snapshot', 'appAccess.load', 'appAccess.list']);
    assert.deepEqual(client.getState().appAccessPolicy, wanted);
    assert.equal(client.getState().appAccessError, undefined);
    assert.equal(client.getState().core.tun, true);
    assert.equal(client.getState().busy.saveAppAccess, false);
  } finally {client.dispose();}
});
