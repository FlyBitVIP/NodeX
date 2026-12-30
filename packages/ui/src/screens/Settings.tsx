import React, {useEffect, useMemo, useRef, useState} from 'react';
import {Platform, type ScrollView, View} from 'react-native';
import {FormScrollView} from '../keyboard';
import {
  defaultDelayConcurrency, defaultSubscriptionUserAgent, sanitizeSubscriptionUserAgent,
  DEFAULT_PROXY_PORTS, DEFAULT_SUBSCRIPTION_TIMEOUT, DEFAULT_TEST_TIMEOUT, DEFAULT_TEST_URL,
  LOG_LEVELS, MOBILE_STARTUP_PAGES, PROCESS_MODES, PROXY_PORT_KEYS, SHARED_DEFAULTS, SHARED_LIMITS, TUN_BOOLEAN_FIELDS, TUN_STACKS,
  type ClientState, type CoreSettings, type MobileStartupPage,
} from '@nodex/contracts';
import {useScopedUi, useUiActions, useVisualUi} from '../context';
import {Button, ButtonGroup, Card, Empty, Label, Row, Toggle} from '../primitives';
import {Icon} from '../icons';
import {canEditLocalPort, first} from '../model';
import {dnsForm, parseDnsForm} from '../dns-settings';
import {DnsSettingsEditor} from './DnsSettings';
import {overrideForm, parseOverrideForm, parseTunForm, tunForm} from '../override-settings';
import {OverrideFields} from './OverrideFields';
import {FieldLabel} from '../Tooltip';
import {SettingEditsContext, SettingInput as Field} from './SettingInput';
import {SettingEdits} from '../setting-edits';
import {SettingSectionTitle} from './SettingsLayout';
import {NODEX_VERSION} from '../version';
import {TrafficRetentionSetting} from './Statistics';
export {LogsScreen, UpdateScreen} from './System';

export {SettingsScreen} from './SettingsLayout';
function settingsState(state: ClientState) {
  return {
    settings: state.settings, startup: state.startup, busy: state.busy, error: state.error,
    settingsLoading: state.settingsLoading, settingsError: state.settingsError,
    settingsSyncState: state.settingsSyncState, settingsSyncError: state.settingsSyncError,
    openLogsFolder: state.core.capabilities.openLogsFolder === true,
  };
}

const aboutState = (state: ClientState) => ({update: state.update, version: state.core.coreVersion, commit: state.core.coreCommit});
const startupPageLabels: Record<MobileStartupPage, string> = {home: '首页', nodes: '节点', profiles: '订阅', settings: '设置'};
const startupPageOptions = MOBILE_STARTUP_PAGES.map(value => ({value, label: startupPageLabels[value]}));

/** 日志等级对应的设置页名称。 */
const logLevelLabels = {debug: '调试', info: '信息', warning: '警告', error: '错误', silent: '静默'};
/** 日志选项顺序与内核可选等级一致。 */
const logLevelOptions = LOG_LEVELS.map(value => ({value, label: logLevelLabels[value]}));
/** 进程匹配策略的显示名称。 */
const processModeLabels = {off: '关闭', strict: '严格', always: '始终'};
/** 进程匹配选项中的空值表示继承订阅。 */
const processModeOptions = [{value: '', label: '不覆写'}, ...PROCESS_MODES.map(value => ({value, label: processModeLabels[value]}))];
/** 虚拟网卡协议栈选项中的空值表示采用宿主默认值。 */
const tunStackOptions = [{value: '', label: '平台默认'}, ...TUN_STACKS.map(value => ({value, label: value}))];

export {AppearanceScreen} from './Appearance';

function SettingsApplyStatus() {
  const {state, colors} = useScopedUi(settingsState);
  if (!state.settings || !state.settingsSyncState) return null;
  const applying = state.busy.applySettings || state.settingsSyncState === 'syncing';
  if (!applying && !state.settingsSyncError) return null;
  return <Card><Label size={12} style={{color: applying ? colors.muted : colors.warning}}>
    {applying ? '正在应用设置。' : '设置已保存到本机，应用失败。'}
  </Label></Card>;
}

