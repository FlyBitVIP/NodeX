import React from 'react';
import {StyleSheet, Text, TextInput, View} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {ProfilesScreen} from '../../../packages/ui/src/screens/Profiles';
import {Icon} from '../../../packages/ui/src/icons';
import {IconButton, Interactive} from '../../../packages/ui/src/primitives';
import {colorsFor} from '../../../packages/ui/src/theme';
import {ProfileUpdateTime} from '../../../packages/ui/src/screens/ProfileUpdateTime';

const mockState = {
  activeProfileId: '', busy: {},
  profiles: [{id: 'p', name: '测试订阅', kind: 'subscription', url: 'https://example.com/profile', homepage: 'https://example.com', error: 'offline'}],
};
const mockUi = {
  desktop: true, contentWidth: 960, colors: colorsFor(false, true),
  run: jest.fn(async () => true),
  client: {getState: () => mockState},
  state: mockState,
};
jest.mock('../../../packages/ui/src/context', () => ({
  useUi: () => mockUi, useVisualUi: () => mockUi, useScopedUi: () => mockUi, useUiActions: () => mockUi,
}));

test.each([
  ['桌面明亮', true, false], ['桌面暗黑', true, true],
  ['手机明亮', false, false], ['手机暗黑', false, true],
] as const)('%s：订阅选中只改边框，操作悬停沿用普通颜色', async (_, desktop, dark) => {
  const colors = colorsFor(dark, desktop, '#5FA873');
  Object.assign(mockUi, {desktop, colors});
  let tree: ReactTestRenderer | undefined;
  try {
    for (const selected of [false, true]) {
      mockUi.state.activeProfileId = selected ? 'p' : '';
      await act(async () => {
        if (tree) tree.update(<ProfilesScreen />);
        else tree = create(<ProfilesScreen />);
      });
      const root = tree!.root;
      const actions = root.findAllByType(Interactive);
      const choice = actions.find(node => node.props.accessibilityLabel === '使用订阅 测试订阅')!;
      const card = desktop ? choice.props.style({pressed: false})
        : root.findAllByType(View).map(node => StyleSheet.flatten(node.props.style)).find(style => style?.width && style.borderWidth === 1);
      expect(card).toMatchObject({backgroundColor: colors.card, borderColor: selected ? colors.accent : colors.border});
      expect(choice.props.accessibilityState.selected).toBe(selected);

      const colorOf = (value: string) => StyleSheet.flatten(root.findAllByType(Text).find(node => node.props.children === value)!.props.style).color;
      expect(colorOf('测试订阅')).toBe(colors.text);
      expect(colorOf('订阅配置')).toBe(colors.muted);
      expect(colorOf('更新失败')).toBe(colors.warning);
      const icons = root.findAllByType(Icon);
      expect(icons.some(node => node.props.name === 'check')).toBe(false);
      for (const name of ['home', 'refresh', 'more']) expect(icons.find(node => node.props.name === name)!.props.color).toBe(colors.text);

      if (desktop) {
        const more = actions.find(node => node.props.accessibilityLabel === '测试订阅 更多操作')!;
        await act(async () => {more.props.onHoverIn();});
        expect(more.props.style({pressed: false}).backgroundColor).toBe(colors.raised);
        expect(more.findByType(Icon).props.color).toBe(colors.text);
        await act(async () => {more.props.onHoverOut();});
      }
    }
  } finally {
    if (tree) await act(async () => {tree!.unmount();});
  }
});

test('桌面订阅导入只显示图标，链接仍可通过按钮提交', async () => {
  Object.assign(mockUi, {desktop: true, colors: colorsFor(true, true)});
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<ProfilesScreen />);});
    const root = tree!.root;
    const field = root.findByType(TextInput);
    const button = root.findAllByType(IconButton).find(item => item.props.label === '导入订阅')!;
    expect(button.findByType(Icon).props.name).toBe('download');
    expect(button.findAllByType(Text)).toHaveLength(0);
    expect(button.props.disabled).toBe(true);
    await act(async () => {field.props.onChangeText('https://example.org/profile');});
    expect(button.props.disabled).toBe(false);
    await act(async () => {await button.props.onPress();});
    expect(mockUi.run).toHaveBeenLastCalledWith('addProfile', {url: 'https://example.org/profile'});
  } finally {
    if (tree) await act(async () => {tree!.unmount();});
    mockUi.run.mockClear();
  }
});

test.each([true, false])('订阅更新区分单个来源和全部更新，desktop=%s', async desktop => {
  Object.assign(mockUi, {desktop, colors: colorsFor(true, desktop)});
  const profiles = mockUi.state.profiles;
  const busy = mockUi.state.busy;
  mockUi.state.profiles = [...profiles,
    {...profiles[0], id: 'other', name: '另一订阅', url: 'https://example.org/profile'},
    {...profiles[0], id: 'local', name: '本地配置', kind: 'file', url: ''}];
  mockUi.state.busy = {'refreshProfile:p': true};
  mockUi.run.mockClear();
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<ProfilesScreen />);});
    const root = tree!.root;
    const actions = root.findAllByType(Interactive);
    const findAction = (label: string) => actions.find(node => node.props.accessibilityLabel === label)!;
    const all = root.findAllByType(IconButton).find(button => button.props.label === '全部更新')!;
    expect(all.findByType(Icon).props.name).toBe('refresh');
    expect(all.findAllByType(Text)).toHaveLength(0);
    expect(actions.indexOf(findAction('全部更新'))).toBeLessThan(actions.indexOf(findAction('添加订阅')));
    expect(findAction('更新 测试订阅').props.accessibilityState.busy).toBe(true);
    const other = findAction('更新 另一订阅');
    expect(other.props.accessibilityState.busy).toBe(false);
    expect(findAction('更新 本地配置')).toBeUndefined();
    await act(async () => {other.props.onPress({stopPropagation() {}});});
    expect(mockUi.run).toHaveBeenLastCalledWith('refreshProfile', {id: 'other'});
    await act(async () => {all.props.onPress();});
    expect(mockUi.run).toHaveBeenLastCalledWith('refreshAllProfiles');
  } finally {
    if (tree) await act(async () => {tree!.unmount();});
    mockUi.state.profiles = profiles;
    mockUi.state.busy = busy;
    mockUi.run.mockClear();
  }
});

test('订阅更新时间不等列表刷新，在一分钟时自动更新', async () => {
  jest.useFakeTimers();
  const value = '2026-11-19T00:00:00Z';
  jest.setSystemTime(new Date(value));
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<ProfileUpdateTime value={value} />);});
    expect(tree!.root.findByType(Text).props.children).toBe('刚刚');
    await act(async () => {jest.advanceTimersByTime(60_000);});
    expect(tree!.root.findByType(Text).props.children).toBe('更新于1分钟前');
  } finally {
    if (tree) await act(async () => {tree!.unmount();});
    jest.useRealTimers();
  }
});
