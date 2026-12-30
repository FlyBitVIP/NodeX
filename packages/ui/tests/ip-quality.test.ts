import assert from 'node:assert/strict';
import test from 'node:test';
import type {EgressResult, IPQuality} from '@nodex/contracts';
import {egressQuality} from '../src/ip-quality';

const base: EgressResult = {ip: '8.8.4.4', status: 'ok', mode: 'rule', kind: 'proxy', cached: false};
const quality: IPQuality = {ip: '8.8.4.4', source: 'ipQuery', type: 'hosting', level: 'normal', isProxy: true, isVpn: true, isTor: false, isAbuser: false};

test('质量标签按类型和标记分级，零风险分不直接判优', () => {
  const result = egressQuality({...base, quality, riskScore: 0});
  assert.equal(result.type, '机房'); assert.equal(result.label, '质量 普通'); assert.equal(result.level, 'normal');
  assert.match(result.details, /IPQuery/); assert.match(result.details, /代理、VPN/); assert.doesNotMatch(result.details, /0\/100|风险评分/);
  assert.equal(egressQuality({...base, riskScore: 0, metadataSource: 'ipquery'}).label, '质量 未知');
  for (const type of ['residential', 'business', 'mobile'] as const) assert.equal(egressQuality({...base, quality: {...quality, type, level: 'good'}}).label, '质量 优');
  assert.equal(egressQuality({...base, quality: {...quality, type: undefined, isTor: true, level: 'risky'}}).label, '质量 风险');
});

test('不同 IP 的分类不能显示到当前出口，匹配来源的组织和 ASN 可查看', () => {
  assert.equal(egressQuality({...base, quality: {...quality, ip: '1.1.1.1'}}).label, '质量 未知');
  const result = egressQuality({...base, quality: {...quality, source: 'identMe', organization: 'Example', asn: 64500}});
  assert.match(result.details, /ident.me/); assert.match(result.details, /组织：Example/); assert.match(result.details, /ASN：64500/);
});
