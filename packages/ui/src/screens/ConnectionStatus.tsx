import React, {useEffect, useMemo, useRef, useState} from 'react';
import {AccessibilityInfo, ActivityIndicator, Animated, Easing, Image, View} from 'react-native';
import type {ClientState} from '@nodex/contracts';
import {useScopedUi} from '../context';
import {ConnectionGlyph, Icon} from '../icons';
import {connectionAction, coreObservationLabel, CORE_LABELS, duration} from '../model';
import {Card, Interactive, Label, Row} from '../primitives';
import {HoverTip} from '../Tooltip';
import {EgressView} from './EgressView';

const powerTransitionMs = 450;
const mobileCardPadding = 16;
const mobilePowerInset = 7;
const backdropSource = require('../assets/connection/backdrop.png');

function selectConnection(state: ClientState) {
  return {
    status: state.core.state, startedAt: state.core.startedAt, lastError: state.core.lastError,
    observed: state.coreObserved === true, checking: !!(state.coreLoading || state.busy.refreshSnapshot),
    starting: !!state.busy.start, stopping: !!state.busy.stop, readError: state.coreError,
    profile: state.profiles.find(item => item.id === state.activeProfileId),
  };
}

/** 背景与按钮用同一条原生动画。反向操作会从当前位置折返，无需等待上一段动效。 */
function usePowerMotion(engaged: boolean) {
  const [reduceMotion, setReduceMotion] = useState(true);
  const [progress] = useState(() => new Animated.Value(engaged ? 1 : 0));
  const target = useRef(engaged);
  useEffect(() => {
    let readInitial = true;
    const listener = AccessibilityInfo.addEventListener('reduceMotionChanged', value => {
      readInitial = false;
      setReduceMotion(value);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then(value => {
      if (readInitial) setReduceMotion(value);
    }, () => {if (readInitial) setReduceMotion(false);});
    return () => {readInitial = false; listener.remove();};
  }, []);
  useEffect(() => {
    const changed = target.current !== engaged;
    target.current = engaged;
    if (reduceMotion) {progress.setValue(engaged ? 1 : 0); return;}
    if (!changed) return;
    const animation = Animated.timing(progress, {toValue: engaged ? 1 : 0, duration: powerTransitionMs,
      easing: Easing.out(Easing.cubic), useNativeDriver: true, isInteraction: false});
    animation.start();
    return () => animation.stop();
  }, [engaged, progress, reduceMotion]);

  // 保持插值节点稳定；每秒的运行时长刷新不重建动画图。
  const transforms = useMemo(() => ({
    backdrop: [{rotate: progress.interpolate({inputRange: [0, 1], outputRange: ['0deg', '30deg']})},
      {scale: progress.interpolate({inputRange: [0, 1], outputRange: [1, 1.12]})}],
    glyph: [{rotate: progress.interpolate({inputRange: [0, 0.5, 1], outputRange: ['0deg', '40deg', '0deg']})},
      {scale: progress.interpolate({inputRange: [0, 0.5, 1], outputRange: [1, 0.84, 1]})}],
  }), [progress]);
  return {transforms, reduceMotion};
}

export function ConnectionStatus() {
  const {state, colors, desktop, navigate, run, notify} = useScopedUi(selectConnection);
  const [now, setNow] = useState(Date.now());
  const {status, observed, checking, profile, lastError} = state;
  const running = observed && status === 'running';
  useEffect(() => {if (observed && status === 'error' && lastError) notify(lastError, 'error');}, [observed, status, lastError, notify]);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);

  // 按钮在命令入队时提供反馈，状态颜色与运行时长以内核状态为准。
  const starting = status === 'starting' || (state.starting && !running);
  const stopping = status === 'stopping' || (state.stopping && running);
  const waiting = observed ? starting || stopping : checking;
  const motion = usePowerMotion(observed && (starting || (running && !stopping)));
  const [showProgress, setShowProgress] = useState(false);
  useEffect(() => {
    if (!waiting) {setShowProgress(false); return;}
    // 快速响应时直接从旋转动画切换到结果，延迟计时仅控制进度环的显示。
    // 命令提交、状态回执和后续操作不受显示计时器影响。
    const timer = setTimeout(() => setShowProgress(true), motion.reduceMotion ? 120 : powerTransitionMs);
    return () => clearTimeout(timer);
  }, [waiting, motion.reduceMotion]);
  const observation = coreObservationLabel(observed, checking, state.readError);
  const statusLabel = starting ? CORE_LABELS.starting : stopping ? CORE_LABELS.stopping : CORE_LABELS[status];
  const statusPositive = running && !stopping && !state.readError;
  const badgeLabel = !observed || state.readError ? coreObservationLabel(false, checking, state.readError)
    : statusPositive ? '已运行' : status === 'stopped' && !starting ? '未运行' : statusLabel;
  const actionLabel = !observed ? checking ? '正在读取连接状态' : '点击读取连接状态' : waiting ? statusLabel : running ? '点击关闭' : '点击开启';
  const action = () => {
    if (waiting) return;
    const next = connectionAction(status, !!profile, observed);
    if (next === 'profiles') navigate('profiles'); else void run(next);
  };
  // 正在断开期间保留已运行的外观；收到已停止的状态后再切回播放图标。
  const showPower = running || (observed && status === 'stopping');
  const powerColor = !observed ? colors.raised : showPower ? '#2C9B5C' : '#DF4E4E';
  const ink = observed ? '#FFFFFF' : colors.muted;
  const controlSize = desktop ? 92 : 70;
  const haloSize = desktop ? 122 : 88;
  const controlWidth = desktop ? 132 : haloSize;
  const controlHeight = desktop ? 140 : haloSize;
  const backdropSize = desktop ? 256 : 184;
  const backdropTransform = motion.reduceMotion ? undefined : motion.transforms.backdrop;
  const mobileBackdropOffset = mobileCardPadding + (haloSize - backdropSize) / 2;
  const control = <View style={{flexShrink: 0, width: controlWidth, height: controlHeight,
    alignSelf: desktop ? undefined : 'flex-start', marginRight: desktop ? 0 : mobilePowerInset, alignItems: 'center', justifyContent: 'center'}}>
    {/* 用按钮圆心上的零尺寸容器做旋转轴，避免桌面图像层按左上角旋转时带着整张图偏移。 */}
    {desktop && <Animated.View pointerEvents="none" style={{position: 'absolute', width: 0, height: 0,
      left: controlWidth / 2, top: controlHeight / 2, opacity: .65, transform: backdropTransform}}>
      <Image accessible={false} source={backdropSource} resizeMode="contain" style={{position: 'absolute',
        left: -backdropSize / 2, top: -backdropSize / 2, width: backdropSize, height: backdropSize, tintColor: colors.raised}} />
    </Animated.View>}
    <View pointerEvents="none" style={{position: 'absolute', width: haloSize, height: haloSize,
      left: (controlWidth - haloSize) / 2, top: (controlHeight - haloSize) / 2, borderRadius: haloSize / 2, backgroundColor: powerColor, opacity: .10}} />
    <HoverTip text={actionLabel}><Interactive accessibilityRole="button" accessibilityLabel={actionLabel} accessibilityState={{disabled: waiting, busy: waiting}} disabled={waiting} onPress={action}
      style={({pressed}) => ({width: controlSize, height: controlSize, borderRadius: controlSize / 2, backgroundColor: powerColor,
        justifyContent: 'center', alignItems: 'center', opacity: pressed ? .84 : 1})}>
      <Animated.View pointerEvents="none" style={{transform: motion.reduceMotion ? undefined : motion.transforms.glyph, alignItems: 'center', justifyContent: 'center'}}>
        {/* 进度环只在等待真实结果期间显示；系统减少动态效果时，关闭额外的背景和图标旋转。 */}
        {waiting && showProgress ? <ActivityIndicator size={desktop ? 'large' : 'small'} color={ink} /> :
          <ConnectionGlyph name={observed && !showPower ? 'play' : 'power'} size={desktop ? 40 : 34} color={ink} />}
      </Animated.View>
    </Interactive></HoverTip>
  </View>;
  return <Card style={{minHeight: desktop ? 180 : undefined, flex: desktop ? 1 : undefined, overflow: 'hidden', ...(!desktop && {padding: mobileCardPadding, gap: 10})}}>
    {!desktop && <View pointerEvents="none" style={{position: 'absolute', width: backdropSize, height: backdropSize,
      right: mobileBackdropOffset + mobilePowerInset, top: mobileBackdropOffset, opacity: .65}}>
      <Animated.Image accessible={false} source={backdropSource} resizeMode="contain"
        style={{width: '100%', height: '100%', tintColor: colors.raised, transform: backdropTransform}} />
    </View>}
    {!desktop && running ? <EgressView runtime={duration(state.startedAt, now)} mobileControl={control} /> :
    <Row style={{flex: desktop ? 1 : undefined, minWidth: 0, alignItems: 'center', justifyContent: 'space-between', gap: desktop ? 16 : 10}}>
      <View style={{flex: 1, minWidth: 0, alignItems: 'flex-start', gap: desktop ? 8 : 6, alignSelf: desktop ? 'stretch' : undefined,
        zIndex: desktop ? 1 : undefined}}>
        {desktop && <Row style={{gap: 6}}>
          <Icon name="activity" size={16} color={colors.muted} />
          <Label size={12} weight="600" muted>状态</Label>
          <View style={{borderRadius: 10, paddingHorizontal: 9, paddingVertical: 2, backgroundColor: statusPositive ? colors.positive + '22' : colors.raised}}>
            <Label size={11} weight="600" style={{color: statusPositive ? colors.positive : colors.muted}}>{badgeLabel}</Label>
          </View>
        </Row>}
        {!observed ? <Label muted>{observation}</Label> : !desktop && !running ? <View style={{gap: 8}}>
          <Row style={{gap: 6}}><View style={{width: 7, height: 7, borderRadius: 4, backgroundColor: colors.muted}} /><Label size={12} muted>{statusLabel}</Label></Row>
          <Label size={23} weight="600" lines={2}>{profile?.name || '添加订阅'}</Label>
        </View> : <EgressView runtime={running ? duration(state.startedAt, now) : '—'} />}
      </View>
      {control}
    </Row>}
    {!observed && <Label size={11} muted>运行时长 —</Label>}
  </Card>;
}
