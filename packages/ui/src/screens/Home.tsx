import React, {useEffect, useState} from 'react';
import {Clipboard, ScrollView, StyleSheet, useWindowDimensions, View} from 'react-native';
import {Icon, type IconName} from '../icons';
import {useUi, useUiActions, useVisualUi, useScopedUi} from '../context';
import type {ClientState} from '@nodex/contracts';
import {ConnectionStatus} from './ConnectionStatus';
import {HomeRecords} from './HomeRecords';
import {HomeMemoryCard} from './HomeMemoryCard';
import {ServiceStatusCard} from './Services';
import {ProfileUpdateTime} from './ProfileUpdateTime';
import {bytes, nodePageGroup, proxyPortSubtitle, requestedProxyChoice, subscriptionGroups, subscriptionUsage} from '../model';
import {Interactive as Pressable, Button, ButtonGroup, Card, Empty, IconButton, InteractiveSwitch, Label, Row, Toggle} from '../primitives';

function CardTitle({icon, title, action}: {icon: IconName; title: string; action?: React.ReactNode}) {
  const {colors} = useVisualUi();
  return <Row style={{justifyContent: 'space-between'}}><Row><Icon name={icon} size={18} color={colors.muted} /><Label muted>{title}</Label></Row>{action}</Row>;
}

const uploadSpeed = (state: ClientState) => ({
  value: state.coreObserved ? state.core.up : undefined,
  peak: state.coreObserved ? state.core.upPeak : undefined,
  total: state.coreObserved ? state.core.uploadTotal : undefined,
});
const downloadSpeed = (state: ClientState) => ({
  value: state.coreObserved ? state.core.down : undefined,
  peak: state.coreObserved ? state.core.downPeak : undefined,
  total: state.coreObserved ? state.core.downloadTotal : undefined,
});

function Speed({upload}: {upload: boolean}) {
  const {state, colors, desktop} = useScopedUi(upload ? uploadSpeed : downloadSpeed);
  const {value} = state;
  const [history, setHistory] = useState<number[]>([]);
  useEffect(() => {if (value !== undefined) setHistory(old => [...old, value].slice(-32));}, [value]);
  const peak = Math.max(1, ...history);
  return <Card style={{flex: 1, minWidth: 0, minHeight: desktop ? 160 : 108, ...(!desktop && {gap: 4, padding: 13, borderRadius: 16})}}>
    <Row style={{justifyContent: 'space-between'}}><Row style={{gap: 5}}><Icon name={upload ? 'upload' : 'download'} size={17} color={colors.muted} /><Label size={desktop ? 14 : 12} muted>{upload ? '上传' : '下载'}</Label></Row>{desktop && <Label size={10} muted>峰值 {bytes(state.peak, '/s')}</Label>}</Row>
    <Label size={desktop ? 29 : 22} weight="600">{bytes(value, '/s')}</Label>
    <Label size={11} muted>累计 {bytes(state.total)}</Label>
    <View accessibilityLabel="最近实际速率" style={{height: desktop ? 30 : 12, flexDirection: 'row', alignItems: 'flex-end', gap: 2}}>
      {history.map((sample, index) => <View key={index} style={{flex: 1, height: Math.max(1, sample / peak * (desktop ? 28 : 12)), backgroundColor: colors.accent, opacity: sample > 0 ? 0.75 : 0.15}} />)}
    </View>
  </Card>;
}

const MODE_OPTIONS = [
  {value: 'rule', label: '规则', icon: 'ruleMode'},
  {value: 'global', label: '全局', icon: 'globalMode'},
  {value: 'direct', label: '直连', icon: 'directMode'},
] as const;

const modeState = (s: ClientState) => ({groups: s.core.groups, mode: s.core.mode, observed: s.coreObserved, pending: s.busy.setMode});

