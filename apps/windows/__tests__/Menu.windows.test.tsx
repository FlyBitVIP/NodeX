import React from 'react';
import {FlatList, StyleSheet, View} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {GLOBAL_ROUTING_ID, INITIAL_CORE, type ClientController, type ClientState, type RoutingRules, type SubscriptionProfile} from '@nodex/contracts';
import {NodexApp} from '../../../packages/ui/src/App';
import type {MenuFrame} from '../../../packages/ui/src/menu-position';
import {Interactive} from '../../../packages/ui/src/primitives';

const mockMeasureFrame = jest.fn<void, [(frame: MenuFrame) => void]>();
jest.mock('../../../packages/ui/src/menu-position', () => ({
  ...jest.requireActual('../../../packages/ui/src/menu-position'),
  // React Native Jest 不提供实际窗口坐标，只模拟原生测量边界。
  measureMenuFrame: (_: unknown, measured: (frame: MenuFrame) => void) => mockMeasureFrame(measured),
  measureMenuAnchor: (_: unknown, open: (x: number, y: number, frame: MenuFrame) => void) =>
    open(488, 169, {x: 218, y: 125, width: 270, height: 44}),
}));

const menuLabel = '编辑的订阅';
const routes: RoutingRules = {rules: [], targets: ['DIRECT'], providers: [], subscriptionRules: []};

function fixture(profileCount: number) {
  const profiles: SubscriptionProfile[] = Array.from({length: profileCount}, (_, index) => ({
    id: String(index), name: `订阅 ${index}`, kind: 'file', config: '', createdAt: '', revision: 'r1',
  }));
  let state: ClientState = {
    ready: true, theme: 'dark', busy: {}, core: INITIAL_CORE, profiles, activeProfileId: profiles[0]?.id,
    plans: [], orders: [], announcements: [], tutorials: [], tickets: [], resources: [], dnsRecords: [], logs: [],
  };
  const listeners = new Set<() => void>();
  const readRoutingRules = jest.fn(async (_id: string) => routes);
  const client: ClientController = {
    getState: () => state, readRoutingRules, command: async () => {}, initialize: async () => {},
    pickProfileFile: async () => undefined,
    subscribe: listener => {listeners.add(listener); return () => {listeners.delete(listener);};},
  };
  const update = (patch: Partial<ClientState>) => {
    state = {...state, ...patch};
    for (const listener of listeners) listener();
  };
  return {client, readRoutingRules, update};
}

const hostFrame = {x: 100, y: 20, width: 1180, height: 760};

test('长下拉分批渲染，点空白即关闭，重复打开沿用已测量的宿主边界', async () => {
  const {client, readRoutingRules, update} = fixture(180);
  mockMeasureFrame.mockReset().mockImplementation(measured => measured(hostFrame));
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<NodexApp client={client} />);});
    const root = tree!.root;
    const press = (label: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label)!.props.onPress();
    const popup = () => root.findAllByType(View).find(node => node.props.testID === 'anchored-menu');
    await act(async () => {root.findAllByType(View).find(node => node.props.testID === 'nodex-menu-host')!.props.onLayout(); press('规则');});
    await act(async () => {press(menuLabel);});
    const menu = popup()!;
    const list = menu.findByType(FlatList);
    expect(StyleSheet.flatten(menu.props.style)).toMatchObject({left: 118, top: 153, width: 270});
    expect(list.props.data).toHaveLength(client.getState().profiles.length + 1);
    expect(list.props.data[0]).toMatchObject({id: GLOBAL_ROUTING_ID, title: '全局', selected: false});
    expect(list.props.data[1]).toMatchObject({id: '0', title: '订阅 0', selected: true});
    expect(list.props.data.at(-1).title).toBe('订阅 179');
    expect(list.findAllByType(Interactive)).toHaveLength(8);
    expect(list.props.keyboardShouldPersistTaps).toBe('always');
    await act(async () => {root.findAllByProps({testID: 'anchored-menu-backdrop'}).find(node => typeof node.props.onPress === 'function')!.props.onPress();});
    expect(popup()).toBeUndefined();
    await act(async () => {press(menuLabel);});
    await act(async () => {press('订阅 1');});
    expect(popup()).toBeUndefined();
    expect(readRoutingRules).toHaveBeenLastCalledWith('1');
    expect(mockMeasureFrame).toHaveBeenCalledTimes(1);
    await act(async () => {press(menuLabel);});
    await act(async () => {update({alerts: [{id: 1, level: 'warning', message: '测试提示'}]});});
    expect(popup()).toBeUndefined();
    await act(async () => {update({alerts: []});});
    expect(popup()).toBeUndefined();
  } finally {
    await act(async () => {tree?.unmount();});
  }
});

