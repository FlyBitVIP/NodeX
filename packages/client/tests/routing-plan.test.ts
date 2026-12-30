import assert from 'node:assert/strict';
import test from 'node:test';
import {DEFAULT_TEST_URL, type RoutingRule, type SubscriptionProfile} from '@nodex/contracts';
import {readRoutingNodeGroups} from '../src/routing-groups';
import {parse} from 'yaml';
import {checkedRoutingScriptOutput, routingScriptInput} from '../src/routing-plan';
import {migrateRoutingPlan} from '../src/routing-migration';
import {profilePreview} from '../src/preview';
import {readStoredRoutingRules, routingDefinition, runtimeBaseConfig, runtimeProfileOverride} from '../src/routing';

const profile: SubscriptionProfile = {
  id: 'subscriber-1', name: '测试订阅', kind: 'file', revision: 'revision-1', createdAt: '',
  config: `proxies:
  - {name: Line, type: socks5, server: at.example.test, port: 443, password: fake-secret}
proxy-groups:
  - {name: Main, type: select, proxies: [Line]}
rules: ['DOMAIN,old.example.test,Main', 'MATCH,Main']
dns: {enable: true, nameserver: ['1.1.1.1']}
`,
};

const local: RoutingRule = {id: 'local-1', type: 'DOMAIN', value: 'youtube.com', target: 'REJECT', enabled: true};
const shared: RoutingRule = {id: 'shared-1', type: 'DOMAIN', value: 'youtube.com', target: 'Other', enabled: true};
const provider = {name: 'Extra', url: 'https://rules.example.test/domain.yaml', behavior: 'domain', format: 'yaml', interval: 60} as const;

test('旧订阅保留规则顺序、原始内容与 DNS，内置规则集可以直接被引用', () => {
  const previous = {...profile, routingRules: [local]};
  const definition = routingDefinition(previous, [previous]);
  assert.ok(definition.view.builtInProviders?.some(item => item.name === 'nodex-preset-youtube'));
  assert.ok(!definition.effective['rule-providers']);
  assert.equal(runtimeBaseConfig(previous), profile.config);
  assert.deepEqual(definition.view.finalRules?.map(rule => [rule.raw, rule.source]), [
    ['DOMAIN,youtube.com,REJECT', '本地'], ['DOMAIN,old.example.test,Main', '订阅'], ['MATCH,Main', '订阅'],
  ]);
});

test('移除托管模式后保留已配置的服务、共享规则和已用组，机场组和原兜底继续生效', () => {
  const serviceA = {id: 'service-a', name: 'YouTube', preset: 'youtube', target: 'Main', enabled: true};
  const serviceB = {...serviceA, id: 'service-b', name: '加一份', providers: ['Extra']};
  const managed: SubscriptionProfile = {...profile, routingRules: [local], remoteRuleProviders: [provider],
    routingPlan: {mode: 'managed', managed: {fallback: 'Nodex 默认代理', services: [serviceA, serviceB]}}};
  const migrated = migrateRoutingPlan(managed, [shared]);
  assert.equal(migrated.routingPlan, undefined);
  assert.equal(migrated.config, profile.config);
  const definition = routingDefinition(migrated, [migrated]);
  const view = definition.view;
  assert.deepEqual(view.finalRules?.slice(0, 3).map(rule => rule.raw),
    ['DOMAIN,youtube.com,REJECT', 'DOMAIN,youtube.com,Nodex 默认代理', 'RULE-SET,nodex-preset-youtube,Main']);
  assert.equal(view.finalRules?.at(-1)?.raw, 'MATCH,Main');
  assert.equal(view.providerReferences?.Extra, 1);
  const base = parse(runtimeBaseConfig(migrated));
  assert.deepEqual(base['proxy-groups'], [{name: 'Main', type: 'select', proxies: ['Line']}]);
  assert.deepEqual(base.dns, parse(profile.config).dns);
  assert.equal(base.proxies[0].password, 'fake-secret');
  const patch = parse(runtimeProfileOverride(migrated, [migrated])!);
  assert.deepEqual(patch['proxy-groups'].at(-1), {name: 'Nodex 默认代理', type: 'select', 'empty-fallback': 'REJECT', proxies: ['Line']});
  assert.equal(patch['rule-providers'].Extra['x-nodex-rule-scope'], profile.id);
  assert.deepEqual(patch['rule-providers']['nodex-preset-youtube'], {
    behavior: 'domain', format: 'text', type: 'inline', payload: ['+.youtube.com', '+.youtu.be', '+.googlevideo.com', '+.ytimg.com'],
    'x-nodex-builtin-source': 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/youtube.list',
  });
  assert.deepEqual(patch.rules, view.finalRules?.map(rule => rule.raw));
  assert.equal(migrateRoutingPlan(migrated, [shared]), migrated);
});

