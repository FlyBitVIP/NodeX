import React from 'react';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {INITIAL_CORE, type ClientController, type ClientState} from '../../../packages/contracts/src';
import {NodexApp} from '../../../packages/ui/src/App';
import {mobileWidgetSelection, type MobileShortcutSource, type NativeMobileShortcut} from '../../../packages/ui/src/mobile-shortcuts';
import {Interactive} from '../../../packages/ui/src/primitives';

let tree: ReactTestRenderer | undefined;
afterEach(async () => {if (tree) await act(async () => tree?.unmount()); tree = undefined;});

test('小组件切换模式只改变选中态，标题始终跟随节点页的具体节点', () => {
  const profile = {id: 'sub', name: '当前订阅', kind: 'subscription' as const, config: '', revision: '1', createdAt: ''};
  const groups: ClientState['core']['groups'] = [
    {name: '浏览组', type: 'Selector', now: '自动', all: ['自动', 'DIRECT']},
    {name: 'GLOBAL', type: 'Selector', source: 'internal', now: 'DIRECT', all: ['DIRECT', '自动']},
    {name: '自动', type: 'URLTest', now: '香港 00', all: ['香港 00', '新加坡住宅', '直连']},
  ];
  const state: ClientState = {ready: true, busy: {}, theme: 'dark', profiles: [profile], activeProfileId: profile.id,
    plans: [], orders: [], announcements: [], tutorials: [], tickets: [], logs: [], resources: [], dnsRecords: [],
    coreObserved: true, core: {...INITIAL_CORE, state: 'running', tun: true, mode: 'global', groups}};
  for (const mode of ['rule', 'global', 'direct'] as const) {
    state.core.mode = mode;
    expect(mobileWidgetSelection(state, '浏览组')).toMatchObject({group: '浏览组', nodeName: '香港 00', mode});
  }
  groups[2].now = '新加坡住宅';
  expect(mobileWidgetSelection(state, '浏览组').nodeName).toBe('新加坡住宅');
  groups[2].now = '直连'; // 机场可以把真实节点命名为“直连”。
  expect(mobileWidgetSelection(state, '浏览组').nodeName).toBe('直连');
  groups[0].now = 'DIRECT';
  expect(mobileWidgetSelection(state, '浏览组').nodeName).toBeUndefined();
  state.core = {...state.core, state: 'stopped', tun: false, groups: []};
  state.profilePreview = {profileId: profile.id, revision: '1', nodes: [], providerPending: false, groups: [groups[2]]};
  expect(mobileWidgetSelection(state, '自动').nodeName).toBe('直连');
});

async function mount() {
  const primary = {id: 'primary', name: '当前订阅', kind: 'subscription' as const, url: 'https://example.test/sub', config: '', revision: '1', createdAt: ''};
  let state: ClientState = {
    ready: false, theme: 'dark', profiles: [{...primary, id: 'other'}, primary], activeProfileId: primary.id,
    busy: {}, core: INITIAL_CORE, coreObserved: true,
    profilePreview: {profileId: primary.id, revision: primary.revision, nodes: [], providerPending: false,
      groups: [
        {name: '主要分组', type: 'Selector', source: 'subscription', now: '备用组', all: ['备用组']},
        {name: '备用组', type: 'Fallback', source: 'subscription', now: '香港 03', all: ['香港 03']},
      ]},
    plans: [], orders: [], announcements: [], tutorials: [], tickets: [], logs: [], resources: [], dnsRecords: [],
  };
  const listeners = new Set<() => void>();
  const update = (patch: Partial<ClientState>) => {
    state = {...state, ...patch};
    listeners.forEach(listener => listener());
  };
  let receive: ((action: NativeMobileShortcut) => Promise<void>) | undefined;
  const source = {
    subscribe: jest.fn(listener => {receive = listener; return () => {receive = undefined;};}),
    setConnection: jest.fn(async (enabled: boolean) => {
      update({core: {...state.core, state: enabled ? 'running' : 'stopped', tun: enabled}});
    }),
    scanSubscription: jest.fn(async (): Promise<boolean> => false),
    publishWidgets: jest.fn(async () => {}),
  } satisfies MobileShortcutSource;
  const command = jest.fn(async (name: string, payload?: Record<string, unknown>) => {
    if (name === 'setMode') update({core: {...state.core, mode: payload?.mode as 'rule' | 'global'}});
  });
  const client: ClientController = {
    getState: () => state, initialize: async () => {}, command, pickProfileFile: async () => undefined,
    subscribe: listener => {listeners.add(listener); return () => {listeners.delete(listener);};},
  };
  await act(async () => {tree = create(<NodexApp client={client} mobileShortcutSource={source} />);});
  expect(source.subscribe).not.toHaveBeenCalled();
  await act(async () => update({ready: true}));
  const click = (action: NativeMobileShortcut) => act(async () => {await receive?.(action);});
  const row = (name: string) => tree!.root.findAllByType(Interactive)
    .find(item => item.props.testID === `mobile-shortcut-${name}`)!;
  const press = (name: string) => act(async () => row(name).props.onPress());
  return {source, click, row, press, command, update, primary};
}

