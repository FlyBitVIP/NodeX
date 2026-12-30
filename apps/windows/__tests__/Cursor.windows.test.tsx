import React from 'react';
import {Platform, StyleSheet, Switch, Text, TextInput, View} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {UiVisualContext} from '../../../packages/ui/src/context';
import {ButtonGroup, Chip, Interactive, InteractiveSwitch, Label, Toggle, handTarget} from '../../../packages/ui/src/primitives';
import {colorsFor} from '../../../packages/ui/src/theme';

test.each(['windows', 'macos', 'web'])('%s 桌面光标跟随开关、选项文字和嵌套按钮的实际可用状态', async platform => {
  const original = Object.getOwnPropertyDescriptor(Platform, 'OS')!;
  const change = jest.fn();
  const render = (locked: boolean) => <UiVisualContext.Provider value={{desktop: true, colors: colorsFor(true, true)}}>
    <Toggle title="虚拟网卡" dimmed enabled value={false} busy={locked} onChange={change} />
    <InteractiveSwitch accessibilityLabel="同时添加本地匹配规则" value={false} disabled={locked} onValueChange={change} />
    <ButtonGroup options={[{value: 'rule', label: '规则'}]} value="rule" disabled={locked} onChange={change} />
    <Interactive accessibilityLabel="卡片" onPress={change}>
      <Label>订阅</Label>
      <Interactive accessibilityLabel="编辑" onPress={change} disabled={locked}><Label>编辑</Label></Interactive>
    </Interactive>
    <Interactive accessibilityLabel="长按" onLongPress={change} />
    <Interactive accessibilityLabel="遮罩" onPress={change} hand={false} />
    <Chip title="仅展示" />
    <View testID="grip" {...handTarget({height: 20}, !locked)} />
    <TextInput value="可输入" />
  </UiVisualContext.Provider>;
  let tree: ReactTestRenderer | undefined;
  try {
    Object.defineProperty(Platform, 'OS', {value: platform, configurable: true});
    for (const locked of [false, true, false]) {
      await act(async () => {
        if (tree) tree.update(render(locked));
        else tree = create(render(locked));
      });
      const root = tree!.root;
      const expected = locked ? 'auto' : 'pointer';
      const control = (label: string) => root.findAllByType(Interactive).find(item => item.props.accessibilityLabel === label)!;
      const cursor = (label: string) => StyleSheet.flatten(control(label).findByType(View).props.style).cursor;
      const switches = root.findAllByType(Switch);
      expect(switches).toHaveLength(2);
      for (const item of switches) {
        expect(StyleSheet.flatten(item.props.style).cursor).toBe(expected);
        expect(item.props.disabled).toBe(locked);
        expect(item.props.onValueChange).toBe(change);
      }
      expect(cursor('规则')).toBe(expected);
      expect(cursor('卡片')).toBe('pointer');
      expect(cursor('编辑')).toBe(expected);
      expect(cursor('长按')).toBe('pointer');
      expect(cursor('遮罩')).toBe('auto');
      expect(cursor('仅展示')).toBe('auto');
      for (const name of ['规则', '编辑']) {
        const text = control(name).findByType(Text);
        expect(StyleSheet.flatten(text.props.style).cursor).toBe(expected);
        expect(text.props.selectable).not.toBe(true);
      }
      expect(StyleSheet.flatten(root.findByProps({testID: 'grip'}).props.style).cursor).toBe(expected);
      expect(StyleSheet.flatten(root.findByType(TextInput).props.style)?.cursor).toBeUndefined();
    }
  } finally {
    if (tree) await act(async () => tree!.unmount());
    Object.defineProperty(Platform, 'OS', original);
  }
});
