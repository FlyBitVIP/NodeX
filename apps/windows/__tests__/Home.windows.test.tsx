import React from 'react';
import {Switch, View} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {INITIAL_CORE, type ClientController, type ClientState, type SubscriptionProfile} from '@nodex/contracts';
import {UiContext, UiVisualContext, type UiContextValue} from '../../../packages/ui/src/context';
import {Interactive, Label} from '../../../packages/ui/src/primitives';
import {HomeScreen} from '../../../packages/ui/src/screens/Home';
import {colorsFor} from '../../../packages/ui/src/theme';

test('桌面首页可以复制内网 IP，Mac 和 Linux 按实际能力展示网络开关和内存', async () => {
  const ip = '192.168.50.42';
  let state: ClientState = {
    ready: true, theme: 'dark', busy: {}, coreObserved: true, profiles: [],
    core: {...INITIAL_CORE, localIp: ip, capabilities: {lan: true}},
    plans: [], orders: [], announcements: [], tutorials: [], tickets: [], resources: [], dnsRecords: [], logs: [],
  };
  const listeners = new Set<() => void>();
  const copyText = jest.fn<Promise<void>, [string]>();
  const confirm = jest.fn();
  const notify = jest.fn();
  const run = jest.fn(async () => true);
  const noop = () => {};
  const client: ClientController = {
    getState: () => state, command: async () => {}, initialize: async () => {}, pickProfileFile: async () => undefined,
    copyText, subscribe: listener => {listeners.add(listener); return () => {listeners.delete(listener);};},
  };
  const visual = {colors: colorsFor(true, true), desktop: true, desktopPlatform: 'windows'} as const;
  const ui: UiContextValue = {
    ...visual, client, contentWidth: 1250, page: 'home', nodeGroup: '', setNodeGroup: noop, navigate: noop,
    registerEditorLeave: () => noop, openProfileAccount: noop, openProfileDocument: noop, openProxyChainEditor: noop,
    run, confirm, notify, showTooltip: noop, hideTooltip: noop, openMenu: noop,
  };

  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      tree = create(<UiContext.Provider value={ui}><UiVisualContext.Provider value={visual}><HomeScreen /></UiVisualContext.Provider></UiContext.Provider>);
    });
    const control = (title: string) => tree!.root.findAllByType(Interactive).find(item => item.props.accessibilityLabel === title);
    const label = (title: string) => tree!.root.findAllByType(Label).some(item => item.props.children === title);
    const lan = () => tree!.root.findAllByType(Switch).find(item => item.props.accessibilityLabel === '局域网代理')!;
    const publishCore = async (patch: Partial<ClientState['core']>) => {
      await act(async () => {state = {...state, core: {...state.core, ...patch}}; listeners.forEach(listener => listener());});
    };

    expect(control('规则')?.props.style({pressed: false}).minHeight).toBe(38);
    expect(label(ip)).toBe(true);
    let confirmCopy!: () => void;
    copyText.mockImplementationOnce(() => new Promise<void>(resolve => {confirmCopy = resolve;}));
    await act(async () => {control('复制内网 IP')!.props.onPress();});
    expect(copyText).toHaveBeenCalledWith(ip);
    expect(control('复制内网 IP')?.props.disabled).toBe(true);
    expect(label('复制成功')).toBe(false);
    await act(async () => {confirmCopy();});
    expect(control('复制内网 IP')?.props.disabled).toBe(false);
    expect(label('复制成功')).toBe(true);

    copyText.mockRejectedValueOnce(new Error('剪贴板被占用'));
    await act(async () => {control('复制内网 IP')!.props.onPress();});
    expect(notify).toHaveBeenCalledWith('无法复制内网 IP', 'error');
    expect(label('复制成功')).toBe(false);
    expect(lan().props.value).toBe(false);
    expect(label('已关闭')).toBe(true);
    await act(async () => {lan().props.onValueChange(true);});
    expect(run).toHaveBeenCalledWith('setLan', {enabled: true});
    expect(label('已关闭')).toBe(true);
    await publishCore({allowLan: true, localIp: undefined});
    expect(lan().props.value).toBe(true);
    expect(label('已开启')).toBe(true);
    expect(control('复制内网 IP')).toBeUndefined();

    state = {...state, desktopNetworkPreferences: {systemProxy: false, tun: true}};
    await publishCore({state: 'running', capabilities: {lan: true, tun: true, tunRequiresAuthorization: true}});
    const tun = tree!.root.findAllByType(Switch).find(item => item.props.accessibilityLabel === '虚拟网卡')!;
    expect(tun.props.disabled).toBe(false);
    expect(tun.props.value).toBe(false);
    expect(label('开启需 Windows 授权')).toBe(true);
    await act(async () => {tun.props.onValueChange(true);});
    expect(run).toHaveBeenLastCalledWith('setTun', {enabled: true});
    expect(confirm).not.toHaveBeenCalled();

    for (const desktopPlatform of ['macos', 'linux'] as const) {
      const platformUi = {...ui, desktopPlatform};
      await act(async () => {
        tree!.update(<UiContext.Provider value={platformUi}><UiVisualContext.Provider value={{...visual, desktopPlatform}}><HomeScreen /></UiVisualContext.Provider></UiContext.Provider>);
      });
      await publishCore({capabilities: {tun: false, systemProxy: false}, applicationMemory: 96 * 1048576, memory: 32 * 1048576});
      const networkSwitches = () => tree!.root.findAllByType(Switch).map(item => item.props.accessibilityLabel)
        .filter(title => title === '系统代理' || title === '虚拟网卡');
      expect(networkSwitches()).toEqual([]);
      expect(label('服务状态')).toBe(true);
      expect(label('内存信息')).toBe(true);
      expect(tree!.root.findAllByProps({testID: 'home-memory-bar'}).length).toBeGreaterThan(0);
      await publishCore({capabilities: {systemProxy: true, tun: false}});
      expect(networkSwitches()).toEqual(['系统代理']);
      await publishCore({capabilities: {systemProxy: false, tun: true}});
      expect(networkSwitches()).toEqual(['虚拟网卡']);
    }
  } finally {
    await act(async () => {tree?.unmount();});
  }
});

