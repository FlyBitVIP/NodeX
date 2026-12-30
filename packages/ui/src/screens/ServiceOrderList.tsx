import React, {useEffect, useRef, useState} from 'react';
import {Animated, Platform, ScrollView, StyleSheet, useWindowDimensions, View} from 'react-native';
import {UiText as Text} from '../typography';
import type {GestureResponderEvent, NativeSyntheticEvent} from 'react-native';
import {CLIENT_LIMITS, type ServiceID, type ServiceSettings} from '@nodex/contracts';
import {useVisualUi} from '../context';
import {ServiceIcon} from '../ServiceIcon';
import {handTarget, Interactive} from '../primitives';
import {enabledServices, moveService, SERVICE_LABELS} from '../service-status';

const TOUCH_HOLD_MS = 320;
const DRAG_THRESHOLD = 5;
const EDGE = 44;

type Props = {
  settings: ServiceSettings;
  onChange: (update: (latest: ServiceSettings) => ServiceSettings) => void;
  disabled?: boolean;
};

type Drag = {
  source: number;
  target: number;
  order: ServiceID[];
  bottoms: number[];
  startY: number;
  currentY: number;
  startOffset: number;
  viewportY: number;
  active: boolean;
};

type KeyEvent = NativeSyntheticEvent<{key?: string; code?: string}>;

