import React, {createContext, useCallback, useContext, useMemo, useRef, useState} from 'react';
import {ActivityIndicator, Modal, Platform, Pressable, StyleSheet, Switch as NativeSwitch, TextInput, TurboModuleRegistry, useWindowDimensions, View} from 'react-native';
import {FormScrollView, useKeyboardInset, useRevealField} from './keyboard';
import {useEdgeBackAction} from './EdgeBackArea';
import {bodyFontFamily, UiText as Text, useTextSizeOffset} from './typography';
import type {GestureResponderEvent, LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent, PressableProps, StyleProp, SwitchProps, TextInputProps, TextStyle, TurboModule, ViewStyle} from 'react-native';
import type {MenuFrame} from './menu-position';
import {useVisualUi as useUi} from './context';
import {Icon, type IconName} from './icons';
import {useWindowDialogHost, WindowDialogPortal, type DialogTitleHandlers, type WindowDialogPriority} from './window-dialog';

// undefined 表示普通正文；禁用控件的文字也属于控件，不能单独出现选择文本的光标。
const Clickable = createContext<boolean | undefined>(undefined);

const pointer: ViewStyle = {cursor: 'pointer'};
const automatic: ViewStyle = {cursor: 'auto'};

/** 桌面控件与文字使用同一种光标。iPadOS 只给交互根视图设置系统悬停效果。 */
function handCursor(enabled = true, text = false): ViewStyle | undefined {
  if (Platform.OS === 'android' || (text && Platform.OS === 'ios')) return undefined;
  return enabled ? pointer : automatic;
}

/** Android 宿主通过原生视图标记设置 PointerIcon，不覆盖已有业务标识。 */
function androidCursor(enabled: boolean, props?: {nativeID?: string; id?: string}) {
  if (Platform.OS !== 'android' || props?.nativeID != null || props?.id != null) return {};
  return {nativeID: enabled ? 'nodex-pointer-hand' : 'nodex-pointer-auto'};
}

/** 为处理拖动或定位的视图设置手形指针，不接管手势和键盘事件。 */
export function handTarget(style: StyleProp<ViewStyle>, enabled = true) {
  return {...androidCursor(enabled), style: [style, handCursor(enabled)]};
}

export function Interactive({style, hand = true, viewRef, ...props}: PressableProps & {hand?: boolean; viewRef?: React.Ref<View>}) {
  const disabled = props.disabled ?? props['aria-disabled'] ?? props.accessibilityState?.disabled;
  const enabled = hand && !disabled && !!(props.onPress || props.onLongPress || props.onPressIn || props.onPressOut);
  return <Clickable.Provider value={enabled}><Pressable {...props} {...androidCursor(enabled, props)} ref={viewRef} style={state => [
    typeof style === 'function' ? style(state) : style, handCursor(enabled),
  ]} /></Clickable.Provider>;
}

/** 开关由原生控件直接处理鼠标、拖动和键盘事件。 */
export function InteractiveSwitch({style, ...props}: SwitchProps) {
  const enabled = !(props.disabled ?? props.accessibilityState?.disabled) && !!(props.onValueChange || props.onChange);
  return <NativeSwitch {...props} {...androidCursor(enabled, props)} style={[style, handCursor(enabled)]} />;
}

export function Label({children, size = 14, muted = false, weight = '400', style, lines}: {
  children: React.ReactNode; size?: number; muted?: boolean; weight?: TextStyle['fontWeight']; style?: StyleProp<TextStyle>; lines?: number;
}) {
  const {colors} = useUi();
  const clickable = useContext(Clickable);
  return <Text selectable={clickable === undefined} numberOfLines={lines} style={[{color: muted ? colors.muted : colors.text, fontSize: size, lineHeight: size * 1.5, fontWeight: weight}, style, clickable !== undefined && handCursor(clickable, true)]}>{children}</Text>;
}

export function Row({children, style}: {children: React.ReactNode; style?: StyleProp<ViewStyle>}) {
  return <View style={[styles.row, style]}>{children}</View>;
}

export function Card({children, style}: {children: React.ReactNode; style?: StyleProp<ViewStyle>}) {
  const {colors, desktop} = useUi();
  return <View style={[styles.card, {backgroundColor: colors.card, borderColor: colors.border}, desktop && {padding: 16, borderRadius: 18, gap: 10}, style]}>{children}</View>;
}

