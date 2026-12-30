import assert from 'node:assert/strict';
import test from 'node:test';
import type {ServiceCheck, ServiceID, ServiceSettings} from '@nodex/contracts';
import {enabledServices, moveService, normalizeServiceSettings, SERVICE_TARGETS, serviceStatus, serviceSummary} from '../src/service-status';

const all = SERVICE_TARGETS.map(target => target.id);
const result = (name: ServiceID, status: ServiceCheck['status'] = 'available', delay?: number): ServiceCheck => ({name, status, delay, checkedAt: '2026-11-18T01:00:00Z'});

test('所有服务默认启用，首页仅按顺序取前四项', () => {
  assert.deepEqual(all, ['google', 'github', 'youtube', 'chatgpt', 'claude', 'gemini', 'netflix', 'disney-plus', 'prime-video', 'spotify', 'tiktok', 'discord', 'bilibili']);
  assert.deepEqual(enabledServices(), all);
  assert.deepEqual(enabledServices().slice(0, 4), all.slice(0, 4));
  assert.deepEqual(enabledServices({order: ['netflix', 'google'], disabled: ['google']}), ['netflix', ...all.filter(name => name !== 'netflix' && name !== 'google')]);
});

test('兼容缺项、重复、未知服务的旧设置，最少保留一项，输入不被修改', () => {
  const partial = {order: ['netflix', 'netflix', 'future'], disabled: ['github', 'github', 'future']} as unknown as ServiceSettings;
  const original = structuredClone(partial);
  const normalized = normalizeServiceSettings(partial);
  assert.equal(normalized.order.length, 13);
  assert.equal(normalized.order[0], 'netflix');
  assert.deepEqual(normalized.disabled, ['github']);
  assert.deepEqual(partial, original);
  assert.deepEqual(enabledServices({order: all, disabled: all}), ['google']);
});

test('服务排序只交换相邻项，不改原数组，边界不越界', () => {
  const original = [...all];
  const moved = moveService(original, 'github', -1);
  assert.deepEqual(moved.slice(0, 3), ['github', 'google', 'youtube']);
  assert.deepEqual(original, all);
  assert.equal(moveService(original, 'google', -1), original);
  assert.equal(moveService(original, 'bilibili', 1), original);
  assert.deepEqual(moveService(moved, 'github', 1), original);
});

test('首页全部可用只统计当前四项，未测与检测中不会冒充可用', () => {
  const shown = all.slice(0, 4);
  assert.equal(serviceSummary(shown, [], []), undefined);
  assert.equal(serviceSummary(shown, shown.slice(0, 3).map(name => result(name)), []), undefined);
  assert.deepEqual(serviceSummary(shown, [...shown.map(name => result(name)), result('netflix', 'failed')], []), {label: '全部可用', tone: 'positive'});
  assert.deepEqual(serviceSummary(shown, [result('google', 'restricted')], []), {label: '1 项异常', tone: 'warning'});
  assert.deepEqual(serviceSummary(shown, shown.map(name => result(name)), ['google']), {label: '检测中', tone: 'muted'});
});

test('完整后端状态映射，与检测中/待检测严格区分，不伪造延迟或成功', () => {
  assert.deepEqual(serviceStatus(), {label: '待检测', tone: 'muted'});
  assert.deepEqual(serviceStatus(result('google', 'available', 0)), {label: '0 ms', tone: 'positive'});
  assert.deepEqual(serviceStatus(result('google')), {label: '可用', tone: 'positive'});
  assert.deepEqual(serviceStatus(result('google', 'failed'), true), {label: '检测中', tone: 'muted'});
  for (const status of ['unavailable', 'restricted', 'disallowed-isp', 'blocked', 'unsupported-region', 'originals-only', 'coming-soon', 'timeout', 'failed'] as const) {
    assert.notEqual(serviceStatus(result('google', status)).tone, 'positive', status);
    assert.notEqual(serviceStatus(result('google', status)).label, '待检测', status);
  }
});
