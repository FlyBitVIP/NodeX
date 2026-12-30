import React from 'react';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {INITIAL_CORE, type CoreSnapshot} from '@nodex/contracts';
import {createClient} from '../../../packages/client/src';
import {NodexApp} from '../../../packages/ui/src/App';
import {Label} from '../../../packages/ui/src/primitives';
import {HomeScreen} from '../../../packages/ui/src/screens/Home';

test('首屏直接显示首页，规则和全局共用节点结果，直连独立缓存，接管开关不重查', async () => {
  let finishStorage!: () => void;
  const storageReady = new Promise<void>(resolve => {finishStorage = resolve;});
  const selected = {name: '入口选择', type: 'Selector', now: 'A', all: ['A', 'B']};
  const global = {name: 'GLOBAL', type: 'Selector', now: selected.name, all: [selected.name, 'A', 'B']};
  let core: CoreSnapshot = {...INITIAL_CORE, state: 'running', mode: 'rule', nodes: [
    {name: 'A', type: 'AnyTLS'}, {name: 'B', type: 'AnyTLS'},
  ], groups: [selected, global], revision: 'profile-v1', instanceId: 'host', generation: 1};
  const calls: string[] = [];
  const client = createClient({async invoke(method, raw) {
    const payload = JSON.parse(raw);
    let data: unknown = {};
    if (method === 'core.snapshot') data = core;
    if (method === 'storage.get') {
      await storageReady;
      data = {value: null};
    }
    if (method === 'settings.legacy.get') data = {present: false};
    if (method === 'settings.sync') data = {settings: payload.settings, validationLevel: 'structure', requiresReconnect: false};
    if (method === 'links.poll') data = [];
    if (method === 'core.egress') {
      calls.push(payload.group);
      data = {mode: core.mode, kind: core.mode === 'direct' ? 'direct' : 'proxy', ip: '192.0.2.' + calls.length,
        organization: '测试网络', metadataSource: 'ipquery', status: 'ok', cached: false, expiresAt: new Date(Date.now() + 60000).toISOString()};
    }
    return JSON.stringify({ok: true, data});
  }}, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  let tree: ReactTestRenderer | undefined;
  const labels = () => tree!.root.findAllByType(Label).map(item => item.props.children);
  async function change(patch: Partial<CoreSnapshot>) {
    core = {...core, ...patch};
    await act(async () => {await client.command('refreshSnapshot');});
  }
  try {
    await act(async () => {tree = create(<NodexApp client={client} />);});
    expect(client.getState().ready).toBe(false);
    expect(tree!.root.findAllByType(HomeScreen)).toHaveLength(1);
    expect(labels()).not.toContain('正在初始化 Nodex');
    expect(calls).toHaveLength(0);
    await act(async () => {finishStorage(); await client.initialize();});
    await change({});
    expect(calls).toEqual([selected.name]);
    expect(labels()).toContain('192.0.2.1');
    await change({mode: 'global', groups: [selected, {...global, now: 'A'}]});
    await change({tun: true, generation: 2});
    await change({systemProxy: true, generation: 3});
    expect(calls).toEqual([selected.name]);
    await change({mode: 'direct'});
    expect(calls).toEqual([selected.name, 'DIRECT']);
    expect(labels()).toContain('192.0.2.2');
    expect(labels()).not.toContain('192.0.2.1');
    expect(labels()).toContain('测试网络');
    await change({mode: 'rule'});
    expect(calls).toHaveLength(2);
    expect(labels()).toContain('192.0.2.1');
    await change({mode: 'direct'});
    expect(labels()).toContain('192.0.2.2');
    await change({mode: 'rule'});
    expect(calls).toHaveLength(2);
    await change({groups: [{...selected, now: 'B'}, global]});
    expect(calls).toHaveLength(3);
    expect(labels()).toContain('192.0.2.3');
    await change({revision: 'profile-v2'});
    expect(calls).toHaveLength(4);
  } finally {
    finishStorage();
    await act(async () => {tree?.unmount();});
    client.dispose();
  }
});