export function Button({title, onPress, secondary = false, disabled = false, busy = false, compact = false, danger = false, style}: {
  title: string; onPress: () => void; secondary?: boolean; disabled?: boolean; busy?: boolean; compact?: boolean; danger?: boolean; style?: StyleProp<ViewStyle>;
}) {
  const {colors, desktop} = useUi();
  const foreground = secondary ? (danger ? colors.negative : colors.text) : colors.accentFillText;
  return <Interactive accessibilityRole="button" accessibilityLabel={title} accessibilityState={{disabled: disabled || busy, busy}}
    disabled={disabled || busy} onPress={onPress} style={({pressed}) => [styles.button, {minHeight: desktop && compact ? 34 : 44, paddingVertical: compact ? 6 : 10,
      backgroundColor: secondary ? colors.raised : colors.accentFill, opacity: disabled || busy ? 0.45 : pressed ? 0.75 : 1}, style]}>
    {busy && <ActivityIndicator size="small" color={foreground} />}
    <Text style={[{fontSize: 13, fontWeight: '600', color: foreground}, handCursor(!disabled && !busy, true)]}>{title}</Text>
  </Interactive>;
}

export function Chip({title, selected, onPress}: {title: string; selected?: boolean; onPress?: () => void}) {
  const {colors, desktop} = useUi();
  return <Interactive accessibilityRole="button" accessibilityLabel={title} accessibilityState={{selected}} disabled={!onPress} onPress={onPress}
    style={{paddingHorizontal: 12, paddingVertical: 7, minHeight: desktop ? undefined : 40, justifyContent: 'center', borderRadius: 10, backgroundColor: selected ? colors.accentFill : colors.raised}}>
    <Text style={[{color: selected ? colors.accentFillMuted : colors.muted, fontSize: 12, fontWeight: selected ? '600' : '400'}, handCursor(!!onPress, true)]}>{title}</Text>
  </Interactive>;
}

/** 紧凑的互斥按钮组；选中、鼠标悬停和键盘聚焦均使用当前主题色。 */
export function ButtonGroup({options, value, onChange, compact = true, stretch = false, disabled = false, style}: {
  options: readonly {value: string; label: string; icon?: IconName}[]; value: string; onChange: (value: string) => void;
  compact?: boolean; stretch?: boolean; disabled?: boolean; style?: StyleProp<ViewStyle>;
}) {
  const {colors, desktop} = useUi();
  return <Row style={[{gap: 3, padding: 3, borderRadius: 12, backgroundColor: colors.raised, minWidth: 0}, stretch && {width: '100%'}, style]}>
    {options.map(option => <Interactive key={option.value} accessibilityRole="button" accessibilityLabel={option.label}
      disabled={disabled} accessibilityState={{selected: value === option.value, disabled}} onPress={() => onChange(option.value)}
      style={({pressed}) => ({flex: stretch ? 1 : undefined, flexShrink: 1, minWidth: 0, minHeight: desktop ? (compact ? 30 : 38) : 40, paddingHorizontal: compact ? 12 : 16,
        borderRadius: 9, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 5,
        backgroundColor: value === option.value ? colors.accentFill : colors.raised, opacity: disabled ? .45 : pressed ? .76 : 1})}>
      {option.icon && <Icon name={option.icon} size={15} color={value === option.value ? colors.accentFillText : colors.muted} />}
      <Text numberOfLines={2} style={[{color: value === option.value ? colors.accentFillMuted : colors.muted, fontSize: 12, fontWeight: value === option.value ? '600' : '400', textAlign: 'center', flexShrink: 1}, handCursor(!disabled, true)]}>{option.label}</Text>
    </Interactive>)}
  </Row>;
}

export function Field({label, style, inputRef, onFocus, onBlur, ...props}: TextInputProps & {label?: string; inputRef?: React.Ref<TextInput>}) {
  const {colors, desktop} = useUi();
  const reveal = useRevealField();
  const [focused, setFocused] = useState(false);
  const inputStyle = useTextSizeOffset([styles.input, {color: colors.text, backgroundColor: colors.raised, borderColor: colors.controlBorder},
    desktop && {minHeight: 38, paddingVertical: 7}, props.multiline && {height: 120, textAlignVertical: 'top'}, style, focused && {borderColor: colors.focusBorder}]);
  return <View style={{gap: 6}}>
    {label && <Label size={12} muted>{label}</Label>}
    <TextInput ref={inputRef} accessibilityLabel={label || props.placeholder} placeholderTextColor={colors.muted} autoCapitalize="none" autoCorrect={false}
      {...props} onFocus={event => {setFocused(true); reveal?.(); onFocus?.(event);}} onBlur={event => {setFocused(false); onBlur?.(event);}}
      style={inputStyle} />
  </View>;
}

