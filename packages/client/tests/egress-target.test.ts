import assert from 'node:assert/strict';
import test from 'node:test';
import {egressSelections, type ProxyGroup} from '@nodex/contracts';

const groups: ProxyGroup[] = [
  {name: 'Pick', type: 'Selector', now: 'Auto', all: ['Auto', 'A']},
  {name: 'Auto', type: 'URLTest', now: 'A', all: ['A', 'B']},
  {name: 'Unused', type: 'Fallback', now: 'C', all: ['C', 'D']},
  {name: 'Balance', type: 'LoadBalance', now: '', all: ['Auto', 'Unused']},
  {name: 'GLOBAL', type: 'Selector', now: 'Pick', all: ['Pick', 'DIRECT'], source: 'internal'},
];

test('显式出口只追踪自身选择链，直连不受任何自动组改变影响', () => {
  const changed = groups.map(group => group.name === 'Unused' ? {...group, now: 'D'} : group);
  assert.deepEqual(egressSelections(groups, 'Pick'), egressSelections(changed, 'Pick'));
  assert.deepEqual(egressSelections(groups, 'DIRECT'), []);
  assert.deepEqual(egressSelections(changed, 'DIRECT'), []);
  assert.notDeepEqual(egressSelections(groups), egressSelections(changed));
});

test('相关嵌套自动组变化使规则及全局探测失效，负载均衡保留全部相关分支', () => {
  const changed = groups.map(group => group.name === 'Auto' ? {...group, now: 'B'} : group);
  for (const target of ['Pick', 'GLOBAL', 'Balance']) assert.notDeepEqual(egressSelections(groups, target), egressSelections(changed, target));
  const other = groups.map(group => group.name === 'Unused' ? {...group, now: 'D'} : group);
  assert.notDeepEqual(egressSelections(groups, 'Balance'), egressSelections(other, 'Balance'));
  const cycle = [{name: 'Cycle', type: 'Selector', now: 'Cycle', all: ['Cycle']}];
  assert.deepEqual(egressSelections(cycle, 'Cycle'), [['Cycle', 'Cycle']]);
  assert.deepEqual(egressSelections([...groups].reverse(), 'Pick'), egressSelections(groups, 'Pick'));
});
