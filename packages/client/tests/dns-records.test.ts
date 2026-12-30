import assert from 'node:assert/strict';
import test from 'node:test';
import {dnsRecord} from '../src/management';

test('节点记录保留单独核对的地址并兼容旧服务的映射应答', () => {
  const row = {domain: 'node.test', type: 'A', initiator: 'proxy', time: '2026-11-18T00:00:00Z',
    category: 'node', delay: 2, cached: false, answers: ['198.18.2.66'],
    source: 'lookup', reference: {addresses: ['192.0.2.10'], checkedAt: '2026-11-18T00:00:01Z'}};
  assert.deepEqual(dnsRecord(row).reference, row.reference);
  assert.deepEqual(dnsRecord(row).answers, []);
  assert.equal(dnsRecord(row).entryAddressUnavailable, true);
  assert.deepEqual(dnsRecord({...row, answers: ['192.168.20.5', '198.18.2.66']}).answers, ['192.168.20.5']);
  assert.throws(() => dnsRecord({...row, reference: {addresses: [], checkedAt: row.time}}), /DNS 响应无效/);
  assert.throws(() => dnsRecord({...row, entryAddressUnavailable: 'true'}), /DNS 响应无效/);
});

test('普通域名保留映射应答及警告', () => {
  const record = {domain: 'ordinary.invalid', type: 'A', initiator: 'direct', upstream: 'udp://119.29.29.29:53', cached: false,
    answers: ['198.18.2.66'], rcode: 'NOERROR', delay: 1, time: '2026-11-18T00:00:00Z', category: 'direct',
    addressWarning: '映射地址'};
  assert.deepEqual(dnsRecord(record), record);
  assert.equal(dnsRecord(record).error, undefined);
  for (const addressWarning of [null, 123, {}, []]) {
    assert.throws(() => dnsRecord({...record, addressWarning}), /DNS 响应无效/);
  }
  const legacy = {...record, addressWarning: undefined};
  assert.deepEqual(dnsRecord(legacy), legacy);
});

test('核对 DNS 按实际应答地址透传，允许旧内核或部分地址缺少来源', () => {
  const row = {domain: 'node.test', type: 'A', initiator: 'proxy', time: '2026-11-18T00:00:00Z',
    delay: 1, cached: false, answers: [], upstream: 'udp://192.0.2.53:53'};
  const reference = {addresses: ['192.0.2.1', '192.0.2.2'], checkedAt: row.time};
  const upstreams = {'192.0.2.1': 'https://resolver.test'};
  assert.deepEqual(dnsRecord({...row, reference: {...reference, upstreams}}).reference, {...reference, upstreams});
  assert.deepEqual(dnsRecord({...row, reference}).reference, reference);
  for (const invalid of [null, [], 'dns.test', {'192.0.2.8': 'dns.test'}, {'192.0.2.1': 1}, {'192.0.2.1': '  '}]) {
    assert.throws(() => dnsRecord({...row, reference: {...reference, upstreams: invalid}}), /DNS 响应无效/);
  }
  assert.throws(() => dnsRecord({...row, upstream: {name: 'dns.test'}}), /DNS 响应无效/);
});
