import assert from 'node:assert/strict';
import test from 'node:test';
import {connectionAge, requestTraffic} from '../src/home-traffic';

test('实时连接时长采用快照采样时刻，异常与不足一分钟分别处理', () => {
  const start = '2026-01-01T08:00:00Z', at = Date.parse(start);
  assert.equal(connectionAge(start, at + 76_680_000), '21.3 h');
  assert.equal(connectionAge(start, at + 3599_000), '59 min');
  assert.equal(connectionAge(start, at + 1900), '1 s');
  assert.equal(connectionAge(start, at - 1), '0 s');
  assert.equal(connectionAge('未知', at), '—');
});

test('请求流量使用同一个连接的上下行累计，缺失流量保留未知', () => {
  assert.equal(requestTraffic({upload: 768, download: 256}), '1 KB');
  assert.equal(requestTraffic({upload: 0, download: 0}), '0 B');
  assert.equal(requestTraffic({upload: 24}), '—');
  assert.equal(requestTraffic({upload: -1, download: 22}), '—');
});
