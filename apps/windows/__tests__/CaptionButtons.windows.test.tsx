import React from 'react';
import {Platform, StyleSheet, Text} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {INITIAL_CORE, type ClientController, type ClientState} from '../../../packages/contracts/src';
import {NodexApp} from '../../../packages/ui/src/App';
import {Interactive} from '../../../packages/ui/src/primitives';
import {colorsFor} from '../../../packages/ui/src/theme';

const windowsTest = Platform.OS === 'windows' ? test : test.skip;

windowsTest('窗口按钮随主题更新字形颜色，最大化后显示还原，关闭悬停保持对比度', async () => {
  let state: ClientState = {
    ready: true, theme: 'light', busy: {}, core: INITIAL_CORE, profiles: [], plans: [], orders: [],
    announcements: [], tutorials: [], tickets: [], logs: [], resources: [], dnsRecords: [],
  };
  const listeners = new Set<() => void>();
  const update = (patch: Partial<ClientState>) => {
    state = {...state, ...patch};
    listeners.forEach(listener => listener());
  };
  const command = jest.fn(async (name: string) => {
    if (name === 'window.maximize') update({windowMaximized: !state.windowMaximized});
  });
  const client: ClientController = {
    getState: () => state,
    subscribe: listener => {listeners.add(listener); return () => {listeners.delete(listener);};},
    initialize: async () => {},
    pickProfileFile: async () => undefined,
    command,
  };

  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<NodexApp client={client} />);});
    const button = (label: string) =>
      tree!.root.findAllByType(Interactive).find(item => item.props.accessibilityLabel === label)!;
    const glyph = (label: string) => button(label).findByType(Text);
    const color = (label: string) => StyleSheet.flatten(glyph(label).props.style).color;
    for (const [label, code] of [['最小化', '\uE921'], ['最大化', '\uE922'], ['关闭窗口', '\uE8BB']]) {
      expect(glyph(label).props.children).toBe(code);
      expect(StyleSheet.flatten(glyph(label).props.style)).toMatchObject({fontFamily: 'Segoe MDL2 Assets', color: '#000000'});
    }

    await act(async () => {update({theme: 'dark'});});
    for (const label of ['最小化', '最大化', '关闭窗口']) expect(color(label)).toBe(colorsFor(true, true).text);
    await act(async () => {button('最大化').props.onPress();});
    expect(command).toHaveBeenCalledWith('window.maximize', undefined);
    expect(glyph('还原窗口').props.children).toBe('\uE923');

    await act(async () => {update({theme: 'light'});});
    expect(color('还原窗口')).toBe('#000000');
    await act(async () => {button('关闭窗口').props.onHoverIn();});
    expect(color('关闭窗口')).toBe('#FFFFFF');
    await act(async () => {button('关闭窗口').props.onHoverOut();});
    expect(color('关闭窗口')).toBe('#000000');
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});