export function Empty({title, message, action}: {title: string; message?: string; action?: React.ReactNode}) {
  const {desktop} = useUi();
  return <View style={{alignItems: 'center', justifyContent: 'center', padding: desktop ? 20 : 28, minHeight: desktop ? 120 : 160, gap: 10}}>
    <Label size={16} weight="500" style={{textAlign: 'center'}}>{title}</Label>
    {message && <Label muted size={12} style={{textAlign: 'center', maxWidth: 520}}>{message}</Label>}
    {action}
  </View>;
}

export function PageHeading({title, subtitle, action}: {title: string; subtitle?: string; action?: React.ReactNode}) {
  // 导航栏显示页面标题，页内标题区仅呈现操作按钮。
  return action ? <Row style={{justifyContent: 'flex-end', marginBottom: 14}}>{action}</Row> : null;
}

export function IconButton({icon, label, onPress, disabled = false, busy = false, color}: {icon: IconName; label: string; onPress: (event: GestureResponderEvent) => void; disabled?: boolean; busy?: boolean; color?: string}) {
  const {colors, desktop} = useUi();
  return <Interactive accessibilityRole="button" accessibilityLabel={label} accessibilityState={{disabled: disabled || busy, busy}} disabled={disabled || busy} onPress={onPress}
    hitSlop={desktop ? undefined : 2} style={({pressed}) => ({width: desktop ? 40 : 44, height: desktop ? 40 : 44, alignItems: 'center', justifyContent: 'center', borderRadius: 10, backgroundColor: pressed ? colors.raised : 'transparent', opacity: disabled || busy ? .4 : 1})}>
    {busy ? <ActivityIndicator size="small" color={color ?? colors.text} /> : <Icon name={icon} size={21} color={color ?? colors.text} />}
  </Interactive>;
}

interface WindowsDialogBridge extends TurboModule {
  enableDialogDrag(title: string, headerHeight: number, controlsWidth: number): void;
}

// 拖区使用与原生窗口相同的 DIP。右侧留出边框、内边距和完整的关闭按钮。
const dialogHeaderHeight = 56;
const dialogControlsWidth = 1 + 8 + 40;
const dialogMenuDismissSurface = [StyleSheet.absoluteFill, {backgroundColor: 'rgba(0,0,0,0.01)'}];

interface DialogMenu {
  id: string;
  anchor: MenuFrame;
  height: number;
  content: React.ReactNode;
}

const DialogMenuContext = createContext<{
  activeId?: string;
  open: (id: string, anchor: MenuFrame, height: number, content: React.ReactNode) => void;
  dismiss: () => void;
} | undefined>(undefined);
export const useDialogMenu = () => useContext(DialogMenuContext);

function dialogMenuPosition({anchor, height: requested}: DialogMenu, size: {width: number; height: number}) {
  const margin = 6;
  const {width: hostWidth, height: hostHeight} = size;
  const width = Math.max(1, Math.min(anchor.width, hostWidth - margin * 2));
  const left = Math.max(margin, Math.min(anchor.x, hostWidth - margin - width));
  const height = Math.max(1, Math.min(requested, hostHeight - margin * 2));
  const above = anchor.y - 4, below = Math.max(margin, anchor.y + anchor.height + 4);
  const top = below + height <= hostHeight - margin ? below : above - height >= margin ? above - height : hostHeight - margin - height;
  return {left, top, width, height};
}

