import React, {useCallback, useEffect, useId, useRef, useState} from 'react';
import {StyleSheet, View} from 'react-native';
import {useUiActions, useVisualUi} from './context';
import {Interactive, Label, Row} from './primitives';
import {Icon, type IconName} from './icons';
import type {MenuFrame} from './menu-position';

const viewportMargin = 8;
const anchorGap = 6;

/** 根浮层使用实测的提示尺寸，使按钮旁的短提示无须预留长说明的宽度。 */
export function TooltipBubble({message, anchor, host}: {message: string; anchor: MenuFrame; host: MenuFrame}) {
  const {colors} = useVisualUi();
  const [size, setSize] = useState<{width: number; height: number}>();
  const maxWidth = Math.max(1, Math.min(340, host.width - viewportMargin * 2));
  const maxHeight = Math.max(1, host.height - viewportMargin * 2);
  const leftLimit = host.width - (size?.width ?? 0) - viewportMargin;
  const topLimit = host.height - (size?.height ?? 0) - viewportMargin;
  const left = anchor.x - host.x + (anchor.width - (size?.width ?? 0)) / 2;
  const below = anchor.y - host.y + anchor.height + anchorGap;
  const above = anchor.y - host.y - anchorGap - (size?.height ?? 0);
  const top = below <= topLimit || above < viewportMargin ? below : above;
  return <View pointerEvents="none" testID="anchored-tooltip" onLayout={({nativeEvent: {layout: {width, height}}}) => {
    setSize(current => current?.width === width && current.height === height ? current : {width, height});
  }} style={{position: 'absolute', zIndex: 40,
    left: size ? Math.max(viewportMargin, Math.min(left, leftLimit)) : viewportMargin,
    top: size ? Math.max(viewportMargin, Math.min(top, topLimit)) : viewportMargin,
    opacity: size ? 1 : 0, maxWidth, maxHeight, overflow: 'hidden',
    padding: 12, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: colors.raised}}>
    <Label size={12}>{message}</Label>
  </View>;
}

function useTooltipAnchor(message: string) {
  const {colors, desktop, showTooltip, hideTooltip} = useUiActions();
  const id = useId();
  const anchor = useRef<View>(null);
  const requested = useRef(false);
  const hide = useCallback(() => {
    if (!requested.current) return;
    requested.current = false;
    hideTooltip(id);
  }, [hideTooltip, id]);
  useEffect(() => hide, [hide]);
  const show = () => {
    if (!anchor.current) return;
    requested.current = true;
    showTooltip(id, message, anchor.current);
  };
  return {anchor, colors, desktop, show, hide};
}

/** 通过根视图展示提示，避免说明被设置页的滚动容器裁剪。 */
export function HoverTip({text, children}: {text: string; children: React.ReactNode}) {
  const {anchor, desktop, show, hide} = useTooltipAnchor(text);
  if (!desktop) return <>{children}</>;
  return <View ref={anchor} collapsable={false} onPointerEnter={show} onPointerLeave={hide}>{children}</View>;
}

/** 桌面悬停与键盘/移动端点击共用同一份字段说明。 */
export function FieldLabel({title, description, icon}: {title: string; description: string; icon?: IconName}) {
  const {anchor, colors, desktop, show, hide} = useTooltipAnchor(description);
  return <Row style={{gap: 6, flexWrap: 'wrap'}}>{icon && <Icon name={icon} size={18} color={colors.accentText} />}
    <Label size={icon ? 15 : 14} weight={icon ? '600' : '500'}>{title}</Label>
    <Interactive viewRef={anchor} accessibilityRole="button" hitSlop={4} accessibilityLabel={`${title}说明`}
      onHoverIn={desktop ? show : undefined}
      onHoverOut={desktop ? hide : undefined}
      onPress={show}
      style={{width: 20, height: 20, alignItems: 'center', justifyContent: 'center'}}>
      {/* 外圈与问号共用同一个画布，避免系统字体基线和行高让字形偏移。 */}
      <Icon name="help" size={20} color={colors.muted} />
    </Interactive>
  </Row>;
}
