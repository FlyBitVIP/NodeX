import React from 'react';
import {Dimensions, Keyboard, Platform, ScrollView, TextInput, View, type KeyboardEvent} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {UiVisualContext} from '../../../packages/ui/src/context';
import {FormScrollView, useKeyboardInset} from '../../../packages/ui/src/keyboard';
import {Field} from '../../../packages/ui/src/primitives';
import {colorsFor} from '../../../packages/ui/src/theme';

const rect = (top: number, height: number) => ({top, height, bottom: top + height});

test.each(['android', 'ios'])('%s 长表单在键盘弹出、切换焦点、键盘变高时只滚动必要距离', async platform => {
  const os = Object.getOwnPropertyDescriptor(Platform, 'OS')!;
  const ref = React.createRef<ScrollView>();
  const onFocus = jest.fn(), onBlur = jest.fn(), onLayout = jest.fn();
  let tree: ReactTestRenderer | undefined;
  jest.useFakeTimers();
  try {
    Object.defineProperty(Platform, 'OS', {value: platform, configurable: true});
    await act(async () => {tree = create(<UiVisualContext.Provider value={{desktop: false, colors: colorsFor(true, false)}}>
      <FormScrollView ref={ref} onLayout={onLayout} keyboardShouldPersistTaps="handled">
        <Field label="测试输入" onFocus={onFocus} onBlur={onBlur} />
        <Field label="第二项" multiline />
      </FormScrollView>
    </UiVisualContext.Provider>);});
    const [first, second] = tree!.root.findAllByType(TextInput);
    const scroll = tree!.root.findByType(ScrollView);
    let height = 700;
    const host = {scrollTop: 185, contains: jest.fn(() => true), getBoundingClientRect: () => rect(100, height)};
    let field = rect(650, 44);
    jest.spyOn(ref.current!, 'getNativeScrollRef').mockReturnValue(host as unknown as NonNullable<ReturnType<ScrollView['getNativeScrollRef']>>);
    jest.spyOn(TextInput.State, 'currentlyFocusedInput').mockReturnValue({
      getBoundingClientRect: () => field,
    } as ReturnType<typeof TextInput.State.currentlyFocusedInput>);
    const move = jest.spyOn(ref.current!, 'scrollTo').mockClear();
    const layout = (size: number) => {
      height = size;
      scroll.props.onLayout({nativeEvent: {layout: {height}}});
    };
    const frame = () => act(async () => {jest.advanceTimersByTime(20);});
    await act(async () => {layout(700); first.props.onFocus({});});
    await frame();
    expect(onFocus).toHaveBeenCalledTimes(1);
    expect(move).not.toHaveBeenCalled();
    // 键盘晚于聚焦出现。固定页头占用的 100 和原有滚动量都应纳入计算。
    layout(400);
    await frame();
    expect(move).toHaveBeenLastCalledWith({y: 391, animated: false});
    host.scrollTop = 391;
    await act(async () => {first.props.onBlur({}); second.props.onFocus({});});
    field = rect(75, 120);
    await frame();
    expect(onBlur).toHaveBeenCalledTimes(1);
    expect(move).toHaveBeenLastCalledWith({y: 354, animated: false});
    host.scrollTop = 354;
    field = rect(320, 120);
    layout(315);
    await frame();
    expect(move).toHaveBeenLastCalledWith({y: 391, animated: false});
    // 用户滚走后收起键盘，以及弹窗内聚焦时，不应拉回背后的页面。
    field = rect(-100, 44);
    layout(700);
    await frame();
    host.contains.mockReturnValue(false);
    layout(400);
    await frame();
    expect(move).toHaveBeenCalledTimes(3);
    expect(onLayout).toHaveBeenCalledTimes(5);
  } finally {
    await act(async () => tree?.unmount());
    jest.restoreAllMocks();
    jest.useRealTimers();
    Object.defineProperty(Platform, 'OS', os);
  }
});

test('iOS 监听键盘最终位置，切换输入法和收起时同步恢复可用高度', async () => {
  const listeners = new Map<string, (event: KeyboardEvent) => void>();
  const screen = Dimensions.get('screen').height;
  const emit = (name: string, height: number) => act(async () => {
    listeners.get(name)!({endCoordinates: {screenY: screen - height, height}} as KeyboardEvent);
  });
  function Frame() {
    const {bottom} = useKeyboardInset();
    return <View style={{paddingBottom: bottom}} />;
  }
  let tree: ReactTestRenderer | undefined;
  try {
    jest.spyOn(Keyboard, 'addListener').mockImplementation((name, listener) => {
      listeners.set(name, listener);
      return {remove: () => {listeners.delete(name);}} as ReturnType<typeof Keyboard.addListener>;
    });
    await act(async () => {tree = create(<Frame />);});
    const bottom = () => tree!.root.findByType(View).props.style.paddingBottom;
    expect(bottom()).toBe(0);
    await emit('keyboardWillShow', 290);
    expect(bottom()).toBe(290);
    await emit('keyboardWillChangeFrame', 348);
    expect(bottom()).toBe(348);
    await emit('keyboardWillHide', 0);
    expect(bottom()).toBe(0);
  } finally {
    await act(async () => tree?.unmount());
    jest.restoreAllMocks();
  }
  expect(listeners.size).toBe(0);
});