function ModeControl() {
  const {state, colors, run, desktop, nodeGroup, setNodeGroup} = useScopedUi(modeState);
  const group = nodePageGroup(state.groups, nodeGroup, state.mode === 'global');
  // 桌面按钮与相邻开关等高，较高的按钮规格用于缩小上下留白。
  return <Card style={desktop ? {height: 60, paddingHorizontal: 14, paddingVertical: 0, flexDirection: 'row', alignItems: 'center', gap: 12} : {padding: 12, justifyContent: 'center'}}>
    {desktop && <Row style={{gap: 8, flexShrink: 0}}><Icon name="outbound" size={18} color={colors.muted} /><Label size={12} muted>出站模式</Label></Row>}
    <View style={{flex: desktop ? 1 : undefined, width: desktop ? undefined : '100%'}}><ButtonGroup stretch compact={!desktop} options={MODE_OPTIONS} value={state.observed ? state.mode : ''} disabled={!state.observed || state.pending} onChange={mode => {
      // 离开全局模式时记录实际显示的订阅组，避免过期页签干扰模式切换。
      // 页签偏好独立于内核的节点选择。
      if (state.mode === 'global' && group && group.source !== 'internal') setNodeGroup(group.name);
      void run('setMode', {mode, ...(mode === 'global' && group && group.name !== 'GLOBAL' ? {group: group.name} : {})});
    }} /></View>
  </Card>;
}

function SettingsSwitch({kind}: {kind: 'systemProxy' | 'tun' | 'lan'}) {
  const {state, desktop, run} = useUi();
  const title = {systemProxy: '系统代理', tun: '虚拟网卡', lan: '局域网代理'}[kind];
  const command = {systemProxy: 'setSystemProxy', tun: 'setTun', lan: 'setLan'}[kind];
  const supported = state.core.capabilities[kind] === true;
  const desktopNetwork = desktop && kind !== 'lan';
  const starting = state.core.state === 'starting' || state.busy.start;
  // 停止时以灰色显示预选，启动期间保留预选位置，应用完成后再显示实际状态。
  const deferred = desktopNetwork && supported && (state.core.state !== 'running' || starting);
  const transitioning = desktopNetwork && (starting || state.core.state === 'stopping' || state.busy.stop);
  const value = kind === 'lan' ? state.core.allowLan
    : (deferred ? state.desktopNetworkPreferences?.[kind] : undefined) ?? state.core[kind];
  const pendingAuthorization = kind === 'tun' && supported && !deferred && !value && state.desktopNetworkPreferences?.tun === true &&
    state.core.capabilities.tunRequiresAuthorization === true;
  return <Toggle title={title} hideSubtitle={kind !== 'lan' && !pendingAuthorization} icon={kind === 'systemProxy' ? 'network' : kind === 'tun' ? 'shield' : undefined}
    style={kind !== 'lan' ? {flex: 0} : undefined} subtitle={kind === 'lan' ? proxyPortSubtitle(kind, state.core.ports, state.core.port) : pendingAuthorization ? '开启需 Windows 授权' : undefined}
    dimmed={deferred} accessibilityHint={deferred ? '启动内核后应用预选状态' : pendingAuthorization ? '打开开关后确认 Windows 授权' : undefined}
    value={value} enabled={supported} busy={transitioning || state.busy[command]}
    onChange={enabled => {void run(command, {enabled});}} />;
}

const localNetworkState = (s: ClientState) => ({
  address: s.core.localIp, allowLan: s.core.allowLan, supported: s.core.capabilities.lan === true, applying: s.busy.setLan === true,
});

