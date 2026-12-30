/**
 * @format
 */

import React from 'react';
import {Image, Platform, ScrollView, StyleSheet, Text, View} from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import {createClient} from '@nodex/client';
import {INITIAL_CORE} from '@nodex/contracts';
import type {BackgroundFit, ClientController, ClientState} from '@nodex/contracts';
import {NodexApp} from '@nodex/ui';
import {initialPreferences} from '../../../packages/client/src/preferences';
import {Interactive, Label} from '../../../packages/ui/src/primitives';
import {colorsFor} from '../../../packages/ui/src/theme';
import {ProfileAction} from '../../../packages/ui/src/screens/ProfileActions';
import {ProfilesScreen} from '../../../packages/ui/src/screens/Profiles';
import {GeneralScreen, SettingsScreen} from '../../../packages/ui/src/screens/Settings';
import App from '../App';
import {client} from '../../shared/client';
import {nativeTransport} from '../../shared/native';

test('桌面首页、规则、连接和日志有独立入口', async () => {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  const replies: Record<string, unknown> = {
    'storage.get': {value: null},
    'settings.legacy.get': {present: false},
    'settings.sync': {requiresReconnect: false, validationLevel: 'structure'},
    'core.desktopResume': {tun: false, systemProxy: false},
    'core.snapshot': INITIAL_CORE,
    'links.poll': [], 'logs.get': [],
  };
  // 启动时必须由宿主确认本地配置状态。测试用空配置模拟一次正常安装。
  const invoke = jest.spyOn(nativeTransport, 'invoke').mockImplementation(async method => JSON.stringify({ok: true, data: replies[method] ?? {}}));
  try {
    await ReactTestRenderer.act(async () => {tree = ReactTestRenderer.create(<App />);});
    // Windows 合成器会遮住带底色父容器的第一个子层，底色必须独立于背景图的父容器。
    const shell = tree!.root.findAllByProps({testID: 'nodex-menu-host'}).find(item => item.type === View)!;
    expect(StyleSheet.flatten(shell.props.style)).not.toHaveProperty('backgroundColor');
    const base = shell.findAllByProps({testID: 'nodex-base-layer'}).find(item => item.type === View)!;
    expect(base.props.pointerEvents).toBe('none');
    expect(StyleSheet.flatten(base.props.style)).toMatchObject({position: 'absolute', backgroundColor: expect.any(String)});
    for (const label of ['首页', '规则', '连接', '日志']) {
      expect(tree!.root.findAllByProps({accessibilityLabel: label}).length).toBeGreaterThan(0);
    }
    for (const label of ['首页', '节点', '订阅', '规则', '连接', '日志', '设置']) {
      const item = tree!.root.findAllByType(Text).find(text => text.props.children === label);
      expect(item?.props.numberOfLines).toBe(1);
      expect(StyleSheet.flatten(item?.props.style)).toMatchObject({alignSelf: 'stretch', textAlign: 'center', fontSize: 11});
    }
    // 常驻节点页每次重新进入时检查订阅测速缓存的有效期。
    const commands = jest.spyOn(client, 'command');
    try {
      for (const tab of ['nodes', 'home', 'nodes']) {
        const entry = tree!.root.findAllByProps({testID: `nav-${tab}`}).find(item => typeof item.props.onPress === 'function');
        await ReactTestRenderer.act(async () => {entry!.props.onPress();});
      }
      expect(commands.mock.calls.filter(([name]) => name === 'checkAutomaticDelay')).toHaveLength(2);
      // 连续点击或重新挂载后，当前页面应与最后一次选择一致。
      const tabs = ['home', 'profiles', 'nodes', 'logs', 'settings'];
      const press = tabs.map(id => tree!.root.findAllByProps({testID: `nav-${id}`})
        .find(item => typeof item.props.onPress === 'function')!.props.onPress);
      for (let i = 0; i < 30; i++) {
        await ReactTestRenderer.act(async () => {
          for (let j = 0; j < 10; j++) press[(i + j) % press.length]();
        });
        const final = tabs[(i + 9) % tabs.length];
        const entry = tree!.root.findAllByProps({testID: `nav-${final}`}).find(item => item.props.accessibilityState)!;
        expect(entry.props.accessibilityState.selected).toBe(true);
      }
    } finally {commands.mockRestore();}
    const settings = tree!.root.findAllByProps({testID: 'nav-settings'}).find(item => typeof item.props.onPress === 'function');
    expect(settings).toBeDefined();
    await ReactTestRenderer.act(async () => {settings!.props.onPress();});
    const general = tree!.root.findAllByType(Text).find(text => text.props.children === '常规');
    expect(StyleSheet.flatten(general?.props.style)).toMatchObject({fontSize: 16, lineHeight: 24});
  } finally {
    // 卸载窗口只移除界面订阅。测试宿主结束时还要释放进程级控制器的轮询。
    await ReactTestRenderer.act(async () => {tree?.unmount();});
    client.dispose();
    invoke.mockRestore();
  }
});

