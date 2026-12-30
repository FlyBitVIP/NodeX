/**
 * @format
 */

import React from 'react';
import {Image, StyleSheet, Text} from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import {GLOBAL_ROUTING_ID, type ClientController, type ClientState, type RoutingRules} from '@nodex/contracts';
import {NodexApp} from '@nodex/ui';
import {initialPreferences} from '../../../packages/client/src/preferences';
import {Interactive} from '../../../packages/ui/src/primitives';
import {colorsFor} from '../../../packages/ui/src/theme';
import App from '../App';
import {client} from '../../shared/client';

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({children}: {children: React.ReactNode}) => children,
  useSafeAreaInsets: () => ({top: 0, right: 0, bottom: 0, left: 0}),
}));

jest.mock('../../shared/native', () => {
  const {INITIAL_CORE} = jest.requireActual('@nodex/contracts');
  // 首次启动使用可读的模拟原生存储，页面导航由客户端处理。
  const responses: Record<string, unknown> = {
    'storage.get': {value: null},
    'storage.set': {saved: true},
    'settings.legacy.get': {present: false},
    'settings.sync': {requiresReconnect: false, validationLevel: 'structure'},
    'core.snapshot': INITIAL_CORE,
    'links.poll': [],
  };
  return {nativeTransport: {
    invoke: async (method: string) => JSON.stringify(Object.prototype.hasOwnProperty.call(responses, method)
      ? {ok: true, data: responses[method]}
      : {ok: false, error: {code: 'UNKNOWN_OPERATION', message: '测试宿主未实现该操作'}}),
  }};
});

test.each(['home', 'profiles'] as const)('手机读取外观与启动页后，直接用主题色高亮 %s', async startupPage => {
  let state: ClientState = {...client.getState(), ready: false, theme: 'light'};
  const listeners = new Set<() => void>();
  const controller: ClientController = {
    getState: () => state, subscribe(listener) {listeners.add(listener); return () => listeners.delete(listener);},
    initialize: async () => {}, command: async () => {}, pickProfileFile: async () => undefined,
  };
  const publish = (patch: Partial<ClientState>) => ReactTestRenderer.act(async () => {
    state = {...state, ...patch};
    listeners.forEach(listener => listener());
  });
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  const selected = () => tree!.root.findAllByType(Interactive).filter(item =>
    item.props.accessibilityRole === 'tab' && item.props.accessibilityState.selected);
  try {
    await ReactTestRenderer.act(async () => {tree = ReactTestRenderer.create(<NodexApp client={controller} />);});
    expect(selected()).toHaveLength(0);
    // 本地外观先于启动页偏好返回，此时也不应短暂选中首页。
    await publish({appearance: {accentColor: '#852A87', backgroundOpacity: .2}});
    expect(selected()).toHaveLength(0);
    await publish({ready: true, settings: {...initialPreferences(), startupPage}});
    for (const theme of ['light', 'dark'] as const) {
      if (theme !== state.theme) await publish({theme});
      const [active] = selected();
      expect(selected()).toHaveLength(1);
      expect(active.props.testID).toBe(`nav-${startupPage}`);
      const colors = colorsFor(theme === 'dark', false, '#852A87');
      expect(StyleSheet.flatten(active.findByType(Image).props.style).tintColor).toBe(colors.accentText);
      expect(StyleSheet.flatten(active.findByType(Text).props.style).color).toBe(colors.accentText);
    }
  } finally {
    await ReactTestRenderer.act(async () => {tree?.unmount();});
  }
});