function LocalNetworkCard() {
  const {state, colors, client, desktopPlatform, run, notify} = useScopedUi(localNetworkState);
  const {address, allowLan, supported, applying} = state;
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState<{address: string}>();
  const copiedCurrentAddress = !!address && copied?.address === address;
  const canToggle = supported && !applying;
  const status = !supported ? '不可用' : applying ? '正在应用…' : allowLan ? '已开启' : '已关闭';

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(undefined), 2600);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copyAddress(value: string) {
    setCopying(true);
    setCopied(undefined);
    try {
      if (desktopPlatform === 'macos') {
        Clipboard.setString(value);
        if (await Clipboard.getString() !== value) throw new Error('剪贴板内容与内网 IP 不一致');
      } else {
        if (!client.copyText) throw new Error('未连接系统剪贴板');
        await client.copyText(value);
      }
      setCopied({address: value});
    } catch {notify('无法复制内网 IP', 'error');}
    finally {setCopying(false);}
  }

  return <Card style={{flex: 1, minWidth: 0, minHeight: 165, gap: 6, paddingVertical: 13}}>
    <Row style={{minHeight: 27, justifyContent: 'space-between'}}>
      <Row style={{gap: 8}}><Icon name="devices" size={17} color={colors.muted} /><Label size={12} weight="600" muted>内网 IP</Label></Row>
      {!!address && <Row style={{gap: 4}}>
        <View accessibilityLiveRegion="polite">{copiedCurrentAddress && <Label size={11} lines={1} style={{color: colors.positive}}>复制成功</Label>}</View>
        <Pressable accessibilityRole="button" accessibilityLabel="复制内网 IP" hitSlop={3} disabled={copying}
          accessibilityState={{busy: copying, disabled: copying}} onPress={() => {void copyAddress(address);}}
          style={({pressed}) => ({width: 26, height: 26, borderRadius: 8, alignItems: 'center', justifyContent: 'center',
            backgroundColor: pressed ? colors.raised : 'transparent'})}>
          <Icon name={copiedCurrentAddress ? 'check' : 'copy'} size={16} color={copiedCurrentAddress ? colors.positive : colors.muted} />
        </Pressable>
      </Row>}
    </Row>
    <Label size={22} weight="700" lines={1}>{address || '未提供'}</Label>
    <Row style={{marginTop: 'auto', minHeight: 56, borderRadius: 16, backgroundColor: colors.raised, paddingHorizontal: 10, paddingVertical: 7, gap: 11}}>
      <View style={{width: 36, height: 36, borderRadius: 18, flexShrink: 0, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.card}}>
        <Icon name="wifi" size={17} color={colors.muted} />
      </View>
      <View style={{flex: 1, minWidth: 0}}>
        <Label size={13} weight="600" lines={1} style={{lineHeight: 17}}>局域网代理</Label>
        <Label size={11} muted lines={1} style={{lineHeight: 14}}>{status}</Label>
      </View>
      <InteractiveSwitch accessibilityLabel="局域网代理" value={allowLan} disabled={!canToggle}
        onValueChange={enabled => {void run('setLan', {enabled});}}
        trackColor={{false: colors.controlBorder, true: colors.accent}} thumbColor={allowLan ? '#FFFFFF' : colors.muted} />
    </Row>
  </Card>;
}

const configurationState = (state: ClientState) => ({
  profile: state.profiles.find(item => item.id === (state.requestedProfileId ?? state.activeProfileId)),
  refreshing: state.busy[`refreshProfile:${state.requestedProfileId ?? state.activeProfileId}`], running: state.core.state === 'running',
  switching: !!state.requestedProfileId,
  loadedNodes: state.core.nodes.length, configuredNodes: state.profilePreview?.nodes.length ?? 0,
});

