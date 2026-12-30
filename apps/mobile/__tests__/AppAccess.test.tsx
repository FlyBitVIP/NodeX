import React from 'react';
import {FlatList, Platform} from 'react-native';
import {act, create, type ReactTestInstance, type ReactTestRenderer} from 'react-test-renderer';
import {INITIAL_CORE, type AppAccessPolicy, type ClientController, type ClientState} from '../../../packages/contracts/src';
import {NodexApp} from '../../../packages/ui/src/App';
import {Field, Interactive} from '../../../packages/ui/src/primitives';

const initialPlatform = Platform.OS;
let tree: ReactTestRenderer | undefined;

afterEach(async () => {
  if (tree) await act(async () => tree?.unmount());
  tree = undefined;
  Object.defineProperty(Platform, 'OS', {value: initialPlatform, configurable: true});
});

function control(name: string) {
  return tree?.root.findAllByType(Interactive).find(item => item.props.accessibilityLabel === name);
}

const press = async (item: ReactTestInstance | undefined) => {await act(async () => item!.props.onPress());};

async function openSettings(os: 'android' | 'ios') {
  Object.defineProperty(Platform, 'OS', {value: os, configurable: true});
  let state: ClientState = {
    ready: true, theme: 'dark', busy: {}, profiles: [], core: INITIAL_CORE, plans: [], orders: [],
    announcements: [], tutorials: [], tickets: [], resources: [], dnsRecords: [], logs: [],
  };
  let attempt = 0;
  const listeners = new Set<() => void>();
  const update = (patch: Partial<ClientState>) => {
    state = {...state, ...patch};
    listeners.forEach(listener => listener());
  };
  const command = jest.fn(async (name: string, payload?: Record<string, unknown>) => {
    if (name === 'loadAppAccess') {
      update({appAccessPolicy: state.appAccessPolicy ?? {mode: 'all', allow: [], deny: []}, appAccessApps: [
        {packageName: 'org.sample.print', name: '打印工具', system: false},
        {packageName: 'org.sample.calendar', name: '日历', system: true},
      ]});
    }
    if (name === 'saveAppAccess') {
      if (++attempt === 1) update({appAccessError: '暂时无法应用策略'});
      else update({appAccessPolicy: payload as unknown as AppAccessPolicy, appAccessError: undefined});
    }
  });
  const client: ClientController = {
    getState: () => state, command, initialize: async () => {}, pickProfileFile: async () => undefined,
    subscribe: listener => {listeners.add(listener); return () => {listeners.delete(listener);};},
  };
  await act(async () => {tree = create(<NodexApp client={client} />);});
  await press(control('设置'));
  return command;
}

test('Android 设置中可以筛选应用、独立勾选两类名单并一次应用，失败时保留草稿', async () => {
  const command = await openSettings('android');
  await press(control('应用访问控制'));
  expect(command).toHaveBeenCalledWith('loadAppAccess');
  expect(control('全部APP')?.props.accessibilityState.selected).toBe(true);
  await press(control('白名单模式'));
  expect(control('应用')?.props.disabled).toBe(true);
  const field = tree!.root.findByType(Field);
  await act(async () => field.props.onChangeText('ORG.SAMPLE.PRINT'));
  const list = tree!.root.findByType(FlatList);
  expect(list.props.data.map((item: {name: string}) => item.name)).toEqual(['打印工具']);
  await press(control('打印工具'));
  await act(async () => field.props.onChangeText(''));
  await press(control('黑名单模式'));
  expect(control('打印工具')?.props.accessibilityState.checked).toBe(false);
  await press(control('日历'));
  await press(control('白名单模式'));
  expect(control('打印工具')?.props.accessibilityState.checked).toBe(true);
  expect(control('日历')?.props.accessibilityState.checked).toBe(false);
  expect(command.mock.calls.filter(([name]) => name === 'saveAppAccess')).toHaveLength(0);
  await press(control('应用'));
  expect(command).toHaveBeenLastCalledWith('saveAppAccess', {
    mode: 'allow', allow: ['org.sample.print'], deny: ['org.sample.calendar'],
  });
  expect(control('打印工具')?.props.accessibilityState.checked).toBe(true);
  expect(control('应用')?.props.disabled).toBe(false);
  await press(control('应用'));
  expect(control('应用')?.props.disabled).toBe(true);
  await press(control('返回'));
  expect(control('应用访问控制')).toBeDefined();
});

test('iOS 设置不显示应用访问控制入口', async () => {
  const command = await openSettings('ios');
  expect(control('应用访问控制')).toBeUndefined();
  expect(command).not.toHaveBeenCalledWith('loadAppAccess');
});