test('手机只有一份订阅也能从首项进入全局规则，返回订阅不切换实际连接', async () => {
  const state: ClientState = {...client.getState(), ready: true, activeProfileId: 'one', profiles: [
    {id: 'one', name: '订阅 A', kind: 'file', config: '', revision: '1', createdAt: '2026-01-01'},
  ]};
  const readRoutingRules = jest.fn(async (id: string): Promise<RoutingRules> => ({
    rules: [{id: 'rule', type: 'DOMAIN', value: id === GLOBAL_ROUTING_ID ? 'global.test' : 'local.test', target: 'DIRECT', enabled: true}],
    targets: ['DIRECT'], providers: [], subscriptionRules: [],
  }));
  const command = jest.fn(async () => {});
  const controller: ClientController = {
    getState: () => state, subscribe: () => () => {}, initialize: async () => {}, command, readRoutingRules,
    pickProfileFile: async () => undefined,
  };
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {tree = ReactTestRenderer.create(<NodexApp client={controller} />);});
    const root = tree!.root;
    const control = (label: string) => root.findAllByType(Interactive).find(item => item.props.accessibilityLabel === label);
    const press = (label: string) => ReactTestRenderer.act(async () => {control(label)!.props.onPress();});
    const openMenu = async () => {
      // 测量模拟值只提供手机窗口尺寸，菜单选项由真实规则页面生成。
      for (const view of root.findAll(item => jest.isMockFunction(item.instance?.measureInWindow))) {
        view.instance.measureInWindow.mockImplementation((callback: (x: number, y: number, w: number, h: number) => void) => callback(0, 0, 360, 720));
      }
      await press('编辑的订阅');
      return root.findAllByType(Interactive).filter(item => item.props.accessibilityRole === 'menuitem');
    };
    await press('设置');
    await press('规则');
    expect(readRoutingRules).toHaveBeenLastCalledWith('one');
    expect(control('编辑的订阅')!.props.disabled).toBe(false);
    expect(control('编辑 域名 local.test')).toBeDefined();
    command.mockClear();
    const items = await openMenu();
    expect(items.map(item => item.props.accessibilityLabel)).toEqual(['全局', '订阅 A']);
    expect(items[1].props.accessibilityState.selected).toBe(true);
    await ReactTestRenderer.act(async () => {items[0].props.onPress();});
    expect(readRoutingRules).toHaveBeenLastCalledWith(GLOBAL_ROUTING_ID);
    expect(control('编辑 域名 global.test')).toBeDefined();
    expect(control('节点组')).toBeUndefined();
    expect(control('最终规则')).toBeUndefined();
    const again = await openMenu();
    expect(again[0].props.accessibilityState.selected).toBe(true);
    await ReactTestRenderer.act(async () => {again[1].props.onPress();});
    expect(readRoutingRules).toHaveBeenLastCalledWith('one');
    expect(control('编辑 域名 local.test')).toBeDefined();
    expect(control('节点组')).toBeDefined();
    expect(command).not.toHaveBeenCalled();
  } finally {
    await ReactTestRenderer.act(async () => {tree?.unmount();});
  }
});

test('手机胶囊底栏保留主标签，规则二级页收起底栏', async () => {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {tree = ReactTestRenderer.create(<App />);});
    await ReactTestRenderer.act(async () => {await client.initialize();});
    const root = tree!.root;
    const bar = root.findAllByProps({testID: 'mobile-tab-bar'})[0];
    expect(bar).toBeDefined();
    const tabLabels = new Set(bar.findAllByProps({accessibilityRole: 'tab'}).map(node => node.props.accessibilityLabel));
    expect([...tabLabels]).toEqual(['首页', '节点', '订阅', '设置']);
    // 常驻节点页每次重新进入时检查订阅测速缓存的有效期。
    const commands = jest.spyOn(client, 'command');
    try {
      for (const tab of ['nodes', 'home', 'nodes']) {
        const entry = root.findAllByProps({testID: `nav-${tab}`}).find(item => typeof item.props.onPress === 'function');
        await ReactTestRenderer.act(async () => {entry!.props.onPress();});
      }
      expect(commands.mock.calls.filter(([name]) => name === 'checkAutomaticDelay')).toHaveLength(2);
    } finally {commands.mockRestore();}
    const settings = root.findAllByProps({testID: 'nav-settings'}).find(node => typeof node.props.onPress === 'function');
    expect(settings).toBeDefined();
    await ReactTestRenderer.act(async () => {settings?.props.onPress();});
    expect(settings?.props.accessibilityState.selected).toBe(true);
    const route = root.findAllByProps({accessibilityLabel: '规则'}).find(node => typeof node.props.onPress === 'function');
    expect(route).toBeDefined();
    await ReactTestRenderer.act(async () => {route?.props.onPress();});
    expect(root.findAllByProps({accessibilityLabel: '返回'}).length).toBeGreaterThan(0);
    expect(root.findAllByProps({testID: 'mobile-tab-bar'})).toHaveLength(0);
  } finally {
    if (tree) await ReactTestRenderer.act(async () => tree?.unmount());
    client.dispose();
  }
});
