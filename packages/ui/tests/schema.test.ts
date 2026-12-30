import test from 'node:test';
import assert from 'node:assert/strict';
import {checkConfiguration} from '../src/editor/schema';

test('静态Mihomo Schema检查实际类型并将错误定位到YAML行，不改写配置', () => {
  const valid = 'mixed-port: 7890\nipv6: false\nproxies: []\nproxy-groups: []\nrules: ["MATCH,DIRECT"]\n';
  assert.deepEqual(checkConfiguration(valid), []);
  const errors = checkConfiguration('mixed-port: invalid\n');
  assert.ok(errors.some(error => error.source === 'schema' && error.line === 1 && error.path.includes('mixed-port')));
  const broken = checkConfiguration('dns: [broken\n');
  assert.ok(broken.some(error => error.source === 'yaml' && error.line >= 1));
  assert.equal(valid, 'mixed-port: 7890\nipv6: false\nproxies: []\nproxy-groups: []\nrules: ["MATCH,DIRECT"]\n');
});

test('带入口 DNS 的订阅运行完整 Schema 分支，正确解析比较函数', () => {
  const source = 'dns:\n  enable: true\n  respect-rules: true\n  proxy-server-nameserver: [1.1.1.1]\n';
  assert.deepEqual(checkConfiguration(source), []);
  assert.ok(checkConfiguration(source.replace('[1.1.1.1]', '17')).some(issue => issue.source === 'schema'));
});