test('自定义组仅选择指定节点，机场组原样保留，失效成员不会变成直连出口', () => {
  const subscription: SubscriptionProfile = {...profile, config: profile.config + `proxy-providers:
  Set:
    type: inline
    payload:
      - {name: "Node (A)|.\x60", type: socks5, server: at.example.test, port: 443}
      - {name: Node B, type: socks5, server: at.example.test, port: 443}
`,
    routingNodeGroups: [{id: 'group', name: '自己选', nodes: ['Line', 'Node (A)|.`']}]};
  const definition = routingDefinition(subscription, []);
  assert.deepEqual(definition.view.nodeGroupCandidates, ['Line', 'Node (A)|.`', 'Node B']);
  assert.equal(definition.view.nodeGroups?.[0].source, 'subscription');
  assert.equal(definition.view.nodeGroups?.at(-1)?.selectionMode, 'manual');
  assert.ok(definition.view.policyTargets?.includes('自己选'));
  assert.deepEqual(profilePreview(subscription).groups.find(group => group.name === '自己选')?.all, ['Line', 'Node (A)|.`']);
  assert.deepEqual((definition.effective['proxy-groups'] as unknown[]).at(-1), {
    name: '自己选', type: 'select', proxies: ['Line'], 'empty-fallback': 'REJECT', use: ['Set'], filter: '\\A(?:Node \\(A\\)\\|\\.\\x60)\\z',
  });
  const automatic: SubscriptionProfile = {...subscription, routingNodeGroups: [
    ...subscription.routingNodeGroups!, {id: 'auto', name: '选优', selectionMode: 'auto', nodes: ['Node B']},
  ]};
  const autoView = routingDefinition(automatic, []);
  assert.deepEqual((autoView.effective['proxy-groups'] as unknown[]).slice(0, -1), definition.effective['proxy-groups']);
  assert.deepEqual((autoView.effective['proxy-groups'] as unknown[]).at(-1), {
    name: '选优', type: 'url-test', url: DEFAULT_TEST_URL, interval: 300, 'empty-fallback': 'REJECT', use: ['Set'], filter: '\\A(?:Node B)\\z',
  });
  const preview = profilePreview(automatic).groups.find(group => group.name === '选优');
  assert.equal(preview?.type, 'URLTest');
  assert.deepEqual(preview?.all, ['Node B']);
  assert.equal(preview?.now, '');
  assert.throws(() => readRoutingNodeGroups([{...automatic.routingNodeGroups![1], selectionMode: 'invalid'}]), /节点选择方式无效/);
  assert.throws(() => routingDefinition({...subscription, routingNodeGroups: [{id: 'group', name: 'Main', nodes: ['Line']}]}, []), /重名/);
  const gone: SubscriptionProfile = {...profile, routingNodeGroups: [{id: 'group', name: '自己选', nodes: ['Gone']}]};
  assert.deepEqual(routingDefinition(gone, []).view.nodeGroups?.at(-1)?.unavailable, ['Gone']);
  assert.deepEqual(profilePreview(gone).groups.find(group => group.name === '自己选')?.all, ['REJECT']);
});

test('后置 YAML 可以替换编辑规则，并说明为何前面规则不生效', () => {
  const managed: SubscriptionProfile = {...profile, routingRules: [local],
    customOverride: "rules: ['MATCH,REJECT']"};
  const definition = routingDefinition(managed, [], "rules: ['MATCH,DIRECT']");
  assert.equal(definition.view.preview?.shadowed, '自定义覆写');
  assert.deepEqual(definition.view.finalRules?.map(rule => [rule.raw, rule.source]), [['MATCH,REJECT', '自定义覆写']]);
});

test('脚本只接收路由字段，同名组和 provider 复用原来的 URL 与鉴权', () => {
  const original = {...profile, config: profile.config.replace('proxies: [Line]', "proxies: [Line], url: 'https://probe.example.test/?key=secret-token'") +
    "rule-providers: {Known: {type: http, behavior: domain, url: 'https://rules.example.test/secret-token', header: {Authorization: [fake-secret]}}}\n"};
  const input = routingScriptInput(original);
  assert.doesNotMatch(JSON.stringify(input), /fake-secret|secret-token|at.example.test/);
  const routingScriptOutput = checkedRoutingScriptOutput({groups: input['proxy-groups'], providers: input['rule-providers'], rules: input.rules});
  const scripted = migrateRoutingPlan({...original, routingPlan: {mode: 'script', script: {source: 'function main(config){return config}', options: {}}},
    routingScriptOutput}, []);
  const final = parse(runtimeBaseConfig(scripted));
  assert.deepEqual(final, parse(original.config));
  assert.equal(routingDefinition(scripted, []).view.finalRules?.[0].source, '脚本');
  assert.equal(scripted.routingScriptOverride?.enabled, true);
});

test('逻辑规则可保存括号表达式，拒绝可追加另一条规则的输入', () => {
  const logical = {...local, type: 'AND', value: '((DOMAIN,youtube.com),(NETWORK,tcp))'};
  assert.equal(readStoredRoutingRules([logical])[0].value, logical.value);
  assert.throws(() => readStoredRoutingRules([{...logical, value: `${logical.value},DIRECT`}]), {code: 'INVALID_ROUTE'});
});
