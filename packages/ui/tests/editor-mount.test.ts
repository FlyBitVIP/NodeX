import assert from 'node:assert/strict';
import test from 'node:test';
import {createEditorMount, type EditorMountPhase, type EditorRect} from '../src/editor/native-mount';

type Measured = (x: number, y: number, width: number, height: number) => void;
const rect: EditorRect = {x: 92, y: 110, width: 800, height: 500};
function fixture(measure: (callback: Measured) => void, acknowledge = true) {
  const changes: Array<{phase: EditorMountPhase; error?: string}> = [];
  let current = false;
  let opens = 0;
  const mount = createEditorMount({measure, open: async value => {assert.deepEqual(value, rect); opens++; current = acknowledge;}, confirmed: () => current,
    failure: () => undefined, changed: (phase, error) => changes.push({phase, error}), attempts: 2, timeoutMs: 8, retryMs: 0});
  return {mount, changes, opens: () => opens, loseSession: () => {current = false;}};
}

test('编辑器测量未回调时有界失败，不静默停留或发送open', async () => {
  const value = fixture(() => {});
  assert.equal(await value.mount.start(), false);
  assert.equal(value.opens(), 0);
  assert.equal(value.changes.at(-1)?.phase, 'error');
  assert.match(value.changes.at(-1)?.error || '', /位置和尺寸/);
  value.mount.dispose();
});

test('编辑器首次0尺寸后恢复，只以有效客户端DIP打开一次', async () => {
  let measurements = 0;
  const value = fixture(callback => {measurements++; if (measurements === 1) callback(0, 0, 0, 0); else callback(92, 110, 800, 500);});
  assert.equal(await value.mount.start(), true);
  assert.equal(measurements, 2);
  assert.equal(value.opens(), 1);
  assert.equal(value.changes.at(-1)?.phase, 'ready');
  value.mount.dispose();
});

test('超时后的晚测量回调不触发open或更改失败状态', async () => {
  const callbacks: Measured[] = [];
  const value = fixture(callback => callbacks.push(callback));
  assert.equal(await value.mount.start(), false);
  callbacks.forEach(callback => callback(92, 110, 800, 500));
  assert.equal(value.opens(), 0);
  assert.equal(value.changes.at(-1)?.phase, 'error');
  value.mount.dispose();
});

test('卸载取消未回调测量，晚回调不能打开已离开的页面', async () => {
  let callback: Measured | undefined;
  const value = fixture(measured => {callback = measured;});
  const opening = value.mount.start();
  value.mount.dispose(); callback?.(92, 110, 800, 500);
  assert.equal(await opening, false);
  assert.equal(value.opens(), 0);
  assert.equal(value.changes.some(item => item.phase === 'ready'), false);
});

test('open返回但当前session未确认时不能宣称编辑器ready', async () => {
  const value = fixture(callback => callback(92, 110, 800, 500), false);
  assert.equal(await value.mount.start(), false);
  assert.equal(value.opens(), 1);
  assert.equal(value.changes.some(item => item.phase === 'ready'), false);
  assert.match(value.changes.at(-1)?.error || '', /当前编辑会话/);
  value.mount.dispose();
});

test('已确认会话重复start不重新open，失去会话也不覆盖原有编辑输入', async () => {
  const value = fixture(callback => callback(92, 110, 800, 500));
  assert.equal(await value.mount.start(), true);
  assert.equal(await value.mount.start(), true);
  value.loseSession();
  assert.equal(await value.mount.start(), false);
  assert.equal(value.opens(), 1);
  assert.match(value.changes.at(-1)?.error || '', /未自动覆盖/);
  value.mount.dispose();
});

test('首轮测量超时后用户重试，ref恢复可打开当前会话', async () => {
  let available = false;
  const value = fixture(callback => {if (available) callback(92, 110, 800, 500);});
  assert.equal(await value.mount.start(), false);
  assert.equal(value.opens(), 0);
  available = true;
  assert.equal(await value.mount.start(), true);
  assert.equal(value.opens(), 1);
  assert.equal(value.changes.at(-1)?.phase, 'ready');
  value.mount.dispose();
});
