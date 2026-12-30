import assert from 'node:assert/strict';
import test from 'node:test';
import {shareNamedList} from '../src/snapshot-sharing';

test('identical parsed records reuse rows and the entire array', () => {
  const previous = [{name: 'A', delay: 0, selected: false, history: [{time: 1, delay: 3}]}];
  const next = JSON.parse(JSON.stringify(previous)) as typeof previous;
  assert.equal(shareNamedList(previous, next), previous);
  assert.notEqual(next[0], previous[0]);
});

test('only a changed node is replaced', () => {
  const previous = [{name: 'A', delay: 10}, {name: 'B', delay: 20}];
  const next = [{name: 'A', delay: 11}, {name: 'B', delay: 20}];
  const result = shareNamedList(previous, next);
  assert.notEqual(result, previous);
  assert.equal(result[0], next[0]);
  assert.equal(result[1], previous[1]);
});

test('reordering follows next while keeping the matching old rows', () => {
  const previous = [{name: 'A'}, {name: 'B'}];
  const result = shareNamedList(previous, [{name: 'B'}, {name: 'A'}]);
  assert.notEqual(result, previous);
  assert.equal(result[0], previous[1]);
  assert.equal(result[1], previous[0]);
});

test('field deletion and undefined are distinct, false and zero are retained', () => {
  type Row = {name: string; value?: unknown};
  const previous: Row[] = [{name: 'A', value: undefined}, {name: 'B', value: false}, {name: 'C', value: 0}];
  const next: Row[] = [{name: 'A'}, {name: 'B', value: 0}, {name: 'C', value: false}];
  const result = shareNamedList(previous, next);
  for (let i = 0; i < next.length; i++) assert.equal(result[i], next[i]);
  assert.equal(Object.prototype.hasOwnProperty.call(result[0], 'value'), false);
  assert.equal(shareNamedList([{name: 'A', value: undefined}], [{name: 'A', value: undefined}])[0].value, undefined);
});

test('nested group member order and nested field deletion are detected', () => {
  const previous = [{name: 'Group', all: ['A', 'B'], info: {healthy: false, delay: 0}}];
  assert.equal(shareNamedList(previous, [{info: {delay: 0, healthy: false}, name: 'Group', all: ['A', 'B']}]), previous);
  const reordered = [{name: 'Group', all: ['B', 'A'], info: {healthy: false, delay: 0}}];
  assert.equal(shareNamedList(previous, reordered)[0], reordered[0]);
});

test('new rows, removed rows and empty lists preserve next shape', () => {
  const previous = [{name: 'A'}, {name: 'B'}];
  const next = [{name: 'B'}, {name: 'C'}];
  const result = shareNamedList(previous, next);
  assert.equal(result[0], previous[1]);
  assert.equal(result[1], next[1]);
  assert.deepEqual(shareNamedList(previous, []), []);
  const empty: {name: string}[] = [];
  assert.equal(shareNamedList(empty, []), empty);
});

test('frozen inputs and nested records are never mutated', () => {
  const previous = [{name: 'A', members: Object.freeze(['B']), extra: Object.freeze({enabled: false})}];
  const next = [{name: 'A', members: Object.freeze(['B']), extra: Object.freeze({enabled: false})}];
  Object.freeze(previous[0]); Object.freeze(next[0]); Object.freeze(previous); Object.freeze(next);
  assert.equal(shareNamedList(previous, next), previous);
});

test('duplicate names consume matching previous entries without overwriting another row', () => {
  const previous = [{name: 'A', value: 1}, {name: 'A', value: 2}];
  const result = shareNamedList(previous, [{name: 'A', value: 2}, {name: 'A', value: 1}]);
  assert.equal(result[0], previous[1]);
  assert.equal(result[1], previous[0]);
});