test('换页面后忽略延迟返回的菜单测量结果，页面不遗留遮罩', async () => {
  const {client} = fixture(2);
  mockMeasureFrame.mockReset();
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<NodexApp client={client} />);});
    const root = tree!.root;
    const press = (label: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label)!.props.onPress();
    await act(async () => {press('规则');});
    await act(async () => {press(menuLabel);});
    expect(mockMeasureFrame).toHaveBeenCalledTimes(1);
    await act(async () => {press('设置'); mockMeasureFrame.mock.lastCall![0](hostFrame);});
    expect(root.findAllByType(View).some(node => node.props.testID === 'anchored-menu')).toBe(false);
    expect(root.findAllByType(Interactive).some(node => node.props.accessibilityLabel === '常规')).toBe(true);
  } finally {
    await act(async () => {tree?.unmount();});
  }
});

test('节点按钮悬停提示跟随实测按钮位置，使用实际提示大小避免越过窗口边缘', async () => {
  const {client} = fixture(1);
  mockMeasureFrame.mockReset();
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<NodexApp client={client} />);});
    const root = tree!.root;
    const button = (label: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label)!;
    await act(async () => {button('节点').props.onPress();});
    const anchor = () => root.findAllByType(View).find(node => node.props.onPointerEnter &&
      node.findAllByType(Interactive).some(control => control.props.accessibilityLabel === '隐藏无效节点'))!;
    const tooltip = () => root.findAllByType(View).find(node => node.props.testID === 'anchored-tooltip');
    const enter = () => anchor().props.onPointerEnter({nativeEvent: {pageX: 10, pageY: 10}});
    const layout = async () => {
      expect(StyleSheet.flatten(tooltip()!.props.style).opacity).toBe(0);
      await act(async () => tooltip()!.props.onLayout({nativeEvent: {layout: {width: 110, height: 44}}}));
      return StyleSheet.flatten(tooltip()!.props.style);
    };

    mockMeasureFrame.mockImplementationOnce(measured => measured({x: 1190, y: 61, width: 40, height: 40}))
      .mockImplementationOnce(measured => measured(hostFrame));
    await act(async () => enter());
    expect(await layout()).toMatchObject({left: 1055, top: 87, opacity: 1});
    await act(async () => anchor().props.onPointerLeave());
    expect(tooltip()).toBeUndefined();

    // 右下角的提示贴着按钮向上展开，右侧保留窗口边距。
    mockMeasureFrame.mockImplementationOnce(measured => measured({x: 1232, y: 727, width: 40, height: 40}))
      .mockImplementationOnce(measured => measured(hostFrame));
    await act(async () => enter());
    expect(await layout()).toMatchObject({left: 1062, top: 657, opacity: 1});
    await act(async () => anchor().props.onPointerLeave());

    mockMeasureFrame.mockImplementationOnce(measured => measured({x: 1190, y: 61, width: 40, height: 40}));
    await act(async () => enter());
    const finishHostMeasurement = mockMeasureFrame.mock.lastCall![0];
    await act(async () => {anchor().props.onPointerLeave(); finishHostMeasurement(hostFrame);});
    expect(tooltip()).toBeUndefined();
  } finally {
    await act(async () => {tree?.unmount();});
  }
});
