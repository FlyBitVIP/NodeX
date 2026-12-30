import assert from 'node:assert/strict';
import test from 'node:test';
import type {NodeDiagnosis} from '@nodex/contracts';
import {date} from '../src/device-time';
import {diagnosisText} from '../src/diagnosis-report';

test('复制完整诊断，保留多地址、真实拨号过程、失败位置与之后未执行的步骤', () => {
  const at = '2026-11-18T02:03:04Z';
  const report: NodeDiagnosis = {name: '🇭🇰 节点 A', type: 'VLESS', status: 'error', startedAt: at, finishedAt: at,
    requestId: 'diagnosis-42', error: '证书校验失败', steps: [
      {id: 'entry_dns', status: 'ok', message: '完成', delayMs: 0, addresses: ['192.0.2.1', '2001:db8::1'],
        source: 'resolver', cached: false, primaryUpstreams: ['tls://dns.test'], primaryError: '重试', upstreams: ['https://dns.test/query'],
        resolution: {source: 'hosts', addresses: ['192.0.2.3'], failedTypes: ['AAAA']},
        reference: {addresses: ['192.0.2.4'], checkedAt: at, upstreams: {'192.0.2.4': 'https://backup.test/query'}}},
      {id: 'entry_connect', status: 'ok', message: '', actualAddress: '192.0.2.3:443', observedAddress: '192.0.2.1:443', connectionAttempts: [
        {address: '[2001:db8::1]:443', network: 'tcp', status: 'discarded', firstResponse: true, delayMs: 0},
        {address: '192.0.2.1:443', network: 'tcp', status: 'selected', delayMs: 18},
        {address: '192.0.2.3:443', network: 'tcp', status: 'failed', error: '对端拒绝请求'},
        {address: '192.0.2.4', status: 'not_observed'},
      ], events: [
        {status: 'error', at, message: '连接被拒绝', address: '192.0.2.3:443', delayMs: 0},
        {status: 'ok', at, message: '连接已建立', address: '192.0.2.1:443', delayMs: 18},
      ]},
      {id: 'node_tls', status: 'error', message: 'hostname mismatch'},
      {id: 'authentication', status: 'not_executed', message: '握手已中止'},
      {id: 'url_test', status: 'not_executed', message: ''},
    ]};
  const text = diagnosisText(report.name, report);
  for (const value of [report.name, report.requestId!, report.type, date(at), report.error!, '192.0.2.1、2001:db8::1', 'https://dns.test/query',
    'tls://dns.test', '192.0.2.3', '192.0.2.4（https://backup.test/query）', 'AAAA', '命中缓存：否', '耗时：0 ms', '原节点 DNS 查询失败：重试',
    '连接地址：192.0.2.3:443', '观测对端：192.0.2.1:443', '连接被拒绝（0 ms）','连接已建立（18 ms）', 'hostname mismatch', '4. 身份验证［未执行］', '握手已中止']) assert.ok(text.includes(value), value);
  assert.ok(text.indexOf('连接被拒绝') < text.indexOf('连接已建立'));
  assert.ok(text.includes('[2001:db8::1]:443 · TCP · 已弃用 · 最先响应 · TCP 建连耗时 0 ms'));
  assert.ok(text.includes('192.0.2.1:443 · TCP · 已采用 · TCP 建连耗时 18 ms'));
  assert.ok(text.includes('192.0.2.3:443 · TCP · 连接失败 · 对端拒绝请求'));
  assert.ok(text.includes('192.0.2.4 · 未观察到拨号'));
  assert.match(diagnosisText('A', undefined, '握手前通信失败', 'NATIVE_TRANSPORT'), /A\n诊断错误：握手前通信失败（NATIVE_TRANSPORT）/);
});

test('复制报告保留每个 DNS 独立的 TTL、拨号等待时间及握手 IP TTL 的观测状态', () => {
  const at = '2026-11-26T14:19:20Z';
  const report: NodeDiagnosis = {name: 'A', type: 'AnyTLS', startedAt: at, status: 'success', steps: [
    {id: 'entry_dns', status: 'ok', message: '', resolution: {domain: 'entry.example', source: 'resolver', addresses: ['192.0.2.1', '192.0.2.2'], resolvers: [
      {upstream: 'dns-a', answers: [{address: '192.0.2.1', ttl: 0}, {address: '192.0.2.2', ttl: 20}]},
      {upstream: 'dns-b', answers: [{address: '192.0.2.1', ttl: 9}]},
    ]}},
    {id: 'entry_connect', status: 'ok', message: '', connectionAttempts: [
      {address: '192.0.2.1', status: 'selected', delayUs: 4100}, {address: '192.0.2.2', status: 'discarded', waitUs: 3300},
    ]},
    {id: 'node_tls', status: 'ok', message: '', events: [{at, status: 'info', message: 'TLS ALPN h2', packetTtlUnavailable: true}]},
  ]};
  const text = diagnosisText('A', report);
  for (const detail of ['入口域名：entry.example', 'DNS：dns-a\n解析结果：192.0.2.1（TTL：0 s）、192.0.2.2（TTL：20 s）',
    'DNS：dns-b\n解析结果：192.0.2.1（TTL：9 s）', '耗时 4.1 ms', '未收到响应，弃用前等待 3.3 ms', 'TLS ALPN h2 · IP TTL / Hop Limit：无法观测']) {
    assert.ok(text.includes(detail), detail);
  }
});