/** 弹窗在独立层显示，正文可滚动，标题和底部操作区固定。 */
export function Overlay({title, children, close, footer, wide = false, dropdowns = false, priority = 'form'}: {
  title: string; children: React.ReactNode; close: () => void; footer?: React.ReactNode;
  wide?: boolean; dropdowns?: boolean; priority?: WindowDialogPriority;
}) {
  const {colors, desktop} = useUi();
  const {height, width} = useWindowDimensions();
  const windows = Platform.OS === 'windows';
  const macos = Platform.OS === 'macos';
  const windowDialog = useWindowDialogHost();
  useEdgeBackAction(null);
  const hosted = !!windowDialog;
  const keyboard = useKeyboardInset();
  const scrollOffset = useRef(0);
  const [menu, setMenu] = useState<DialogMenu>();
  const [bodySize, setBodySize] = useState<{width: number; height: number}>();
  const dismiss = useCallback(() => setMenu(undefined), []);
  const open = useCallback((id: string, anchor: MenuFrame, height: number, content: React.ReactNode) => {
    // 下拉锚点是表单滚动内容的直接子项，复用布局坐标；打开时无需等待原生窗口测量。
    setMenu({id, anchor: {...anchor, y: anchor.y - scrollOffset.current}, height, content});
  }, []);
  const activeId = menu?.id;
  const dropdownContext = useMemo(() => ({activeId, open, dismiss}), [activeId, open, dismiss]);
  const bodyLayout = useCallback(({nativeEvent: {layout}}: LayoutChangeEvent) => {
    setBodySize(current => current?.width === layout.width && current.height === layout.height ? current
      : {width: layout.width, height: layout.height});
  }, []);
  const bodyScroll = useCallback(({nativeEvent: {contentOffset}}: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollOffset.current = contentOffset.y;
  }, []);
  // RNW 的 Modal 是居中的原生窗口，外层 flex:1 会令窗口接近屏幕尺寸。
  // Windows 按卡片内容确定弹窗大小。
  const nativeTitle = `Nodex · ${title}`;
  const nativeWindow = windows ? {hideTitleBar: true, hideBorder: true, title: nativeTitle,
    onShow: () => TurboModuleRegistry.get<WindowsDialogBridge>('NodexBridge')?.enableDialogDrag?.(nativeTitle, dialogHeaderHeight, dialogControlsWidth)} : {};
  const scrollStyle = {flexShrink: 1, flexGrow: windows || hosted ? 0 : 1};
  const scrollBody = <FormScrollView keyboardShouldPersistTaps={hosted || dropdowns ? 'always' : 'handled'} style={scrollStyle}
    onScroll={dropdowns ? bodyScroll : undefined} scrollEventThrottle={dropdowns ? 16 : undefined}
    contentContainerStyle={{padding: 20, gap: 16}}>{children}</FormScrollView>;
  const heading = <Label size={17} weight="600" lines={windows ? 1 : undefined} style={{flexShrink: 1}}>{title}</Label>;
  const renderCard = (titleHandlers?: DialogTitleHandlers, viewport?: {width: number; height: number}) => {
    const maxWidth = wide ? 1000 : 560;
    const cardWidth = viewport ? Math.max(1, Math.min(maxWidth, viewport.width - 48))
      : windows ? Math.max(240, Math.min(maxWidth, width - 48)) : '100%';
    const maxHeight = viewport ? Math.max(1, viewport.height - 72) : Math.max(220, height - (desktop ? 72 : 96));
    const mouseBehavior = macos ? {mouseDownCanMoveWindow: false} : {};
    return <View {...mouseBehavior} style={{width: cardWidth, maxWidth, maxHeight, flexShrink: desktop ? 0 : 1, backgroundColor: colors.card, borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth, borderRadius: 18, overflow: 'hidden'}}>
        <Row style={{justifyContent: 'space-between', paddingLeft: titleHandlers ? 0 : 20, paddingRight: 8, paddingVertical: titleHandlers ? 0 : 8,
          height: windows || hosted ? dialogHeaderHeight : undefined, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.divider}}>
          {menu && <Interactive testID="dialog-menu-dismiss-header" hand={false} accessible={false} focusable={false}
            onPress={dismiss} style={dialogMenuDismissSurface} />}
          {titleHandlers ? <View testID={windows ? 'windows-rule-dialog-title' : `${macos ? 'macos' : 'linux'}-window-dialog-title`} {...titleHandlers} {...mouseBehavior}
            style={[{flex: 1, alignSelf: 'stretch', justifyContent: 'center', paddingLeft: 20, backgroundColor: 'rgba(0,0,0,0.01)'}, handCursor()]}>
            <View pointerEvents="none">{heading}</View>
          </View> : menu ? <View pointerEvents="none" style={{flexShrink: 1}}>{heading}</View> : heading}
          <IconButton icon="close" label="关闭弹窗" onPress={close} />
        </Row>
        {dropdowns ? <DialogMenuContext.Provider value={dropdownContext}>
          <View testID="dialog-menu-host" collapsable={false} onLayout={bodyLayout} style={[scrollStyle, {overflow: 'hidden'}]}>
            {scrollBody}
            {menu && bodySize && <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, {zIndex: 1}]}>
              {/* 单独拦截表单空白处，标题栏及底部确认、取消按钮仍能直接点击。 */}
              <Interactive hand={false} focusable={false} accessibilityRole="button" accessibilityLabel="关闭下拉菜单" onPress={dismiss}
                style={dialogMenuDismissSurface} />
              <View style={{position: 'absolute', ...dialogMenuPosition(menu, bodySize), overflow: 'hidden',
                borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: colors.raised}}>
                {menu.content}
              </View>
            </View>}
          </View>
        </DialogMenuContext.Provider> : scrollBody}
        {footer && <Row style={{padding: 16, justifyContent: 'flex-end', flexWrap: 'wrap', borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.divider}}>
          {/* 空白处收起菜单。操作按钮在其上层，仍直接接收第一次点击。 */}
          {menu && <Interactive testID="dialog-menu-dismiss-footer" hand={false} accessible={false} focusable={false} onPress={dismiss} style={dialogMenuDismissSurface} />}
          {footer}
        </Row>}
      </View>;
  };
  if (windowDialog) {
    return <WindowDialogPortal publish={windowDialog} priority={priority} close={close} dismissMenu={menu ? dismiss : undefined} render={renderCard} />;
  }
  return <Modal {...nativeWindow} transparent visible animationType="fade" onRequestClose={menu ? dismiss : close}>
    <View style={windows ? {alignItems: 'center', justifyContent: 'center'} : {flex: 1, backgroundColor: '#00000088', alignItems: 'center', justifyContent: 'center', padding: desktop ? 28 : 16, paddingBottom: desktop ? 28 : 16 + keyboard.bottom}}>
      {keyboard.observer}
      {!windows && menu && <Pressable accessible={false} focusable={false} onPress={dismiss} style={StyleSheet.absoluteFill} />}
      {renderCard()}
    </View>
  </Modal>;
}

