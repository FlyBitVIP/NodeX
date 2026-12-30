import React, {memo, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {FlatList, Platform, StyleSheet, View} from 'react-native';
import {DEFAULT_REMOTE_RULE_INTERVAL_SECONDS, GLOBAL_ROUTING_ID} from '@nodex/contracts';
import type {BuiltInRuleUpdate, ClientState, CustomRoutingNodeGroup, FinalRoutingRule, RemoteRuleProviderDraft, Resource, RoutingRule, RoutingRuleHit, RoutingRules, SubscriptionProfile} from '@nodex/contracts';
import {useScopedUi, useUiActions, useVisualUi} from '../context';
import {Icon} from '../icons';
import {measureMenuAnchor} from '../menu-position';
import {Button, ButtonGroup, Card, Empty, Field, IconButton, Interactive, InteractiveSwitch, Label, Overlay, Row} from '../primitives';
import {newRoutingRule, routingTargetChoices, type RoutingEntry} from '../routing-flow';
import {canSkipResolution, protocols, ruleTypeChoices, ruleTypePatch, ruleValueLimit, validRuleValue} from '../routing-rule-form';
import {FormChoice, SelectButton} from './RoutingControls';
import {RemoteRuleForm, RemoteRulesTab} from './RoutingOptions';
import {editableRoutingGroups, RoutingGroups} from './RoutingGroups';
import {moveRoutingItem, RoutingReorderGrip} from './RoutingReorder';
import {RoutingTrace} from './RoutingTrace';

type RuleType = RoutingRule['type'];
// 全局规则作用域仅用于编辑，不注册为订阅，也不参与内核的订阅切换。
type RoutingScope = Pick<SubscriptionProfile, 'id' | 'name' | 'revision'>;
type Edit =
  | {kind: 'local'; values: RoutingRule[]}
  | {kind: 'groups'; values: CustomRoutingNodeGroup[]}
  | {kind: 'remote'; values: RemoteRuleProviderDraft[]; addRule?: {providerName: string; target: string}};
type DisplayRow = {index: number; rule: RoutingRule; issue?: string} | (FinalRoutingRule & {index: number});

const routingScope = (state: ClientState) => ({profiles: state.profiles, activeId: state.activeProfileId,
  running: state.core.state === 'running', resources: state.resources, openingDocument: state.busy.viewProfile,
  remoteRuleDownloads: state.remoteRuleDownloads, batch: state.builtInRuleUpdate});
const tabs = [
  {value: 'local', label: '配置规则'}, {value: 'remote', label: '远程规则'}, {value: 'groups', label: '节点组'},
  {value: 'preview', label: '最终规则'}, {value: 'trace', label: '追踪'},
] as const;
type RoutingTab = typeof tabs[number]['value'];
const localTypes: Record<RuleType, {name: string; example: string}> = {
  DOMAIN: {name: '域名', example: 'api.example.com'},
  'DOMAIN-SUFFIX': {name: '域名后缀', example: 'example.com'},
  'DOMAIN-KEYWORD': {name: '域名关键字', example: 'example'},
  'IP-CIDR': {name: 'IPv4 网段', example: '192.0.2.0/24'},
  'IP-CIDR6': {name: 'IPv6 网段', example: '2001:db8::/32'},
  GEOIP: {name: 'IP 地域', example: 'CN'},
  GEOSITE: {name: '域名分类', example: 'cn'},
  'RULE-SET': {name: '规则集', example: ''},
  'PROCESS-NAME': {name: '进程名称', example: 'example.exe'},
  'PROCESS-PATH': {name: '进程路径', example: '/usr/bin/example'},
  'DST-PORT': {name: '目标端口', example: '443'},
  NETWORK: {name: '传输协议', example: 'tcp'},
  AND: {name: '同时满足（AND）', example: '((DOMAIN,example.com),(DST-PORT,443))'},
  OR: {name: '满足任一（OR）', example: '((DOMAIN,example.com),(NETWORK,udp))'},
  NOT: {name: '排除条件（NOT）', example: '((DOMAIN,example.com))'},
  'SUB-RULE': {name: '子规则', example: '(NETWORK,tcp)'},
};
const ruleRowHeight = 80;
const emptyRules: RoutingRule[] = [];
const emptyProviders: RemoteRuleProviderDraft[] = [];
const readableType = (type: RuleType) => localTypes[type].name;
const appScope = (state: ClientState) => ({apps: state.appAccessApps, loading: state.busy.loadAppAccess, appError: state.appAccessError});

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

function ProcessChoice({value, change}: {value: string; change: (value: string) => void}) {
  const {client, state: {apps, loading, appError}} = useScopedUi(appScope);
  const load = useCallback(() => {void client.command('loadAppAccess').catch(() => {});}, [client]);
  useEffect(() => {if (!client.getState().appAccessApps) load();}, [client, load]);
  const items = useMemo(() => (apps ?? []).map(app => ({value: app.packageName, label: `${app.name} · ${app.packageName}`})), [apps]);
  return items.length ? <FormChoice label="已安装应用" value={items.some(item => item.value === value) ? value : ''} items={items} searchable change={change} />
    : <Row style={{justifyContent: 'space-between', flexWrap: 'wrap'}}>
      <Label size={12} muted style={{flexShrink: 1}}>{appError ?? (loading ? '正在读取已安装应用…' : '可直接输入应用包名。')}</Label>
      {!loading && <Button title="读取应用" compact secondary onPress={load} />}
    </Row>;
}

function RuleForm({rule, snapshot, onClose, onSave}: {
  rule: RoutingRule; snapshot: RoutingRules; onClose: () => void; onSave: (value: RoutingRule) => void;
}) {
  const {colors} = useVisualUi();
  const [draft, setDraft] = useState(rule);
  const edit = (patch: Partial<RoutingRule>) => setDraft(current => ({...current, ...patch}));
  const isProvider = draft.type === 'RULE-SET';
  const isSubRule = draft.type === 'SUB-RULE';
  const value = draft.value.trim();
  const validValue = validRuleValue(draft.type, value, snapshot.providers);
  const targets = isSubRule ? snapshot.subRuleTargets ?? [] : routingTargetChoices(snapshot);
  const validTarget = (isSubRule ? targets : snapshot.targets).includes(draft.target);
  const builtin = useMemo(() => new Map(snapshot.builtInProviders?.map(item => [item.name, item])), [snapshot.builtInProviders]);
  const providerChoices = useMemo(() => snapshot.providers.map(provider => {
    const item = builtin.get(provider);
    return {value: provider, label: item?.tag ? `${item.title} · ${item.category}` : item?.title ?? provider, tag: item?.tag};
  }),
    [snapshot, builtin]);
  const behavior = snapshot.remoteProviders?.find(item => item.name === value)?.behavior ?? builtin.get(value)?.behavior;
  const noResolve = canSkipResolution(draft.type, value, behavior);
  const ruleChoices = ruleTypeChoices(rule.type);
  return <Overlay title={snapshot.rules.some(item => item.id === rule.id) ? '编辑规则' : '新增规则'} close={onClose} dropdowns footer={<>
    <Button title="取消" secondary onPress={onClose} />
    <Button title="确定" disabled={!validValue || !validTarget} onPress={() => onSave({...draft, value, noResolve: noResolve && draft.noResolve || undefined})} />
  </>}>
    <FormChoice label="匹配类型" items={ruleChoices.map(type => ({value: type, label: readableType(type)}))}
      value={draft.type} change={type => {
        const next = type as RuleType;
        if (next === draft.type) return;
        edit(ruleTypePatch(draft, next, snapshot));
      }} />
    {isProvider ? <>
      <FormChoice label="规则集名称" searchable value={draft.value}
        items={providerChoices} change={value => edit({value})} />
      {!snapshot.providers.length && <Label size={12} muted>请先添加远程规则集，或选择包含规则集的订阅。</Label>}
    </> : draft.type === 'NETWORK' ? <FormChoice label="传输协议" value={draft.value} items={protocols} change={value => edit({value})} />
      : <Field label="匹配内容" value={draft.value}
        placeholder={Platform.OS === 'android' && draft.type === 'PROCESS-NAME' ? 'com.example.app' : localTypes[draft.type].example}
        maxLength={ruleValueLimit(draft.type)} onChangeText={value => edit({value})} />}
    {Platform.OS === 'android' && draft.type === 'PROCESS-NAME' && <ProcessChoice value={draft.value} change={value => edit({value})} />}
    <FormChoice label={isSubRule ? '进入子规则' : '转发到'} searchable items={targets.map(target => ({value: target, label: target}))}
      value={draft.target} change={target => edit({target})} />
    {isSubRule && !targets.length && <Label size={12} muted>当前配置中没有可用的子规则。</Label>}
    {!!draft.target && !validTarget && <Label size={12} style={{color: colors.warning}}>当前选择已不可用，请重新选择。</Label>}
    {noResolve && <Row style={{justifyContent: 'space-between'}}>
      <View style={{flex: 1}}><Label>仅匹配已知 IP</Label><Label size={11} muted>不会为了此规则额外请求 DNS</Label></View>
      <InteractiveSwitch accessibilityLabel="仅匹配已知 IP" value={draft.noResolve === true} onValueChange={noResolve => edit({noResolve})}
        trackColor={{false: colors.controlBorder, true: colors.accent}} />
    </Row>}
  </Overlay>;
}

const RuleRow = memo(function RuleRow({rule, valueLabel, issue, position, count, disabled, filtered, edit, change, move, remove, highlight, preview, selected, select}: {
  rule: RoutingRule; valueLabel?: string; issue?: string; position: number; count: number; disabled: boolean; highlight: boolean; preview: (index?: number) => void;
  filtered: boolean; selected?: boolean; select?: (id: string) => void;
  edit: (rule: RoutingRule) => void; change: (rule: RoutingRule) => void;
  move: (id: string, offset: number) => void; remove: (id: string) => void;
}) {
  const {desktop, colors, openMenu} = useUiActions();
  const anchor = useRef<View>(null);
  const body = `${readableType(rule.type)} ${valueLabel ?? rule.value}`;
  // 搜索保留原始序号，过滤期间不允许把规则移到不可见的相邻行。
  const up = !filtered && position > 0, down = !filtered && position < count - 1;
  return <Row style={{height: ruleRowHeight - 6, marginBottom: 6, paddingHorizontal: 4, paddingVertical: 3, gap: desktop ? 8 : 4,
    borderRadius: 12, backgroundColor: highlight ? colors.accentFill : colors.card, borderColor: highlight ? colors.accentBorder : colors.border,
    borderWidth: StyleSheet.hairlineWidth}}>
    {select ? <IconButton icon={selected ? 'check' : 'nodes'} label={`${selected ? '取消选择' : '选择'} ${body}`}
      color={selected ? colors.accentText : colors.muted} disabled={disabled} onPress={() => select(rule.id)} /> :
      <RoutingReorderGrip label={body} index={position} count={count} rowHeight={ruleRowHeight} disabled={disabled || filtered}
        preview={preview} move={offset => move(rule.id, offset)} />}
    <Interactive accessibilityRole={select ? 'checkbox' : 'button'} accessibilityLabel={select ? body : `编辑 ${body}`}
      accessibilityState={select ? {checked: selected, disabled} : {disabled}} disabled={disabled} onPress={() => select ? select(rule.id) : edit(rule)}
      style={{flex: 1, minWidth: 0, minHeight: 44, justifyContent: 'center', opacity: rule.enabled ? 1 : .64}}>
      <Label weight="600" lines={1}>{valueLabel ?? rule.value}</Label>
      <Label muted size={11} lines={1}>{position + 1}. {readableType(rule.type)}　→　{rule.target}{rule.noResolve ? ' · 仅已知 IP' : ''}</Label>
      {!!issue && <Label size={11} lines={1} style={{color: colors.warning}}>{issue}</Label>}
    </Interactive>
    {!select && <InteractiveSwitch accessibilityLabel={`启用 ${body}`} value={rule.enabled} disabled={disabled} trackColor={{false: colors.controlBorder, true: colors.accent}}
      onValueChange={enabled => change({...rule, enabled})} />
    }{!select && (desktop ? <Row style={{gap: 0}}>
      <IconButton icon="sortAscending" label={`上移 ${body}`} disabled={disabled || !up} onPress={() => move(rule.id, -1)} />
      <IconButton icon="sortDescending" label={`下移 ${body}`} disabled={disabled || !down} onPress={() => move(rule.id, 1)} />
      <IconButton icon="trash" label={`移除 ${body}`} disabled={disabled} color={colors.negative} onPress={() => remove(rule.id)} />
    </Row> : <Interactive viewRef={anchor} accessibilityRole="button" accessibilityLabel={`${body} 的操作`} disabled={disabled}
      style={{width: 44, height: 44, alignItems: 'center', justifyContent: 'center'}} onPress={() => measureMenuAnchor(anchor.current, (x, y, frame) => {
        openMenu(x, y, [
          ...(up ? [{title: '上移', icon: 'sortAscending' as const, action: () => move(rule.id, -1)}] : []),
          ...(down ? [{title: '下移', icon: 'sortDescending' as const, action: () => move(rule.id, 1)}] : []),
          {title: '移除', icon: 'trash', danger: true, action: () => remove(rule.id)},
        ], frame);
      })}><Icon name="more" size={18} color={colors.muted} /></Interactive>)}
  </Row>;
});

function RoutingSelector({profile, profiles, select, busy = false, opening, openGlobalOverride, openScripts}: {
  profile?: RoutingScope; profiles: readonly RoutingScope[]; select?: (id: string) => void;
  busy?: boolean; opening?: boolean; openGlobalOverride: () => void; openScripts: () => void;
}) {
  const {desktop, openMenu} = useUiActions();
  const anchor = useRef<View>(null);
  return <Card style={{padding: desktop ? 12 : 10, borderRadius: 14}}>
    <Row style={{gap: 8, flexWrap: 'wrap'}}>
      <View style={{flex: 1, minWidth: 125}}>
        <SelectButton label="编辑的订阅" value={profile?.name ?? '暂无订阅'} viewRef={anchor}
          disabled={busy || !select || profiles.length <= 1} onPress={() => {
            if (!select) return;
            measureMenuAnchor(anchor.current, (x, y, frame) => openMenu(x, y, profiles.map(item => ({id: item.id, title: item.name,
              selected: item.id === profile?.id, action: () => {if (item.id !== profile?.id) select(item.id);}})), frame));
          }} />
      </View>
      <Row style={{gap: 6}}>
        <Button title="全局覆写" compact secondary disabled={busy} busy={opening} onPress={openGlobalOverride} />
        <Button title="脚本覆写" compact secondary disabled={busy || opening} onPress={openScripts} />
      </Row>
    </Row>
  </Card>;
}

function ProfileRoutingPane({profile, profiles, select, active, running, resources, downloading, batch, opening, openGlobalOverride, openScripts, entry}: {
  profile: RoutingScope; profiles: readonly RoutingScope[]; select: (id: string) => void;
  active: boolean; running: boolean; resources?: Resource[]; downloading?: readonly string[]; batch?: BuiltInRuleUpdate; opening?: boolean;
  openGlobalOverride: () => void; openScripts: () => void; entry?: RoutingEntry;
}) {
  const {client, desktop, contentWidth, colors, confirm, navigate, registerEditorLeave} = useUiActions();
  const [snapshot, setSnapshot] = useState<RoutingRules>();
  const [ruleHits, setRuleHits] = useState<RoutingRuleHit[]>();
  const [notice, setNotice] = useState<string>();
  const [refreshNotice, setRefreshNotice] = useState<string>();
  const [failed, setFailed] = useState<Edit>();
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<RoutingTab>(entry?.tab ?? 'local');
  const [selection, setSelection] = useState<ReadonlySet<string>>();
  const [dragIndex, setDragIndex] = useState<number>();
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<{rule: RoutingRule; quick?: boolean}>();
  const [editingRemote, setEditingRemote] = useState<{provider: RemoteRuleProviderDraft; originalName?: string}>();
  const [remotePending, setRemotePending] = useState(false);
  const [remoteResources, setRemoteResources] = useState<ReadonlyMap<string, Resource>>(() => new Map());
  const submitting = useRef(false);
  const updating = useRef(false);
  const readEpoch = useRef(0);
  const mounted = useRef(true);
  const idSequence = useRef(0);
  const consumedEntry = useRef<RoutingEntry | undefined>(undefined);
  const busy = saving || remotePending;
  const remoteProviders = snapshot?.remoteProviders ?? emptyProviders;
  const finalRuleCount = snapshot?.finalRules?.length ?? 0;
  const currentLocal = snapshot?.rules ?? emptyRules;
  const isGlobal = profile.id === GLOBAL_ROUTING_ID;
  const globalFilter = isGlobal ? search.trim().toLowerCase() : '';
  const presetTitles = useMemo(() => new Map(snapshot?.builtInProviders?.map(item => [item.name, item.title])), [snapshot?.builtInProviders]);
  const references = useMemo(() => tab === 'remote' ? snapshot?.providerReferences : undefined, [tab, snapshot]);
  const nextRuleId = () => `routing-${Date.now().toString(36)}-${++idSequence.current}`;

  useEffect(() => {mounted.current = true; return () => {mounted.current = false;};}, []);
  useEffect(() => {
    const read = client.readRoutingRules;
    if (!read) return;
    const epoch = ++readEpoch.current;
    let active = true;
    const isCurrent = () => active && readEpoch.current === epoch;
    void read(profile.id).then(snapshot => {
      if (isCurrent()) setSnapshot(snapshot);
    }).catch(error => {if (isCurrent()) setNotice(errorMessage(error, '读取规则失败'));});
    return () => {active = false;};
  }, [client, profile.id, profile.revision, active, running, attempt]);
  useEffect(() => {
    if (!snapshot || !entry || consumedEntry.current === entry) return;
    consumedEntry.current = entry;
    setTab(entry.tab);
    if (entry.rule) {
      const {target, ...condition} = entry.rule;
      const targets = routingTargetChoices(snapshot);
      setEditing({rule: {...newRoutingRule(nextRuleId(), target && targets.includes(target) ? target : targets[0] ?? ''), ...condition}, quick: true});
    }
  }, [entry, snapshot]);
  useEffect(() => {
    if (!active || !running || tab !== 'remote') return;
    // Mihomo 负责定时下载；此轮询只读取运行中的规则集状态。
    const observe = () => {void client.command('loadResources', {background: true}).catch(() => {});};
    observe();
    const timer = setInterval(observe, 30_000);
    return () => clearInterval(timer);
  }, [active, running, tab, client, profile.revision]);
  const readProviderStatus = useCallback((names: readonly string[]) => {
    if (!client.readRemoteRuleResources || !names.length) return;
    void client.readRemoteRuleResources(profile.id, names).then(items => {
      if (!mounted.current) return;
      setRemoteResources(previous => {
        const next = new Map(previous);
        for (const resource of items) {
          const present = next.get(resource.name)?.updatedAt;
          if (!present || (resource.updatedAt && Date.parse(resource.updatedAt) >= Date.parse(present))) next.set(resource.name, resource);
        }
        return next;
      });
    }).catch(() => {});
  }, [client, profile.id, profile.revision, snapshot?.revision]);
  useEffect(() => {
    const read = client.readRoutingRuleHits;
    setRuleHits(undefined);
    if (!active || !running || tab !== 'preview' || !read || !finalRuleCount) return;
    let disposed = false, reading = false;
    const observe = async () => {
      if (reading) return;
      reading = true;
      try {
        const next = await read(profile.id, profile.revision, finalRuleCount);
        if (!disposed) setRuleHits(current => current && next && current.length === next.length && current.every((value, i) =>
          value.hits === next[i].hits && value.disabled === next[i].disabled) ? current : next);
      } catch {
        if (!disposed) setRuleHits(undefined);
      } finally {reading = false;}
    };
    void observe();
    const timer = setInterval(() => {void observe();}, 2000);
    return () => {disposed = true; clearInterval(timer);};
  }, [active, running, tab, client, profile.id, profile.revision, finalRuleCount]);

  const ruleResources = useMemo(() => {
    const known = new Map(remoteResources);
    if (active && running) for (const resource of resources ?? []) {
      if (resource.kind !== 'rule' || !resource.updatedAt) continue;
      const current = known.get(resource.name)?.updatedAt;
      if (!current || Date.parse(current) <= Date.parse(resource.updatedAt)) known.set(resource.name, resource);
    }
    return known;
  }, [active, running, resources, remoteResources]);

  const leave = useCallback((next: () => void) => {if (!submitting.current) next();}, []);
  useEffect(() => registerEditorLeave(leave), [leave, registerEditorLeave]);

  async function save(edit: Edit) {
    if (!mounted.current || submitting.current || updating.current) return false;
    const remote = edit.kind === 'remote';
    const current = remote ? remoteProviders : edit.kind === 'groups'
      ? editableRoutingGroups(snapshot?.nodeGroups ?? [])
      : currentLocal;
    if (!(edit.kind === 'remote' && edit.addRule) && JSON.stringify(edit.values) === JSON.stringify(current)) return true;
    // 远程下载由客户端后台完成，离开页面不会取消或挡住菜单操作。
    if (remote) {updating.current = true; setRemotePending(true); setRefreshNotice(undefined);}
    else {submitting.current = true; setSaving(true);}
    ++readEpoch.current;
    setFailed(undefined);
    setNotice(undefined);
    try {
      const saved = await (edit.kind === 'remote' ? client.saveRemoteRuleProviders?.(profile.id, edit.values, edit.addRule ? {addRule: edit.addRule} : true)
        : edit.kind === 'groups' ? client.saveRoutingNodeGroups?.(profile.id, edit.values)
          : client.saveRoutingRules?.(profile.id, edit.values, true));
      if (mounted.current && saved) {
        ++readEpoch.current;
        setSnapshot(saved);
        if (remote) setRemoteResources(new Map());
      }
      return !!saved;
    } catch (error) {
      if (mounted.current) {
        if (edit.kind !== 'groups') setFailed(edit);
        if (remote) setRefreshNotice(errorMessage(error, '下载远程规则集失败'));
        else setNotice(errorMessage(error, edit.kind === 'groups' ? '保存节点组失败' : '保存规则失败'));
      }
      return false;
    } finally {
      if (remote) {
        updating.current = false;
        if (mounted.current) setRemotePending(false);
      } else {
        submitting.current = false;
        if (mounted.current) setSaving(false);
      }
    }
  }
  async function refresh(name: string) {
    if (!client.refreshRemoteRuleProvider || downloading?.includes(name)) return;
    setFailed(previous => previous?.kind === 'remote' ? undefined : previous);
    setRefreshNotice(undefined);
    try {
      const resource = await client.refreshRemoteRuleProvider(profile.id, name);
      if (mounted.current) setRemoteResources(current => new Map(current).set(name, resource));
    } catch (error) {
      if (mounted.current) setRefreshNotice(errorMessage(error, '下载规则集失败'));
    }
  }
  async function updateFinalRule(rule: FinalRoutingRule, enabled: boolean) {
    if (!client.setFinalRuleEnabled || busy || submitting.current || updating.current) return;
    submitting.current = true;
    ++readEpoch.current;
    setSaving(true);
    setFailed(undefined);
    setNotice(undefined);
    try {
      const saved = await client.setFinalRuleEnabled(profile.id, rule.id, enabled);
      if (mounted.current) setSnapshot(saved);
    } catch (error) {
      if (mounted.current) setNotice(errorMessage(error, '保存最终规则失败'));
    } finally {
      submitting.current = false;
      if (mounted.current) setSaving(false);
    }
  }
  function toggleFinalRule(rule: FinalRoutingRule, enabled: boolean) {
    if (!enabled && /^\s*MATCH\s*,/iu.test(rule.raw)) {
      confirm('关闭兜底规则', '没有命中其它规则的请求可能改为直连。确定关闭此规则？', () => {void updateFinalRule(rule, false);});
      return;
    }
    void updateFinalRule(rule, enabled);
  }
  const changeLocal = (transform: (rules: RoutingRule[]) => RoutingRule[]) => {
    if (!snapshot) return;
    const values = transform(currentLocal);
    if (values !== currentLocal) void save({kind: 'local', values});
  };
  const displayed = useMemo<DisplayRow[]>(() => {
    if (!snapshot) return [];
    const filter = search.trim().toLowerCase();
    if (tab === 'local') {
      const targets = new Set(snapshot.targets);
      const providers = new Set(snapshot.providers);
      const rows = currentLocal.map((rule, index) => {
        const availableTarget = rule.type === 'SUB-RULE' ? snapshot.subRuleTargets?.includes(rule.target) : targets.has(rule.target);
        const issue = !availableTarget ? '出口或子规则已不可用'
          : rule.type === 'RULE-SET' && !providers.has(rule.value) ? '规则集已从订阅中移除' : undefined;
        return {index, rule, issue};
      });
      if (!globalFilter) return rows;
      return rows.filter(({rule}) => {
        const title = rule.type === 'RULE-SET' ? presetTitles.get(rule.value) ?? '' : '';
        return `${readableType(rule.type)} ${rule.type} ${rule.value} ${title} ${rule.target}`.toLowerCase().includes(globalFilter);
      });
    }
    if (tab !== 'preview') return [];
    const final = snapshot.finalRules ?? [];
    return final.map((item, index) => ({...item, index})).filter(item => `${item.raw} ${item.source}`.toLowerCase().includes(filter));
  }, [snapshot, currentLocal, search, tab, globalFilter, presetTitles]);
  function addRule(provider?: string) {
    if (!snapshot || busy) return;
    setSelection(undefined);
    setTab('local');
    setEditing({rule: newRoutingRule(nextRuleId(), routingTargetChoices(snapshot)[0] ?? '', provider)});
  }
  const onTabChanged = (value: string) => {
    if (value !== tab) {setSelection(undefined); setDragIndex(undefined); setTab(value as RoutingTab);}
  };
  const localWriter = client.saveRoutingRules;
  const readRuleSetContent = client.readRuleSetContent;
  const selectableRules = useMemo(() => globalFilter
    ? displayed.flatMap(row => 'rule' in row ? [row.rule] : []) : currentLocal, [globalFilter, displayed, currentLocal]);
  const selectedRules = selection ? selectableRules.filter(rule => selection.has(rule.id)) : [];
  const toggleSelection = (id: string) => setSelection(current => {
    if (!current) return current;
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  // 订阅自动更新时，可见的规则集名称也可能变化。批量操作只处理当前仍然可见的已选行。
  const selectedIds = globalFilter && selection ? new Set(selectedRules.map(rule => rule.id)) : selection;
  const batchEnable = (enabled: boolean) => changeLocal(rules => rules.map(rule => selectedIds?.has(rule.id) ? {...rule, enabled} : rule));
  const batchDelete = () => confirm('删除所选规则', `确定删除所选的 ${selectedRules.length} 条规则？`, () => {
    changeLocal(rules => rules.filter(rule => !selectedIds?.has(rule.id)));
    setSelection(undefined);
  });
  const splitTabs = contentWidth < 338;
  return <View style={{flex: 1, width: '100%', maxWidth: 1080, alignSelf: 'center', gap: 10}}>
    <RoutingSelector profile={profile} profiles={profiles} select={id => leave(() => select(id))} busy={saving} opening={opening}
      openGlobalOverride={() => leave(openGlobalOverride)} openScripts={() => leave(openScripts)} />
    {(saving || !!notice) && <Card style={{padding: desktop ? 12 : 10, borderRadius: 14, gap: 8}}>
      {saving && <Label size={12} muted>正在保存…</Label>}
      {!!notice && <Row style={{justifyContent: 'space-between'}}>
        <Label size={12} style={{color: colors.negative, flex: 1}}>{notice}</Label>
        {failed && failed.kind !== 'remote' && <Button title="重试" compact secondary disabled={busy} onPress={() => {void save(failed);}} />}
      </Row>}
    </Card>}
    {isGlobal ? <Label size={12} muted>所有订阅先匹配各自的自定义规则，再匹配全局规则。缺少指定出口或规则集时，会跳过该条全局规则。</Label> : splitTabs ? <View style={{gap: 3}}>
      <ButtonGroup options={tabs.slice(0, 3)} value={tab} onChange={onTabChanged} stretch />
      <ButtonGroup options={tabs.slice(3)} value={tab} onChange={onTabChanged} stretch />
    </View> : <ButtonGroup options={tabs} value={tab} onChange={onTabChanged} stretch />}
    {!snapshot ? notice ? <Empty title="规则暂不可用" action={
      <Button title="重新读取" secondary onPress={() => {setNotice(undefined); setAttempt(previous => previous + 1);}} />
    } /> : <Empty title="正在读取规则" /> : <>
      {tab === 'groups' && <RoutingGroups groups={snapshot.nodeGroups ?? []} catalog={snapshot.nodeGroupCandidates ?? []} busy={busy}
        error={notice} save={client.saveRoutingNodeGroups ? values => save({kind: 'groups', values}) : undefined} />}
      {tab === 'trace' && <RoutingTrace profileId={profile.id} revision={snapshot.revision ?? profile.revision} active={active}
        running={running} snapshot={snapshot} seed={entry?.trace} />}
      {tab === 'remote' && <>
        <Row style={{justifyContent: 'flex-end', flexWrap: 'wrap'}}>
          {!!snapshot.builtInProviders?.length && client.refreshAllBuiltInRuleProviders && <Button title="全部更新内置规则集" compact secondary
            disabled={batch?.running} onPress={() => {
              setRefreshNotice(undefined);
              void client.refreshAllBuiltInRuleProviders!(profile.id).catch(error => {
                if (mounted.current) setRefreshNotice(errorMessage(error, '无法开始批量更新'));
              });
            }} />}
          <Button title="新增远程规则集" compact secondary busy={remotePending} disabled={busy || !client.saveRemoteRuleProviders}
            onPress={() => setEditingRemote({provider: {name: '', url: '', behavior: 'classical', format: 'yaml', detect: true, interval: DEFAULT_REMOTE_RULE_INTERVAL_SECONDS}})} />
        </Row>
        <RemoteRulesTab providers={remoteProviders} builtInProviders={snapshot.builtInProviders} resources={ruleResources}
          batch={batch?.profileId === profile.id ? batch : undefined}
          references={references} downloading={downloading} readStatus={readProviderStatus} error={refreshNotice}
          retry={failed?.kind === 'remote' ? () => {void save(failed);} : undefined} disabled={busy || !client.saveRemoteRuleProviders}
          canRefresh={!!client.refreshRemoteRuleProvider} refresh={name => {void refresh(name);}}
          view={readRuleSetContent ? (name, offset) => readRuleSetContent(profile.id, name, offset) : undefined}
          addRule={client.saveRoutingRules && addRule}
          edit={provider => setEditingRemote({provider, originalName: provider.name})}
          remove={name => {void save({kind: 'remote', values: remoteProviders.filter(item => item.name !== name)});}} />
      </>}
      {(tab === 'local' || tab === 'preview') && <>
        {tab === 'local' ? <>
          <Row style={{justifyContent: 'flex-end', flexWrap: 'wrap'}}>
            {isGlobal && <View style={{flex: 1, minWidth: 140}}>
              <Field placeholder="搜索规则或出口" value={search} onChangeText={value => {
                setSearch(value);
                setSelection(undefined);
                setDragIndex(undefined);
              }} />
            </View>}
            {(!!selectableRules.length || !!selection) && <Button title={selection ? '结束多选' : '多选'} compact secondary disabled={busy}
              onPress={() => setSelection(current => current ? undefined : new Set())} />}
            <Button title="新增规则" compact secondary disabled={busy || !localWriter} onPress={() => addRule()} />
          </Row>
          {!!selection && <Row style={{flexWrap: 'wrap'}}>
            <Label size={12} muted>{`已选 ${selectedRules.length} 条`}</Label>
            <Button title={selectedRules.length === selectableRules.length ? '清除选择' : '全选'} compact secondary disabled={busy}
              onPress={() => setSelection(new Set(selectedRules.length === selectableRules.length ? [] : selectableRules.map(rule => rule.id)))} />
            <Button title="启用" compact secondary disabled={busy || !localWriter || !selectedRules.some(rule => !rule.enabled)} onPress={() => batchEnable(true)} />
            <Button title="停用" compact secondary disabled={busy || !localWriter || !selectedRules.some(rule => rule.enabled)} onPress={() => batchEnable(false)} />
            <Button title="删除" compact secondary disabled={busy || !localWriter || !selectedRules.length} onPress={batchDelete} />
          </Row>}
        </> : <>
          <Field placeholder="搜索规则、来源或出口" value={search} onChangeText={setSearch} />
          <Label size={12} muted>自上而下，首条命中</Label>
        </>}
        <FlatList style={{flex: 1}} keyboardShouldPersistTaps="handled" data={displayed} extraData={tab === 'preview' ? ruleHits : undefined}
         initialNumToRender={12} scrollEnabled={dragIndex === undefined}
        keyExtractor={row => 'rule' in row ? row.rule.id : row.id}
         ListHeaderComponent={tab === 'preview' && (!!snapshot.preview?.shadowed || !!snapshot.preview?.notices.length) ?
           <View style={{gap: 4, marginBottom: 8}}>
             {!!snapshot.preview?.shadowed && <Label size={12} style={{color: colors.warning}}>{`${snapshot.preview.shadowed}定义了最终规则列表。`}</Label>}
             {snapshot.preview?.notices.map((notice, index) => <Label key={index} size={12} muted>{notice}</Label>)}
           </View> : undefined}
         ListEmptyComponent={<Empty title={tab === 'local' && !globalFilter ? '暂无自定义规则' : search.trim() ? '未找到匹配规则' : '暂无规则'}
           action={isGlobal && profiles.length === 1 && !globalFilter ? <Button title="前往订阅" secondary onPress={() => navigate('profiles')} /> : undefined} />}
         renderItem={({item}) => 'rule' in item ? <RuleRow rule={item.rule} issue={item.issue} position={item.index} count={currentLocal.length} filtered={!!globalFilter}
           valueLabel={item.rule.type === 'RULE-SET' ? presetTitles.get(item.rule.value) : undefined}
           disabled={busy || !localWriter} edit={rule => setEditing({rule})} highlight={dragIndex === item.index} preview={setDragIndex}
           selected={selection?.has(item.rule.id)} select={selection ? toggleSelection : undefined}
          change={rule => changeLocal(rules => rules.map(current => current.id === rule.id ? rule : current))}
           move={(id, offset) => changeLocal(rules => moveRoutingItem(rules, id, offset))}
          remove={id => changeLocal(rules => rules.filter(rule => rule.id !== id))} /> :
          <Row style={{minHeight: 50, marginBottom: 6, padding: 10, gap: 9, borderRadius: 11, backgroundColor: colors.card}}>
            <Label size={11} muted style={{width: 34}}>{item.index + 1}</Label>
            <View style={{flex: 1, minWidth: 0}}>
              <Label size={13} style={{opacity: item.enabled ? 1 : .64}}>{item.raw}</Label>
              <Label size={11} muted>{item.source} · 命中 {ruleHits?.[item.index]?.hits ?? '—'}</Label>
            </View>
            <InteractiveSwitch accessibilityLabel={`启用规则 ${item.raw}`} value={item.enabled} disabled={busy || !client.setFinalRuleEnabled}
              onValueChange={enabled => toggleFinalRule(item, enabled)}
              trackColor={{false: colors.controlBorder, true: colors.accent}} />
          </Row>} />
      </>}
    </>}
    {editing && snapshot && <RuleForm key={editing.rule.id} rule={editing.rule} snapshot={snapshot} onClose={() => setEditing(undefined)}
      onSave={rule => {
        setEditing(undefined);
        changeLocal(rules => rules.some(item => item.id === rule.id) ? rules.map(item => item.id === rule.id ? rule : item)
          : editing.quick ? [rule, ...rules] : [...rules, rule]);
      }} />}
    {editingRemote && snapshot && <RemoteRuleForm {...editingRemote} names={snapshot.providers} close={() => setEditingRemote(undefined)}
      targets={client.saveRoutingRules ? routingTargetChoices(snapshot) : []} save={(provider, target) => {
        setEditingRemote(undefined);
        const values = editingRemote.originalName ? remoteProviders.map(item => item.name === editingRemote.originalName ? provider : item)
          : [...remoteProviders, provider];
        void save({kind: 'remote', values, addRule: target ? {providerName: provider.name, target} : undefined});
      }} />}
  </View>;
}

export function RoutingScreen() {
  const {client, state, navigate, openProfileDocument, routingEntry} = useScopedUi(routingScope);
  const [selected, setSelected] = useState(routingEntry?.profileId);
  const scopes = useMemo<RoutingScope[]>(() => {
    // 所有订阅都可能贡献可选的策略组和规则集，任一订阅更新时重新读取全局候选项。
    const revision = JSON.stringify(state.profiles.map(({id, revision}) => [id, revision]));
    const subscriptions = state.profiles.map(({id, name, revision}) => ({id, name: name === '全局' ? '全局（订阅）' : name, revision}));
    return [{id: GLOBAL_ROUTING_ID, name: '全局', revision}, ...subscriptions];
  }, [state.profiles]);
  const [globalScope, firstSubscription] = scopes;
  const current = scopes.find(scope => scope.id === selected)
    ?? scopes.find(scope => scope.id === state.activeId) ?? firstSubscription ?? globalScope;
  const openGlobalOverride = () => openProfileDocument('global-override', 'globalOverride');
  const openScripts = () => navigate('routingScripts');
  if (!client.readRoutingRules) {
    return <View style={{flex: 1, width: '100%', maxWidth: 1080, alignSelf: 'center', gap: 10}}>
      <RoutingSelector profile={firstSubscription && current} profiles={scopes} opening={state.openingDocument} openGlobalOverride={openGlobalOverride} openScripts={openScripts} />
      {!firstSubscription ? <Empty title="暂无订阅" action={<Button title="前往订阅" secondary onPress={() => navigate('profiles')} />} />
        : <Empty title="当前版本暂未提供规则管理" />}
    </View>;
  }
  return <ProfileRoutingPane key={current.id} profile={current} profiles={scopes} select={setSelected}
    active={current.id === state.activeId} running={state.running} resources={state.resources}
      downloading={state.remoteRuleDownloads?.[current.id]} batch={state.batch} opening={state.openingDocument} openGlobalOverride={openGlobalOverride} openScripts={openScripts}
    entry={current.id !== GLOBAL_ROUTING_ID && (!routingEntry?.profileId || routingEntry.profileId === current.id) ? routingEntry : undefined} />;
}
