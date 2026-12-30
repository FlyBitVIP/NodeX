import React, {createContext, useCallback, useContext, useEffect, useImperativeHandle, useRef, useState} from 'react';
import {Dimensions, Keyboard, Platform, requireNativeComponent, ScrollView, TextInput} from 'react-native';
import type {KeyboardEvent, NativeSyntheticEvent, ScrollViewProps, ViewProps} from 'react-native';

const AndroidInsets = Platform.OS === 'android' ? requireNativeComponent<ViewProps & {
  onKeyboardInset: (event: NativeSyntheticEvent<{bottom: number}>) => void;
}>('NodexKeyboardInsets') : undefined;

function iosInset(frame: KeyboardEvent['endCoordinates'] | undefined) {
  if (!frame || frame.height <= 0 || frame.screenY <= 0) return 0;
  return Math.max(0, Math.min(frame.height, Dimensions.get('screen').height - frame.screenY));
}

/** 仅在全屏根视图和原生弹窗内使用。返回的是与键盘重叠的总高度，已包含底部安全区。 */
export function useKeyboardInset() {
  const [bottom, setBottom] = useState(() => Platform.OS === 'ios' ? iosInset(Keyboard.metrics()) : 0);
  useEffect(() => {
    if (Platform.OS !== 'ios') return;
    const change = (event: KeyboardEvent) => setBottom(iosInset(event.endCoordinates));
    const listeners = [
      Keyboard.addListener('keyboardWillShow', change),
      Keyboard.addListener('keyboardWillChangeFrame', change),
      Keyboard.addListener('keyboardWillHide', () => setBottom(0)),
    ];
    return () => listeners.forEach(listener => listener.remove());
  }, []);
  // 固定在外层视口内，不能随避让后的内容一起变矮，否则会反复计算出不同的重叠量。
  const observer = AndroidInsets && <AndroidInsets pointerEvents="none" accessible={false}
    style={{position: 'absolute', top: 0, bottom: 0, left: 0, width: 1}}
    onKeyboardInset={event => setBottom(event.nativeEvent.bottom)} />;
  return {bottom, observer};
}

const RevealField = createContext<(() => void) | undefined>(undefined);
export const useRevealField = () => useContext(RevealField);

type FormProps = ScrollViewProps & {ref?: React.Ref<ScrollView>};

/** 键盘避让仅滚动输入框所在的页面或弹窗，原生滚动和触摸事件由对应容器处理。 */
export function FormScrollView(props: FormProps) {
  return Platform.OS === 'android' || Platform.OS === 'ios' ? <MobileForm {...props} /> : <ScrollView {...props} />;
}

function MobileForm({ref, onLayout, ...props}: FormProps) {
  const scroll = useRef<ScrollView>(null);
  const pending = useRef<number | undefined>(undefined);
  const lastHeight = useRef(0);
  useImperativeHandle(ref, () => scroll.current!, []);
  useEffect(() => () => {
    if (pending.current !== undefined) cancelAnimationFrame(pending.current);
  }, []);
  const reveal = useCallback(() => {
    if (pending.current !== undefined) return;
    pending.current = requestAnimationFrame(() => {
      pending.current = undefined;
      // 聚焦通常早于键盘弹出。布局提交后再读取当前焦点，避免快速切换时滚回上一个输入框。
      const host = scroll.current?.getNativeScrollRef();
      const input = TextInput.State.currentlyFocusedInput();
      if (!host || !input || !host.contains(input)) return;
      const area = host.getBoundingClientRect();
      const field = input.getBoundingClientRect();
      if (area.height <= 0 || field.height <= 0) return;
      // 使用实际滚动区域，固定页头、弹窗按钮等已被扣除。原生已滚到合适位置时不再滚动。
      const gap = Math.min(12, Math.max(0, (area.height - field.height) / 2));
      const above = field.top - area.top - gap;
      const below = field.bottom - area.bottom + gap;
      const delta = above < 0 || field.height > area.height ? above : Math.max(0, below);
      if (Math.abs(delta) >= 1) scroll.current?.scrollTo({y: Math.max(0, host.scrollTop + delta), animated: false});
    });
  }, []);
  return <RevealField.Provider value={reveal}>
    <ScrollView {...props} ref={scroll} onLayout={event => {
      onLayout?.(event);
      const height = event.nativeEvent.layout.height;
      // 安卓收起键盘仍可能保留焦点。视口变大时保留用户手动滚到的位置。
      if (!lastHeight.current || height <= lastHeight.current) reveal();
      lastHeight.current = height;
    }} />
  </RevealField.Provider>;
}
