import React, {memo, useCallback, useEffect, useRef, useState} from 'react';
import {ActivityIndicator, Image, Platform, ScrollView, StyleSheet, View} from 'react-native';
import {CLIENT_LIMITS, type ClientState, type ServiceCheck, type ServiceID, type ServiceSettings} from '@nodex/contracts';
import {useClientSlice, useUi, useUiActions, useVisualUi} from '../context';
import {Icon} from '../icons';
import {FLAG_IMAGES} from '../flags';
import {HoverTip} from '../Tooltip';
import {ServiceBolt, ServiceIcon} from '../ServiceIcon';
import {Button, Card, IconButton, Interactive, Label, Row} from '../primitives';
import {enabledServices, SERVICE_LABELS, serviceStatus, serviceSummary} from '../service-status';
import {ServiceOrderList} from './ServiceOrderList';

function CheckButton({label, onPress, busy, disabled}: {label: string; onPress: () => void; busy: boolean; disabled: boolean}) {
  const {colors} = useVisualUi();
  return <HoverTip text={label}><Interactive accessibilityRole="button" accessibilityLabel={label} accessibilityState={{disabled, busy}} disabled={disabled} onPress={onPress}
    style={({pressed}) => ({width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 10, backgroundColor: pressed ? colors.raised : 'transparent', opacity: disabled && !busy ? .45 : 1})}>
    {busy ? <ActivityIndicator size="small" color={colors.muted} /> : <ServiceBolt color={colors.muted} />}
  </Interactive></HoverTip>;
}

/** 首页只自动检测当前展示的服务，打开详情不会触发其余服务的检测。 */
export function ServiceStatusCard() {
  const {state, colors, desktop, contentWidth, navigate, run} = useUi();
  const settingsReady = !!state.serviceSettings;
  const attempted = useRef('');
  const settingsStarted = useRef(false);
  useEffect(() => {
    if (state.serviceSettings) return;
    if (settingsStarted.current) return;
    settingsStarted.current = true;
    // client 只有读取成功才发布 serviceSettings；失败不能抢先按默认顺序检测。
    void run('loadServiceSettings');
  }, [run, state.serviceSettings]);
  const names = enabledServices(state.serviceSettings).slice(0, CLIENT_LIMITS.homeServiceCount);
  const namesKey = names.join(',');
  const checks = state.serviceChecks ?? [];
  const checking = state.serviceChecking ?? [];
  const anyChecking = state.busy.checkServices === true;
  const identity = JSON.stringify([state.core.instanceId, state.core.generation, state.core.revision, state.core.state, state.core.mode,
    state.core.groups.map(group => [group.name, group.now]), namesKey]);
  const running = state.coreObserved !== false && state.core.state === 'running';
  useEffect(() => {
    if (!settingsReady || !running || anyChecking || attempted.current === identity) return;
    attempted.current = identity;
    const missing = names.filter(name => !checks.some(check => check.name === name));
    if (missing.length) void run('checkServices', {names: missing});
  }, [settingsReady, running, anyChecking, identity, namesKey, checks, run]);
  const summary = serviceSummary(names, checks, checking);
  const columns = 2;
  const rows = Array.from({length: Math.ceil(names.length / columns)}, (_, i) => names.slice(i * columns, (i + 1) * columns));
  // 四列时与相邻卡片等宽；堆叠时按内容决定高度。标题和汇总可以换行，服务列表保留两行的实际高度。
  return <Card style={{flex: desktop && contentWidth >= 880 ? 1 : undefined, minHeight: 165, gap: 6}}>
    <Row style={{gap: 4}}>
      <Row style={{flex: 1, flexWrap: 'wrap', columnGap: 6, rowGap: 2, justifyContent: 'space-between'}}>
        <Row style={{gap: 7}}><Icon name="shield" size={18} color={colors.muted} /><Label size={13} muted>服务状态</Label></Row>
        {summary && <View style={{paddingHorizontal: 7, paddingVertical: 2, borderRadius: 10, backgroundColor: colors.raised}}><Label size={10} weight="600" style={{color: colors[summary.tone]}}>{summary.label}</Label></View>}
      </Row>
      <Row style={{gap: 1}}>
        <CheckButton label="重新检测首页服务" busy={names.some(name => checking.includes(name))} disabled={!running || anyChecking || !settingsReady} onPress={() => {void run('checkServices', {names, force: true});}} />
        <IconButton icon="chevron" label="打开服务状态" onPress={() => navigate('services')} />
      </Row>
    </Row>
    <View style={{marginTop: 'auto', gap: 7}}>{rows.map((row, index) => <Row key={index} style={{gap: 7}}>
      {row.map(name => {
        const check = checks.find(item => item.name === name);
        const loading = checking.includes(name);
        const status = serviceStatus(check, loading);
        const label = SERVICE_LABELS[name];
        return <View key={name} style={{flex: 1, minWidth: 0}}><HoverTip text={`${label} · ${status.label}`}><View accessibilityLabel={`${label} ${status.label}`} style={{minHeight: 40, paddingHorizontal: 7, paddingVertical: 5, flexDirection: 'row', alignItems: 'center', gap: 7, borderRadius: 12, backgroundColor: colors.raised}}>
          <ServiceIcon name={name} size={28} background={colors.card} dot={check && !loading ? colors[status.tone] : undefined} />
          {loading ? <ActivityIndicator size="small" color={colors.muted} /> : <Label size={11} lines={1} style={{color: status.tone === 'positive' ? colors.muted : colors[status.tone], flexShrink: 1}}>{status.label}</Label>}
        </View></HoverTip></View>;
      })}
    </Row>)}</View>
  </Card>;
}

