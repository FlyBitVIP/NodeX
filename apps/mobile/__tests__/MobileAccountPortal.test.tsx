import React from 'react';
import {Platform, StyleSheet, View} from 'react-native';
import {act, create, type ReactTestInstance, type ReactTestRenderer} from 'react-test-renderer';
import {defaultSubscriptionUserAgent, INITIAL_CORE, type ClientController, type ClientState} from '@nodex/contracts';
import {initialPreferences} from '../../../packages/client/src/preferences';
import {Card, Interactive, Label} from '../../../packages/ui/src/primitives';

jest.setTimeout(30000);

jest.mock('react-native/Libraries/ReactNative/requireNativeComponent', () => ({
  __esModule: true,
  default: (name: string) => name === 'NodexPortalView' ? 'MockNodexPortal'
    : jest.requireActual('react-native/Libraries/ReactNative/requireNativeComponent').default(name),
}));

const labelled = (scope: ReactTestInstance, label: string) => scope.findAllByType(Interactive)
  .find(item => item.props.accessibilityLabel === label)!;

async function press(item: ReactTestInstance) {
  await act(async () => {item.props.onPress({nativeEvent: {}, stopPropagation() {}});});
}

function measureSelector(tree: ReactTestRenderer) {
  for (const view of tree.root.findAll(node => jest.isMockFunction(node.instance?.measureInWindow))) {
    view.instance.measureInWindow.mockImplementation((callback: (x: number, y: number, width: number, height: number) => void) =>
      callback(16, 16, 320, 52));
  }
}

test.each(['android', 'ios'] as const)('%s 我的页在同一行切换订阅、后退和刷新，网页区没有重复标题和地址', async platform => {
  const originalPlatform = Platform.OS;
  Object.defineProperty(Platform, 'OS', {value: platform, configurable: true});
  let tree: ReactTestRenderer | undefined;
  try {
    // “我的”页在模块加载时按平台选择原生组件。
    const {NodexApp} = require('../../../packages/ui/src/App');
    const profiles = [
      {id: 'first', name: '订阅一', apiUrl: 'https://first.example.test'},
      {id: 'second', name: '另一个用户中心', apiUrl: 'https://other.example.test'},
    ].map(profile => ({...profile, apiType: 'fboard' as const, kind: 'subscription' as const, config: '', revision: '1', createdAt: '2026-01-01'}));
    let state: ClientState = {
      ready: true, theme: 'light', busy: {}, activeProfileId: profiles[0].id,
      profiles, core: {...INITIAL_CORE}, plans: [], orders: [], announcements: [], tutorials: [],
      tickets: [], resources: [], dnsRecords: [], logs: [],
    };
    const listeners = new Set<() => void>();
    const client: ClientController = {
      getState: () => state, command: jest.fn(async () => {}), initialize: async () => {},
      pickProfileFile: async () => undefined, subscribe: listener => {
        listeners.add(listener);
        return () => {listeners.delete(listener);};
      },
    };
    await act(async () => {tree = create(<NodexApp client={client} />);});
    await press(labelled(tree!.root, '我的'));
    measureSelector(tree!);
    const labels = (value: string) => tree!.root.findAllByType(Label).filter(item => item.props.children === value);
    const toolbar = tree!.root.findAllByType(Card).find(card => labelled(card, '选择订阅'))!;
    expect(labelled(toolbar, '用户中心后退').props.accessibilityState.disabled).toBe(true);
    expect(labelled(toolbar, '刷新用户中心')).toBeDefined();
    expect(labels('我的')).toHaveLength(1); // 只保留底部的标签文字。
    expect(labels(profiles[0].name)).toHaveLength(1);
    expect(labels(profiles[0].apiUrl)).toHaveLength(0);

    await press(labelled(toolbar, '选择订阅'));
    expect(labelled(tree!.root, profiles[0].name).props.accessibilityState.selected).toBe(true);
    await press(labelled(tree!.root, profiles[1].name));
    const currentPortal = () => tree!.root.findByType('MockNodexPortal' as React.ElementType);
    // 独立网站可能有自己的固定页脚，实际 WebView 视口也要为悬浮层让出高度。
    const frame = tree!.root.findAllByType(View).find(view => view.props.pointerEvents === 'box-none'
      && typeof view.props.onLayout === 'function' && view.findAllByProps({testID: 'mobile-tab-bar'}).length > 0)!;
    function viewportPadding() {
      let padding = 0;
      for (let view = currentPortal().parent; view; view = view.parent) {
        if (view.type === View) padding = Math.max(padding, Number(StyleSheet.flatten(view.props.style)?.paddingBottom) || 0);
      }
      return padding;
    }
    const resizeBar = (height: number) => act(async () => {
      frame.props.onLayout({nativeEvent: {layout: {x: 0, y: 0, width: 360, height}}});
    });
    await resizeBar(80);
    const basePadding = viewportPadding();
    expect(basePadding).toBeGreaterThanOrEqual(80);
    await resizeBar(120);
    expect(viewportPadding() - basePadding).toBe(40);
    const site = JSON.stringify([profiles[1].id, profiles[1].apiUrl]);
    expect(currentPortal().props.site).toBe(site);
    expect(currentPortal().props.userAgent).toBe(defaultSubscriptionUserAgent(platform));
    await act(async () => {currentPortal().props.onPortalState({nativeEvent: {kind: 'ready', canGoBack: true}});});
    await press(labelled(tree!.root, '用户中心后退'));
    expect(currentPortal().props.navigation).toMatch(/^back:/);
    await press(labelled(tree!.root, '刷新用户中心'));
    expect(currentPortal().props.navigation).toMatch(/^reload:/);

    const navigation = currentPortal().props.navigation;
    expect(currentPortal().props.dark).toBe(false);
    await act(async () => {
      state = {...state, theme: 'dark'};
      listeners.forEach(listener => listener());
    });
    expect(currentPortal().props.dark).toBe(true);
    expect(currentPortal().props.site).toBe(site);
    // 主题变化只更新原生属性，当前网页及其导航状态保持原样。
    expect(currentPortal().props.navigation).toBe(navigation);

    async function saveUserAgent(subscriptionUserAgent: string) {
      await act(async () => {
        state = {...state, settings: {...initialPreferences(), subscriptionUserAgent}};
        listeners.forEach(listener => listener());
      });
    }
    await saveUserAgent('CustomPortal/2');
    expect(currentPortal().props.site).toBe(site);
    expect(currentPortal().props.userAgent).toBe('CustomPortal/2');
    expect(currentPortal().props.navigation).toBeUndefined();
    await saveUserAgent('');
    expect(currentPortal().props.userAgent).toBe(defaultSubscriptionUserAgent(platform));
  } finally {
    if (tree) await act(async () => {tree!.unmount();});
    Object.defineProperty(Platform, 'OS', {value: originalPlatform, configurable: true});
  }
});

