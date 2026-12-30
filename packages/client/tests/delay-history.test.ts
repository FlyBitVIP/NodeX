import assert from 'node:assert/strict';
import test from 'node:test';
import {DelayHistory} from '../src/delay-history';
import type {ProxyNode} from '@nodex/contracts';

test('整批测速间隔不受停核、启动或少量节点未执行影响，订阅更新只清计时', () => {
  const history = new DelayHistory();
  const items: ProxyNode[] = [
    {name: 'A', type: 'ss', delayStatus: 'success', delay: 12},
    {name: 'B', type: 'provider', delayStatus: 'success', delay: 88},
  ];
  history.remember('p', 'r', items, 1);
  const skipped: ProxyNode = {name: 'B', type: 'provider', delayStatus: 'not_executed', delayErrorCode: 'PREVIEW_UNSUPPORTED', error: '私有路径'};
  history.remember('p', 'r', [items[0], skipped], 100, undefined, true);
  const restored = new DelayHistory();
  const raw = JSON.stringify(history.snapshot());
  assert.doesNotMatch(raw, /私有路径/);
  restored.restore(JSON.parse(raw), new Set(['p']));
  const previous = () => restored.get('p', 'r', '', items)?.results.get('B')?.delay;
  assert.equal(previous(), 88);
  assert.equal(restored.fresh('p', 'r', 101, ''), true);
  assert.equal(restored.fresh('p', 'r', 900100, ''), true);
  assert.equal(restored.fresh('p', 'r', 900101, ''), false);
  assert.equal(restored.fresh('p', 'other', 101, ''), false);
  assert.equal(restored.fresh('p', 'r', 101, 'new-target'), false);
  restored.remember('p', 'r', [items[0], {...skipped, delayErrorCode: 'PREVIEW_BUSY'}], 900100, undefined, true);
  assert.equal(restored.fresh('p', 'r', 900101, ''), true);
  assert.equal(restored.expire('p'), true);
  assert.equal(restored.fresh('p', 'r', 900101, ''), false);
  assert.equal(previous(), 88);
  restored.remember('p', 'r', items, 900102);
  assert.equal(restored.fresh('p', 'r', 900103, ''), true);
});

test('更换前置只作废链式出口，保留同订阅普通节点的成绩与计时', () => {
  const history = new DelayHistory();
  const items: ProxyNode[] = [
    {name: 'A', type: 'ss', delayStatus: 'success', delay: 12},
    {name: 'B', type: 'socks5', dialerProxy: 'auto', delayStatus: 'success', delay: 30},
  ];
  history.remember('p', 'r', items, 1, undefined, false, '/chain:A');
  const changed = history.get('p', 'r', '/chain:B', items);
  assert.equal(changed?.results.get('A')?.delay, 12);
  assert.equal(changed?.results.has('B'), false);
  assert.equal(history.fresh('p', 'r', 2, ''), true);
});
