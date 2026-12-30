import React, {useState} from 'react';
import {Modal, Platform, StyleSheet, Text, TextInput, TurboModuleRegistry, View} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {UiVisualContext} from '../../../packages/ui/src/context';
import {Button, Field, IconButton, Overlay} from '../../../packages/ui/src/primitives';
import {colorsFor} from '../../../packages/ui/src/theme';
import {WindowDialogHost} from '../../../packages/ui/src/window-dialog';

const windowsTest = Platform.OS === 'windows' ? test : test.skip;
test('macOS 标题以 AppKit 主鼠标 responder 跟踪越界拖动，放开后第一次点击关闭', async () => {
  const os = Object.getOwnPropertyDescriptor(Platform, 'OS')!;
  const close = jest.fn();
  let tree: ReactTestRenderer | undefined;
  try {
    Object.defineProperty(Platform, 'OS', {value: 'macos', configurable: true});
    await act(async () => {tree = create(<UiVisualContext.Provider value={{desktop: true, colors: colorsFor(true, true)}}>
      <WindowDialogHost><Overlay title="新增规则" close={close}><Text>表单</Text></Overlay></WindowDialogHost>
    </UiVisualContext.Provider>);});
    const view = (id: string) => tree!.root.findAllByType(View).find(item => item.props.testID === id)!;
    const layer = view('macos-window-dialog');
    const layout = (width: number, height: number) => ({nativeEvent: {layout: {width, height}}});
    await act(async () => {layer.props.onLayout(layout(1000, 700));});
    const card = view('macos-window-dialog-card');
    await act(async () => {card.props.onLayout(layout(560, 240));});
    const title = view('macos-window-dialog-title');
    const touch = (pageX: number, pageY: number, button = 0) => ({nativeEvent: {pageX, pageY, identifier: 0, button}});
    expect(title.props.onStartShouldSetResponder(touch(250, 240, 2))).toBe(false);
    expect(title.props.onStartShouldSetResponder(touch(250, 240))).toBe(true);
    expect(StyleSheet.flatten(title.props.style).cursor).toBe('pointer');
    await act(async () => {
      title.props.onResponderGrant(touch(250, 240));
      title.props.onResponderMove(touch(370, 350));
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    });
    expect(card.props.style.transform).toEqual([{translateX: 120}, {translateY: 110}]);
    expect(title.props.onResponderTerminationRequest()).toBe(false);
    await act(async () => {title.props.onResponderRelease(touch(380, 355));});
    expect(card.props.style).toMatchObject({left: 130, top: 115, transform: [{translateX: 0}, {translateY: 0}]});
    await act(async () => {tree!.root.findByType(IconButton).props.onPress();});
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    if (tree) await act(async () => {tree?.unmount();});
    Object.defineProperty(Platform, 'OS', os);
  }
});

windowsTest('模态窗口显示后注册标题拖区，关闭、表单和确认各自接收操作', async () => {
  const enableDialogDrag = jest.fn();
  const close = jest.fn(), save = jest.fn(), change = jest.fn();
  const getModule = jest.spyOn(TurboModuleRegistry, 'get');
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      tree = create(<UiVisualContext.Provider value={{desktop: true, colors: colorsFor(true, true)}}>
        <Overlay title="操作失败" close={close} footer={<Button title="确定" onPress={save} />}>
          <Field label="端口" onChangeText={change} />
        </Overlay>
      </UiVisualContext.Provider>);
    });
    const root = tree!.root;
    const modal = root.findAllByType(Modal)[0];
    expect(enableDialogDrag).not.toHaveBeenCalled();
    getModule.mockReturnValueOnce({enableDialogDrag});
    await act(async () => {modal.props.onShow();});
    expect(getModule).toHaveBeenCalledWith('NodexBridge');
    expect(enableDialogDrag).toHaveBeenCalledWith(modal.props.title, 56, 49);
    await act(async () => {
      root.findAllByType(TextInput)[0].props.onChangeText('7891');
      root.findByType(Button).props.onPress();
      root.findByType(IconButton).props.onPress();
    });
    expect(change).toHaveBeenCalledWith('7891');
    expect(close).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(enableDialogDrag).toHaveBeenCalledTimes(1);
  } finally {
    if (tree) await act(async () => {tree?.unmount();});
    getModule.mockRestore();
  }
});