test('手机仅有订阅主页时显示我的，用户选中订阅后才打开网站', async () => {
  const originalPlatform = Platform.OS;
  Object.defineProperty(Platform, 'OS', {value: 'android', configurable: true});
  let tree: ReactTestRenderer | undefined;
  try {
    const {NodexApp} = require('../../../packages/ui/src/App');
    const profile = {
      id: 'homepage-only', name: '仅订阅主页', homepage: 'https://site.example.test/plans',
      kind: 'subscription' as const, config: '', revision: '1', createdAt: '2026-01-01',
    };
    const state: ClientState = {
      ready: true, theme: 'light', busy: {}, activeProfileId: profile.id,
      profiles: [profile], core: {...INITIAL_CORE}, plans: [], orders: [], announcements: [], tutorials: [],
      tickets: [], resources: [], dnsRecords: [], logs: [],
    };
    const client: ClientController = {
      getState: () => state, command: jest.fn(async () => {}), initialize: async () => {},
      pickProfileFile: async () => undefined, subscribe: () => () => {},
    };
    await act(async () => {tree = create(<NodexApp client={client} />);});
    await press(labelled(tree!.root, '我的'));
    expect(client.command).not.toHaveBeenCalledWith('openProfileHomepage', expect.anything());
    expect(tree!.root.findAllByType('MockNodexPortal' as React.ElementType)).toHaveLength(0);

    measureSelector(tree!);
    await press(labelled(tree!.root, '选择订阅'));
    await press(labelled(tree!.root, profile.name));
    expect(client.command).toHaveBeenCalledWith('openProfileHomepage', {id: profile.id});
    expect(tree!.root.findAllByType('MockNodexPortal' as React.ElementType)).toHaveLength(0);
  } finally {
    if (tree) await act(async () => {tree!.unmount();});
    Object.defineProperty(Platform, 'OS', {value: originalPlatform, configurable: true});
  }
});