/** 设置专属错误不依赖全局 error；后台检查失败也进入同一个中央提醒队列。 */
function useSettingsAlerts() {
  const {state, notify} = useScopedUi(settingsState);
  const last = useRef({operation: '', check: ''});
  useEffect(() => {
    const operation = state.settingsError ?? '', check = state.settingsSyncError ?? '';
    if (operation && operation !== last.current.operation && operation !== state.error) notify(operation, 'error');
    if (check && check !== last.current.check && !state.error?.includes(check)) notify(`设置已保存在本机，应用前检查失败：${check}`, 'warning');
    last.current = {operation, check};
  }, [state.settingsError, state.settingsSyncError, state.error, notify]);
}

/** 设置读取错误与并行的启动项、测速等操作错误分别展示。 */
function SettingsLoadState({name}: {name: string}) {
  const {state, run} = useScopedUi(settingsState);
  const loading = !!state.settingsLoading || !!state.busy.loadSettings;
  return <Empty title={loading ? `正在读取${name}` : state.settingsError ? `${name}读取失败` : `尚未读取${name}`}
    action={<Button title={state.settingsError ? '重试' : '重新读取'} secondary busy={loading} onPress={() => {void run('loadSettings');}} />} />;
}

/** 读取失败时保留草稿并显示恢复入口，具体原因由中央提醒展示。 */
function SettingsReadNotice() {
  const {state, run} = useScopedUi(settingsState);
  if (!state.settingsError) return null;
  return <Row><Button title="重新读取设置" secondary compact busy={!!state.settingsLoading || !!state.busy.loadSettings} onPress={() => {void run('loadSettings');}} /></Row>;
}

/** 默认值由占位文字显示。空字段请求恢复默认，显式填写 0 仍交给校验和保存。 */
function DefaultNumberField({value, fallback, change, ...props}: Omit<React.ComponentProps<typeof Field>, 'value' | 'placeholder' | 'onChangeText'> & {
  value: number; fallback: number; change: (value: number | null) => void;
}) {
  return <Field {...props} value={value === fallback ? '' : String(value)} placeholder={String(fallback)} keyboardType="number-pad"
    onChangeText={text => {
      const input = text.trim();
      if (!input) {change(null); return;}
      change(/^\d+$/.test(input) ? Number(input) : NaN);
    }} />;
}

export function GeneralScreen() {
  const {state, run, desktop, desktopPlatform, colors} = useScopedUi(settingsState);
  useSettingsAlerts();
  const draft = state.settings;
  const platform = desktopPlatform ?? Platform.OS;
  const supportsAutomaticUpdates = desktop || platform === 'android';
  const defaultAgent = defaultSubscriptionUserAgent(platform);
  const save = (patch: Partial<CoreSettings>) => {void run('saveSettings', {patch, automatic: true});};
  return <View style={{gap: 16}}>
    {!desktop && draft && <Card><SettingSectionTitle icon="home" title="启动页" />
      <ButtonGroup options={startupPageOptions} value={draft.startupPage} stretch
        onChange={startupPage => save({startupPage: startupPage as MobileStartupPage})} />
    </Card>}
    {draft && <SettingsReadNotice />}
    {desktop && <Card><Toggle icon="power" title="开机启动" subtitle="登录系统后自动打开 Nodex" value={state.startup?.enabled ?? false} enabled={state.startup?.supported === true} busy={state.busy.setStartup} onChange={enabled => {void run('setStartup', {enabled});}} />{state.startup?.requiresApproval && <Label size={12} muted>请在系统设置的“登录项”中允许 Nodex。</Label>}</Card>}
    {!draft ? <SettingsLoadState name="常规设置" /> : <>
      <Card><SettingSectionTitle icon="network" title="监听端口" />{PROXY_PORT_KEYS.map(key => {
        if (!canEditLocalPort(platform, key)) return null;
        const label = ({mixed: '混合代理', http: 'HTTP', socks: 'SOCKS', redir: 'Redir', tproxy: 'TProxy'})[key];
        return <Row key={key} style={{justifyContent: 'space-between', paddingVertical: 4, borderBottomWidth: .5, borderColor: colors.border}}>
          <Label>{label}</Label>
          <View style={{width: 94}}><DefaultNumberField accessibilityLabel={`${label}端口（0 为禁用）`} value={draft.ports[key]} fallback={DEFAULT_PROXY_PORTS[key]} change={value => {
            void run('saveSettings', {automatic: true, entry: {section: 'ports', key, value}});
          }} /></View>
        </Row>;
      })}</Card>
      <Card><SettingSectionTitle icon="profiles" title="订阅" />
        <Toggle title="启动时更新所有订阅" value={draft.updateSubscriptionsOnStartup} enabled
          onChange={updateSubscriptionsOnStartup => save({updateSubscriptionsOnStartup})} />
        <Field label="订阅 User-Agent" value={draft.subscriptionUserAgent} placeholder={defaultAgent} fillDefault={defaultAgent} sanitize={sanitizeSubscriptionUserAgent}
          onChangeText={subscriptionUserAgent => save({subscriptionUserAgent: subscriptionUserAgent.trim()})} />
        <DefaultNumberField label="订阅超时时间（毫秒）" value={draft.subscriptionTimeout} fallback={DEFAULT_SUBSCRIPTION_TIMEOUT}
          change={value => save({subscriptionTimeout: value ?? DEFAULT_SUBSCRIPTION_TIMEOUT})} />
      </Card>
      <Card><SettingSectionTitle icon="speed" title="连接测速" />
        <Field label="测速网址" value={draft.testUrl === DEFAULT_TEST_URL ? '' : draft.testUrl} placeholder={DEFAULT_TEST_URL} onChangeText={testUrl => save({testUrl: testUrl.trim()})} keyboardType="url" />
        <DefaultNumberField label="测速超时（毫秒）" value={draft.testTimeout} fallback={DEFAULT_TEST_TIMEOUT}
          change={value => save({testTimeout: value ?? DEFAULT_TEST_TIMEOUT})} />
        <DefaultNumberField label="节点测速线程数" value={draft.testConcurrency} fallback={defaultDelayConcurrency(platform)}
          change={value => save({testConcurrency: value ?? defaultDelayConcurrency(platform)})} />
      </Card>
      {supportsAutomaticUpdates && <Card><SettingSectionTitle icon="update" title="软件更新" /><Toggle title="自动更新" value={draft.autoUpdateApp} enabled
        onChange={autoUpdateApp => save({autoUpdateApp})} /></Card>}
      <Card><FieldLabel title="日志级别" description="控制内核实际采集的最低等级。调试包含最多记录，静默停止普通日志采集。" /><ButtonGroup options={logLevelOptions} value={draft.logLevel} onChange={value => save({logLevel: value as CoreSettings['logLevel']})} />
        {desktop && <View style={{alignSelf: 'flex-start'}}><Button title="打开日志文件夹" secondary compact disabled={Platform.OS !== 'windows' && !state.openLogsFolder} busy={state.busy.openLogsFolder} onPress={() => {void run('openLogsFolder');}} /></View>}</Card>
    </>}
    <TrafficRetentionSetting />
    <SettingsApplyStatus />
  </View>;
}

