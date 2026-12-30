import assert from 'node:assert/strict';
import test from 'node:test';
import type {RoutingRules} from '@nodex/contracts';
import {newRoutingRule, routingTargetChoices} from '../src/routing-flow';

test('远程规则集仍可预填匹配规则', () => {
  assert.deepEqual(newRoutingRule('2', '订阅出口', '媒体规则集'), {
    id: '2', type: 'RULE-SET', value: '媒体规则集', target: '订阅出口', enabled: true,
  });
});

test('出口选项只列系统出口和策略组，节点留在底层可用出口供已有规则校验', () => {
  const snapshot: RoutingRules = {
    rules: [], providers: [], subscriptionRules: [], targets: ['普通节点', '链式节点', 'DIRECT', '订阅分组'],
    policyTargets: ['DIRECT', '订阅分组'],
    chains: [{id: 'c', name: '链式节点', firstHop: '前置', exit: '出口', enabled: true}],
  };
  assert.deepEqual(routingTargetChoices(snapshot), ['DIRECT', '订阅分组']);
  assert.ok(snapshot.targets.includes('普通节点'));
  assert.deepEqual(routingTargetChoices({...snapshot, policyTargets: undefined}), ['DIRECT']);
});
