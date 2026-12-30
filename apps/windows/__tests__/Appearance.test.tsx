import React from 'react';
import {Platform} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import type {AppearancePreferences, BackgroundFit} from '@nodex/contracts';
import {AppearanceScreen} from '../../../packages/ui/src/screens/Appearance';
import {Field, Button} from '../../../packages/ui/src/primitives';
import {colorsFor} from '../../../packages/ui/src/theme';

let mockColor: string | undefined;
let mockBackground: AppearancePreferences['background'];
let mockBackgroundFit: BackgroundFit | undefined;
const mockClient = {getState: () => ({appearance: {accentColor: mockColor, background: mockBackground, backgroundFit: mockBackgroundFit}})};
const mockNotify = jest.fn();
const mockRun = jest.fn(async (_name: string, {patch}: {patch: {accentColor?: string | null; backgroundFit?: BackgroundFit}}) => {
  if ('accentColor' in patch) mockColor = patch.accentColor ?? undefined;
  if (patch.backgroundFit) mockBackgroundFit = patch.backgroundFit;
  return true;
});

function mockUi() {
  const desktop = Platform.OS === 'windows' || Platform.OS === 'macos';
  return {desktop, colors: colorsFor(true, desktop, mockColor), client: mockClient,
    state: {...mockClient.getState(), busy: {}, theme: 'dark'}, run: mockRun, notify: mockNotify};
}
jest.mock('../../../packages/ui/src/context', () => ({
  useScopedUi: () => mockUi(), useVisualUi: () => mockUi(), useUiActions: () => mockUi(),
}));

beforeEach(() => {
  mockColor = '#2F80FF';
  mockBackground = undefined;
  mockBackgroundFit = undefined;
  mockNotify.mockClear();
  mockRun.mockClear();
});

test('已有背景默认裁切铺满，点击其他铺设方式直接保存', async () => {
  let tree: ReactTestRenderer | undefined;
  mockBackground = {uri: 'file:///wallpaper.png', name: 'wallpaper.png'};
  const option = (label: string) => tree!.root.findAllByProps({accessibilityLabel: label}).find(node => typeof node.props.onPress === 'function')!;
  try {
    await act(async () => {tree = create(<AppearanceScreen />);});
    expect(option('裁切铺满').props.accessibilityState.selected).toBe(true);
    for (const [label, backgroundFit] of [['完整显示', 'contain'], ['拉伸铺满', 'stretch'], ['平铺', 'repeat'], ['裁切铺满', 'cover']] as const) {
      await act(async () => {option(label).props.onPress();});
      expect(mockRun).toHaveBeenLastCalledWith('setAppearance', {patch: {backgroundFit}});
      await act(async () => {tree!.update(<AppearanceScreen />);});
      expect(option(label).props.accessibilityState.selected).toBe(true);
    }
  } finally {
    await act(async () => {tree?.unmount();});
  }
});

test('选色立即提交，快速离页保留最后的拖动；合法颜色输入不等失焦', async () => {
  let tree: ReactTestRenderer;
  const mount = async () => act(async () => {tree = create(<AppearanceScreen />);});
  const event = (x: number, y: number) => ({nativeEvent: {locationX: x, locationY: y}});
  const control = (label: string) => tree.root.findAllByProps({accessibilityLabel: label})[0].props;
  const input = () => tree.root.findByType(Field).props;
  await mount();
  try {
    await act(async () => {control('主题色色盘').onResponderGrant(event(208, 104));});
    expect(mockColor).toBe('#FF0000');
    // 前一次鼠标释放消息丢失时，下一次按下仍须当场保存。
    await act(async () => {control('主题色色盘').onResponderGrant(event(104, 104));});
    expect(mockColor).toBe('#FFFFFF');
    await act(async () => {control('主题色色盘').onResponderRelease();});
    expect(mockRun).toHaveBeenCalledTimes(2);
    await act(async () => {control('主题色色盘').onResponderGrant(event(208, 104));});
    await act(async () => {control('主题色色盘').onResponderMove(event(0, 104));});
    await act(async () => {tree.unmount();});
    expect(mockColor).toBe('#00FFFF');
    await mount();
    expect(input().value).toBe('#00FFFF');
    await act(async () => {control('调整比例').onResponderGrant(event(104, 0));});
    expect(mockColor).toBe('#008080');
    await act(async () => {control('调整比例').onResponderRelease();});
    await act(async () => {input().onChangeText?.('#12');});
    expect(input().value).toBe('#12');
    expect(mockColor).toBe('#008080');
    await act(async () => {input().onChangeText?.('#12aBcD');});
    expect(mockColor).toBe('#12ABCD');
    await act(async () => {tree.unmount();});
    await mount();
    expect(input().value).toBe('#12ABCD');
    await act(async () => {input().onChangeText?.('#00');});
    await act(async () => {input().onBlur?.({} as never);});
    expect(mockColor).toBe('#12ABCD');
    expect(input().value).toBe('#12ABCD');
    expect(mockNotify).toHaveBeenCalledTimes(1);
    await act(async () => {tree.root.findAllByType(Button).find(x => x.props.title === '恢复默认色')!.props.onPress();});
    expect(mockColor).toBeUndefined();
    expect(mockNotify).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => {tree!.unmount();});
  }
});