export function Toggle({title, subtitle, value, enabled, busy = false, onChange, hideSubtitle = false, icon, style, dimmed = false, accessibilityHint}: {
  title: string; subtitle?: string; value: boolean; enabled: boolean; busy?: boolean; onChange: (value: boolean) => void; hideSubtitle?: boolean; icon?: IconName; style?: StyleProp<ViewStyle>;
  dimmed?: boolean; accessibilityHint?: string;
}) {
  const {colors} = useUi();
  return <Row style={[{justifyContent: 'space-between', flex: 1}, style]}>
    {icon && <View style={{width: 20, height: 20, flexShrink: 0}}><Icon name={icon} size={20} color={colors.muted} /></View>}
    <View style={{flex: 1, paddingRight: 12}}><Label weight="500" muted={dimmed}>{title}</Label>
      {!hideSubtitle && <Label size={11} muted>{enabled ? busy ? '正在应用…' : subtitle : '当前平台未提供此能力'}</Label>}</View>
    <InteractiveSwitch accessibilityLabel={title} accessibilityHint={accessibilityHint} value={value} disabled={!enabled || busy} onValueChange={onChange}
      trackColor={{false: colors.controlBorder, true: dimmed ? colors.muted : colors.accent}} thumbColor={dimmed && value ? colors.opaqueCard : '#FFFFFF'} />
  </Row>;
}

export function Divider() {
  const {colors} = useUi();
  return <View style={{height: StyleSheet.hairlineWidth, backgroundColor: colors.divider, marginVertical: 8}} />;
}

export const styles = StyleSheet.create({
  row: {flexDirection: 'row', alignItems: 'center', gap: 10},
  card: {padding: 20, borderRadius: 22, borderWidth: StyleSheet.hairlineWidth, gap: 12},
  button: {borderRadius: 12, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8},
  input: {fontFamily: bodyFontFamily, borderWidth: 1, borderRadius: 10, minHeight: 44, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14},
});
