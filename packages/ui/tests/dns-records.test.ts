import assert from 'node:assert/strict';
import test from 'node:test';
import {dnsAnswerGroups, dnsEmptyAnswer, dnsInitiatorLabel, dnsSourceLabel, entryDnsAddressLists} from '../src/dns-records';

test('手动入口查询与历史展示五条去重地址及各自应答的 DNS', () => {
  const ips = Array.from({length: 5}, (_, i) => '192.0.2.' + (i + 1));
  const first = 'tls://resolver-a:853', second = 'https://resolver-b';
  const upstreams = Object.fromEntries(ips.map((ip, i) => [ip, i < 2 ? [first] : i === 2 ? [first, second] : [second]]));
  assert.deepEqual(dnsAnswerGroups({answers: ips, cached: true, upstreams}), [
    {server: first, answers: ips.slice(0, 2)}, {server: first + '\n' + second, answers: ips.slice(2, 3)},
    {server: second, answers: ips.slice(3)},
  ]);
});

test('诊断优先展示完整的五个候选，独立保留拨号阶段收到的两条 DNS 地址', () => {
  const addresses = ['192.0.2.10', '192.0.2.11', '192.0.2.12', '2001:db8::1', '2001:db8::2'];
  const observed = addresses.slice(0, 2);
  assert.deepEqual(entryDnsAddressLists(observed, addresses), {
    addresses, dialAnswers: observed, verified: [],
  });
  assert.deepEqual(entryDnsAddressLists(addresses, addresses), {
    addresses, dialAnswers: [], verified: [],
  });
});

test('节点 DNS 应答独立计数，拨号和核对地址各自按来源去重', () => {
  const a = '192.0.2.10', b = '192.0.2.11', c = '192.0.2.12', v6 = '2001:db8::1';
  assert.deepEqual(entryDnsAddressLists([a, a, c], [a, b, b], [b, c, v6]), {
    addresses: [a, b], dialAnswers: [a, c], verified: [b, c, v6],
  });
  assert.deepEqual(entryDnsAddressLists([a, b]), {
    addresses: [a, b], dialAnswers: [], verified: [],
  });
  assert.deepEqual(entryDnsAddressLists([a, b], []), {
    addresses: [a, b], dialAnswers: [], verified: [],
  });
  assert.deepEqual(entryDnsAddressLists([], [a, b]), {
    addresses: [a, b], dialAnswers: [], verified: [],
  });
  assert.deepEqual(entryDnsAddressLists([], [], [v6, v6]), {
    addresses: [], dialAnswers: [], verified: [v6],
  });
});

test('DNS 应答按真实来源对齐，多条 A 或 AAAA 不会被遗漏', () => {
  const a = '192.0.2.10', b = '192.0.2.11', v6 = '2001:db8::1';
  const udp = 'udp://192.0.2.53:53', https = 'https://dns.example', tls = 'tls://v6.example:853';
  assert.deepEqual(dnsAnswerGroups({source: 'upstream', upstream: udp, cached: false, answers: [a],
    reference: {checkedAt: '', addresses: [a, b, v6], upstreams: {[a]: https, [b]: https, [v6]: tls}}}), [
    {server: udp + '\n' + https, answers: [a]}, {server: https, answers: [b]}, {server: tls, answers: [v6]},
  ]);
  assert.deepEqual(dnsAnswerGroups({source: 'upstream', upstream: udp, cached: false, answers: [a, b, a]}),
    [{server: udp, answers: [a, b]}]);
  assert.deepEqual(dnsAnswerGroups({source: 'diagnosis', upstream: 'system', cached: false, answers: [a, b]}),
    [{server: 'system', answers: [a, b]}]);
});

test('入口核对不用原始上游补来源，缓存、旧核对结果和空应答分别展示', () => {
  const ip = '192.0.2.10', reference = {addresses: [ip], checkedAt: ''};
  const row = {source: 'upstream' as const, cached: false, upstream: 'udp://119.29.29.29:53', answers: []};
  assert.deepEqual(dnsAnswerGroups({...row, reference}), [{server: '未记录', answers: [ip]}]);
  assert.deepEqual(dnsAnswerGroups({...row, reference: {...reference, upstreams: {[ip]: 'https://doh.pub'}}}),
    [{server: 'https://doh.pub', answers: [ip]}]);
  assert.deepEqual(dnsAnswerGroups({...row, cached: true, source: 'cache', answers: [ip]}), [{server: '缓存', answers: [ip]}]);
  assert.deepEqual(dnsAnswerGroups({...row, cached: true, source: 'cache', reference}), [{server: '未记录', answers: [ip]}]);
  assert.deepEqual(dnsAnswerGroups(row), [{server: row.upstream, answers: []}]);
});

test('DNS历史保留内核原始查询用途，缓存标志不能覆盖节点入口来源', () => {
  assert.equal(dnsInitiatorLabel({initiator: 'proxy', category: 'cache'}), '节点入口');
  assert.equal(dnsInitiatorLabel({initiator: 'direct', category: 'cache'}), '直连目标');
  assert.equal(dnsInitiatorLabel({initiator: 'app', category: 'other'}), '应用查询');
  assert.equal(dnsInitiatorLabel({initiator: 'rule', category: 'other'}), '规则查询');
  assert.equal(dnsInitiatorLabel({initiator: 'manual', category: 'other'}), '手动查询');
  assert.equal(dnsInitiatorLabel({initiator: 'other', category: 'node'}), '其他查询');
  assert.equal(dnsSourceLabel({source: 'diagnosis'}), '节点诊断查询');
});

test('DNS 空答案按地址族区分，正常无IPv6记录不显示为查询失败', () => {
  assert.equal(dnsEmptyAnswer({type: 'A', rcode: 'NOERROR'}), '无 IPv4 记录');
  assert.equal(dnsEmptyAnswer({type: 'AAAA', rcode: 'NOERROR'}), '无 IPv6 记录');
  assert.equal(dnsEmptyAnswer({type: 'MX', rcode: 'NOERROR'}), '无 MX 记录');
});

test('域名不存在与DNS服务器错误不混为正常空答案', () => {
  assert.equal(dnsEmptyAnswer({type: 'A', rcode: 'NXDOMAIN'}), '域名不存在（NXDOMAIN）');
  assert.equal(dnsEmptyAnswer({type: 'AAAA', rcode: 'NXDOMAIN'}), '域名不存在（NXDOMAIN）');
  assert.equal(dnsEmptyAnswer({type: 'A', rcode: 'SERVFAIL'}), 'DNS 返回 SERVFAIL');
  assert.equal(dnsEmptyAnswer({type: 'A'}), '未返回解析结果');
});