test('桌面启动先读外观再高亮首页，当前页原地换色时刷新 Windows 的图标画刷', async () => {
  const saved = {version: 1, theme: 'dark', profiles: [], appearance: {accentColor: '#f4d35e'}};
  let resume!: () => void;
  const loading = new Promise<void>(resolve => {resume = resolve;});
  const controller = createClient({async invoke(method, payload) {
    if (method === 'storage.get') {
      await loading;
      return JSON.stringify({ok: true, data: {value: JSON.parse(payload).key === 'nodex.client.v1' ? saved : null}});
    }
    const replies: Record<string, unknown> = {
      'settings.legacy.get': {present: false}, 'settings.sync': {requiresReconnect: false, validationLevel: 'structure'},
      'core.desktopResume': {tun: false, systemProxy: false}, 'core.snapshot': INITIAL_CORE, 'links.poll': [],
    };
    return JSON.stringify({ok: true, data: replies[method] ?? {}});
  }}, {platform: 'windows', pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  const item = (page: string) => tree!.root.findAllByType(Interactive).find(view => view.props.testID === `nav-${page}`)!;
  const homeIcon = () => item('home').findByType(Image);
  const expectHighlight = (colors: ReturnType<typeof colorsFor>) => {
    const home = item('home');
    expect(home.props.accessibilityState.selected).toBe(true);
    expect(StyleSheet.flatten(homeIcon().props.style).tintColor).toBe(colors.accentText);
    expect(StyleSheet.flatten(home.findByType(Text).props.style).color).toBe(colors.accentText);
    expect(home.findAllByType(View).some(view => StyleSheet.flatten(view.props.style)?.backgroundColor === colors.accent)).toBe(true);
  };
  try {
    await ReactTestRenderer.act(async () => {tree = ReactTestRenderer.create(<NodexApp client={controller} />);});
    expect(item('home').props.accessibilityState.selected).toBe(false);
    await ReactTestRenderer.act(async () => {resume(); await controller.initialize();});
    expectHighlight(colorsFor(true, true, '#F4D35E'));
    const previous = homeIcon(), idle = item('nodes').findByType(Image);
    await ReactTestRenderer.act(async () => {await controller.command('setAppearance', {patch: {accentColor: '#65E6C3'}});});
    expectHighlight(colorsFor(true, true, '#65E6C3'));
    // 仅更新 tintColor 时原生位图可能不重绘，颜色变化的图标需要重新挂载。
    if (Platform.OS === 'windows') expect(homeIcon()).not.toBe(previous);
    expect(item('nodes').findByType(Image)).toBe(idle);
    await ReactTestRenderer.act(async () => {await controller.command('setTheme', {theme: 'light'});});
    expectHighlight(colorsFor(false, true, '#65E6C3'));
  } finally {
    resume();
    await ReactTestRenderer.act(async () => {tree?.unmount();});
    controller.dispose();
  }
});

test('Windows 常规页仅限制表单宽度，延迟加载后保留独立的滚动区域', async () => {
  let state: ClientState = {...client.getState(), ready: true, settings: undefined, busy: {}};
  const listeners = new Set<() => void>();
  const testClient: ClientController = {
    getState: () => state, subscribe(fn) {listeners.add(fn); return () => {listeners.delete(fn);};},
    initialize: async () => {}, command: async () => {}, pickProfileFile: async () => undefined,
  };
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  const scrollFor = (screen: typeof SettingsScreen | typeof GeneralScreen) =>
    tree!.root.findAllByType(ScrollView).find(view => view.findAllByType(screen).length)!;
  try {
    await ReactTestRenderer.act(async () => {tree = ReactTestRenderer.create(<NodexApp client={testClient} />);});
    await ReactTestRenderer.act(async () => {
      tree!.root.findAllByType(Interactive).find(item => item.props.testID === 'nav-settings')!.props.onPress();
    });
    const menu = scrollFor(SettingsScreen);
    expect(menu.props.snapToEnd).toBeUndefined();
    await ReactTestRenderer.act(async () => {
      tree!.root.findAllByType(Interactive).find(item => item.props.accessibilityLabel === '常规')!.props.onPress();
    });
    const general = scrollFor(GeneralScreen);
    expect(general === menu).toBe(false);
    expect(general.props).toMatchObject({snapToStart: false, snapToEnd: false});
    expect(StyleSheet.flatten(general.props.contentContainerStyle)).toMatchObject({maxWidth: 1200, alignSelf: 'center'});
    // 宽度限制仅作用于内容区域，滚动视图及其父容器需接收宽屏两侧的滚轮事件。
    for (let view: ReactTestRenderer.ReactTestInstance | null = general; view; view = view.parent) {
      expect(StyleSheet.flatten(view.props.style)?.maxWidth).not.toBe(1200);
    }
    // 从读取提示展开为完整表单时，保留常规页自己的滚动容器。
    await ReactTestRenderer.act(async () => {
      state = {...state, settings: initialPreferences('windows')};
      listeners.forEach(fn => fn());
    });
    expect(scrollFor(GeneralScreen)).toBe(general);
    expect(general.findAllByType(Interactive).some(item => item.props.accessibilityLabel === '打开日志文件夹')).toBe(true);
  } finally {
    await ReactTestRenderer.act(async () => {tree?.unmount();});
  }
});

test('Windows 订阅页独立自由滚动，卡片只响应自身所需的状态', async () => {
  const profiles: ClientState['profiles'] = ['甲', '乙'].map(id => ({
    id, name: id, kind: 'subscription', url: 'https://example.com/subscription', config: '', revision: '1', createdAt: '2026-01-01',
  }));
  let state: ClientState = {...client.getState(), ready: true, profiles, busy: {}};
  const listeners = new Set<() => void>();
  const testClient: ClientController = {
    getState: () => state, subscribe(fn) {listeners.add(fn); return () => {listeners.delete(fn);};},
    initialize: async () => {}, command: async () => {}, pickProfileFile: async () => undefined,
  };
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  const navigate = (id: string) => ReactTestRenderer.act(async () => {
    tree!.root.findAllByType(Interactive).find(item => item.props.testID === `nav-${id}`)!.props.onPress();
  });
  const publish = (patch: Partial<ClientState>) => ReactTestRenderer.act(async () => {
    state = {...state, ...patch};
    listeners.forEach(fn => fn());
  });
  const card = (name: string) => tree!.root.findAllByType(Interactive).find(item => item.props.accessibilityLabel === `使用订阅 ${name}`);
  const refresh = (name: string) => card(name)!.findAllByType(ProfileAction).find(item => item.props.icon === 'refresh')!;
  try {
    await ReactTestRenderer.act(async () => {tree = ReactTestRenderer.create(<NodexApp client={testClient} />);});
    await navigate('settings');
    const settingsScroll = tree!.root.findAllByType(ScrollView).find(view => view.findAllByType(SettingsScreen).length)!;
    await navigate('profiles');
    const profileScroll = tree!.root.findAllByType(ScrollView).find(view => view.findAllByType(ProfilesScreen).length)!;
    expect(settingsScroll).toBeDefined();
    expect(profileScroll).not.toBe(settingsScroll);
    expect(profileScroll.props).toMatchObject({snapToStart: false, snapToEnd: false});

    // Interactive 的属性引用可用于检查重复渲染时样式、事件和子元素的复用情况。
    const before = card('甲')!.props;
    await publish({core: {...state.core, up: state.core.up + 100}});
    expect(card('甲')!.props).toBe(before);
    await publish({busy: {'refreshProfile:甲': true}});
    expect(refresh('甲').props.busy).toBe(true);
    expect(refresh('乙').props.busy).toBeFalsy();
    await publish({profiles: [{...profiles[0], name: '新名称'}, profiles[1]]});
    expect(card('新名称')).toBeDefined();
    expect(card('甲')).toBeUndefined();
  } finally {
    await ReactTestRenderer.act(async () => {tree?.unmount();});
  }
});

test('背景图实时应用铺设方式，旧配置默认裁切铺满', async () => {
  const background = {uri: 'file:///nodex-test/background.png'};
  let state: ClientState = {...client.getState(), ready: false, appearance: {background, backgroundOpacity: .4}};
  const listeners = new Set<() => void>();
  const wallpaperClient: ClientController = {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    initialize: async () => {},
    command: async () => {},
    pickProfileFile: async () => undefined,
  };
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {tree = ReactTestRenderer.create(<NodexApp client={wallpaperClient} />);});
    const wallpaper = () => tree!.root.findAllByProps({testID: 'nodex-wallpaper'}).find(item => item.type === View)!;
    const image = () => wallpaper().findByType(Image);
    expect(image().props.resizeMode).toBe('cover');
    expect(wallpaper().props.pointerEvents).toBe('none');
    expect(StyleSheet.flatten(wallpaper().props.style)).toMatchObject({position: 'absolute', top: 0, bottom: 0});
    expect(StyleSheet.flatten(image().props.style)).not.toHaveProperty('opacity');
    for (const backgroundFit of ['contain', 'stretch', 'repeat', 'cover'] satisfies BackgroundFit[]) {
      await ReactTestRenderer.act(async () => {
        state = {...state, appearance: {background, backgroundOpacity: .4, backgroundFit}};
        listeners.forEach(listener => listener());
      });
      if (backgroundFit === 'repeat' && Platform.OS === 'windows') {
        const layout = (width: number, height = 650) => wallpaper().props.onLayout({nativeEvent: {layout: {width, height}}});
        await ReactTestRenderer.act(async () => {layout(0, 0);});
        expect(wallpaper().findAllByType(Image)).toHaveLength(0);
        await ReactTestRenderer.act(async () => {layout(800);});
        jest.useFakeTimers();
        try {
          const previousImage = image();
          await ReactTestRenderer.act(async () => {
            layout(800);
            jest.advanceTimersByTime(120);
          });
          expect(image()).toBe(previousImage);
          await ReactTestRenderer.act(async () => {
            layout(900);
            jest.advanceTimersByTime(80);
            layout(1000);
            jest.advanceTimersByTime(80);
          });
          expect(image()).toBe(previousImage);
          await ReactTestRenderer.act(async () => {jest.advanceTimersByTime(40);});
          expect(image()).not.toBe(previousImage);
          expect(image().props.resizeMode).toBe('repeat');
        } finally {
          jest.useRealTimers();
        }
      }
      expect(image().props).toMatchObject({source: {uri: background.uri}, resizeMode: backgroundFit});
    }
  } finally {
    await ReactTestRenderer.act(async () => {tree?.unmount();});
  }
});