function Configuration() {
  const {state, colors, desktop, navigate, run} = useScopedUi(configurationState);
  const {profile} = state;
  const usage = profile && (profile.upload !== undefined || profile.download !== undefined || profile.total !== undefined)
    ? subscriptionUsage(profile) : undefined;
  // 手机端只展示订阅实际提供的数据。用量或总量未知时，仍可显示另一项。
  const usageParts = usage ? [
    (desktop || usage.used !== undefined) && `已用 ${bytes(usage.used)}`,
    (desktop || profile?.total !== undefined) && `总量 ${bytes(profile?.total)}`,
  ].filter(Boolean) : [];
  const percent = usage?.percent;
  return <Card style={{flex: desktop ? 1 : undefined, minHeight: desktop ? 165 : undefined, ...(!desktop && {padding: 15, gap: 6})}}>
    {desktop && <CardTitle icon="profiles" title="配置" action={profile?.url && <IconButton icon="refresh" label="更新订阅" busy={state.refreshing} onPress={() => {void run('refreshProfile', {id: profile.id});}} />} />}
    <Pressable onPress={() => navigate('profiles')} accessibilityRole="button" accessibilityLabel="管理订阅"><Label weight="600" lines={1}>{profile?.name || '尚未选择订阅'}</Label></Pressable>
    {profile ? <ProfileUpdateTime value={profile.updatedAt} /> : <Label size={11} muted>通用订阅无需登录即可使用</Label>}
    {usageParts.length ? <View style={{gap: 5}}>
      <Label size={desktop ? 12 : 13}>{usageParts.join(' / ')}</Label>
      {percent !== undefined && <View accessible accessibilityRole="progressbar" accessibilityLabel="订阅流量使用率"
        accessibilityValue={{min: 0, max: 100, now: Math.round(percent)}}
        style={{height: 5, borderRadius: 3, backgroundColor: colors.raised}}>
        <View style={{height: 5, width: `${percent}%`, borderRadius: 3, backgroundColor: colors.accent}} />
      </View>}
    </View> : !state.switching && <Label size={12}>{state.running ? `${state.loadedNodes} 个已加载节点` : `${state.configuredNodes} 个配置节点`}</Label>}
    {profile?.error && <Label size={11} muted>更新失败，继续使用现有订阅</Label>}
  </Card>;
}

const groupState = (s: ClientState) => ({
  running: s.core.state === 'running', mode: s.core.mode, groups: s.core.groups, preview: s.profilePreview?.groups,
  activeProfileId: s.activeProfileId, switchingProfile: !!s.requestedProfileId, requestedProxySelections: s.requestedProxySelections,
});

function Groups() {
  const {state, desktop, navigate, setNodeGroup, run, colors} = useScopedUi(groupState);
  const running = state.running;
  const groups = subscriptionGroups(running ? state.groups : state.preview ?? []);
  const globalMode = running && state.mode === 'global';
  const requestedGlobal = globalMode ? requestedProxyChoice(state, 'GLOBAL') : undefined;
  const globalTarget = globalMode ? requestedGlobal?.member ?? state.groups.find(group => group.name === 'GLOBAL')?.now : undefined;
  return <Card style={{flex: desktop ? 2 : 1, minHeight: desktop ? 0 : 220, maxHeight: desktop ? undefined : 460}}>
    <CardTitle icon="nodes" title={`${running ? '策略组' : '配置策略组'} · ${groups.length}`} />
    <ScrollView nestedScrollEnabled style={{flex: 1, minHeight: 0}} contentContainerStyle={{gap: 10, paddingRight: 8, paddingBottom: 8}}>
    {groups.length ? groups.map(group => <Pressable key={group.name} accessibilityRole="button" accessibilityLabel={`选择策略组 ${group.name}`} accessibilityState={{selected: globalTarget === group.name}}
      onPress={() => {
        setNodeGroup(group.name); navigate('nodes');
        if (!state.switchingProfile && globalMode && group.name !== 'GLOBAL') void run('selectGlobalGroup', {group: group.name});
      }}>
      <Card style={{padding: 12, borderRadius: 13, backgroundColor: colors.raised, borderWidth: StyleSheet.hairlineWidth,
        borderColor: globalTarget === group.name ? colors.accentBorder : 'transparent'}}>
        <Label size={13} weight="500">{group.name}</Label><Label size={11} muted>{group.now || '尚未选择'}</Label>
      </Card>
    </Pressable>) : <Empty title="暂无策略组" message="启用有效订阅后显示。" />}
    </ScrollView>
  </Card>;
}