function InheritOption({title, description, value, change, defaultLabel = '不覆写'}: {title: string; description: string; value: boolean | null; change: (next: boolean | null) => void; defaultLabel?: string}) {
  return <View style={{gap: 10}}><FieldLabel title={title} description={description} /><ButtonGroup options={[{value: '', label: defaultLabel}, {value: 'true', label: '开启'}, {value: 'false', label: '关闭'}]} value={value == null ? '' : String(value)} onChange={next => change(next ? next === 'true' : null)} /></View>;
}

/** 虚拟网卡各布尔开关的名称与生效条件。 */
const tunSwitches = {
  autoRoute: {title: '自动路由', description: '由内核添加 TUN 所需路由。关闭后需要自行具备正确路由，否则流量可能无法进入隧道。留空使用平台默认。'},
  autoDetectInterface: {title: '自动识别出口网卡', description: '自动识别真实出站网卡，减少流量再次进入隧道的回环风险。留空使用平台默认；此项不是 TUN 启停开关。'},
  strictRoute: {title: '严格路由', description: '更严格地约束进入 TUN 的路由与 DNS 路径，可能影响局域网或多网卡访问。具体行为依赖操作系统，留空使用平台默认。'},
};

function TunEditor({form, change: edit}: {form: Record<string, string>; change: (key: string, text: string) => void}) {
  const {desktopPlatform} = useVisualUi();
  if (Platform.OS !== 'windows' && desktopPlatform !== 'linux') return <Card><Label weight="600">TUN 参数</Label><Label size={12} muted>当前平台的隧道由系统和应用管理，暂不提供这些参数覆写。</Label></Card>;
  return <Card><FieldLabel title="TUN 协议栈" description="system 使用系统协议栈，gvisor 使用用户态协议栈，mixed 使用混合实现。留空使用平台默认。虚拟网卡开关位于首页。" />
    <ButtonGroup options={tunStackOptions} value={form.stack ?? ''} onChange={value => edit('stack', value)} />
    <FieldLabel title="MTU" description={`虚拟网卡的最大传输单元，取 ${SHARED_LIMITS.minTunMtu}～${SHARED_LIMITS.maxTunMtu}。留空使用平台默认；过大的值可能导致部分路径丢包，过小会增加分包。`} /><Field accessibilityLabel="TUN MTU" value={form.mtu ?? ''} placeholder={String(SHARED_DEFAULTS.desktopTunMtu)} keyboardType="number-pad" onChangeText={value => edit('mtu', value)} />
    {TUN_BOOLEAN_FIELDS.map(key => {
      const {title, description} = tunSwitches[key];
      return <InheritOption key={key} title={title} description={description} defaultLabel="平台默认"
        value={form[key] === 'true' ? true : form[key] === 'false' ? false : null}
        change={value => edit(key, value === null ? '' : String(value))} />;
    })}
    <FieldLabel title="DNS 劫持地址" description={`每行一项，最多 ${SHARED_LIMITS.maxDnsHijackEntries} 项。可填 ${SHARED_DEFAULTS.desktopTunDnsHijack} 或 IP:端口，IPv6 使用方括号。留空使用平台默认 ${SHARED_DEFAULTS.desktopTunDnsHijack}；tcp://、udp:// 前缀在此内核按地址处理，不表示只劫持单一协议。`} /><Field accessibilityLabel="TUN DNS 劫持地址" multiline placeholder={SHARED_DEFAULTS.desktopTunDnsHijack} value={form.dnsHijack ?? ''} onChangeText={value => edit('dnsHijack', value)} />
  </Card>;
}

