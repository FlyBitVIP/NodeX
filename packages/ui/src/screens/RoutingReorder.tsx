import React, {useRef} from 'react';
import {Platform, View, type GestureResponderEvent, type NativeSyntheticEvent} from 'react-native';
import {useVisualUi} from '../context';
import {Icon} from '../icons';
import {handTarget} from '../primitives';

type KeyEvent = NativeSyntheticEvent<{key?: string; code?: string}>;

export function moveRoutingItem<T extends {id: string}>(items: T[], id: string, offset: number): T[] {
  const from = items.findIndex(item => item.id === id);
  const to = Math.min(items.length - 1, Math.max(0, from + offset));
  if (from < 0 || from === to) return items;
  const reordered = [...items];
  const [item] = reordered.splice(from, 1);
  reordered.splice(to, 0, item);
  return reordered;
}

/** 在专用手柄上识别拖动，普通行和开关仍使用各自的点击和滚动手势。 */
export function RoutingReorderGrip({label, index, count, rowHeight, disabled, move, preview}: {
  label: string; index: number; count: number; rowHeight: number; disabled?: boolean;
  move: (offset: number) => void; preview?: (index?: number) => void;
}) {
  const {colors} = useVisualUi();
  const desktopInput = Platform.OS === 'windows' || Platform.OS === 'macos' || Platform.OS === 'web';
  const grip = useRef<View>(null);
  const start = useRef<number | undefined>(undefined);
  const primary = useRef(true);
  const locked = disabled || count < 2;
  const delta = (event: GestureResponderEvent) => {
    const y = event.nativeEvent.pageY;
    if (start.current === undefined || !Number.isFinite(y)) return 0;
    return Math.max(-index, Math.min(count - index - 1, Math.round((y - start.current) / rowHeight)));
  };
  const cancel = () => {start.current = undefined; preview?.();};
  const step = (offset: number) => {
    if (!locked && index + offset >= 0 && index + offset < count) move(offset);
  };
  const onKeyDown = (event: KeyEvent) => {
    const key = event.nativeEvent.key || event.nativeEvent.code;
    if (key === 'Escape') cancel();
    else if (key === 'ArrowUp') step(-1);
    else if (key === 'ArrowDown') step(1);
    else return;
    event.stopPropagation();
    event.preventDefault();
  };
  return <View ref={grip} accessible focusable={!locked} accessibilityRole="adjustable" accessibilityLabel={`排序 ${label}`}
    accessibilityHint={desktopInput ? '拖动或按上下方向键调整位置' : '按住手柄上下拖动调整位置'}
    accessibilityState={{disabled: locked}} accessibilityValue={{min: 1, max: count, now: index + 1}}
    accessibilityActions={[{name: 'decrement', label: '上移'}, {name: 'increment', label: '下移'}]}
    onAccessibilityAction={event => {
      if (event.nativeEvent.actionName === 'decrement') step(-1);
      if (event.nativeEvent.actionName === 'increment') step(1);
    }}
    {...(desktopInput ? {onKeyDown, keyDownEvents: [{code: 'ArrowUp', handledEventPhase: 3}, {code: 'ArrowDown', handledEventPhase: 3}]} : {})}
    onPointerDown={event => {primary.current = event.nativeEvent.pointerType !== 'mouse' || event.nativeEvent.button === 0;}}
    onStartShouldSetResponder={() => !locked && primary.current}
    onResponderGrant={event => {
      start.current = event.nativeEvent.pageY;
      if (desktopInput) grip.current?.focus();
      preview?.(index);
    }}
    onResponderMove={event => {
      if (event.nativeEvent.touches?.length > 1) cancel();
      else if (start.current !== undefined) preview?.(index + delta(event));
    }}
    onResponderRelease={event => {const offset = delta(event); cancel(); if (offset) step(offset);}}
    onResponderTerminate={cancel} onResponderTerminationRequest={() => start.current === undefined}
    {...handTarget({width: desktopInput ? 32 : 40, height: 44, alignItems: 'center', justifyContent: 'center', opacity: locked ? .45 : 1}, !locked)}>
    <View pointerEvents="none"><Icon name="sortOrder" size={17} color={colors.muted} /></View>
  </View>;
}