test('桌面组件跟随当前订阅的累计量，额度缺失或用超时正确展示', async () => {
  const {source, update, primary, command} = await mount();
  const gb = 1024 ** 3;
  const other = {...primary, id: 'other', name: '第二份订阅', upload: gb, download: 2 * gb, total: 10 * gb};
  const active = {...primary, upload: 2 * gb, download: 4 * gb, total: 4 * gb};
  await act(async () => update({profiles: [other, active]}));
  expect(source.publishWidgets).toHaveBeenLastCalledWith(expect.objectContaining({
    profileName: primary.name, quota: {upload: '2 GB', download: '4 GB', remaining: '0 B'},
  }));
  await act(async () => update({activeProfileId: 'other'}));
  expect(source.publishWidgets).toHaveBeenLastCalledWith(expect.objectContaining({
    profileName: other.name, quota: {upload: '1 GB', download: '2 GB', remaining: '7 GB'},
  }));
  await act(async () => update({profiles: [{...other, download: undefined}]}));
  expect(source.publishWidgets).toHaveBeenLastCalledWith(expect.objectContaining({
    quota: {upload: '1 GB', download: '—', remaining: '—'},
  }));
  expect(command).not.toHaveBeenCalledWith('refreshProfile', expect.anything());
});

test('完整快捷页扫码置顶、显式启停，模式按已确认的连接和当前模式置灰', async () => {
  const {source, click, row, press, command} = await mount();
  await click('more');
  expect(source.publishWidgets).toHaveBeenCalledWith(
    {profileName: '当前订阅', profileId: 'primary', group: '主要分组', nodeName: '香港 03', mode: 'rule'});
  const rows = tree!.root.findAllByType(Interactive).filter(item => item.props.testID?.startsWith('mobile-shortcut-'));
  expect(rows[0].props.accessibilityLabel).toBe('扫一扫');
  expect(row('rule').props.disabled).toBe(true);
  expect(row('global').props.disabled).toBe(true);
  await press('refresh');
  expect(command).toHaveBeenCalledWith('refreshProfile', {id: 'primary'});
  await press('connect');
  expect(source.setConnection).toHaveBeenLastCalledWith(true);
  expect(row('rule').props.disabled).toBe(true);
  expect(row('global').props.disabled).toBe(false);
  await press('global');
  expect(command).toHaveBeenCalledWith('setMode', {mode: 'global', onlyWhileConnected: true});
  expect(row('global').props.disabled).toBe(true);
  expect(row('rule').props.disabled).toBe(false);
  await press('disconnect');
  expect(source.setConnection).toHaveBeenLastCalledWith(false);
  expect(row('rule').props.disabled).toBe(true);
  expect(row('global').props.disabled).toBe(true);
});

test('外部扫码只在导入成功后进入订阅页，取消后保持当前页面', async () => {
  const {source, click, row} = await mount();
  await click('more');
  await click('scan');
  expect(row('scan')).toBeDefined();
  source.scanSubscription.mockResolvedValueOnce(true);
  await click('scan');
  expect(source.scanSubscription).toHaveBeenCalledTimes(2);
  expect(row('scan')).toBeUndefined();
  const profileTab = tree!.root.findAllByType(Interactive).find(item =>
    item.props.accessibilityRole === 'tab' && item.props.accessibilityLabel === '订阅');
  expect(profileTab?.props.accessibilityState.selected).toBe(true);
});