type SectionName = 'dns' | 'overrides' | 'tun';
type Form = Record<string, string>;

/** 保存以一项为单位。组合项必须填完整才落盘，其无效草稿仅留在当前页面，不会阻碍其他字段。 */
function useSectionForm<Value extends object>(scope: SettingEdits, section: SectionName, value: Value | null | undefined, format: (value: Value | null) => Form, parse: (form: Form) => object | null) {
  const {run, notify} = useUiActions();
  const [edits, setEdits] = useState<Form>({});
  const saved = useMemo(() => format(value ?? null), [format, value]);
  function change(key: string, text: string) {
    setEdits(previous => ({...previous, [key]: text}));
    scope.submit(`${section}.${key}`, () => {
      try {
        const entry = parse({[key]: text}) as Record<string, unknown> | null;
        void run('saveSettings', {automatic: true, entry: {section, key, value: entry?.[key] ?? null}});
      } catch (error) {notify(error instanceof Error ? error.message : '设置值无效。', 'warning');}
    });
  }
  function clear() {
    scope.discardSection(section);
    setEdits(format(null));
    void run('saveSettings', {automatic: true, patch: {[section]: null}});
  }
  return {form: {...saved, ...edits}, change, clear};
}

export function AdvancedScreen() {
  const {state, run, desktop, hideTooltip} = useScopedUi(settingsState);
  useSettingsAlerts();
  const draft = state.settings;
  const [tab, setTab] = useState<'basic' | 'network' | 'dns' | 'lan' | 'tun'>('basic');
  const scroll = useRef<ScrollView>(null);
  const [visited, setVisited] = useState<Record<string, boolean>>({basic: true});
  const [scope] = useState(() => new SettingEdits());
  const dns = useSectionForm(scope, 'dns', draft?.dns, dnsForm, parseDnsForm);
  const overrides = useSectionForm(scope, 'overrides', draft?.overrides, overrideForm, parseOverrideForm);
  const tun = useSectionForm(scope, 'tun', draft?.tun, tunForm, parseTunForm);
  const save = (patch: Partial<CoreSettings>) => {void run('saveSettings', {automatic: true, patch});};
  if (!draft) return <SettingsLoadState name="覆写设置" />;
  return <SettingEditsContext.Provider value={scope}><View style={{flex: 1, minHeight: 0, gap: 12}}>
    <SettingsReadNotice />
    <ButtonGroup stretch options={[{value: 'basic', label: '基础'}, {value: 'network', label: '网络'}, {value: 'dns', label: 'DNS'}, {value: 'lan', label: '局域网'}, ...(desktop ? [{value: 'tun', label: 'TUN'}] : [])]} value={tab} onChange={value => {
      scope.flush(); setTab(value as typeof tab); setVisited(current => ({...current, [value]: true})); scroll.current?.scrollTo({y: 0, animated: false});
    }} />
    <FormScrollView ref={scroll} onScrollBeginDrag={desktop ? undefined : () => hideTooltip()} keyboardShouldPersistTaps="handled" style={{flex: 1, minHeight: 0}} contentContainerStyle={{gap: 16, paddingRight: 8, paddingBottom: 16}}>
    <Label size={12} muted>留空不覆写；普通字段沿用订阅，平台管理项仍按应用默认。</Label>
    {visited.basic && <View style={{display: tab === 'basic' ? 'flex' : 'none', gap: 16}}>
      <OverrideFields tab="basic" form={overrides.form} change={overrides.change} />
    </View>}
    {visited.network && <View style={{display: tab === 'network' ? 'flex' : 'none', gap: 16}}>
      <Card><InheritOption title="IPv6" description="允许内核使用 IPv6 连接。DNS 是否返回 IPv6 结果由 DNS 页单独控制，实际连通性仍取决于所在网络。" value={draft.ipv6} change={ipv6 => save({ipv6})} />
        <InheritOption title="TCP 并发连接" description={`应用默认${SHARED_DEFAULTS.tcpConcurrent ? '开启' : '关闭'}。对域名解析得到的多个地址并发尝试 TCP 建连，采用先成功的连接，可能减少单地址不可达造成的等待。不会把多个连接的带宽合并。`} defaultLabel="应用默认" value={draft.tcpConcurrent} change={tcpConcurrent => save({tcpConcurrent})} />
        <InheritOption title="统一延迟" description={`应用默认${SHARED_DEFAULTS.unifiedDelay ? '开启' : '关闭'}。使用内核的统一延迟测量方式，减少不同代理握手开销对延迟显示的影响。不会改变网络实际传输速度。`} defaultLabel="应用默认" value={draft.unifiedDelay} change={unifiedDelay => save({unifiedDelay})} />
        <FieldLabel title="进程匹配" description="off 关闭进程识别；strict 按规则需要识别；always 始终尝试识别。依赖平台权限和内核支持，不能保证所有连接都能获得进程信息。" /><ButtonGroup options={processModeOptions} value={draft.findProcessMode ?? ''} onChange={value => save({findProcessMode: value ? value as CoreSettings['findProcessMode'] : null})} />
      </Card><OverrideFields tab="network" form={overrides.form} change={overrides.change} />
    </View>}
    {visited.dns && <View style={{display: tab === 'dns' ? 'flex' : 'none', gap: 16}}><Row style={{justifyContent: 'flex-end'}}><Button title="清空 DNS 覆盖" secondary compact onPress={dns.clear} /></Row><DnsSettingsEditor form={dns.form} change={dns.change} /></View>}
    {tab === 'lan' && <OverrideFields tab="lan" form={overrides.form} change={overrides.change} />}
    {tab === 'tun' && <TunEditor form={tun.form} change={tun.change} />}
    <SettingsApplyStatus /></FormScrollView>
  </View></SettingEditsContext.Provider>;
}

