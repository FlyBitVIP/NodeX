import React from 'react';
import {Image, Platform, StyleSheet, View} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {INITIAL_CORE, type ClientController, type ClientState} from '../../../packages/contracts/src';
import {NodexApp} from '../../../packages/ui/src/App';
import {WindowControlGlyph} from '../../../packages/ui/src/icons';
import {Interactive} from '../../../packages/ui/src/primitives';
import {colorsFor} from '../../../packages/ui/src/theme';

test('macOS 标题栏按主题直接绘制图标，最大化、还原和关闭悬停保持对比度', async () => {
  const originalOS = Object.getOwnPropertyDescriptor(Platform, 'OS')!;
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
    Object.defineProperty(Platform, 'OS', {value: 'macos', configurable: true});
    await act(async () => {tree = create(<NodexApp client={client} />);});
    const button = (label: string) =>
      tree!.root.findAllByType(Interactive).find(item => item.props.accessibilityLabel === label)!;
    const check = (label: string, color: string, count: number) => {
      const glyph = button(label).findByType(WindowControlGlyph);
      expect(glyph.findAllByType(Image)).toHaveLength(0);
      const [canvas, ...lines] = glyph.findAllByType(View);
      expect(canvas.props.pointerEvents).toBe('none');
      expect(StyleSheet.flatten(canvas.props.style)).toMatchObject({width: 16, height: 16});
      expect(lines).toHaveLength(count);
      const strokes = lines.map(line => StyleSheet.flatten(line.props.style));
      for (const line of strokes) expect(line.backgroundColor ?? line.borderColor).toBe(color);
      return strokes;
    };
    const light = '#000000';
    const dark = colorsFor(true, true).text;
    expect(check('最小化', light, 1)[0]).toMatchObject({width: 12, height: 1});
    expect(check('最大化', light, 1)[0]).toMatchObject({width: 12, height: 12, borderWidth: 1});
    expect(check('关闭窗口', light, 2).map(line => line.transform[0].rotate).sort()).toEqual(['-45deg', '45deg']);
    await act(async () => {update({theme: 'dark'});});
    check('最小化', dark, 1);
    check('最大化', dark, 1);
    check('关闭窗口', dark, 2);
    await act(async () => {button('最大化').props.onPress();});
    check('还原窗口', dark, 3);
    await act(async () => {update({theme: 'light'});});
    check('还原窗口', light, 3);
    await act(async () => {button('还原窗口').props.onPress();});
    check('最大化', light, 1);
    await act(async () => {button('关闭窗口').props.onHoverIn();});
    expect(StyleSheet.flatten(button('关闭窗口').props.style).backgroundColor).toBe('#D53E3E');
    check('关闭窗口', '#FFFFFF', 2);
    await act(async () => {button('关闭窗口').props.onHoverOut();});
    check('关闭窗口', light, 2);
  } finally {
    if (tree) await act(async () => tree?.unmount());
    Object.defineProperty(Platform, 'OS', originalOS);
  }
});
