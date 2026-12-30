import React from 'react';
import {AppState, Platform, type AppStateStatus} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {INITIAL_CORE, type ClientController, type ClientState} from '../../../packages/contracts/src';
import {NodexApp} from '../../../packages/ui/src/App';
import {Interactive, Label, Toggle} from '../../../packages/ui/src/primitives';

test('macOS 保留独立网络预选，普通切焦不检查更新，手动更新直接进入安装状态', async () => {
  const originalOS = Object.getOwnPropertyDescriptor(Platform, 'OS')!;
  const changes = new Set<(next: AppStateStatus) => void>();
  const appState = jest.spyOn(AppState, 'addEventListener').mockImplementation((type, listener) => {
    if (type === 'change') changes.add(listener);
    return {remove: () => changes.delete(listener)};
  });
  let state: ClientState = {
    ready: true, theme: 'light', busy: {}, profiles: [], plans: [], orders: [], announcements: [],
    tutorials: [], tickets: [], logs: [], resources: [], dnsRecords: [],
    core: {...INITIAL_CORE, capabilities: {...INITIAL_CORE.capabilities, systemProxy: true, tun: true}},
    desktopNetworkPreferences: {systemProxy: true, tun: false},
  };
  const listeners = new Set<() => void>();
  const commands: string[] = [];
  const client: ClientController = {
    getState: () => state,
    subscribe: listener => {listeners.add(listener); return () => {listeners.delete(listener);};},
    initialize: async () => {},
    pickProfileFile: async () => undefined,
    command: async name => {
      commands.push(name);
      if (name === 'checkUpdate') state = {...state, update: {status: 'available', verified: true}};
      if (name === 'installUpdate') state = {...state, update: {status: 'installing', verified: true}};
      listeners.forEach(listener => listener());
    },
  };
  let tree: ReactTestRenderer | undefined;
  try {
    Object.defineProperty(Platform, 'OS', {value: 'macos', configurable: true});
    await act(async () => {tree = create(<NodexApp client={client} />);});
    const buttons = () => tree!.root.findAllByType(Interactive);
    const press = async (label: string) => {
      const button = buttons().find(item => item.props.accessibilityLabel === label);
      expect(button).toBeDefined();
      await act(async () => {button!.props.onPress();});
    };
    const switches = tree!.root.findAllByType(Toggle).map(({props}) => [props.title, props.value]);
    expect(switches).toEqual(expect.arrayContaining([['系统代理', true], ['虚拟网卡', false]]));
    // 桌面恢复检查由宿主触发，AppState 不应重复发起。
    for (const next of ['inactive', 'active', 'background', 'active'] as const) {
      await act(async () => {changes.forEach(listener => listener(next));});
    }
    expect(commands).toContain('checkProfileUpdates');
    expect(commands).not.toContain('checkAppUpdateOnResume');
    await press('设置');
    await press('在线更新');
    expect(buttons().map(item => item.props.accessibilityLabel)).not.toContain('检查商店更新');
    await press('检查更新');
    await press('更新');
    expect(commands.filter(name => ['checkUpdate', 'downloadUpdate', 'installUpdate'].includes(name)))
      .toEqual(['checkUpdate', 'installUpdate']);
    expect(tree!.root.findAllByType(Label).some(item => item.props.children === '正在安装')).toBe(true);
    expect(buttons().map(item => item.props.accessibilityLabel)).not.toContain('重新打开安装包');
  } finally {
    if (tree) await act(async () => {tree?.unmount();});
    appState.mockRestore();
    Object.defineProperty(Platform, 'OS', originalOS);
  }
});