test('Windows 我的页用顶部下拉区分同名订阅，不显示订阅侧栏和网址', async () => {
  const originalPlatform = Platform.OS;
  Object.defineProperty(Platform, 'OS', {value: 'windows', configurable: true});
  jest.useFakeTimers();
  let tree: ReactTestRenderer | undefined;
  try {
    const {NodexApp} = require('../../../packages/ui/src/App');
    const panel = {id: 'panel', name: '示例订阅', apiType: 'fboard' as const, apiUrl: 'https://panel.example.test'};
    const website = {id: 'website', name: '示例订阅', homepage: 'https://website.example.test/plans'};
    let state: ClientState = {
      ready: true, theme: 'light', busy: {}, activeProfileId: panel.id,
      profiles: [panel, website].map(profile => ({...profile, kind: 'subscription', config: '', revision: '1', createdAt: '2026-01-01'})),
      core: {...INITIAL_CORE}, plans: [], orders: [], announcements: [], tutorials: [], tickets: [], resources: [], dnsRecords: [], logs: [],
    };
    const listeners = new Set<() => void>();
    const client: ClientController = {
      getState: () => state, initialize: async () => {}, pickProfileFile: async () => undefined,
      subscribe: listener => {
        listeners.add(listener);
        return () => {listeners.delete(listener);};
      },
      command: jest.fn(async (name: string, payload?: Record<string, unknown>) => {
        if (name !== 'openPortal') return;
        state = {...state, accountPortal: {
          session: String(payload?.session), profileId: panel.id, baseUrl: panel.apiUrl,
          url: `${panel.apiUrl}/portal`, loading: false, canGoBack: true, canGoForward: false,
        }};
        listeners.forEach(listener => listener());
      }),
    };
    await act(async () => {tree = create(<NodexApp client={client} />);});
    await press(labelled(tree!.root, '我的'));
    measureSelector(tree!);
    await act(async () => {await jest.advanceTimersByTimeAsync(60);});
    const labels = () => tree!.root.findAllByType(Label).map(label => String(label.props.children));
    expect(labels()).not.toContain('我的订阅');
    expect(labels().some(label => label.includes(panel.apiUrl))).toBe(false);
    expect(labels().filter(label => label === panel.name)).toHaveLength(1);
    expect(client.command).toHaveBeenCalledWith('openPortal', expect.objectContaining({profileId: panel.id}));
    const session = state.accountPortal!.session;
    await press(labelled(tree!.root, '后退'));
    expect(client.command).toHaveBeenCalledWith('updatePortal', {session, action: 'back'});
    await press(labelled(tree!.root, '刷新用户中心'));
    expect(client.command).toHaveBeenCalledWith('updatePortal', {session, action: 'reload'});

    const selector = () => labelled(tree!.root, '选择订阅');
    const choices = () => tree!.root.findAllByType(Interactive).filter(item =>
      item.props.accessibilityRole === 'menuitem' && item.props.accessibilityLabel === panel.name);
    const selectedChoices = () => choices().map(item => item.props.accessibilityState.selected);
    expect(selector().props.accessibilityValue.text).toBe(panel.name);
    await press(selector());
    expect(selectedChoices()).toEqual([true, false]);
    expect(client.command).toHaveBeenLastCalledWith('updatePortal', expect.objectContaining({session, visible: false}));
    const backdrop = tree!.root.findAll(item => item.props.testID === 'anchored-menu-backdrop' &&
      typeof item.props.onPress === 'function')[0];
    await press(backdrop);
    expect(client.command).toHaveBeenLastCalledWith('updatePortal', expect.objectContaining({session, visible: true}));
    await press(selector());
    await press(choices()[1]);
    expect(client.command).toHaveBeenCalledWith('openProfileHomepage', {id: website.id});
    expect(selector().props.accessibilityValue.text).toBe(website.name);
    expect(labels().some(label => label.includes(website.homepage))).toBe(false);
    measureSelector(tree!);
    await press(selector());
    expect(selectedChoices()).toEqual([false, true]);
  } finally {
    if (tree) await act(async () => {tree!.unmount();});
    jest.useRealTimers();
    Object.defineProperty(Platform, 'OS', {value: originalPlatform, configurable: true});
  }
});
