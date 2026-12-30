import React from 'react';
import {Modal, Platform, ScrollView, StyleSheet, Switch, View} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {UiVisualContext} from '../../../packages/ui/src/context';
import {EdgeBackArea} from '../../../packages/ui/src/EdgeBackArea';
import {Button, Interactive, Overlay, Toggle} from '../../../packages/ui/src/primitives';
import {FormChoice} from '../../../packages/ui/src/screens/RoutingControls';
import {colorsFor} from '../../../packages/ui/src/theme';
import {WindowDialogHost} from '../../../packages/ui/src/window-dialog';

test('滑动过程中弹窗出现会取消返回，关掉弹窗后恢复手势', async () => {
  const back = jest.fn();
  const render = (open: boolean) => <UiVisualContext.Provider value={{desktop: false, colors: colorsFor(true, false)}}>
    <EdgeBackArea enabled onBack={back}>
      {open && <Overlay title="编辑规则" close={() => {}}><View /></Overlay>}
    </EdgeBackArea>
  </UiVisualContext.Provider>;
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(render(false));});
    const area = () => tree!.root.findAllByProps({testID: 'edge-back-area'})[0].props;
    const prior = area();
    const at = (pageX: number) => ({nativeEvent: {identifier: '1', pageX, pageY: 100, touches: [{}]}});
    prior.onStartShouldSetResponderCapture(at(4));
    expect(prior.onMoveShouldSetResponderCapture(at(42))).toBe(true);
    await act(async () => {tree!.update(render(true));});
    expect(area().onMoveShouldSetResponderCapture).toBeUndefined();
    await act(async () => {tree!.update(render(false));});
    prior.onResponderRelease(at(120));
    expect(back).not.toHaveBeenCalled();
    expect(area().onMoveShouldSetResponderCapture).toBeDefined();
  } finally {
    if (tree) await act(async () => tree!.unmount());
  }
});

test.each(['android', 'ios'])('%s 外接鼠标只为可用开关和可点击项提供反馈，忙碌后能恢复', async platform => {
  const os = Object.getOwnPropertyDescriptor(Platform, 'OS')!;
  const change = jest.fn();
  const render = (busy: boolean) => <UiVisualContext.Provider value={{desktop: false, colors: colorsFor(true, false)}}>
    <Toggle title="开关" enabled value={false} busy={busy} onChange={change} />
    <Button title="提交" busy={busy} onPress={jest.fn()} />
    <Interactive nativeID="existing-label" onPress={jest.fn()} />
  </UiVisualContext.Provider>;
  let tree: ReactTestRenderer | undefined;
  try {
    Object.defineProperty(Platform, 'OS', {value: platform, configurable: true});
    for (const busy of [false, true, false]) {
      await act(async () => {
        if (tree) tree.update(render(busy));
        else tree = create(render(busy));
      });
      const toggle = tree!.root.findByType(Switch).props;
      expect(toggle.disabled).toBe(busy);
      expect(toggle.onValueChange).toBe(change);
      const [button, named] = tree!.root.findAllByType(Interactive);
      expect(named!.findByType(View).props.nativeID).toBe('existing-label');
      for (const props of [toggle, button!.findByType(View).props]) {
        if (platform === 'android') {
          expect(props.nativeID).toBe(busy ? 'nodex-pointer-auto' : 'nodex-pointer-hand');
          expect(StyleSheet.flatten(props.style)?.cursor).toBeUndefined();
        } else {
          expect(StyleSheet.flatten(props.style).cursor).toBe(busy ? 'auto' : 'pointer');
        }
      }
    }
  } finally {
    if (tree) await act(async () => tree!.unmount());
    Object.defineProperty(Platform, 'OS', os);
  }
});

test.each(['android', 'ios'])('%s 使用原生模态层，展开菜单后仍能单次触发操作', async platform => {
  const os = Object.getOwnPropertyDescriptor(Platform, 'OS')!;
  const close = jest.fn(), cancel = jest.fn(), confirm = jest.fn();
  let tree: ReactTestRenderer | undefined;
  try {
    Object.defineProperty(Platform, 'OS', {value: platform, configurable: true});
    await act(async () => {tree = create(<UiVisualContext.Provider value={{desktop: false, colors: colorsFor(true, false)}}>
      <WindowDialogHost><Overlay title="编辑规则" dropdowns close={close} footer={<>
        <Button title="取消" onPress={cancel} /><Button title="确定" onPress={confirm} />
      </>}>
        <FormChoice label="出口" value="DIRECT" items={[{label: '直连', value: 'DIRECT'}]} change={() => {}} />
      </Overlay></WindowDialogHost>
    </UiVisualContext.Provider>);});
    const modal = tree!.root.findByType(Modal);
    const view = (id: string) => modal.findAllByType(View).find(item => item.props.testID === id)!;
    const pressable = (label: string) => modal.findAllByType(Interactive).find(item => item.props.accessibilityLabel === label)!;
    const layout = (width: number, height: number) => ({nativeEvent: {layout: {x: 8, y: 8, width, height}}});
    await act(async () => {
      view('dialog-menu-host').props.onLayout(layout(350, 200));
      view('dialog-choice-出口').props.onLayout(layout(320, 60));
    });
    expect(modal.findByType(ScrollView).props.keyboardShouldPersistTaps).toBe('always');
    const trigger = pressable('出口').findByType(View).props;
    if (platform === 'ios') expect(StyleSheet.flatten(trigger.style).cursor).toBe('pointer');
    else expect(trigger.nativeID).toBe('nodex-pointer-hand');
    const press = (label: string) => act(async () => {pressable(label).props.onPress();});
    await press('出口');
    expect(pressable('出口').props.accessibilityState.expanded).toBe(true);
    await act(async () => {modal.props.onRequestClose();});
    expect(close).not.toHaveBeenCalled();
    expect(pressable('出口').props.accessibilityState.expanded).toBe(false);
    await press('出口');
    await press('关闭下拉菜单');
    expect(pressable('出口').props.accessibilityState.expanded).toBe(false);
    await press('出口');
    for (const [label, action] of [['关闭弹窗', close], ['取消', cancel], ['确定', confirm]] as const) {
      await press(label);
      expect(action).toHaveBeenCalledTimes(1);
    }
  } finally {
    if (tree) await act(async () => {tree?.unmount();});
    Object.defineProperty(Platform, 'OS', os);
  }
});
