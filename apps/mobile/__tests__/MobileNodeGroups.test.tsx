import React from 'react';
import {DeviceEventEmitter, FlatList, Platform, ScrollView, StyleSheet, Text, View} from 'react-native';
import {act, create, type ReactTestInstance, type ReactTestRenderer} from 'react-test-renderer';
import {INITIAL_CORE, type ClientController, type ClientState, type ProxyGroup} from '../../../packages/contracts/src';
import {NodexApp} from '../../../packages/ui/src/App';
import {Interactive, Label} from '../../../packages/ui/src/primitives';
import {Icon} from '../../../packages/ui/src/icons';
import {ProfilesScreen} from '../../../packages/ui/src/screens/Profiles';
import {AboutScreen} from '../../../packages/ui/src/screens/Settings';

jest.setTimeout(30000);

const longName = '香港线路 · 用于测试长名称的故障转移分组';
const first: ProxyGroup = {name: '常用', type: 'Selector', now: '', all: [longName, 'DIRECT', '日本 01'], source: 'subscription',
  members: [{name: longName, kind: 'group', type: 'Fallback'}, {name: 'DIRECT', kind: 'builtin', type: 'Direct'},
    {name: '日本 01', kind: 'node', type: 'Vless'}]};
const second: ProxyGroup = {name: longName, type: 'Fallback', now: '香港 03', all: ['香港 03', '香港 02'], source: 'subscription', selectable: true};
const third: ProxyGroup = {name: '香港 · 延迟优先', type: 'URLTest', now: '香港 02', all: ['香港 02', '香港 03'], source: 'subscription', selectable: true};
const globalRoot: ProxyGroup = {name: 'GLOBAL', type: 'Selector', now: first.name, all: [first.name, second.name, third.name], source: 'internal'};
const nodes = [{name: '日本 01', type: 'Vless'}, {name: '香港 02', type: 'AnyTLS'}, {name: '香港 03', type: 'AnyTLS'}];

let tree: ReactTestRenderer;
afterEach(async () => {if (tree) await act(async () => {tree.unmount();});});

function buttons(label: string, role = 'button') {
  return tree.root.findAllByType(Interactive).filter(item => item.props.accessibilityRole === role && item.props.accessibilityLabel === label);
}

async function press(item: ReactTestInstance) {
  await act(async () => {await item.props.onPress({nativeEvent: {pageX: 40, pageY: 240}, stopPropagation() {}});});
}

async function openNodes(mode: 'rule' | 'global', preview: boolean | 'nested' = false, nodeSortMode?: ClientState['nodeSortMode']) {
  const groups = [globalRoot, first, second, third];
  let state: ClientState = {
    ready: true, theme: 'dark', busy: {}, activeProfileId: 'profile', coreObserved: true, nodeSortMode,
    profiles: [{id: 'profile', name: '测试订阅', kind: 'file', config: '', revision: '1', createdAt: '2026-01-01'}],
    core: {...INITIAL_CORE, mode, state: preview ? 'stopped' : 'running', groups, nodes},
    profilePreview: preview ? {profileId: 'profile', revision: '2', providerPending: false,
      groups: preview === 'nested' ? [first, second] : [second], nodes: preview === 'nested' ? nodes : nodes.slice(1)} : undefined,
    plans: [], orders: [], announcements: [], tutorials: [], tickets: [], resources: [], dnsRecords: [], logs: [],
  };
  const listeners = new Set<() => void>();
  // 模拟内核确认后的快照。全局选择必须反映 GLOBAL.now，规则模式仅浏览分组。
  const command = jest.fn(async (name: string, payload?: Record<string, unknown>) => {
    if (name === 'selectGlobalGroup') {
      state = {...state, core: {...state.core, groups: state.core.groups.map(group =>
        group.name === globalRoot.name ? {...group, now: String(payload?.group)} : group)}};
      listeners.forEach(listener => listener());
    }
    if (name === 'selectProxy') {
      state = {...state, core: {...state.core, groups: state.core.groups.map(group =>
        group.name === payload?.group ? {...group, now: String(payload?.node)} : group)}};
      listeners.forEach(listener => listener());
    }
    if (name === 'setNodeSortMode') {
      state = {...state, nodeSortMode: payload?.mode as ClientState['nodeSortMode']};
      listeners.forEach(listener => listener());
    }
  });
  const client: ClientController = {
    getState: () => state, command, initialize: async () => {}, pickProfileFile: async () => undefined,
    subscribe: listener => {listeners.add(listener); return () => {listeners.delete(listener);};},
  };
  await act(async () => {tree = create(<NodexApp client={client} />);});
  await press(buttons('节点', 'tab')[0]);
  // Jest 的原生视图不提供测量尺寸，测试为菜单定位注入手机视口。
  for (const view of tree.root.findAll(item => jest.isMockFunction(item.instance?.measureInWindow))) {
    view.instance.measureInWindow.mockImplementation((callback: (x: number, y: number, w: number, h: number) => void) => callback(0, 0, 360, 720));
  }
  return command;
}

