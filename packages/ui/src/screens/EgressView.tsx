import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Clipboard, Image, StyleSheet, View} from 'react-native';
import type {ClientState} from '@nodex/contracts';
import {homeEgressIdentity, homeMeasurements, type HomeMeasurement} from '../home-egress';
import {useScopedUi} from '../context';
import {canQueryEgress, egressLocation, selectedSubscriptionGroup} from '../model';
import {Interactive, Label, Row} from '../primitives';
import {HoverTip} from '../Tooltip';
import {FLAG_IMAGES} from '../flags';
import {Icon} from '../icons';
import {egressQuality} from '../ip-quality';

const selectEgress = (state: ClientState) => ({
  status: state.core.state, mode: state.core.mode, groups: state.core.groups,
  ready: state.ready, nodes: state.core.nodes, profileId: state.core.profileId ?? state.activeProfileId,
  generation: state.core.generation, revision: state.core.revision, instanceId: state.core.instanceId,
  starting: state.busy.start, egressUnsupported: state.egressUnsupported, egressLoading: state.egressLoading,
  egressError: state.egressError,
});

/** 规则/全局查询各自当前所选出口，直连查询 DIRECT；只读探测不改业务路由。 */
export function EgressView({runtime = '—', mobileControl}: {runtime?: string; mobileControl?: React.ReactNode}) {
  const {state, client, desktop, colors, notify, nodeGroup} = useScopedUi(selectEgress);
  const [accepted, setAccepted] = useState<HomeMeasurement>();
  const [failure, setFailure] = useState<{identity: string; message: string}>();
  const {mode, status, groups, nodes, profileId, revision} = state;
  const running = status === 'running';
  const ruleGroup = useMemo(() => selectedSubscriptionGroup(groups, nodeGroup)?.name, [groups, nodeGroup]);
  const group = mode === 'direct' ? 'DIRECT' : mode === 'global' ? 'GLOBAL' : ruleGroup;
  const direct = mode === 'direct';
  const cache = direct ? homeMeasurements.direct : homeMeasurements.proxy;
  const identity = useMemo(() => direct ? 'DIRECT' : homeEgressIdentity({groups, nodes, profileId, revision}, group),
    [groups, nodes, profileId, revision, group, direct]);
  const current = useRef(identity); current.current = identity;
  const sequence = useRef(0);
  const pendingIdentity = useRef<string | undefined>(undefined);
  const canCheck = running && state.ready;
  const load = useCallback(async (force = false) => {
    if (!canCheck || !canQueryEgress(client.getState().core.state, mode, group, client.getState().egressUnsupported)) return;
    const cached = cache.get(client);
    if (!force && cached?.identity === identity && cached.expires > Date.now()) {
      pendingIdentity.current = undefined;
      setAccepted(cached);
      setFailure(undefined);
      return;
    }
    if (client.getState().egressLoading) {pendingIdentity.current = identity; return;}
    pendingIdentity.current = undefined;
    const request = ++sequence.current;
    setFailure(undefined);
    // 自动检测失败仍可正常使用 VPN。只有用户在状态卡主动重试才弹出具体错误。
    const fail = (message: string) => {
      setFailure({identity, message});
      if (force) notify(message, 'error');
    };
    try {
      // 出口查询使用独立的错误状态，不展示其他命令的全局错误。
      await client.command('loadEgress', {group, force});
      if (request !== sequence.current || current.current !== identity) return;
      const latest = client.getState();
      // 上一次原生查询尚未完成时等待该请求结束，不弹出错误提示。
      if (latest.egressErrorCode === 'EGRESS_BUSY') return;
      const result = latest.egress;
      if (latest.egressError) fail(latest.egressError);
      else if (result && result.mode === mode) {
        const expires = result.expiresAt ? Date.parse(result.expiresAt) : Date.now() + 60000;
        const measurement = {identity, result, expires};
        if (result.status === 'ok' && result.ip && expires > Date.now()) cache.set(client, measurement);
        setAccepted(measurement);
        if (result.status !== 'ok' && result.error) fail(result.error);
      }
      else if (!latest.egressLoading) fail('未取得本次出口检测结果，请重试。');
    } catch (error) {
      if (request === sequence.current && current.current === identity) fail(error instanceof Error ? error.message : '出口检测失败，请重试。');
    }
  }, [canCheck, client, identity, mode, group, cache, notify]);
  useEffect(() => {void load(); return () => {sequence.current++;};},
    [load, state.egressUnsupported, state.instanceId, state.generation]);
  useEffect(() => {
    // 旧路由的请求仍忙时不并发探测；其完成后只补查当前指纹，不依赖每秒轮询。
    if (!state.egressLoading && pendingIdentity.current === identity) void load();
  }, [state.egressLoading, identity, load]);
  useEffect(() => {
    if (!canCheck || !accepted || accepted.identity !== identity || accepted.result.status !== 'ok') return;
    const expiry = accepted.expires;
    if (!Number.isFinite(expiry)) return;
    const timer = setTimeout(() => {void load();}, Math.max(1000, expiry - Date.now() + 250));
    return () => clearTimeout(timer);
  }, [canCheck, accepted, identity, load]);
  // 切回有缓存的模式时，首帧就显示该模式的结果，不能短暂展示另一条路径的 IP。
  const measurement = accepted?.identity === identity ? accepted : cache.get(client);
  const result = measurement?.identity === identity ? measurement.result : undefined;
  const failureMessage = canCheck && !state.egressLoading ? state.egressUnsupported ? state.egressError || '当前运行服务不支持出口查询，连接状态不受影响。' : failure?.identity === identity ? failure.message : result?.error : undefined;
  const fresh = measurement && measurement.expires > Date.now();
  const ip = running && fresh && !failureMessage && result?.status === 'ok' ? result.ip : undefined;
  // 国家和城市跟随同一个出口结果；不把地区州名或节点名称当作城市补全。
  const location = ip ? egressLocation(result ? {...result, region: undefined} : undefined) : '';
  const countryCode = result?.countryCode?.trim().toUpperCase() || '';
  const flag = /^[A-Z]{2}$/.test(countryCode) && Object.prototype.hasOwnProperty.call(FLAG_IMAGES, countryCode) ? FLAG_IMAGES[countryCode] : undefined;
  const idleLabel = status === 'error' ? '连接异常' : status === 'starting' || state.starting ? '正在连接…' :
    status === 'stopping' ? '正在断开…' : '准备好连接了吗';
  const quality = egressQuality(ip ? result : undefined);
  const qualityColor = quality.level === 'good' ? colors.positive : quality.level === 'risky' ? colors.warning : colors.muted;
  const details = ip && <Row style={{gap: 6, flexWrap: 'wrap'}}>
    {!!location && <Label size={desktop ? 11 : 12} muted style={{flexShrink: 1}}>{location}</Label>}
    <View style={{paddingHorizontal: 9, paddingVertical: 3, borderRadius: 8, backgroundColor: colors.raised}}><Label size={10} muted>{quality.type}</Label></View>
    <HoverTip text={quality.details}>
      <View style={{paddingHorizontal: 9, paddingVertical: 3, borderRadius: 8, backgroundColor: colors.raised}}><Label size={10} style={{color: qualityColor}}>{quality.label}</Label></View>
    </HoverTip>
  </Row>;
  const addressRow = <Row style={{alignItems: 'center', gap: 10}}>
    {ip && <View style={{width: desktop ? 52 : 32, height: desktop ? 52 : 32, flexShrink: 0,
      ...(desktop ? {} : {borderRadius: 9, backgroundColor: colors.raised}), justifyContent: 'center', alignItems: 'center'}}>
      {/* 与节点名称共用本地国旗，Windows 不依赖缺少区域旗帜的系统字体。 */}
      {flag ? <Image source={flag} accessibilityLabel={location || '出口国家或地区'} style={{width: desktop ? 52 : 30, height: desktop ? 52 : 30}} resizeMode="contain" /> : <Icon name="globe" size={22} color={colors.muted} />}
    </View>}
    <View style={{flex: 1, minWidth: 0, gap: 6}}>
      {!desktop && ip && ip.includes(':') && ip.length > 16 ?
        /* 地址按冒号分组换行；复制、读屏使用完整的原始字符串。 */
        <Interactive accessibilityRole="button" accessibilityLabel={ip} accessibilityHint="点击复制出口 IP"
          onPress={() => Clipboard.setString(ip)} style={{flexDirection: 'row', flexWrap: 'wrap'}}>
          {ip.match(/[^:]*:|[^:]+$/g)?.map((part, index) => <Label key={index} size={16} weight="600">{part}</Label>)}
        </Interactive> :
        <Label size={desktop ? 25 : 18} weight="600" style={{minWidth: 0, flexShrink: 1}}>{ip || (!running ? idleLabel : state.egressUnsupported ? '暂不支持出口查询' : state.egressLoading ? '正在检测出口…' : failureMessage ? '出口检测失败' : '出口暂不可用')}</Label>}
      {!!failureMessage && !state.egressUnsupported && <Interactive accessibilityRole="button" accessibilityLabel="重试出口检测" onPress={() => {void load(true);}}
        style={{alignSelf: 'flex-start', justifyContent: 'center', minHeight: desktop ? 28 : 44}}>
        <Label size={12} style={{color: colors.accentText}}>重新检测</Label>
      </Interactive>}
      {desktop && details}
    </View>
  </Row>;
  return <View style={{gap: 14, width: '100%', flex: desktop ? 1 : undefined, justifyContent: 'space-between'}}>
    {desktop ? addressRow : <Row style={{gap: 10, alignItems: 'center'}}>
      {/* 地址和地区标签共用左栏，可按可用宽度换行；运行时长与组织仍占满下方整行。 */}
      <View style={{flex: 1, minWidth: 0, gap: 7}}>
        {addressRow}
        {details}
      </View>
      {mobileControl}
    </Row>}
    <Row style={{gap: 20, alignItems: 'flex-start', ...(!desktop && {borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border, paddingTop: 10})}}>
      <View style={{gap: 2, flexShrink: 0}}><Label size={10} muted>运行时长</Label><Label size={11}>{runtime}</Label></View>
      <View style={{flex: 1, minWidth: 0, gap: 2}}><Label size={10} muted>组织</Label><Label size={11} weight="600" lines={2}>{ip && (result?.organization || result?.quality?.organization) || '未提供'}</Label></View>
    </Row>
  </View>;
}
