import React from 'react';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {NODEX_VERSION, type ClientState} from '@nodex/contracts';
import {initialPreferences} from '../../../packages/client/src/preferences';
import {Button, Field, Label} from '../../../packages/ui/src/primitives';
import {GeneralScreen} from '../../../packages/ui/src/screens/Settings';
import {colorsFor} from '../../../packages/ui/src/theme';

const mockRun = jest.fn(async () => true);
const mockVisual = {desktop: true, desktopPlatform: 'linux', colors: colorsFor(false, true)};
const mockActions = {...mockVisual, run: mockRun, client: {}, notify: jest.fn()};
const mockSettings = {...initialPreferences(), testUrl: '', subscriptionUserAgent: ''};
let mockSync: Pick<ClientState, 'settingsSyncState' | 'settingsSyncError' | 'settingsRequiresReconnect'> = {};
const defaultAgent = `mihomo.nodex/Linux/${NODEX_VERSION} (clash.meta)`;
jest.mock('../../../packages/ui/src/context', () => ({
  useScopedUi: () => ({...mockActions, state: {settings: mockSettings, busy: {}, running: true, ...mockSync}}),
  useUi: () => ({...mockActions, state: {settings: mockSettings, busy: {}}}),
  useUiActions: () => mockActions,
  useVisualUi: () => mockVisual,
}));

test('默认值作为输入提示，清空后失焦仍保存空值', async () => {
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<GeneralScreen />);});
    const field = (label: string) => tree!.root.findAllByType(Field).find(node => node.props.label === label)!.props;
    for (const [label, key, placeholder, custom] of [
      ['测速网址', 'testUrl', 'https://www.gstatic.com/generate_204', 'https://example.test/check'],
      ['订阅 User-Agent', 'subscriptionUserAgent', defaultAgent, 'CustomAgent/1'],
    ]) {
      expect(field(label)).toMatchObject({value: '', placeholder});
      await act(async () => {field(label).onChangeText(custom); field(label).onBlur({});});
      expect(mockRun).toHaveBeenLastCalledWith('saveSettings', {patch: {[key]: custom}, automatic: true});
      mockRun.mockClear();
      await act(async () => {field(label).onChangeText('');});
      expect(mockRun).not.toHaveBeenCalled();
      await act(async () => {field(label).onBlur({});});
      expect(mockRun).toHaveBeenLastCalledWith('saveSettings', {patch: {[key]: ''}, automatic: true});
    }
  } finally {
    await act(async () => {tree?.unmount();});
  }
});

test('订阅 UA 输入过滤非 ASCII，使用默认值立即保存且不会被旧草稿覆盖', async () => {
  let tree: ReactTestRenderer | undefined;
  mockRun.mockClear();
  try {
    await act(async () => {tree = create(<GeneralScreen />);});
    const field = () => tree!.root.findAllByType(Field).find(node => node.props.label === '订阅 User-Agent')!.props;
    await act(async () => {field().onChangeText('Old，Agent/1（节点）');});
    expect(field().value).toBe('OldAgent/1');
    expect(mockRun).not.toHaveBeenCalled();
    const button = tree!.root.findAllByType(Button).find(node => node.props.title === '使用默认值')!;
    await act(async () => {button.props.onPress();});
    expect(field().value).toBe(defaultAgent);
    await act(async () => {field().onBlur({});});
    expect(mockRun.mock.calls).toEqual([['saveSettings', {patch: {subscriptionUserAgent: defaultAgent}, automatic: true}]]);
  } finally {
    await act(async () => {tree?.unmount();});
  }
});

test('网络设置展示应用进度和真实失败，无需再次确认连接', async () => {
  let tree: ReactTestRenderer | undefined;
  const hasLabel = (label: string) => tree!.root.findAllByType(Label).some(node => node.props.children === label);
  const hasReconnectButton = () => tree!.root.findAllByType(Button).some(node => node.props.title === '立即重新连接');
  try {
    mockSync = {settingsSyncState: 'synced', settingsRequiresReconnect: true};
    await act(async () => {tree = create(<GeneralScreen />);});
    expect(hasReconnectButton()).toBe(false);

    mockSync = {settingsSyncState: 'syncing'};
    await act(async () => {tree!.update(<GeneralScreen />);});
    expect(hasLabel('正在应用设置。')).toBe(true);

    mockSync = {settingsSyncState: 'unsynced', settingsSyncError: '端口已被占用'};
    await act(async () => {tree!.update(<GeneralScreen />);});
    expect(hasLabel('设置已保存到本机，应用失败。')).toBe(true);
    expect(mockActions.notify).toHaveBeenCalledWith('设置已保存在本机，应用前检查失败：端口已被占用', 'warning');
    expect(hasReconnectButton()).toBe(false);
  } finally {
    mockSync = {};
    await act(async () => {tree?.unmount();});
  }
});