test.each(['rule', 'global'] as const)('%s 模式下选择订阅分组，列表切换到该组的成员', async mode => {
  const command = await openNodes(mode);
  expect(tree.root.findByType(FlatList).props.data.map((item: {name: string; kind: string}) => [item.name, item.kind]))
    .toEqual([[longName, 'group'], ['DIRECT', 'builtin'], ['日本 01', 'node']]);
  expect(buttons('日本 01')).toHaveLength(1);
  expect(buttons('诊断 日本 01')[0].findByType(Icon).props.name).toBe('diagnoseScan');
  expect(buttons('香港 02')).toHaveLength(0);
  expect(buttons(`诊断 ${longName}`)).toHaveLength(0);
  expect(buttons('重新测试 DIRECT 延迟')).toHaveLength(0);
  await press(buttons(longName)[0]);
  expect(command).toHaveBeenCalledWith('selectProxy', {group: first.name, node: longName, ...(mode === 'global' ? {globalGroup: true} : {})});
  expect(buttons(`${longName}，当前出口`)[0].props.accessibilityState.selected).toBe(true);
  expect(buttons('香港 02')).toHaveLength(0);
  expect(command).not.toHaveBeenCalledWith('selectGlobalGroup', expect.anything());
  command.mockClear();
  await press(buttons('节点分组：常用')[0]);
  expect(buttons('GLOBAL', 'menuitem')).toHaveLength(0);
  expect(buttons(first.name, 'menuitem')[0].props.accessibilityState.selected).toBe(true);
  await press(buttons(longName, 'menuitem')[0]);
  const trigger = buttons(`节点分组：${longName}`)[0];
  expect(trigger.findAllByType(Text).some(text => text.props.children === longName && text.props.numberOfLines === 1)).toBe(true);
  expect(buttons('日本 01')).toHaveLength(0);
  expect(buttons('香港 02')).toHaveLength(1);
  expect(buttons('诊断 香港 02')).toHaveLength(1);
  if (mode === 'global') expect(command).toHaveBeenCalledWith('selectGlobalGroup', {group: longName});
  else expect(command).not.toHaveBeenCalledWith('selectGlobalGroup', expect.anything());
  expect(command).not.toHaveBeenCalledWith('selectProxy', expect.anything());
  await press(buttons('香港 02')[0]);
  expect(command).toHaveBeenCalledWith('selectProxy', {group: longName, node: '香港 02', ...(mode === 'global' ? {globalGroup: true} : {})});
  expect(buttons('香港 02，当前节点')[0].props.accessibilityState.selected).toBe(true);
  command.mockClear();
  await press(trigger);
  await press(buttons(third.name, 'menuitem')[0]);
  expect(command).not.toHaveBeenCalledWith('selectProxy', expect.anything());
  await press(buttons('香港 03')[0]);
  expect(command).toHaveBeenCalledWith('selectProxy', {group: third.name, node: '香港 03', ...(mode === 'global' ? {globalGroup: true} : {})});
  expect(buttons('香港 03，当前节点')[0].props.accessibilityState.selected).toBe(true);
});

test('停核预览保留直接子组和内置出口，点击子组仅预选该组名称', async () => {
  const command = await openNodes('global', 'nested');
  expect(tree.root.findByType(FlatList).props.data.map((item: {name: string}) => item.name)).toEqual([longName, 'DIRECT', '日本 01']);
  await press(buttons(longName)[0]);
  expect(command).toHaveBeenCalledWith('selectProxy', {group: first.name, node: longName});
  expect(command).not.toHaveBeenCalledWith('selectGlobalGroup', expect.anything());
});