function ServiceAddress({check}: {check?: ServiceCheck}) {
  const {colors} = useVisualUi();
  // 只展示这一项实际路由所得的出口。主页面的出口或节点入口均不能代替它。
  const country = (check?.countryCode || check?.region)?.trim().toUpperCase();
  // 出口 IP 尚未查到时保留服务自身判定的地区。
  const flag = country && /^[A-Z]{2}$/.test(country) && Object.prototype.hasOwnProperty.call(FLAG_IMAGES, country) ? FLAG_IMAGES[country] : undefined;
  return <Row style={{gap: 5, minHeight: 19}}>
    {flag && <Image accessible={false} source={flag} resizeMode="contain" style={{width: 17, height: 13}} />}
    <Label size={12} lines={1} muted style={{color: check?.ip ? colors.positive : colors.muted, flexShrink: 1}}>{check?.ip || check?.chains?.[0] || '—'}</Label>
  </Row>;
}

const ServiceRow = memo(function ServiceRow({name, check, checking, blocked}: {name: ServiceID; check?: ServiceCheck; checking: boolean; blocked: boolean}) {
  const {colors} = useVisualUi();
  const {run} = useUiActions();
  const status = serviceStatus(check, checking);
  const label = SERVICE_LABELS[name];
  return <HoverTip text={check?.message || `${label} · ${status.label}`}><Interactive accessibilityRole="button" accessibilityLabel={`检测 ${label}`} disabled={blocked}
    accessibilityState={{disabled: blocked, busy: checking}} onPress={() => {void run('checkServices', {names: [name], force: true});}}
    style={({pressed}) => ({minHeight: 72, paddingVertical: 12, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 12, borderBottomWidth: .5, borderBottomColor: colors.border, backgroundColor: pressed ? colors.raised : colors.card})}>
    <ServiceIcon name={name} size={40} dot={check || checking ? colors[status.tone] : undefined} />
    <View style={{flex: 1, minWidth: 0, gap: 1}}><Label size={15} lines={1}>{label}</Label>{checking ? <View style={{height: 19, width: 88, borderRadius: 5, backgroundColor: colors.raised}} /> : <ServiceAddress check={check} />}</View>
    <View style={{maxWidth: '45%', alignItems: 'flex-end'}}>{checking ? <ActivityIndicator size="small" color={colors.muted} /> : <Label size={12} lines={2} weight="500" style={{color: status.tone === 'positive' ? colors.muted : colors[status.tone], textAlign: 'right'}}>{status.label}</Label>}</View>
  </Interactive></HoverTip>;
});

interface ServiceDrawerProps {
  managing: boolean;
  onManage: () => void;
  onBack: () => void;
  onDismiss: () => void;
}

type ServiceDrawerState = Pick<ClientState, 'serviceSettings' | 'serviceChecks' | 'serviceChecking' | 'serviceCheckError'>
  & {running?: boolean; anyChecking?: boolean};

// 管理页只关心服务设置。检测期间逐条到达的结果不应打断拖动排序。
const selectServiceOrder = (state: ClientState): ServiceDrawerState => ({serviceSettings: state.serviceSettings});
const selectServiceStatus = (state: ClientState): ServiceDrawerState => ({
  serviceSettings: state.serviceSettings,
  serviceChecks: state.serviceChecks,
  serviceChecking: state.serviceChecking,
  serviceCheckError: state.serviceCheckError,
  running: state.coreObserved !== false && state.core.state === 'running',
  anyChecking: state.busy.checkServices === true,
});

