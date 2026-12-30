import assert from 'node:assert/strict';
import test from 'node:test';
import type {SubscriptionProfile} from '@nodex/contracts';
import {profilePreview} from '../src/preview';
import {previewGroupFilter} from '../src/preview-filters';

function subscription(config: Record<string, unknown>): SubscriptionProfile {
  return {id: 'source', name: 'Preview', kind: 'file', revision: 'one', createdAt: '2026-12-01T00:00:00Z',
    config: JSON.stringify(config)};
}

const node = (name: string, type = 'ss') => ({name, type, server: 'entry.test', port: 1080});
const select = (name: string, extra: Record<string, unknown>) => ({name, type: 'select', ...extra});

test('停核按 Mihomo 顺序筛选 include-all、显式成员、策略组、内置出口和内联集合', () => {
  const profile = subscription({
    proxies: [node('Tokyo'), node('Keep'), node('SG-1'), node('sg-slow'), node('SG-2', 'trojan')],
    'proxy-providers': {
      Z: {type: 'inline', payload: [node('SG-3'), node('Tokyo-3')]},
      A: {type: 'inline', payload: [node('Tokyo-2'), node('SG-4'), node('SG-5', 'ssr'), node('SG-test')],
        'exclude-filter': 'test', 'exclude-type': 'ssr', filter: '(?i)sg\x60Tokyo', override: {'additional-prefix': 'Provider-'}},
    },
    'proxy-groups': [
      {name: 'auto', type: 'url-test', 'include-all-proxies': true, filter: '(?i)^sg', 'exclude-filter': 'slow'},
      select('main', {'include-all': true, proxies: ['DIRECT', 'auto', 'Keep', 'REJECT'], filter: '(?i)sg',
        'exclude-filter': 'slow\x60^REJECT$', 'exclude-type': 'Trojan'}),
      select('single-provider', {use: ['Z'], filter: 'Tokyo\x60SG'}),
      select('ordered', {proxies: ['Keep'], 'include-all': true, filter: 'SG\x60Tokyo'}),
      select('excluded', {proxies: ['DIRECT', 'auto', 'SG-1', 'SG-2'], 'exclude-type': 'direct|Shadowsocks|urltest'}),
    ],
  });
  const first = profilePreview(profile, {main: 'sg-slow'});
  assert.deepEqual(first.groups.map(group => group.all), [
    ['SG-1', 'SG-2'],
    ['DIRECT', 'auto', 'Keep', 'SG-1', 'Provider-SG-4', 'SG-3'],
    ['Tokyo-3', 'SG-3'],
    ['SG-1', 'SG-2', 'Provider-SG-4', 'SG-3', 'Tokyo', 'Provider-Tokyo-2', 'Tokyo-3', 'Keep'],
    ['SG-2'],
  ]);
  assert.equal(first.groups[0].now, '');
  assert.equal(first.groups[1].now, 'DIRECT');
  assert.deepEqual(first.groups[1].members?.slice(0, 3).map(item => item.kind), ['builtin', 'group', 'node']);
  assert.deepEqual(first.nodes.slice(-2).map(item => item.name), ['Provider-SG-4', 'Provider-Tokyo-2']);
  const switched = profilePreview(profile, {main: 'auto', auto: 'SG-2'});
  assert.equal(first.groups[1].members, switched.groups[1].members);
  assert.deepEqual(switched.groups.slice(0, 2).map(group => group.now), ['SG-2', 'auto']);
  assert.equal(first.groups[1].now, 'DIRECT');
});

test('链路合成的过滤器保持辅助名精确匹配并保留原筛选，异常表达式不清空候选', () => {
  const names = ['HK-A', 'hk-a', 'hk-B', 'SG'];
  const group = {filter: '\\A(?!(?:HK-A)\\z)[\\s\\S]*?(?:(?i)^hk)'};
  assert.deepEqual([...previewGroupFilter(group, [], names, []).names], ['hk-a', 'hk-B']);
  for (const filter of ['(?bad', '(a+)+$', '(?:A|AA)*X']) {
    assert.deepEqual([...previewGroupFilter({filter}, [], names, []).names], names);
  }
});

test('静态预览切换选择复用成员，正文、覆写、版本和链路来源变化使缓存失效', () => {
  const source = subscription({proxies: [node('A'), node('B')], 'proxy-groups': [select('mode', {'include-all-proxies': true})]});
  const original = profilePreview(source);
  assert.equal(profilePreview(source, {mode: 'B'}).groups[0].all, original.groups[0].all);
  source.revision = 'next';
  assert.notEqual(profilePreview(source).groups[0].all, original.groups[0].all);
  source.config = source.config.replace('"A"', '"C"');
  assert.deepEqual(profilePreview(source).groups[0].all, ['C', 'B']);
  source.customOverride = 'proxy-groups: [{name: custom, type: select, proxies: [B]}]';
  assert.deepEqual(profilePreview(source).groups[0].all, ['B']);
  source.customOverride = undefined;
  const global = 'proxy-groups: [{name: global-name, type: select, proxies: [C]}]';
  assert.deepEqual(profilePreview(source, {}, [], global).groups[0].all, ['C']);
  const other = {...subscription({proxies: [node('Entry', 'trojan')]}), id: 'other'};
  source.proxyChains = [{id: 'chain', firstHop: 'Entry', firstHopProfileId: other.id, exit: 'B', name: 'route', enabled: true}];
  assert.equal(profilePreview(source, {}, [other]).nodes.find(row => row.name === 'route')?.dialerProtocol, 'trojan');
  other.config = other.config.replace('"trojan"', '"socks5"');
  assert.equal(profilePreview(source, {}, [other]).nodes.find(row => row.name === 'route')?.dialerProtocol, 'socks5');
  assert.equal(profilePreview(source).nodes.some(row => row.name === 'route'), false);
});

test('1024 节点重复切换 256 次，全部静态组成员复用，选中状态不污染上一次结果', () => {
  const proxies = Array.from({length: 1024}, (_, i) => node('Node-' + i));
  const source = subscription({proxies, 'proxy-groups': [select('main', {'include-all-proxies': true, filter: '^Node-'})]});
  const original = profilePreview(source);
  for (let i = 1; i <= 256; ++i) {
    const next = profilePreview(source, {main: 'Node-' + i});
    assert.equal(next.groups[0].members, original.groups[0].members);
    assert.equal(next.nodes[i].selected, true);
    assert.equal(next.nodes[0].selected, false);
  }
  assert.equal(original.nodes[0].selected, true);
});