test('内核停止时用订阅预览的单组，不展示旧快照中的组', async () => {
  const command = await openNodes('global', true);
  expect(buttons('香港 02')).toHaveLength(1);
  expect(buttons('日本 01')).toHaveLength(0);
  await press(buttons(`节点分组：${longName}`)[0]);
  expect(buttons(first.name, 'menuitem')).toHaveLength(0);
  await press(buttons(longName, 'menuitem')[0]);
  expect(command).not.toHaveBeenCalledWith('selectGlobalGroup', expect.anything());
  await press(buttons('香港 02')[0]);
  expect(command).toHaveBeenCalledWith('selectProxy', {group: longName, node: '香港 02'});
});

test('切换标签后保留节点列表和界面状态，隐藏时不参与交互', async () => {
  const command = await openNodes('rule');
  await press(buttons('节点排序：订阅原始顺序，点击切换为名称顺序')[0]);
  expect(command).toHaveBeenCalledWith('setNodeSortMode', {mode: 'name'});
  await press(buttons('隐藏无效节点')[0]);
  const resident = () => tree.root.findAllByType(View).find(item => item.props.testID === 'retained-nodes')!;
  const list = resident().findByType(FlatList);
  const renderItem = list.props.renderItem;
  await press(buttons('订阅', 'tab')[0]);
  expect(resident().props.pointerEvents).toBe('none');
  expect(resident().props.importantForAccessibility).toBe('no-hide-descendants');
  expect(resident().findByType(FlatList)).toBe(list);
  await press(buttons('节点', 'tab')[0]);
  expect(resident().props.pointerEvents).toBe('auto');
  expect(resident().findByType(FlatList)).toBe(list);
  expect(list.props.renderItem).toBe(renderItem);
  expect(buttons('节点排序：名称顺序，点击切换为延迟升序')).toHaveLength(1);
  expect(buttons('显示无效节点')).toHaveLength(1);
});

test('打开节点页时直接按已保存的方式排列', async () => {
  await openNodes('rule', true, 'name');
  expect(tree.root.findByType(FlatList).props.data.map((item: {name: string}) => item.name)).toEqual(['香港 02', '香港 03']);
  expect(buttons('节点排序：名称顺序，点击切换为延迟升序')).toHaveLength(1);
});

test('移动端主页面去掉重复标题，设置二级页保留标题和返回', async () => {
  await openNodes('rule', true);
  const labels = (title: string) => tree.root.findAllByType(Label).filter(item => item.props.children === title);
  expect(buttons('连接', 'tab')).toHaveLength(0);
  expect(labels('节点')).toHaveLength(1);
  await press(buttons('订阅', 'tab')[0]);
  expect(labels('订阅')).toHaveLength(1);
  await press(buttons('设置', 'tab')[0]);
  expect(labels('设置')).toHaveLength(1);
  expect(buttons('连接')).toHaveLength(1);
  await press(buttons('常规')[0]);
  expect(labels('常规')).toHaveLength(1);
  expect(buttons('返回')).toHaveLength(1);
  await press(buttons('返回')[0]);
  await press(buttons('首页', 'tab')[0]);
  expect(labels('Nodex')).toHaveLength(0);
  expect(tree.root.findAllByType(Icon).some(item => item.props.name === 'brand')).toBe(false);
});

