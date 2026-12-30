import assert from 'node:assert/strict';
import test from 'node:test';
import type {RoutingRule, SubscriptionProfile} from '@nodex/contracts';
import {parse, stringify} from 'yaml';
import {disabledRoutingIndices, editableRoutingConfig, routingRulesFor, runtimeProfileOverride} from '../src/routing';

const profile: SubscriptionProfile = {id: 'main', revision: 'v1', kind: 'file', name: '本地', createdAt: '',
  config: 'rules: ["MATCH,DIRECT"]\n'};
const rule: RoutingRule = {id: 'global', type: 'DOMAIN', value: 'example.test', target: 'REJECT', enabled: true};

test('全局规则依赖按订阅筛选，嵌套逻辑与内置集合参与编译，缺失依赖不占索引', () => {
  const global: RoutingRule[] = [
    {...rule, id: 'missing', type: 'RULE-SET', value: 'custom'},
    {...rule, id: 'nested', type: 'AND', value: '((RULE-SET,custom),(NETWORK,TCP))'},
    {...rule, id: 'child', type: 'SUB-RULE', target: 'child', value: '(NETWORK,TCP)'},
    {...rule, id: 'present', type: 'RULE-SET', value: 'nodex-preset-youtube'},
    rule,
  ];
  const view = routingRulesFor(profile, [], false, undefined, global);
  assert.equal(view.finalRules?.length, 3);
  assert.match(view.preview!.notices.join(' '), /跳过 3 条全局规则/);
  const override = parse(runtimeProfileOverride(profile, [], undefined, undefined, global)!);
  assert.ok(override['rule-providers']['nodex-preset-youtube']);
  const disabled = {...profile, finalRuleDisables: [view.finalRules![1].id]};
  assert.deepEqual(disabledRoutingIndices(disabled, [], undefined, global), [1]);
  const restored = {...disabled, config: stringify({rules: ['MATCH,DIRECT'], 'sub-rules': {child: ['MATCH,DIRECT']},
    'rule-providers': {custom: {type: 'inline', behavior: 'domain', payload: ['+.example.test']}}})};
  assert.deepEqual(disabledRoutingIndices(restored, [], undefined, global), [4]);
  assert.deepEqual(disabledRoutingIndices(restored, [], undefined, []), []);
});

test('本地与全局同名同内容的规则开关独立，编辑最终配置不会重复写入两层前缀', () => {
  const local = {...profile, routingRules: [rule]};
  const global = [rule];
  const rows = routingRulesFor(local, [], false, undefined, global).finalRules!;
  assert.deepEqual(rows.map(row => row.source), ['本地', '全局规则', '订阅']);
  assert.notEqual(rows[0].id, rows[1].id);
  const before = stringify({rules: rows.map(row => row.raw)});
  const [original, edited] = editableRoutingConfig(local, before, before.replace('MATCH,DIRECT', 'MATCH,REJECT'), [], undefined, global);
  assert.deepEqual(parse(original).rules, ['MATCH,DIRECT']);
  assert.deepEqual(parse(edited).rules, ['MATCH,REJECT']);
  assert.throws(() => editableRoutingConfig(local, before, before.replace('example.test', 'other.test'), [], undefined, global),
    /规则页面/);
  const explicit = routingRulesFor(local, [], false, 'rules: ["MATCH,REJECT"]', global);
  assert.deepEqual(explicit.finalRules?.map(row => row.source), ['全局覆写']);
});
