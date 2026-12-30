import React, {useCallback, useEffect, useRef, useState} from 'react';
import {Image, View, type GestureResponderEvent} from 'react-native';
import {DEFAULT_APPEARANCE, DEFAULT_BACKGROUND_FIT, type BackgroundFit, type ClientState} from '@nodex/contracts';
import {useScopedUi} from '../context';
import {hexToHsv, hsvToHex} from '../color';
import {Button, ButtonGroup, Card, Field, Label, Row, handTarget} from '../primitives';
import {FieldLabel} from '../Tooltip';
import {defaultAccentColor} from '../theme';

const HEX_COLOR = /^#[\da-f]{6}$/i;
const backgroundFitOptions: ReadonlyArray<{value: BackgroundFit; label: string}> = [
  {value: 'cover', label: '裁切铺满'},
  {value: 'contain', label: '完整显示'},
  {value: 'stretch', label: '拉伸铺满'},
  {value: 'repeat', label: '平铺'},
];

/** 同一次拖动保留 HSV；纯黑或灰色转换为 RGB 后无法还原原先选择的色相。 */
const ColorWheel = React.memo(function ColorWheel({color, change, commit}: {color: string; change: (value: string, start: boolean) => void; commit: (value: string) => void}) {
  const size = 208;
  const [hsv, setHsv] = useState(hexToHsv(color));
  const hsvRef = useRef(hsv); hsvRef.current = hsv;
  useEffect(() => {
    if (HEX_COLOR.test(color) && hsvToHex(hsvRef.current) !== color.toUpperCase()) {
      hsvRef.current = hexToHsv(color); setHsv(hsvRef.current);
    }
  }, [color]);
  function point({nativeEvent: {locationX: x, locationY: y}}: GestureResponderEvent, start: boolean) {
    const dx = (x - size / 2) / (size / 2), dy = (y - size / 2) / (size / 2);
    const next = {...hsvRef.current, h: (Math.atan2(-dy, dx) * 180 / Math.PI + 360) % 360, s: Math.min(1, Math.hypot(dx, dy))};
    hsvRef.current = next; setHsv(next); change(hsvToHex(next), start);
  }
  const finish = () => commit(hsvToHex(hsvRef.current));
  const angle = hsv.h * Math.PI / 180;
  return <View style={{gap: 14, alignItems: 'flex-start'}}>
    <View accessibilityLabel="主题色色盘" onStartShouldSetResponder={() => true} onResponderGrant={event => point(event, true)}
      onResponderMove={event => point(event, false)} onResponderRelease={finish} onResponderTerminate={finish} onResponderTerminationRequest={() => false}
      {...handTarget({width: size, height: size})}>
      <View pointerEvents="none"><Image source={require('../assets/color-wheel.png')} style={{width: size, height: size}} /></View>
      <View pointerEvents="none" style={{position: 'absolute', left: size / 2 + Math.cos(angle) * hsv.s * (size / 2 - 2) - 7,
        top: size / 2 - Math.sin(angle) * hsv.s * (size / 2 - 2) - 7, width: 14, height: 14, borderWidth: 2, borderColor: '#FFFFFF', borderRadius: 7, backgroundColor: hsvToHex(hsv)}} />
    </View>
    <Label size={12} muted>亮度</Label>
    <AdjustBar value={hsv.v} colors={Array.from({length: 32}, (_, index) => hsvToHex({...hsv, v: index / 31}))} change={(value, start) => {
      const next = {...hsvRef.current, v: value}; hsvRef.current = next; setHsv(next); change(hsvToHex(next), start);
    }} commit={v => commit(hsvToHex({...hsvRef.current, v}))} />
  </View>;
});