test('下载更新在首页显示实时进度，切到更新页只保留一条进度条', async () => {
  let state: ClientState = {...client.getState(), ready: true, update: {
    status: 'downloading', downloadProgress: {receivedBytes: 3072, totalBytes: 4096, route: 'proxy'},
  }};
  const listeners = new Set<() => void>();
  const downloadClient: ClientController = {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    initialize: async () => {},
    command: async () => {},
    pickProfileFile: async () => undefined,
  };
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  const progressBars = () => tree!.root.findAllByProps({accessibilityLabel: '更新包下载进度'}).filter(item => item.type === View);
  const hasText = (value: string) => tree!.root.findAllByType(Label).some(item => item.props.children === value);
  const setUpdate = async (update: ClientState['update']) => {
    await ReactTestRenderer.act(async () => {
      state = {...state, update};
      listeners.forEach(listener => listener());
    });
  };

  try {
    await ReactTestRenderer.act(async () => {tree = ReactTestRenderer.create(<NodexApp client={downloadClient} />);});
    expect(progressBars()).toHaveLength(1);
    expect(progressBars()[0].props.accessibilityValue.now).toBe(75);
    expect(hasText('更新下载 · 代理 · 3 KB / 4 KB')).toBe(true);

    await setUpdate({status: 'downloading', downloadProgress: {receivedBytes: 1024, totalBytes: 4096, route: 'direct'}});
    expect(progressBars()[0].props.accessibilityValue.now).toBe(25);
    expect(hasText('更新下载 · 直连 · 1 KB / 4 KB')).toBe(true);

    const settings = tree!.root.findAllByProps({testID: 'nav-settings'}).find(item => typeof item.props.onPress === 'function')!;
    await ReactTestRenderer.act(async () => {settings.props.onPress();});
    const update = tree!.root.findAllByProps({accessibilityLabel: '在线更新'}).find(item => typeof item.props.onPress === 'function')!;
    await ReactTestRenderer.act(async () => {update.props.onPress();});
    expect(progressBars()).toHaveLength(1);
    expect(hasText('直连 · 1 KB / 4 KB')).toBe(true);

    await setUpdate({status: 'ready', verified: true});
    expect(progressBars()).toHaveLength(0);
    expect(hasText('更新已准备好')).toBe(true);
    expect(hasText('安装更新时，当前连接会断开。')).toBe(false);
  } finally {
    await ReactTestRenderer.act(async () => {tree?.unmount();});
  }
});