const mobileHomeState = (s: ClientState) => ({
  systemProxy: s.core.capabilities.systemProxy, lan: s.core.capabilities.lan,
});

function MobileHome() {
  const {state} = useScopedUi(mobileHomeState);
  return <View style={{gap: 14}}>
    <ConnectionStatus />
    <ModeControl />
    <Row style={{alignItems: 'stretch', gap: 14}}><Speed upload /><Speed upload={false} /></Row>
    <Configuration />
    {(state.systemProxy || state.lan) && <Card>
      {state.systemProxy && <SettingsSwitch kind="systemProxy" />}
      {state.lan && <SettingsSwitch kind="lan" />}
    </Card>}
    <ServiceStatusCard />
  </View>;
}

const desktopHomeState = (s: ClientState) => ({showAddProfile: s.ready && s.profiles.length === 0,
  systemProxy: s.core.capabilities.systemProxy === true, tun: s.core.capabilities.tun === true});

// 宽而矮的窗口使用整页滚动，避免首页上下两排卡片挤占底部连接列表。
export function homeFitsWindow(contentWidth: number, windowHeight: number) {
  return contentWidth >= 880 && windowHeight >= 740;
}

function DesktopHome() {
  const {state, contentWidth, navigate, desktopPlatform} = useScopedUi(desktopHomeState);
  const {height} = useWindowDimensions();
  const four = contentWidth >= 880;
  const fillsWindow = homeFitsWindow(contentWidth, height);
  const capabilityLayout = desktopPlatform === 'macos' || desktopPlatform === 'linux';
  const switches = (['systemProxy', 'tun'] as const).filter(kind => !capabilityLayout || state[kind]);
  const networkControls = switches.length > 0 && <View style={{flexDirection: 'row', gap: 14}}>
    {switches.map(kind => <Card key={kind} style={{flex: 1, height: 60, paddingHorizontal: 14, paddingVertical: 0, justifyContent: 'center'}}>
      <SettingsSwitch kind={kind} />
    </Card>)}
  </View>;
  const profileCards = <><LocalNetworkCard /><Configuration /></>;
  const statusCards = <><ServiceStatusCard /><HomeMemoryCard /></>;
  return <View style={{flex: fillsWindow ? 1 : undefined, gap: 14}}>
    <View style={{flexDirection: four ? 'row' : 'column', minHeight: four ? 180 : undefined, gap: 14}}>
      <View style={{flex: four ? 2 : undefined}}><ConnectionStatus /></View>
      <View style={{flex: four ? 2 : undefined, flexDirection: 'row', gap: 14}}><Speed upload /><Speed upload={false} /></View>
    </View>
    {four ? <View style={{flexDirection: 'row', minHeight: 239, gap: 14}}>
      <View style={{flex: 1, minWidth: 0, gap: 14}}>
        <ModeControl />
        <View style={{flexGrow: 1, minHeight: 165, flexDirection: 'row', gap: 14}}>{profileCards}</View>
      </View>
      <View style={{flex: 1, minWidth: 0, gap: 14}}>
        {networkControls}
        <View style={{flexGrow: 1, minHeight: 165, flexDirection: 'row', gap: 14}}>{statusCards}</View>
      </View>
    </View> : <View style={{gap: 14}}>
      <ModeControl />{networkControls}
      {switches.length === 0 ? <>{statusCards}{profileCards}</> : <>{profileCards}{statusCards}</>}
    </View>}
    <View style={{flex: fillsWindow ? 1 : undefined, minHeight: four ? 160 : 360, height: four && !fillsWindow ? 280 : undefined, flexDirection: four ? 'row' : 'column', gap: 14}}><HomeRecords /><Groups /></View>
    {state.showAddProfile && <Button title="添加订阅或登录 FBoard" secondary onPress={() => navigate('profiles')} />}
  </View>;
}

export function HomeScreen() {
  const {desktop} = useUiActions();
  return desktop ? <DesktopHome /> : <MobileHome />;
}