test('移动首页隐藏模式和配置标题，保留订阅入口与流量进度；桌面继续提供刷新', async () => {
  const subscription: SubscriptionProfile = {
    id: 'active', name: '测试订阅', kind: 'subscription', url: 'https://example.test/subscription',
    config: '', createdAt: '2026-01-01T00:00:00.000Z', revision: 'revision-1',
    updatedAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    upload: 2 * 1024 ** 3, download: 460 * 1024 ** 3, total: 10 * 1024 ** 4,
  };
  let state: ClientState = {
    ready: true, theme: 'dark', busy: {}, coreObserved: true, activeProfileId: subscription.id, profiles: [subscription],
    core: {...INITIAL_CORE, mode: 'rule'},
    plans: [], orders: [], announcements: [], tutorials: [], tickets: [], resources: [], dnsRecords: [], logs: [],
  };
  const listeners = new Set<() => void>();
  const client: ClientController = {
    getState: () => state, command: async () => {}, initialize: async () => {}, pickProfileFile: async () => undefined,
    subscribe: listener => {listeners.add(listener); return () => {listeners.delete(listener);};},
  };
  const navigate = jest.fn();
  const run = jest.fn(async () => true);
  const noop = () => {};
  function render(desktop: boolean) {
    const visual = {colors: colorsFor(true, desktop), desktop};
    const ui: UiContextValue = {
      ...visual, client, contentWidth: desktop ? 1250 : 360, page: 'home', nodeGroup: '', setNodeGroup: noop, navigate,
      registerEditorLeave: () => noop, openProfileAccount: noop, openProfileDocument: noop, openProxyChainEditor: noop,
      run, confirm: noop, notify: noop, showTooltip: noop, hideTooltip: noop, openMenu: noop,
    };
    return <UiContext.Provider value={ui}><UiVisualContext.Provider value={visual}><HomeScreen /></UiVisualContext.Provider></UiContext.Provider>;
  }

  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(render(false));});
    const control = (title: string) => tree!.root.findAllByType(Interactive).find(item => item.props.accessibilityLabel === title);
    const labels = () => tree!.root.findAllByType(Label).map(item => React.Children.toArray(item.props.children).join(''));
    const progress = () => tree!.root.findAllByType(View).find(item => item.props.accessibilityRole === 'progressbar'
      && item.props.accessibilityLabel === '订阅流量使用率');

    expect(labels()).not.toContain('出站模式');
    expect(labels()).not.toContain('配置');
    expect(control('更新订阅')).toBeUndefined();
    expect(control('规则')?.props.accessibilityState.selected).toBe(true);
    expect(control('全局')).toBeDefined();
    await act(async () => {control('直连')!.props.onPress();});
    expect(run).toHaveBeenCalledWith('setMode', {mode: 'direct'});
    await act(async () => {control('管理订阅')!.props.onPress();});
    expect(navigate).toHaveBeenCalledWith('profiles');
    expect(labels()).toContain('测试订阅');
    expect(labels()).toContain('更新于30分钟前');
    expect(labels()).toContain('已用 462 GB / 总量 10 TB');
    expect(progress()?.props.accessibilityValue).toEqual({min: 0, max: 100, now: 5});

    const publishProfile = (profile: SubscriptionProfile) => act(async () => {
      state = {...state, profiles: [profile]};
      listeners.forEach(listener => listener());
    });
    await publishProfile({...subscription, total: undefined});
    expect(labels()).toContain('已用 462 GB');
    expect(progress()).toBeUndefined();
    await publishProfile({...subscription, upload: undefined});
    expect(labels()).toContain('总量 10 TB');
    expect(progress()).toBeUndefined();

    await publishProfile(subscription);
    await act(async () => {tree!.update(render(true));});
    expect(labels()).toContain('出站模式');
    expect(labels()).toContain('配置');
    await act(async () => {control('更新订阅')!.props.onPress();});
    expect(run).toHaveBeenCalledWith('refreshProfile', {id: subscription.id});
  } finally {
    await act(async () => {tree?.unmount();});
  }
});