export function AboutScreen() {
  const {state, run, desktopPlatform} = useScopedUi(aboutState);
  return <View style={{gap: 16}}><Card>
    <Row style={{gap: 9}}><Icon name="brand" size={32} /><Label size={28} weight="600">Nodex</Label></Row>
    <Label size={13} muted>版本 {first(state.update ?? {}, ['currentVersion', 'current_version'], NODEX_VERSION)}</Label>
    <Label size={13} muted>内核版本 {state.version || '尚未读取'}</Label>
    {state.commit && <Label size={11} muted>内核提交 {state.commit}</Label>}
    {desktopPlatform === 'linux' && <View style={{alignSelf: 'flex-start'}}>
      <Button secondary title="手动下载更新" onPress={() => {void run('openLinuxUpdate');}} />
    </View>}
  </Card>
    {Platform.OS === 'ios' && <Card>
      <SettingSectionTitle icon="shield" title="隐私与支持" />
      <Row>
        <Button secondary title="隐私政策" onPress={() => {void run('openExternal', {url: 'https://updates.nodex.page/privacy.html'});}} />
        <Button secondary title="技术支持" onPress={() => {void run('openExternal', {url: 'https://updates.nodex.page/support.html'});}} />
      </Row>
    </Card>}
    <Card><SettingSectionTitle icon="file" title="开源许可" /><Label size={12} muted>Nodex 使用 Mihomo 内核，遵循 GPL-3.0 开源许可。完整源代码、许可及第三方声明随发布版本提供。</Label></Card></View>;
}