/** 首次读取与首页共用同一请求。仅在读取失败后允许重试，避免用默认值覆盖已有设置。 */
function ServiceSettingsLoader() {
  const {colors} = useVisualUi();
  const {run} = useUiActions();
  const [attempt, setAttempt] = useState(0);
  const [finished, setFinished] = useState(-1);
  useEffect(() => {
    let mounted = true;
    void run('loadServiceSettings').finally(() => {if (mounted) setFinished(attempt);});
    return () => {mounted = false;};
  }, [run, attempt]);
  return <View style={{alignItems: 'center', padding: 20}}>
    {finished === attempt ? <Button title="重新读取服务设置" secondary onPress={() => setAttempt(previous => previous + 1)} />
      : <ActivityIndicator color={colors.accent} />}
  </View>;
}

/** 状态和管理共用一个抽屉，保持首页位置及检测状态。设置在切换开关或完成拖动时写入。 */
export const ServiceDrawer = memo(function ServiceDrawer({managing, onManage, onBack, onDismiss}: ServiceDrawerProps) {
  const {colors, desktop} = useVisualUi();
  const {client, run, notify} = useUiActions();
  const {serviceSettings, serviceChecks, serviceChecking, serviceCheckError, running = false, anyChecking = false}
    = useClientSlice(client, managing ? selectServiceOrder : selectServiceStatus);
  const backButton = useRef<View>(null);
  useEffect(() => {
    if (!desktop) return;
    const frame = requestAnimationFrame(() => backButton.current?.focus?.());
    return () => cancelAnimationFrame(frame);
  }, [desktop, managing]);
  const names = enabledServices(serviceSettings);
  const checking = serviceChecking ?? [];
  const save = useCallback((update: (previous: ServiceSettings) => ServiceSettings) => {
    // 连续操作时以控制器中最新的顺序为准，避免旧渲染覆盖刚切换的开关。
    const current = client.getState().serviceSettings;
    if (!current) return;
    const next = update(current);
    if (next === current) return;
    void client.command('saveServiceSettings', {order: next.order, disabled: next.disabled}).catch(error => {
      notify(error instanceof Error ? error.message : '保存服务设置失败', 'error');
    });
  }, [client, notify]);
  const keyboard = Platform.OS === 'windows' ? {
    keyDownEvents: [{code: 'Escape', handledEventPhase: 3}],
    onKeyDown: (event: {nativeEvent: {key: string; code?: string}; stopPropagation(): void}) => {
      if ((event.nativeEvent.code || event.nativeEvent.key) === 'Escape') {event.stopPropagation(); onBack();}
    },
  } : {};
  return <View style={[StyleSheet.absoluteFill, {alignItems: 'flex-end'}]} accessibilityViewIsModal>
    <Interactive testID="service-drawer-backdrop" hand={false} accessibilityRole="button" accessibilityLabel="关闭服务抽屉" focusable={false}
      onPress={onDismiss} style={[StyleSheet.absoluteFill, {backgroundColor: 'rgba(0,0,0,0.62)'}]} />
    <View testID="service-drawer" {...keyboard} style={{width: '100%', maxWidth: 554, height: '100%', paddingHorizontal: 16, backgroundColor: colors.card}}>
      <Row style={{minHeight: 62, gap: 8}}>
        <Interactive viewRef={backButton} accessibilityRole="button" accessibilityLabel={managing ? '返回服务状态' : '关闭服务状态'} onPress={onBack}
          style={({pressed}) => ({width: 44, height: 44, borderRadius: 11, backgroundColor: pressed ? colors.raised : 'transparent', alignItems: 'center', justifyContent: 'center'})}>
          <Icon name={managing ? 'back' : 'close'} size={20} color={colors.text} />
        </Interactive>
        <Label size={22} weight="700" style={{flex: 1}}>{managing ? '管理服务' : '服务状态'}</Label>
        {!managing && <Row style={{gap: 2}}>
          <CheckButton label="检测全部服务" busy={anyChecking} disabled={!running || anyChecking || !serviceSettings} onPress={() => {void run('checkServices', {names, force: true});}} />
          <IconButton icon="settings" label="服务设置" onPress={onManage} />
        </Row>}
      </Row>
      {managing ? serviceSettings ? <ServiceOrderList settings={serviceSettings} onChange={save} />
        : <ServiceSettingsLoader />
        : <>
          {!running && <Label size={12} muted style={{marginBottom: 8}}>连接后可检测服务状态</Label>}
          {serviceCheckError && <Label size={12} style={{color: colors.negative, marginBottom: 8}}>{serviceCheckError}</Label>}
          <ScrollView style={{flex: 1, minHeight: 0}} contentContainerStyle={{paddingBottom: 16}}>
            <View style={{borderRadius: 20, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border}}>{names.map(name => <ServiceRow key={name} name={name}
              check={serviceChecks?.find(item => item.name === name)} checking={checking.includes(name)} blocked={!running || anyChecking || !serviceSettings} />)}</View>
          </ScrollView>
        </>}
    </View>
  </View>;
});
