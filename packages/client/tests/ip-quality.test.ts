import assert from 'node:assert/strict';
import test from 'node:test';
import {egressResult} from '../src/management';

const base = {ip: '8.8.4.4', status: 'ok', mode: 'rule', kind: 'proxy', cached: false};
const quality = {ip: '8.8.4.4', source: 'ipQuery', type: 'hosting', level: 'normal', isProxy: true, isVpn: true, isTor: false, isAbuser: false};

test('匹配出口 IP 的类型/等级按白名单保留，不能把机房零分显示为优', () => {
  assert.deepEqual(egressResult({...base, riskScore: 0, quality}).quality, quality);
  for (const type of ['residential', 'business', 'mobile']) assert.equal(egressResult({...base, quality: {...quality, type, level: 'good'}}).quality?.level, 'good');
  assert.equal(egressResult({...base, quality: {...quality, type: undefined, isTor: true, level: 'risky'}}).quality?.level, 'risky');
  assert.equal(egressResult({...base, quality: {...quality, isAbuser: true, level: 'risky'}}).quality?.level, 'risky');
});

test('坏来源、跨 IP、伪造等级、缺类型与坏标志只舍弃分类，保留成功主 IP', () => {
  for (const bad of [null, {...quality, ip: '1.1.1.1'}, {...quality, source: 'unknown'}, {...quality, type: ['hosting']}, {...quality, type: 'unknown'}, {...quality, level: 'good'}, {...quality, type: undefined}, {...quality, isTor: 'true'}, {...quality, isAbuser: true}, {...quality, isProxy: undefined}]) {
    const result = egressResult({...base, quality: bad});
    assert.equal(result.quality, undefined); assert.equal(result.ip, base.ip); assert.equal(result.status, 'ok');
  }
  const result = egressResult({...base, quality: {...quality, organization: 'bad\ntext', asn: -1}});
  assert.equal(result.quality?.organization, undefined); assert.equal(result.quality?.asn, undefined); assert.equal(result.quality?.level, 'normal');
});
