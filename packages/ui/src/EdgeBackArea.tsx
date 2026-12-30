import React, {createContext, useCallback, useContext, useLayoutEffect, useMemo, useState} from 'react';
import {DeviceEventEmitter, Platform, View, type GestureResponderEvent, type ViewProps} from 'react-native';

type BackAction = () => void;
type Layer = {back: BackAction | null};
const EdgeBackContext = createContext<((layer: Layer) => () => void) | null>(null);

/** 页面内的临时层先处理返回。null 表示弹窗独占输入，undefined 表示沿用页面返回。 */
export function useEdgeBackAction(back: BackAction | null | undefined) {
  const register = useContext(EdgeBackContext);
  useLayoutEffect(() => {
    if (register && back !== undefined) return register({back});
  }, [register, back]);
}

// 坐标使用窗口逻辑像素，不能使用相对按钮或滚动内容的 locationX。
const edgeWidth = 24;
const directionSlop = 8;
const returnDistance = 64;

function edgeResponder(back: BackAction) {
  let start: {x: number; y: number; id: string} | undefined;
  const cancel = () => {start = undefined;};

  // 只在明确横向右滑后接管手势。先纵向滚动或向左拖动后，即使折返也不再接管。
  function distance({nativeEvent: event}: GestureResponderEvent) {
    if (!start || event.identifier !== start.id || event.touches.length > 1) {
      cancel();
      return 0;
    }
    const dx = event.pageX - start.x;
    const dy = Math.abs(event.pageY - start.y);
    if (Math.max(Math.abs(dx), dy) < directionSlop) return 0;
    if (dx < directionSlop || dx < dy * 1.6) {
      cancel();
      return 0;
    }
    return dx;
  }

  const handlers: ViewProps = {
    onStartShouldSetResponderCapture({nativeEvent: event}) {
      start = event.touches.length === 1 && event.pageX >= 0 && event.pageX <= edgeWidth
        ? {x: event.pageX, y: event.pageY, id: event.identifier} : undefined;
      return false;
    },
    onMoveShouldSetResponderCapture: event => distance(event) > 0,
    onResponderGrant: () => true,
    onResponderStart: event => {if (event.nativeEvent.touches.length > 1) cancel();},
    onResponderMove: event => {distance(event);},
    onResponderTerminationRequest: () => !start,
    onResponderReject: cancel,
    onResponderTerminate: cancel,
    onTouchCancel: cancel,
    onResponderRelease(event) {
      const completed = distance(event) >= returnDistance;
      cancel();
      if (completed) back();
    },
  };
  return {handlers, cancel};
}

/** 复用内容容器，不叠加透明热区，边缘的按钮、表单和列表仍能正常点击、滚动。 */
export function EdgeBackArea({enabled, onBack, children}: {
  enabled: boolean; onBack?: BackAction; children: React.ReactNode;
}) {
  const [layers, setLayers] = useState<Layer[]>([]);
  const register = useCallback((layer: Layer) => {
    setLayers(current => [...current, layer]);
    return () => setLayers(current => current.filter(item => item !== layer));
  }, []);
  const back = enabled && !layers.some(layer => layer.back === null) ? layers.at(-1)?.back ?? onBack : undefined;
  const gesture = useMemo(() => back && edgeResponder(back), [back]);
  // Android 的系统左缘返回已经完成手势判定。一级页面没有返回操作，不订阅该事件。
  useLayoutEffect(() => {
    if (Platform.OS !== 'android' || !back) return;
    const listener = DeviceEventEmitter.addListener('nodexEdgeBack', back);
    return () => listener.remove();
  }, [back]);
  // 切页、打开菜单或弹窗都会使旧手势失效，松手时不能再退一层。
  useLayoutEffect(() => gesture?.cancel, [gesture]);
  return <EdgeBackContext.Provider value={register}>
    <View testID="edge-back-area" style={{flex: 1, minHeight: 0}} {...gesture?.handlers}>{children}</View>
  </EdgeBackContext.Provider>;
}
