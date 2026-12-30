import assert from 'node:assert/strict';
import test from 'node:test';
import {DNS_DESCRIPTIONS, DNS_FIELDS, dnsFallback, dnsFallbackText, dnsForm, dnsPolicyRows, dnsPolicyText, parseDnsForm} from '../src/dns-settings';

test('DNS 覆盖默认全空，不从订阅填值；false 和 0 是有效覆盖', () => {
  const form = dnsForm(null);
  assert.ok(Object.values(form).every(value => value === ''));
  assert.equal(parseDnsForm(form), null);
  assert.deepEqual(parseDnsForm({...form, ipv6: 'false', 'fake-ip-ttl': '0'}), {ipv6: false, 'fake-ip-ttl': 0});
});

test('DNS 数组留空继承，复杂策略按整项保存而非追加旧策略', () => {
  const saved = {'nameserver-policy': {'old.example': '1.1.1.1'}, nameserver: ['8.8.8.8'], 'use-hosts': false};
  const form = dnsForm(saved);
  form.nameserver = '\n  ';
  form['nameserver-policy'] = 'new.example:\n  - https://dns.example/dns-query\n';
  assert.deepEqual(parseDnsForm(form), {'use-hosts': false, 'nameserver-policy': {'new.example': ['https://dns.example/dns-query']}});
  assert.deepEqual(saved['nameserver-policy'], {'old.example': '1.1.1.1'});
});

test('DNS 非法枚举、非整数和非映射不会作为覆盖提交', () => {
  assert.throws(() => parseDnsForm({'enhanced-mode': 'invalid'}), /选项/);
  assert.throws(() => parseDnsForm({'cache-max-size': '-1'}), /整数/);
  assert.throws(() => parseDnsForm({'nameserver-policy': '- 1.1.1.1'}), /映射/);
  assert.throws(() => parseDnsForm({'nameserver-policy': 'a: 1\na: 2'}), /YAML/);
  assert.equal(parseDnsForm({'nameserver-policy': '{}'}), null);
});

test('DNS 启用仍由平台管理，显式Windows监听偏好可保留且端口0不被丢弃', () => {
  const form = dnsForm({enable: false, listen: '0.0.0.0:53', nameserver: ['9.9.9.9']});
  assert.equal(form.listen, '0.0.0.0:53');
  assert.equal(form.enable, undefined);
  assert.deepEqual(parseDnsForm(form), {listen: '0.0.0.0:53', nameserver: ['9.9.9.9']});
  assert.deepEqual(parseDnsForm(dnsForm({listen: '0.0.0.0:0'})), {listen: '0.0.0.0:0'});
});

test('可视域名策略无损保留单地址、地址数组和策略键，保存拒绝重复或半填项', () => {
  const original = {'+.example.com': '1.1.1.1', 'geosite:cn': ['https://dns.example/dns-query', 'tls://9.9.9.9']};
  const rows = dnsPolicyRows(dnsForm({'nameserver-policy': original})['nameserver-policy']);
  assert.equal(rows[0].scalar, true);
  assert.equal(rows[1].scalar, false);
  assert.deepEqual(parseDnsForm({'nameserver-policy': dnsPolicyText(rows)}), {'nameserver-policy': original});
  assert.equal(dnsPolicyText([{domain: '', servers: ['']}]), '');
  assert.throws(() => parseDnsForm({'nameserver-policy': dnsPolicyText([...rows, rows[0]])}), /YAML/);
  assert.throws(() => parseDnsForm({'nameserver-policy': dnsPolicyText([{domain: 'example.com', servers: ['']}])}), /DNS 地址/);
  assert.throws(() => parseDnsForm({'nameserver-policy': dnsPolicyText([{domain: '', servers: ['1.1.1.1']}])}), /域名/);
  assert.throws(() => dnsPolicyRows('example.com: 123'), /地址/);
});

test('备用筛选可视编辑单项时保留所有其他有效结构及false', () => {
  const original = {geoip: false, 'geoip-code': 'CN', domain: ['+.example.com'], geosite: ['cn'], ipcidr: ['240.0.0.0/4', 'fc00::/7']};
  const loaded = dnsFallback(dnsForm({'fallback-filter': original})['fallback-filter']);
  assert.deepEqual(loaded, original);
  const edited = {...loaded, domain: ['+.changed.example']};
  assert.deepEqual(parseDnsForm({'fallback-filter': dnsFallbackText(edited)}), {'fallback-filter': {...original, domain: ['+.changed.example']}});
  assert.deepEqual(original.domain, ['+.example.com']);
  for (const invalid of ['geoip: 1', 'domain: example.com', 'geosite: [123]', 'unknown: true']) assert.throws(() => dnsFallback(invalid));
});

test('每个开放DNS字段都提供中文说明，平台监听项不进入说明表单', () => {
  assert.ok(DNS_FIELDS.every(field => DNS_DESCRIPTIONS[field.key]?.length > 10));
});