/** 拖动中平移原来的行和让位的邻行，保留手势捕获；松手后才保存一次新顺序。 */
export function ServiceOrderList({settings, onChange, disabled = false}: Props) {
  const {colors} = useVisualUi();
  const {fontScale} = useWindowDimensions();
  const desktopInput = Platform.OS === 'windows' || Platform.OS === 'macos' || Platform.OS === 'web';
  const enabled = enabledServices(settings);
  const shown = enabled.slice(0, CLIENT_LIMITS.homeServiceCount);
  const heights = settings.order.map(id => shown.includes(id)
    ? Math.max(66, Math.ceil(42 * fontScale) + 12)
    : Math.max(56, Math.ceil(23 * fontScale) + 12));
  const scroll = useRef<ScrollView>(null);
  const grips = useRef(new Map<ServiceID, View>());
  const primaryButton = useRef(true);
  const offset = useRef(0);
  const viewportHeight = useRef(0);
  const drag = useRef<Drag | null>(null);
  const translation = useRef(new Animated.Value(0)).current;
  const holdTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scrollTimer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const [preview, setPreview] = useState<{source: number; target: number} | null>(null);

  function clearTimers() {
    clearTimeout(holdTimer.current);
    clearInterval(scrollTimer.current);
  }

  useEffect(() => () => {
    clearTimers();
    drag.current = null;
  }, []);

  function cancelDrag() {
    clearTimers();
    drag.current = null;
    translation.setValue(0);
    setPreview(null);
  }

  function updateTarget(current: Drag) {
    const top = current.bottoms[current.source - 1] ?? 0;
    const delta = Math.min(current.bottoms[current.bottoms.length - 1] - current.bottoms[current.source],
      Math.max(-top, current.currentY - current.startY + offset.current - current.startOffset));
    translation.setValue(delta);
    const center = (top + current.bottoms[current.source]) / 2 + delta;
    const index = current.bottoms.findIndex(bottom => center < bottom);
    const target = index < 0 ? current.order.length - 1 : index;
    if (current.target !== target) {
      current.target = target;
      setPreview({source: current.source, target});
    }
  }

  function activate(current: Drag) {
    if (drag.current !== current || current.active) return;
    current.active = true;
    translation.setValue(0);
    setPreview({source: current.source, target: current.target});
    // 拖动排序时暂停原生滚动，靠近边缘时根据列表实际偏移更新插入位置。
    scrollTimer.current = setInterval(() => {
      const height = viewportHeight.current;
      if (!height || drag.current !== current) return;
      const edge = Math.min(EDGE, height / 4);
      const y = current.viewportY + current.currentY - current.startY;
      const distance = y < edge ? y - edge : Math.max(0, y - (height - edge));
      const end = Math.max(0, current.bottoms[current.bottoms.length - 1] - height);
      const next = Math.min(end, Math.max(0, offset.current + Math.max(-18, Math.min(18, distance / 2))));
      if (Math.abs(next - offset.current) < 0.5) return;
      offset.current = next;
      scroll.current?.scrollTo({y: next, animated: false});
      updateTarget(current);
    }, 40);
  }

  function start(index: number, event: GestureResponderEvent) {
    if (disabled || drag.current) return;
    let bottom = 0;
    const bottoms = heights.map(height => (bottom += height));
    const {pageY, locationY} = event.nativeEvent;
    const current = {
      source: index, target: index, order: settings.order, bottoms,
      startY: pageY, currentY: pageY, startOffset: offset.current,
      viewportY: (bottoms[index - 1] ?? 0) + locationY - offset.current, active: false,
    };
    drag.current = current;
    if (desktopInput) grips.current.get(settings.order[index])?.focus();
    else holdTimer.current = setTimeout(() => activate(current), TOUCH_HOLD_MS);
  }

  function move(event: GestureResponderEvent) {
    const current = drag.current;
    if (!current) return;
    if (event.nativeEvent.touches?.length > 1) return cancelDrag();
    current.currentY = event.nativeEvent.pageY;
    if (!current.active) {
      if (Math.abs(current.currentY - current.startY) < DRAG_THRESHOLD) return;
      // 手机上正常滑动始终交还 ScrollView，只有先长按才进入排序。
      if (!desktopInput) return cancelDrag();
      activate(current);
    }
    updateTarget(current);
  }

  function release(event: GestureResponderEvent) {
    const current = drag.current;
    if (current?.active && !disabled) {
      if (Number.isFinite(event.nativeEvent.pageY)) current.currentY = event.nativeEvent.pageY;
      updateTarget(current);
      if (current.source !== current.target) {
        const id = current.order[current.source];
        const anchor = current.order[current.target];
        const after = current.target > current.source;
        // 用服务身份合并到最新设置；拖动期间完成的其他开关操作也应保留。
        onChange(latest => {
          if (!latest.order.includes(id) || !latest.order.includes(anchor)) return latest;
          const order = latest.order.filter(item => item !== id);
          order.splice(order.indexOf(anchor) + Number(after), 0, id);
          return order.every((item, index) => item === latest.order[index]) ? latest : {...latest, order};
        });
      }
    }
    cancelDrag();
  }

  function step(id: ServiceID, direction: -1 | 1) {
    if (disabled || drag.current) return;
    onChange(latest => {
      const order = moveService(latest.order, id, direction);
      return order === latest.order ? latest : {...latest, order};
    });
  }

  function keyDown(id: ServiceID, event: KeyEvent) {
    const key = event.nativeEvent.key || event.nativeEvent.code;
    if (key === 'Escape' && drag.current) cancelDrag();
    else if (key === 'ArrowUp' || key === 'ArrowDown') step(id, key === 'ArrowUp' ? -1 : 1);
    else return;
    event.stopPropagation();
    event.preventDefault();
  }

  function toggle(id: ServiceID) {
    if (disabled || drag.current) return;
    onChange(latest => {
      if (latest.disabled.includes(id)) return {...latest, disabled: latest.disabled.filter(item => item !== id)};
      if (enabledServices(latest).length <= 1) return latest;
      return {...latest, disabled: [...latest.disabled, id]};
    });
  }

  return <ScrollView ref={scroll} testID="service-order-scroll" style={styles.scroll} scrollEnabled={!preview}
    onLayout={event => {viewportHeight.current = event.nativeEvent.layout.height;}}
    onScroll={event => {offset.current = event.nativeEvent.contentOffset.y;}} scrollEventThrottle={16}>
    <View style={[styles.group, {backgroundColor: colors.raised}]}>{settings.order.map((id, index) => {
      const label = SERVICE_LABELS[id] ?? id;
      const active = !settings.disabled.includes(id);
      const locked = disabled || (active && enabled.length === 1);
      const dragged = preview?.source === index;
      // 源行与普通行可能高度不同；被跨过的每一行都让出源行的实际高度。
      let shift = 0;
      if (preview && index > preview.source && index <= preview.target) shift = -heights[preview.source];
      if (preview && index < preview.source && index >= preview.target) shift = heights[preview.source];
      return <Animated.View key={id} style={[styles.row, {height: heights[index], transform: [{translateY: dragged ? translation : shift}]},
        dragged && {zIndex: 1, backgroundColor: colors.card}]}>
        <View testID={`service-drag-${id}`} ref={node => {if (node) grips.current.set(id, node); else grips.current.delete(id);}}
          accessible focusable={!disabled} accessibilityRole="adjustable" accessibilityLabel={`排序 ${label}`}
          accessibilityHint={desktopInput ? '拖动或按上下方向键调整顺序' : '长按后拖动调整顺序'}
          accessibilityState={{disabled}} accessibilityValue={{min: 1, max: settings.order.length, now: index + 1}}
          accessibilityActions={[{name: 'decrement', label: '上移'}, {name: 'increment', label: '下移'}]}
          onAccessibilityAction={event => {
            if (event.nativeEvent.actionName === 'decrement') step(id, -1);
            if (event.nativeEvent.actionName === 'increment') step(id, 1);
          }}
          {...(desktopInput ? {
            onKeyDown: (event: KeyEvent) => keyDown(id, event),
            keyDownEvents: [{code: 'ArrowUp', handledEventPhase: 3}, {code: 'ArrowDown', handledEventPhase: 3}],
          } : {})}
          onPointerDown={event => {primaryButton.current = event.nativeEvent.pointerType !== 'mouse' || event.nativeEvent.button === 0;}}
          onStartShouldSetResponder={() => !disabled && primaryButton.current} onResponderGrant={event => start(index, event)}
          onResponderMove={move} onResponderRelease={release} onResponderTerminate={cancelDrag}
          onResponderTerminationRequest={() => !drag.current?.active} {...handTarget(styles.grip, !disabled)}>
          <View pointerEvents="none" style={styles.identity}><ServiceIcon name={id} size={40} background={colors.border} dimmed={!active} />
            <View style={styles.name}><Text selectable={false} numberOfLines={1} style={{fontSize: 15, color: active ? colors.text : colors.muted}}>{label}</Text>
              {shown.includes(id) && <Text selectable={false} numberOfLines={1} style={{fontSize: 12, color: colors.muted}}>显示在仪表盘</Text>}
            </View>
          </View>
        </View>
        <Interactive testID={`service-switch-${id}`} accessibilityRole="switch" accessibilityLabel={`启用 ${label}`}
          accessibilityState={{checked: active, disabled: locked}} disabled={locked} onPress={() => toggle(id)}
          style={({pressed}) => [styles.switchArea, {opacity: locked ? .5 : pressed ? .75 : 1}]}>
          <View pointerEvents="none" style={[styles.track, {alignItems: active ? 'flex-end' : 'flex-start', backgroundColor: active ? colors.accent : colors.controlBorder}]}><View style={styles.thumb} /></View>
        </Interactive>
        {index < settings.order.length - 1 && <View pointerEvents="none" style={[styles.divider, {backgroundColor: colors.divider}]} />}
      </Animated.View>;
    })}</View>
  </ScrollView>;
}

const styles = StyleSheet.create({
  scroll: {flex: 1, minHeight: 0},
  group: {borderRadius: 20, overflow: 'hidden'},
  row: {flexDirection: 'row', alignItems: 'stretch', paddingHorizontal: 12},
  grip: {flex: 1, minWidth: 0, justifyContent: 'center'},
  identity: {flexDirection: 'row', alignItems: 'center', gap: 12},
  name: {flex: 1, minWidth: 0, gap: 1},
  switchArea: {width: 60, justifyContent: 'center', alignItems: 'flex-end'},
  track: {width: 52, height: 32, borderRadius: 16, justifyContent: 'center', paddingHorizontal: 4},
  thumb: {width: 24, height: 24, borderRadius: 12, backgroundColor: '#FFFFFF'},
  divider: {position: 'absolute', left: 64, right: 12, bottom: 0, height: StyleSheet.hairlineWidth},
});
