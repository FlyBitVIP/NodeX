import assert from 'node:assert/strict';
import test from 'node:test';
import type {ProxyChain, ProxyChainView} from '@nodex/contracts';
import {chainDraft, chainNodeChoices, normalizeChainDraft, subscriptionChainRows} from '../src/proxy-chain-form';

const nodes = Array.from({length: 65}, (_, index) => `节点 ${index + 1}`);
const chain: ProxyChain = {id: 'chain-a', name: '双跳', firstHop: '节点 1', exit: '节点 2', enabled: true};
const snapshot: ProxyChainView = {
  chains: [chain],
  profiles: [
    {id: 'a', name: '订阅 A', nodes, entries: [...nodes, '自动选择', '双跳']},
    {id: 'b', name: '订阅 B', nodes: ['节点 1', '节点 3']},
  ],
  targets: ['DIRECT', '自动选择'],
};

test('只读链路同时包含订阅和内核加载的集合节点，保留本地链路的可编辑身份', () => {
  const withSubscription = {...snapshot, subscriptionChains: [{name: '住宅代理', firstHop: '节点 1'}]};
  const imported = subscriptionChainRows(withSubscription, [
    {name: '集合住宅代理', type: 'Socks5', providerName: '远程集合', dialerProxy: '节点 2'},
    {name: '普通集合节点', type: 'AnyTLS', providerName: '远程集合'},
    {name: chain.name, type: 'Socks5', providerName: '生成集合', dialerProxy: chain.firstHop},
  ]);
  assert.deepEqual(imported, [
    {name: '住宅代理', firstHop: '节点 1'},
    {name: '集合住宅代理', firstHop: '节点 2'},
  ]);
  const updated = {...withSubscription, subscriptionChains: imported};
  assert.equal(normalizeChainDraft(chain, chainDraft(chain, 'a'), updated, 'a').chain?.id, chain.id);
  for (const item of imported) {
    const result = normalizeChainDraft(chain, {...chainDraft(chain, 'a'), name: item.name}, updated, 'a');
    assert.equal(result.nameTaken, true);
    assert.equal(result.chain, undefined);
  }
});

test('节点列表保持订阅顺序并完整展示，使用订阅 ID 区分同名节点', () => {
  const draft = chainDraft(chain, 'a');
  const sameSource = chainNodeChoices(snapshot, draft, 'a', chain.name);
  assert.deepEqual(sameSource.entryNodes, [nodes[0], ...nodes.slice(2), '自动选择']);
  assert.deepEqual(sameSource.exitNodes, nodes.slice(1));
  assert.equal(sameSource.exitNodes.at(-1), '节点 65');
  const crossSubscription = {...draft, exit: {...draft.exit, profileId: 'b', node: nodes[0]}};
  assert.deepEqual(chainNodeChoices(snapshot, crossSubscription, 'a', chain.name).exitNodes, ['节点 1', '节点 3']);
  const saved = normalizeChainDraft(chain, crossSubscription, snapshot, 'a').chain;
  assert.equal(saved?.firstHopProfileId, undefined);
  assert.equal(saved?.exitProfileId, 'b');
  assert.equal(saved?.exit, '节点 1');
});

test('自定义 HTTP 和 SOCKS5 前置与出口分别校验，并忽略暂存的订阅选择', () => {
  const initial = chainDraft(chain, 'a');
  for (const side of ['entry', 'exit'] as const) {
    for (const mode of ['http', 'socks5'] as const) {
      const hop = {...initial[side], mode, server: ' [2001:db8::1] ', port: '1080', username: 'test', password: 'secret'};
      const draft = {...initial, [side]: hop};
      const {chain: saved, exitNodes, entryNodes} = normalizeChainDraft(chain, draft, snapshot, 'a');
      assert.ok(saved);
      const first = side === 'entry';
      assert.equal(first ? saved.firstHop : saved.exit, '');
      assert.equal(first ? saved.firstHopProfileId : saved.exitProfileId, undefined);
      assert.deepEqual(first ? saved.customFirstHop : saved.customExit,
        {type: mode, server: '2001:db8::1', port: 1080, username: 'test', password: 'secret'});
      assert.ok((first ? exitNodes : entryNodes).includes(hop.node));
      for (const invalid of [{port: '65536'}, {port: '1e2'}, {server: 'https://proxy.example'}, {username: ''}, {password: ''}]) {
        assert.equal(normalizeChainDraft(chain, {...draft, [side]: {...hop, ...invalid}}, snapshot, 'a').chain, undefined);
      }
    }
  }
});

test('双手动链路无需可选订阅节点，重新打开保留独立凭据，改回订阅时清除手动前置', () => {
  const initial = chainDraft({...chain, firstHopProfileId: 'b'}, 'a');
  const draft = {...initial,
    entry: {...initial.entry, mode: 'http' as const, server: 'entry.test', port: '8080', username: 'first', password: 'one'},
    exit: {...initial.exit, mode: 'socks5' as const, server: 'exit.test', port: '1080', username: 'last', password: 'two'},
  };
  const saved = normalizeChainDraft(chain, draft, {...snapshot, profiles: []}, 'a').chain;
  assert.ok(saved);
  assert.equal(saved.firstHopProfileId, undefined);
  const restored = chainDraft(saved, 'a');
  assert.deepEqual(restored.entry, {...draft.entry, profileId: 'a', node: ''});
  assert.deepEqual(restored.exit, {...draft.exit, node: ''});
  const reverted = normalizeChainDraft(saved, {...draft, entry: {...draft.entry, mode: 'subscription'}}, snapshot, 'a').chain;
  assert.equal(reverted?.firstHop, chain.firstHop);
  assert.equal(reverted?.firstHopProfileId, 'b');
  assert.equal(reverted?.customFirstHop, undefined);
  assert.deepEqual(reverted?.customExit, saved.customExit);
});