/** 滑块支持键盘辅助操作，步长为 5%。 */
function AdjustBar({value, change, commit, colors}: {value: number; change: (value: number, start: boolean) => void; commit: (value: number) => void; colors: string[]}) {
  const width = useRef(208), last = useRef(value);
  const select = ({nativeEvent: {locationX}}: GestureResponderEvent, start: boolean) => {
    last.current = Math.max(0, Math.min(1, locationX / width.current)); change(last.current, start);
  };
  const finish = () => commit(last.current);
  return <View accessible accessibilityRole="adjustable" accessibilityLabel="调整比例" accessibilityValue={{min: 0, max: 100, now: Math.round(value * 100)}}
    accessibilityActions={[{name: 'increment'}, {name: 'decrement'}]} onAccessibilityAction={event => {
      const next = Math.max(0, Math.min(1, value + (event.nativeEvent.actionName === 'increment' ? .05 : -.05)));
      change(next, true); commit(next);
    }}
    onStartShouldSetResponder={() => true} onResponderGrant={event => select(event, true)} onResponderMove={event => select(event, false)}
    onResponderRelease={finish} onResponderTerminate={finish} onResponderTerminationRequest={() => false}
    onLayout={event => {width.current = event.nativeEvent.layout.width;}}
    {...handTarget({width: 208, height: 38, justifyContent: 'center'})}>
    <View pointerEvents="none" style={{height: 12, borderRadius: 6, flexDirection: 'row', overflow: 'hidden'}}>{colors.map((color, index) => <View key={index} style={{flex: 1, backgroundColor: color}} />)}</View>
    <View pointerEvents="none" style={{position: 'absolute', left: Math.max(0, Math.min(width.current - 16, value * (width.current - 16))), width: 16, height: 20, borderRadius: 6, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#8A8A8A'}} />
  </View>;
}

const appearanceState = (state: ClientState) => ({theme: state.theme, appearance: state.appearance, busy: state.busy});

export function AppearanceScreen() {
  const {client, state, colors, desktop, run, notify} = useScopedUi(appearanceState);
  const [draft, setDraft] = useState<string>();
  const color = draft ?? colors.accent;
  const gesture = useRef<string | undefined>(undefined);
  const queued = useRef<{value: string | null} | undefined>(undefined);
  const [opacity, setOpacity] = useState(state.appearance?.backgroundOpacity ?? DEFAULT_APPEARANCE.backgroundOpacity);
  const persist = useCallback((value: string | null) => {
    const latest = queued.current ? queued.current.value : client.getState().appearance?.accentColor ?? null;
    if (value === latest) return;
    const request = {value}; queued.current = request;
    void run('setAppearance', {patch: {accentColor: value}}).finally(() => {
      if (queued.current === request) queued.current = undefined;
    });
  }, [client, run]);
  const preview = (value: string, start: boolean) => {
    // 单击即生效；连续拖动只预览中间帧，松手或直接离页时提交最后一个颜色。
    if (start) persist(value);
    gesture.current = value; setDraft(value);
  };
  const select = (value: string | null) => {
    gesture.current = undefined; setDraft(undefined); persist(value);
  };
  useEffect(() => () => {if (gesture.current !== undefined) persist(gesture.current);}, [persist]);
  return <View style={{gap: 14}}>
    <Card><FieldLabel icon="general" title="明暗模式" description="跟随系统可自动切换明亮与暗黑模式；主题色保持当前选择。" />
      <ButtonGroup options={[{value: 'light', label: '明亮'}, {value: 'dark', label: '暗黑'}, {value: 'system', label: '跟随系统'}]}
        value={state.theme} onChange={theme => {void run('setTheme', {theme});}} />
    </Card>
    <Card><FieldLabel icon="palette" title="主题色" description="色盘选择色相与饱和度，亮度条调整深浅。主题色用于选中项、按钮、开关和高亮文字。" />
      <View style={{flexDirection: desktop ? 'row' : 'column', flexWrap: desktop ? 'wrap' : 'nowrap', gap: desktop ? 24 : 12, alignItems: desktop ? 'flex-start' : 'stretch'}}><ColorWheel color={color} change={preview} commit={select} />
        <View style={{gap: 10, minWidth: 0, flexDirection: desktop ? 'column' : 'row', alignItems: desktop ? 'stretch' : 'flex-end', flexWrap: 'wrap'}}><View accessibilityElementsHidden style={{width: desktop ? 68 : 32, height: desktop ? 68 : 38, borderRadius: desktop ? 18 : 9, backgroundColor: HEX_COLOR.test(color) ? color : colors.accent, borderWidth: 1, borderColor: colors.border}} />
          <View style={{minWidth: desktop ? 160 : 88, flexGrow: desktop ? 0 : 1}}>
          <Field label="颜色值" value={draft ?? state.appearance?.accentColor ?? ''} placeholder={defaultAccentColor(desktop)} maxLength={7} onChangeText={value => {
            if (HEX_COLOR.test(value)) select(value.toUpperCase()); else setDraft(value);
          }} onBlur={() => {
            if (draft === '') select(null);
            else if (!HEX_COLOR.test(color)) {setDraft(undefined); notify('请输入完整的六位主题色，例如 #2F80FF。', 'warning');}
          }} />
          </View>
          <Button title="恢复默认色" secondary compact onPress={() => select(null)} />
        </View></View>
    </Card>
    <Card><FieldLabel icon="eye" title="背景图片" description="从文件中选择图片，Nodex 会将副本自动保存到当前账户的配置目录。移动或删除原图后仍可使用。" />
      <Row style={{flexWrap: 'wrap'}}><Button title="选择图片" secondary compact busy={state.busy.pickBackground} onPress={() => {void run('pickBackground');}} />
        {state.appearance?.background && <Button title="移除图片" secondary compact onPress={() => {void run('setAppearance', {patch: {background: null}});}} />}
      </Row>
      {state.appearance?.background && <>
        <Label size={12} muted>{state.appearance.background.name || '已设置背景图片'}</Label>
        <FieldLabel title="铺设方式" description="裁切铺满和完整显示都保留原比例。拉伸铺满按窗口宽高缩放。平铺重复排列图片。" />
        <ButtonGroup options={backgroundFitOptions} stretch={!desktop} value={state.appearance.backgroundFit ?? DEFAULT_BACKGROUND_FIT} onChange={value => {
          const option = backgroundFitOptions.find(item => item.value === value);
          if (option) void run('setAppearance', {patch: {backgroundFit: option.value}});
        }} />
      </>}
      <FieldLabel title={`组件透明度 · ${Math.round((1 - opacity) * 100)}%`} description="调整卡片、控件、菜单栏和弹窗的底色与边框。0% 为不透明，100% 为完全透明。" />
      <AdjustBar value={1 - opacity} change={value => setOpacity(1 - value)} commit={value => {void run('setAppearance', {patch: {backgroundOpacity: 1 - value}});}} colors={Array.from({length: 24}, (_, index) => index % 2 ? colors.opaqueRaised : colors.opaqueCard)} />
    </Card>
  </View>;
}