windowsTest('订阅编辑、确认、警告和错误共用拖动区域，关闭上层后恢复草稿和位置', async () => {
  function DraftField() {
    const [draft, setDraft] = useState('');
    return <Field label="名称" value={draft} onChangeText={setDraft} />;
  }

  const close = jest.fn();
  const confirm = jest.fn();
  const acknowledge = jest.fn();
  const colors = colorsFor(true, true, undefined, .4);
  const fixture = (confirmation: boolean, alert?: string) =>
    <UiVisualContext.Provider value={{desktop: true, colors}}>
      <WindowDialogHost>
        <Overlay title="编辑订阅信息" close={close}><DraftField /></Overlay>
        {confirmation && <Overlay title="删除订阅" close={confirm} priority="confirm"
          footer={<Button title="取消" onPress={confirm} />}>删除前确认</Overlay>}
        {alert && <Overlay title={alert} close={acknowledge} priority="alert"
          footer={<Button title="确定" onPress={acknowledge} />}>提示内容</Overlay>}
      </WindowDialogHost>
    </UiVisualContext.Provider>;

  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(fixture(false));});
    const root = tree!.root;
    const layers = () => root.findAllByType(View).filter(view => view.props.testID === 'windows-rule-dialog');
    const activeLayer = () => layers().find(view => view.props.pointerEvents === 'auto')!;
    const card = (layer: ReturnType<typeof activeLayer>) =>
      layer.findAllByType(View).find(view => view.props.testID === 'windows-rule-dialog-card')!;
    const position = (layer: ReturnType<typeof activeLayer>) => {
      const {left, top, transform} = card(layer).props.style;
      return [left + transform[0].translateX, top + transform[1].translateY];
    };
    const drag = async (layer: ReturnType<typeof activeLayer>) => {
      const title = layer.findAllByType(View).find(view => view.props.testID === 'windows-rule-dialog-title')!;
      const capture = {setPointerCapture: jest.fn(), hasPointerCapture: () => true, releasePointerCapture: jest.fn()};
      const pointer = (clientX: number, clientY: number, buttons = 1) =>
        ({currentTarget: capture, nativeEvent: {clientX, clientY, button: 0, buttons, pointerType: 'mouse', pointerId: 1}});
      expect(StyleSheet.flatten(title.props.style).cursor).toBe('pointer');
      await act(async () => {
        layer.props.onLayout({nativeEvent: {layout: {width: 1000, height: 700}}});
        card(layer).props.onLayout({nativeEvent: {layout: {width: 560, height: 240}}});
        title.props.onPointerDown(pointer(300, 240));
        // Windows 每次按住移动，都会先送一条 buttons=0 的悬停，再送真正的按住移动。
        layer.props.onPointerMove(pointer(440, 350, 0));
        layer.props.onPointerMove(pointer(440, 350));
        layer.props.onPointerLeave?.(pointer(440, 350));
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      });
      expect(capture.setPointerCapture).toHaveBeenCalledWith(1);
      expect(position(layer)).toEqual([140, 110]);
      await act(async () => {
        layer.props.onPointerMove(pointer(360, 265, 0));
        layer.props.onPointerMove(pointer(360, 265));
        layer.props.onPointerUp(pointer(360, 265, 0));
        layer.props.onPointerMove(pointer(425, 369));
      });
      expect(capture.releasePointerCapture).toHaveBeenCalledWith(1);
      expect(card(layer).props.style).toMatchObject({left: 60, top: 25, transform: [{translateX: 0}, {translateY: 0}]});
      expect(position(layer)).toEqual([60, 25]);
    };

    const form = activeLayer();
    const surface = form.findAllByType(View).map(view => StyleSheet.flatten(view.props.style)).find(style => style?.borderRadius === 18);
    expect(surface).toMatchObject({backgroundColor: colors.opaqueCard + '66', borderColor: colors.border});
    const title = form.findAllByType(Text).find(node => node.props.children === '编辑订阅信息');
    expect(StyleSheet.flatten(title?.props.style)).toMatchObject({color: colors.text});
    await act(async () => {form.findByType(TextInput).props.onChangeText('尚未保存的订阅名');});
    await drag(form);
    await act(async () => {tree!.update(fixture(true));});
    const confirmation = activeLayer();
    await drag(confirmation);
    await act(async () => {tree!.update(fixture(true, '警告'));});
    expect(root.findAllByType(Modal)).toHaveLength(0);
    expect(layers().map(layer => layer.props.pointerEvents)).toEqual(['none', 'none', 'auto']);
    const focus = jest.spyOn(activeLayer().instance, 'focus');
    focus.mockClear();
    form.props.onFocus();
    expect(focus).toHaveBeenCalledTimes(1);
    focus.mockRestore();
    await drag(activeLayer());
    await act(async () => {activeLayer().findByType(IconButton).props.onPress();});
    expect(acknowledge).toHaveBeenCalledTimes(1);
    await act(async () => {tree!.update(fixture(true, '操作失败'));});
    await act(async () => {activeLayer().findByType(Button).props.onPress();});
    expect(acknowledge).toHaveBeenCalledTimes(2);

    await act(async () => {tree!.update(fixture(true));});
    expect(activeLayer()).toBe(confirmation);
    expect(position(confirmation)).toEqual([60, 25]);
    await act(async () => {confirmation.findByType(Button).props.onPress();});
    expect(confirm).toHaveBeenCalledTimes(1);
    await act(async () => {tree!.update(fixture(false));});
    expect(activeLayer()).toBe(form);
    expect(position(form)).toEqual([60, 25]);
    expect(form.findByType(TextInput).props.value).toBe('尚未保存的订阅名');
    await act(async () => {form.findByType(IconButton).props.onPress();});
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    if (tree) await act(async () => {tree?.unmount();});
  }
});
