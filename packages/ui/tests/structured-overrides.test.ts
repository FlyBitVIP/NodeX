import assert from 'node:assert/strict';
import test from 'node:test';
import {NTP_DEFAULTS, readOverrideMap, setOverrideItem, validateStructuredOverride, writeOverrideMap} from '../src/structured-overrides';
import {overrideForm, parseOverrideForm} from '../src/override-settings';
import {dnsPolicyText} from '../src/dns-settings';

test('复杂覆写未修改值无损往返，false、0、数组和分协议设置保持', () => {
  const original = {
    hosts: {'example.com': '127.0.0.1', 'ipv6.example': ['::1', '127.0.0.2']},
    'geox-url': {asn: 'https://data.example/asn.mmdb', geosite: 'https://data.example/site.dat'},
    experimental: {fingerprints: ['chrome'], 'quic-go-disable-gso': false, 'quic-go-disable-ecn': true, 'dialer-ip4p-convert': false},
    sniffer: {enable: false, 'parse-pure-ip': false, 'port-whitelist': ['80', '8080-8880'], sniff: {HTTP: {ports: ['80'], 'override-destination': false}, TLS: {ports: ['443']}}},
    ntp: {enable: false, port: 0, interval: 0, server: 'time.example.com', 'write-to-system': false},
  };
  assert.deepEqual(parseOverrideForm(overrideForm(original)), original);
  for (const [name, value] of Object.entries(original)) {
    const loaded = readOverrideMap(writeOverrideMap(value));
    assert.deepEqual(loaded, value, name);
    validateStructuredOverride(name, loaded);
  }
});

test('可视编辑只改变目标项目，删除空值仍保留其他未编辑数据', () => {
  const original = {enable: false, sniff: {HTTP: {ports: ['80'], 'override-destination': false}}, 'skip-domain': ['+.example.com']};
  const edited = setOverrideItem(original, 'enable', true);
  assert.deepEqual(edited, {...original, enable: true});
  assert.deepEqual(setOverrideItem(edited, 'enable', undefined), {sniff: original.sniff, 'skip-domain': original['skip-domain']});
  assert.equal(original.enable, false);
  assert.deepEqual(original.sniff.HTTP, {ports: ['80'], 'override-destination': false});
});

test('Hosts半填或重复映射不能静默覆盖，内容仍由调用方保留以便纠正', () => {
  const incomplete = dnsPolicyText([{domain: 'example.com', servers: ['']}]);
  assert.throws(() => parseOverrideForm({hosts: incomplete}), /请填|请输入/);
  const duplicate = dnsPolicyText([{domain: 'example.com', servers: ['127.0.0.1']}, {domain: 'example.com', servers: ['127.0.0.2']}]);
  assert.throws(() => parseOverrideForm({hosts: duplicate}), /YAML/);
  assert.match(duplicate, /127\.0\.0\.1/);
  assert.match(duplicate, /127\.0\.0\.2/);
});

test('结构化设置拒绝半填NTP、无效地址和嗅探端口，未知字段不被丢掉假装成功', () => {
  for (const value of [{enable: true}, {enable: true, server: 'time.example.com', port: 123}, {enable: true, server: '', port: 123, interval: 30}, {enable: false, port: '123'}, {'write-to-system': true}]) assert.throws(() => validateStructuredOverride('ntp', value));
  for (const value of [{'port-whitelist': ['99999']}, {sniff: {TLS: {ports: ['443-80']}}}, {sniffing: ['unknown']}, {unknown: null}]) assert.throws(() => validateStructuredOverride('sniffer', value));
  assert.throws(() => validateStructuredOverride('experimental', {'quic-go-disable-gso': 'false'}));
  assert.throws(() => validateStructuredOverride('geox-url', {asn: 'file:///private/asn.mmdb'}));
  assert.throws(() => validateStructuredOverride('geox-url', {unknown: ''}));
  assert.doesNotThrow(() => validateStructuredOverride('ntp', {enable: true, server: 'time.example.com', port: 123, interval: 30, 'write-to-system': false}));
});

test('启用 NTP 时，空字段采用缺省值，显式填写的字段保持原值', () => {
  assert.deepEqual(parseOverrideForm({ntp: 'enable: true'}), {ntp: {enable: true, ...NTP_DEFAULTS}});
  assert.deepEqual(parseOverrideForm({ntp: 'enable: true\nport: 124'}), {ntp: {enable: true, ...NTP_DEFAULTS, port: 124}});
  assert.deepEqual(parseOverrideForm({ntp: 'enable: false'}), {ntp: {enable: false}});
  assert.deepEqual(readOverrideMap(overrideForm({ntp: {enable: true, ...NTP_DEFAULTS, port: 124}}).ntp), {enable: true, port: 124});
  assert.throws(() => parseOverrideForm({ntp: 'enable: true\nport: 0'}), /NTP/);
});
