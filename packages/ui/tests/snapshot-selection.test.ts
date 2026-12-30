import assert from 'node:assert/strict';
import test from 'node:test';
import {selectSnapshot} from '../src/snapshot-selection';

test('后台流量不刷新表单，实际选中的设置变化立即可见', () => {
  let state = {traffic: 0, settings: {timeout: 5000}};
  const read = selectSnapshot(() => state, next => ({settings: next.settings}));
  const initial = read();
  for (let traffic = 1; traffic <= 120; traffic++) {
    state = {...state, traffic};
    assert.equal(read(), initial);
  }
  state = {...state, settings: {timeout: 7500}};
  assert.notEqual(read(), initial);
  assert.equal(read().settings.timeout, 7500);
});

test('相同快照多次读取复用结果，包含 undefined 的不同字段也能区分', () => {
  let state = {first: true};
  let count = 0;
  const read = selectSnapshot(() => state, current => {
    count++;
    return current.first ? {a: undefined} : {b: undefined};
  });
  const initial = read();
  assert.equal(read(), initial);
  assert.equal(count, 1);
  state = {first: false};
  assert.deepEqual(read(), {b: undefined});
  assert.notEqual(read(), initial);
});
