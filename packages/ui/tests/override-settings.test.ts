import assert from 'node:assert/strict';
import test from 'node:test';
import {OVERRIDE_FIELDS, overrideForm, parseOverrideForm, parseTunForm, tunForm} from '../src/override-settings';

test('覆写默认全部沿用订阅，false 和 0 不被当成空值', () => {
  const form = overrideForm(null);
  assert.ok(Object.values(form).every(value => value === ''));
  assert.equal(parseOverrideForm(form), null);
  assert.deepEqual(parseOverrideForm({'etag-support': 'false', 'keep-alive-idle': '0'}), {'etag-support': false, 'keep-alive-idle': 0});
});

test('覆写映射和数组整体替换，留空取消对应覆盖', () => {
  const original = {hosts: {'old.example': '127.0.0.1'}, 'skip-auth-prefixes': ['10.0.0.0/8']};
  const form = overrideForm(original);
  form.hosts = 'new.example: 192.0.2.1';
  form['skip-auth-prefixes'] = '';
  assert.deepEqual(parseOverrideForm(form), {hosts: {'new.example': '192.0.2.1'}});
  assert.deepEqual(original.hosts, {'old.example': '127.0.0.1'});
});

test('覆写表单不允许节点、组、规则、提供者或重复的专字段进入通用覆盖', () => {
  const keys = OVERRIDE_FIELDS.map(field => field.key);
  for (const key of ['proxies', 'proxy-groups', 'rules', 'proxy-providers', 'rule-providers', 'dns', 'ports', 'ipv6', 'global-ua', 'external-controller', 'secret', 'external-controller-cors']) assert.ok(!keys.includes(key));
  assert.equal(parseOverrideForm({proxies: '- fake', rules: '- MATCH,DIRECT'}), null);
});

test('退休UA和HTTP控制器字段不重新提交，其余有效映射完整保留', () => {
  const value = {'global-ua': 'legacy', 'external-controller': '127.0.0.1:9090', secret: 'legacy', 'external-controller-cors': {'allow-origins': ['*']}, hosts: {'example.com': ['127.0.0.1', '::1']}, experimental: {'quic-go-disable-gso': false}};
  assert.deepEqual(parseOverrideForm(overrideForm(value)), {hosts: value.hosts, experimental: value.experimental});
  assert.ok(OVERRIDE_FIELDS.every(field => field.description.length > 10));
});

test('TUN默认不覆写，false保留，合法边界及空列表不会变成开启命令', () => {
  assert.ok(Object.values(tunForm(null)).every(value => value === ''));
  assert.equal(parseTunForm(tunForm(null)), null);
  assert.deepEqual(parseTunForm(tunForm({stack: 'gvisor', mtu: 1280, autoRoute: false, autoDetectInterface: true, strictRoute: false, dnsHijack: ['any:53', 'tcp://[::1]:53']})), {
    stack: 'gvisor', mtu: 1280, autoRoute: false, autoDetectInterface: true, strictRoute: false, dnsHijack: ['any:53', 'tcp://[::1]:53'],
  });
  assert.deepEqual(parseTunForm({mtu: '9000', dnsHijack: '\n'}), {mtu: 9000});
  for (const mtu of ['1279', '9001', '1500.5', 'not-number']) assert.throws(() => parseTunForm({mtu}), /MTU/);
  assert.throws(() => parseTunForm({stack: 'unknown'}), /协议栈/);
  assert.throws(() => parseTunForm({autoRoute: 'yes'}), /选项/);
  assert.throws(() => parseTunForm({dnsHijack: Array(17).fill('any:53').join('\n')}), /16/);
});

test('覆写无效数字、枚举和映射不会提交到原生核心', () => {
  assert.throws(() => parseOverrideForm({'keep-alive-idle': '-1'}), /整数/);
  assert.throws(() => parseOverrideForm({'geodata-loader': 'invalid'}), /选项/);
  assert.throws(() => parseOverrideForm({hosts: '- invalid'}), /映射/);
  assert.throws(() => parseOverrideForm({hosts: 'a: 1\na: 2'}), /YAML/);
});