test('诊断成功复制 HTTP 状态码、延迟和毫秒级事件时间；通信中断也保留部分报告', () => {
  const at = '2026-11-18T02:03:04.123Z';
  const report: NodeDiagnosis = {name: 'A', type: 'AnyTLS', startedAt: at, status: 'success', delay: 43,
    steps: [{id: 'url_test', status: 'ok', message: '测试完成', statusCode: 204, events: [{at, status: 'info', message: '收到应答'}]}]};
  const text = diagnosisText('A', report);
  assert.match(text, /HTTP 204/); assert.match(text, /测试延迟：43 ms/); assert.ok(text.includes(date(at) + ' (+0 ms) [信息] 收到应答'));
  const partial = diagnosisText('A', {...report, status: 'running'}, '等待超时', 'DIAGNOSIS_TIMEOUT');
  assert.ok(partial.includes('DIAGNOSIS_TIMEOUT') && partial.includes('收到应答'));
});

test('AnyTLS 复用连接时，复制报告区分完整候选、独立核对和观测对端', () => {
  const at = '2026-11-24T01:05:29Z';
  const addresses = ['192.0.2.10', '192.0.2.11', '192.0.2.12', '2001:db8::1', '2001:db8::2'];
  const reference = {addresses: ['192.0.2.100'], checkedAt: at, upstreams: {'192.0.2.100': 'https://dns.example/dns-query'}};
  const report: NodeDiagnosis = {name: 'AnyTLS 节点', type: 'AnyTLS', status: 'success', startedAt: at, finishedAt: at, steps: [
    {id: 'entry_dns', status: 'not_observable', message: '复用连接期间未观察到独立 DNS 应答',
      resolution: {addresses, source: 'resolver'}, reference},
    {id: 'entry_connect', status: 'not_observable', message: '复用连接', observedAddress: '192.0.2.11:443'},
      {id: 'node_tls', status: 'proven_by_request', message: '复用原有加密会话'},
  ]};
  const text = diagnosisText(report.name, report);
  assert.ok(text.includes(`DNS 返回 IP · 5 个：${addresses.join('、')}`));
  assert.ok(text.includes('入口核对地址：192.0.2.100（https://dns.example/dns-query）'));
  assert.match(text, /观测对端：192\.0\.2\.11:443/);
  assert.doesNotMatch(text, /连接地址：192\.0\.2\.11:443/);
  assert.match(text, /本次未观测到握手对端 IP/);
  assert.doesNotMatch(text, /握手对端 IP：/);

  report.steps[0].resolution = {addresses: [], source: 'resolver', failedTypes: ['A', 'AAAA']};
  const missing = diagnosisText(report.name, report);
  assert.match(missing, /暂未取得节点 DNS 应答地址/);
  assert.doesNotMatch(missing, /DNS 返回 IP ·/);
  assert.match(missing, /查询未完成：A、AAAA/);
  assert.match(missing, /入口核对地址：192\.0\.2\.100/);
});

test('握手摘要显示本轮对端，时间线保留先前失败的 IP，兼容只有事件的旧报告', () => {
  const at = '2026-11-26T14:19:20Z';
  const report: NodeDiagnosis = {name: 'A', type: 'AnyTLS', startedAt: at, status: 'success', steps: [
    {id: 'node_tls', status: 'ok', message: '重试成功', handshakeAddress: '[2001:db8::2]:443', events: [
      {at, status: 'error', address: '192.0.2.1:443', message: '证书错误'},
      {at, status: 'ok', address: '[2001:db8::2]:443', message: '完成握手'},
    ]},
  ]};
  const text = diagnosisText('A', report);
  assert.ok(text.includes('握手对端 IP：[2001:db8::2]:443'));
  assert.ok(text.includes('[失败] 192.0.2.1:443 证书错误'));
  delete report.steps[0].handshakeAddress;
  assert.ok(diagnosisText('A', report).includes('握手对端 IP：192.0.2.1:443、[2001:db8::2]:443'));
});
