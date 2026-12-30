import assert from 'node:assert/strict';
import test from 'node:test';
import type {RoutingRule, RoutingRules} from '@nodex/contracts';
import {canSkipResolution, ruleTypeChoices, ruleTypePatch, validRuleValue} from '../src/routing-rule-form';

test('复合条件允许内部逗号，普通输入拒绝分隔符；规则集和协议必须命中候选', () => {
  assert.equal(validRuleValue('AND', '((DOMAIN,example.org),(DST-PORT,443))', []), true);
  assert.equal(validRuleValue('AND', 'DOMAIN,example.org', []), false);
  assert.equal(validRuleValue('AND', '(a\nb)', []), false);
  assert.equal(validRuleValue('DOMAIN', 'example.org,other', []), false);
  assert.equal(validRuleValue('RULE-SET', '媒体', ['媒体']), true);
  assert.equal(validRuleValue('RULE-SET', '媒体', []), false);
  assert.equal(validRuleValue('NETWORK', 'udp', []), true);
  assert.equal(validRuleValue('NETWORK', 'http', []), false);
  assert.ok(ruleTypeChoices('AND').includes('AND'));
  assert.ok(!ruleTypeChoices('DOMAIN').includes('AND'));
});

test('规则类型切换保留兼容输入，进入或离开子规则时重选目标', () => {
  const snapshot: RoutingRules = {
    rules: [], providers: [], subscriptionRules: [], targets: ['节点', '出口'], policyTargets: ['出口'], subRuleTargets: ['子规则'],
  };
  const draft: RoutingRule = {id: 'a', type: 'IP-CIDR', value: '192.0.2.0/24', target: '节点', enabled: true, noResolve: true};
  assert.deepEqual(ruleTypePatch(draft, 'IP-CIDR6', snapshot), {
    type: 'IP-CIDR6', value: draft.value, target: draft.target, noResolve: true,
  });
  const sub = ruleTypePatch(draft, 'SUB-RULE', snapshot);
  assert.deepEqual(sub, {type: 'SUB-RULE', value: '', target: '子规则', noResolve: undefined});
  assert.deepEqual(ruleTypePatch({...draft, ...sub}, 'NETWORK', snapshot), {
    type: 'NETWORK', value: 'tcp', target: '出口', noResolve: undefined,
  });
  assert.equal(canSkipResolution('RULE-SET', '媒体', 'domain'), false);
  assert.equal(canSkipResolution('RULE-SET', '媒体', 'ipcidr'), true);
});
