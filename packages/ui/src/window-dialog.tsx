import React, {createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {AppState, Modal, Platform, Pressable, StyleSheet, View} from 'react-native';
import type {GestureResponderEvent, NativeSyntheticEvent, PointerEvent, ViewProps} from 'react-native';

export type DialogTitleHandlers = Pick<ViewProps, 'onPointerDown' | 'onStartShouldSetResponder' | 'onResponderGrant' |
  'onResponderMove' | 'onResponderRelease' | 'onResponderTerminate' | 'onResponderTerminationRequest'>;
/** 浏览器和 Fabric 可在按下时捕获指针，缺少该接口时使用浮层跟踪。 */
type CaptureTarget = {
  setPointerCapture?: (id: number) => void;
  hasPointerCapture?: (id: number) => boolean;
  releasePointerCapture?: (id: number) => void;
};
export type WindowDialogPriority = 'form' | 'confirm' | 'alert';
type DialogViewport = {width: number; height: number};
type RenderDialog = (titleHandlers: DialogTitleHandlers, viewport?: DialogViewport) => React.ReactNode;
const priorityRank: Record<WindowDialogPriority, number> = {form: 0, confirm: 1, alert: 2};
type DialogFocus = {view: React.RefObject<View | null>; restore: () => void};
type DialogRegistration = {priority: WindowDialogPriority; render: (active: boolean, focus: DialogFocus) => React.ReactNode};
type PublishDialog = (id: string, registration?: DialogRegistration) => void;
const WindowDialogContext = createContext<PublishDialog | undefined>(undefined);
export const DESKTOP_TITLE_BAR_HEIGHT = 40;

export function WindowDialogHost({children}: {children: React.ReactNode}) {
  const [dialogs, setDialogs] = useState<Array<DialogRegistration & {id: string}>>([]);
  const focusView = useRef<View>(null);
  const activeFocus = useMemo<DialogFocus>(() => ({view: focusView, restore: () => focusView.current?.focus()}), []);
  const publish = useCallback<PublishDialog>((id, registration) => {
    setDialogs(current => {
      const index = current.findIndex(item => item.id === id);
      if (!registration) return index < 0 ? current : current.filter(item => item.id !== id);
      const next = {id, ...registration};
      // 字段、滚动或下拉内容更新时，只替换原登记项。异步警告仍在最上层。
      return index < 0 ? [...current, next] : current.map((item, i) => i === index ? next : item);
    });
  }, []);
  if (Platform.OS !== 'windows' && Platform.OS !== 'macos' && Platform.OS !== 'web') return <>{children}</>;
  const front = dialogs.reduce<(typeof dialogs)[number] | undefined>((top, item) =>
    !top || priorityRank[item.priority] >= priorityRank[top.priority] ? item : top, undefined);
  const layers = dialogs.map(dialog => <React.Fragment key={dialog.id}>{dialog.render(dialog === front, activeFocus)}</React.Fragment>);
  return <WindowDialogContext.Provider value={publish}>
    <View style={{flex: 1}}>
      <View style={{flex: 1}} pointerEvents={front ? 'none' : 'auto'} onFocus={front ? activeFocus.restore : undefined}
        aria-hidden={!!front} accessibilityElementsHidden={!!front} importantForAccessibility={front ? 'no-hide-descendants' : 'auto'}>{children}</View>
      {Platform.OS === 'web' && front ? <Modal transparent visible animationType="none">{layers}</Modal> : layers}
    </View>
  </WindowDialogContext.Provider>;
}

export const useWindowDialogHost = () => useContext(WindowDialogContext);

const DialogLayer = React.memo(function DialogLayer({active, focus, close, dismissMenu, render}: {
  active: boolean; focus: DialogFocus; close: () => void; dismissMenu?: () => void; render: RenderDialog;
}) {
  const macos = Platform.OS === 'macos';
  const windows = Platform.OS === 'windows';
  const dialogID = windows ? 'windows-rule-dialog' : `${macos ? 'macos' : 'linux'}-window-dialog`;
  const [measuredViewport, setMeasuredViewport] = useState<DialogViewport>();
  const position = useRef({x: 0, y: 0});
  const drag = useRef<{id: number; x: number; y: number; origin: typeof position.current; target?: CaptureTarget} | undefined>(undefined);
  const frame = useRef<number | undefined>(undefined);
  const [offset, setOffset] = useState({left: 0, top: 0, dx: 0, dy: 0});
  const viewport = useRef({width: 0, height: 0});
  const card = useRef({width: 0, height: 0});

  // 按住期间只改合成位移；落点再提交布局坐标，让 RNW 的按钮命中区与视觉位置一致。
  const settle = useCallback(() => {
    const current = drag.current;
    drag.current = undefined;
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
    const {x, y} = position.current;
    setOffset(value => value.left === x && value.top === y && !value.dx && !value.dy
      ? value : {left: x, top: y, dx: 0, dy: 0});
    if (current?.target && current.target.hasPointerCapture?.(current.id)) {
      current.target.releasePointerCapture?.(current.id);
    }
  }, []);

  const move = useCallback((x: number, y: number) => {
    if (!viewport.current.width || !card.current.width) return;
    const edge = 8;
    const centeredTop = (viewport.current.height - card.current.height) / 2;
    const maxX = Math.max(0, (viewport.current.width - card.current.width) / 2 - edge);
    const maxY = Math.max(0, centeredTop - edge);
    // Windows 的原生标题区需要额外留空。macOS 标题区在应用内，弹窗上下边距对称。
    const minY = windows ? Math.min(maxY, Math.max(-maxY, DESKTOP_TITLE_BAR_HEIGHT + 4 - centeredTop)) : -maxY;
    const next = {x: Math.min(maxX, Math.max(-maxX, x)), y: Math.min(maxY, Math.max(minY, y))};
    if (next.x === position.current.x && next.y === position.current.y) return;
    position.current = next;
    if (!drag.current) {settle(); return;}
    if (frame.current !== undefined) return;
    // 一帧可收到多次鼠标移动，只提交最后一次。拖动不会重新创建表单或渲染规则列表。
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      if (!drag.current) return;
      const {x, y} = position.current;
      const {x: left, y: top} = drag.current.origin;
      setOffset({left, top, dx: x - left, dy: y - top});
    });
  }, [settle, windows]);

  const moveFromStart = useCallback((id: number, x: number, y: number) => {
    const current = drag.current;
    if (current?.id === id) move(current.origin.x + x - current.x, current.origin.y + y - current.y);
  }, [move]);

  const startDrag = useCallback((event: PointerEvent) => {
    const {button, pointerType, pointerId, clientX, clientY} = event.nativeEvent;
    if (!active || drag.current || button > 0 || (pointerType === 'mouse' && button !== 0)) return;
    const target: CaptureTarget | undefined = event.currentTarget as CaptureTarget | undefined;
    // 标题栏发起的拖动跨越正文或遮罩时仍由同一指针控制。
    target?.setPointerCapture?.(pointerId);
    drag.current = {id: pointerId, x: clientX, y: clientY, origin: position.current, target};
    dismissMenu?.();
  }, [active, dismissMenu]);

  function moveDrag({nativeEvent: {pointerId, pointerType, buttons, clientX, clientY}}: PointerEvent) {
    const current = drag.current;
    if (!current || current.id !== pointerId) return;
    // RNW 在真实按住的移动前还发送一条 buttons=0 的合成悬停事件；它不能用作松手信号。
    if (pointerType === 'mouse' && !(buttons & 1)) return;
    moveFromStart(pointerId, clientX, clientY);
  }

  function endDrag(event: PointerEvent) {
    const current = drag.current;
    const {pointerId, clientX, clientY} = event.nativeEvent;
    if (!current || current.id !== pointerId) return;
    moveFromStart(pointerId, clientX, clientY);
    settle();
  }

  function cancelDrag({nativeEvent: {pointerId}}: PointerEvent) {
    if (drag.current?.id === pointerId) settle();
  }

  useEffect(() => {
    if (!active) return;
    const focusFrame = requestAnimationFrame(focus.restore);
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active' && drag.current) settle();
    });
    return () => {
      if (drag.current) settle();
      cancelAnimationFrame(focusFrame);
      subscription.remove();
    };
  }, [active, focus, settle]);
  // RN macOS 0.83 的 Fabric 用 touch/responder 派发 AppKit 的鼠标拖动。
  // 标题栏独占拖动手势，指针越过正文或按钮时仍持续接收事件直至松开。
  const titleHandlers = useMemo<DialogTitleHandlers>(() => {
    if (!macos) return {onPointerDown: startDrag};
    const moveTouch = ({nativeEvent: {identifier, pageX, pageY}}: GestureResponderEvent) =>
      moveFromStart(Number(identifier), pageX, pageY);
    return {
      onStartShouldSetResponder: ({nativeEvent}) => active && !drag.current &&
        (nativeEvent as GestureResponderEvent['nativeEvent'] & {button?: number}).button === 0,
      onResponderGrant: ({nativeEvent: {identifier, pageX, pageY}}) => {
        drag.current = {id: Number(identifier), x: pageX, y: pageY, origin: position.current};
        dismissMenu?.();
      },
      onResponderMove: moveTouch,
      onResponderRelease: event => {moveTouch(event); settle();},
      onResponderTerminationRequest: () => false,
      onResponderTerminate: settle,
    };
  }, [macos, startDrag, moveFromStart, active, dismissMenu, settle]);
  const content = useMemo(() => (windows || measuredViewport) ? render(titleHandlers, measuredViewport) : null,
    [render, titleHandlers, windows, measuredViewport]);
  const escape = active ? dismissMenu ?? close : undefined;
  const keyboard = {onKeyDown: (event: NativeSyntheticEvent<{key: string}>) => {
    if (event.nativeEvent.key === 'Escape') escape?.();
  }};
  // 被遮挡的表单保留输入和位置。RNW 的 Tab 导航仍可能走到底层控件，发现时将焦点送回前景。
  return <View testID={dialogID} ref={active ? focus.view : undefined} focusable={active} accessibilityViewIsModal={active}
    onFocus={active ? undefined : focus.restore}
    pointerEvents={active ? 'auto' : 'none'} accessibilityElementsHidden={!active}
    importantForAccessibility={active ? 'auto' : 'no-hide-descendants'} onAccessibilityEscape={escape} {...keyboard}
    {...(macos ? {mouseDownCanMoveWindow: false} : {})}
    onLayout={event => {
      const {width, height} = event.nativeEvent.layout;
      viewport.current = {width, height};
      // macOS 的 Dimensions 初值可能是屏幕大小，弹窗尺寸应以主窗口浮层为准。
      if (!windows && width > 0 && height > 0) setMeasuredViewport(current =>
        current?.width === width && current.height === height ? current : {width, height});
      move(position.current.x, position.current.y);
    }}
    // 用整个浮层跟踪来自标题的指针，离开标题时也继续移动。表单和关闭按钮不启动拖动。
    onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={cancelDrag}
    {...(Platform.OS === 'web' ? {onLostPointerCapture: cancelDrag} : {})}
    style={[StyleSheet.absoluteFill, {zIndex: 50, opacity: active ? 1 : 0, alignItems: 'center', justifyContent: 'center', backgroundColor: '#00000088'}]}>
    {dismissMenu && <Pressable accessible={false} focusable={false} onPress={dismissMenu}
      style={[StyleSheet.absoluteFill, {backgroundColor: 'rgba(0,0,0,0.01)'}]} />}
    <View testID={`${dialogID}-card`} onLayout={event => {
      const {width, height} = event.nativeEvent.layout;
      if (card.current.width === width && card.current.height === height) return;
      card.current = {width, height};
      move(position.current.x, position.current.y);
    }}
      style={{left: offset.left, top: offset.top, transform: [{translateX: offset.dx}, {translateY: offset.dy}]}}>
      {content}
    </View>
  </View>;
});

/** 桌面弹窗共用主窗口的布局和焦点。 */
export function WindowDialogPortal({publish, close, dismissMenu, render, priority}: {
  publish: PublishDialog; close: () => void; dismissMenu?: () => void; priority: WindowDialogPriority;
  render: RenderDialog;
}) {
  const id = useId();
  useLayoutEffect(() => () => publish(id), [publish, id]);
  useLayoutEffect(() => {
    publish(id, {priority, render: (active, focus) =>
      <DialogLayer active={active} focus={focus} close={close} dismissMenu={dismissMenu} render={render} />});
  }, [publish, id, close, dismissMenu, render, priority]);
  return null;
}