test('左缘右滑只退一层，一级标签、纵向滚动、短滑、多指和取消均不触发', async () => {
  await openNodes('rule', true);
  const area = () => tree.root.findAllByProps({testID: 'edge-back-area'})[0].props;
  const touch = (pageX: number, pageY = 160, fingers = 1) => ({
    nativeEvent: {pageX, pageY, identifier: '1', touches: Array(fingers).fill({})},
  });
  for (const label of ['节点', '首页', '订阅', '设置']) {
    await press(buttons(label, 'tab')[0]);
    expect(area().onMoveShouldSetResponderCapture).toBeUndefined();
  }
  await press(buttons('常规')[0]);
  const page = area();
  const begin = (x = 5) => expect(page.onStartShouldSetResponderCapture(touch(x))).toBe(false);
  const release = (x: number) => act(async () => {page.onResponderRelease(touch(x, 160, 0));});
  begin(120);
  expect(page.onMoveShouldSetResponderCapture(touch(250))).toBe(false);
  begin();
  expect(page.onMoveShouldSetResponderCapture(touch(9, 190))).toBe(false);
  expect(page.onMoveShouldSetResponderCapture(touch(160))).toBe(false);
  for (const finish of ['short', 'cancel', 'multi'] as const) {
    begin();
    expect(page.onMoveShouldSetResponderCapture(touch(35))).toBe(true);
    page.onResponderGrant();
    if (finish === 'cancel') page.onResponderTerminate();
    if (finish === 'multi') page.onResponderStart(touch(40, 160, 2));
    await release(finish === 'short' ? 40 : 150);
    expect(buttons('返回')).toHaveLength(1);
  }
  begin();
  expect(page.onMoveShouldSetResponderCapture(touch(32, 163))).toBe(true);
  page.onResponderGrant();
  expect(buttons('返回')).toHaveLength(1);
  await release(145);
  expect(buttons('设置', 'tab')[0].props.accessibilityState.selected).toBe(true);
  expect(area().onMoveShouldSetResponderCapture).toBeUndefined();
});

test('Android 系统接管左缘手势后只返回到设置，继续右滑仍停留在设置', async () => {
  const os = Object.getOwnPropertyDescriptor(Platform, 'OS')!;
  try {
    Object.defineProperty(Platform, 'OS', {value: 'android', configurable: true});
    await openNodes('rule', true);
    await press(buttons('设置', 'tab')[0]);
    await press(buttons('常规')[0]);
    expect(buttons('返回')).toHaveLength(1);
    for (let i = 0; i < 2; i++) {
      await act(async () => {DeviceEventEmitter.emit('nodexEdgeBack');});
      expect(buttons('返回')).toHaveLength(0);
      expect(buttons('设置', 'tab')[0].props.accessibilityState.selected).toBe(true);
    }
  } finally {
    Object.defineProperty(Platform, 'OS', os);
  }
});

test('悬浮底栏周围可点透，列表末尾随菜单实测高度留白，二级页收回留白', async () => {
  await openNodes('rule');
  const frame = () => tree.root.findAllByType(View).find(view => view.props.pointerEvents === 'box-none'
    && typeof view.props.onLayout === 'function' && view.findAllByProps({testID: 'mobile-tab-bar'}).length > 0)!;
  const layout = (height: number) => act(async () => {
    frame().props.onLayout({nativeEvent: {layout: {x: 0, y: 0, width: 360, height}}});
  });
  const nodeList = () => tree.root.findByType(FlatList);
  const pageScroll = (page: typeof ProfilesScreen | typeof AboutScreen) => tree.root.findAllByType(ScrollView)
    .find(view => view.findAllByType(page).length > 0)!;
  const bottom = (view: ReactTestInstance) => StyleSheet.flatten(view.props.contentContainerStyle).paddingBottom;

  expect(StyleSheet.flatten(frame().props.style).position).toBe('absolute');
  expect([undefined, 'transparent']).toContain(StyleSheet.flatten(frame().props.style).backgroundColor);
  // 模拟系统放大字体后的新测量值，留白需跟随实际高度，无须重建常驻节点列表。
  await layout(80);
  const list = nodeList();
  const originalNodePadding = bottom(list);
  await layout(120);
  expect(nodeList()).toBe(list);
  expect(bottom(list) - originalNodePadding).toBe(40);

  await press(buttons('订阅', 'tab')[0]);
  const profilePadding = bottom(pageScroll(ProfilesScreen));
  await layout(80);
  expect(profilePadding - bottom(pageScroll(ProfilesScreen))).toBe(40);
  expect(bottom(pageScroll(ProfilesScreen))).toBeGreaterThanOrEqual(80);

  await press(buttons('设置', 'tab')[0]);
  await press(buttons('关于 Nodex')[0]);
  expect(tree.root.findAllByProps({testID: 'mobile-tab-bar'})).toHaveLength(0);
  expect(bottom(pageScroll(AboutScreen))).toBeLessThan(80);
});
