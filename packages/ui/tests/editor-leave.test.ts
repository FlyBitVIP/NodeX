import {strict as assert} from 'node:assert';
import test from 'node:test';
import {requestEditorLeave} from '../src/editor/leave';

test('WebView 读取失败时保留页面直到确认，可主动放弃并继续导航', async () => {
  let exits = 0;
  let approval: (() => void) | undefined;
  await requestEditorLeave({
    original: 'original', read: async () => {throw new Error('WebView process exited');},
    current: () => true, leave: () => {exits++;},
    confirm: (title, _message, action) => {assert.match(title, /无法读取/); approval = action;},
  });
  assert.equal(exits, 0);
  assert.ok(approval);
  approval();
  assert.equal(exits, 1);
});
test('撤销回原文允许直接退出，旧文档确认不能关闭新文档', async () => {
  let current = true, exits = 0;
  let approval: (() => void) | undefined;
  const options = {original: 'old', current: () => current, leave: () => {exits++;},
    confirm: (_title: string, _message: string, action: () => void) => {approval = action;}};
  await requestEditorLeave({...options, read: async () => 'old'});
  assert.equal(exits, 1);
  await requestEditorLeave({...options, read: async () => 'new'});
  assert.ok(approval);
  current = false; approval();
  assert.equal(exits, 1);
});
