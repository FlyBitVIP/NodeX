import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {FlatList, View} from 'react-native';
import {FormScrollView} from '../keyboard';
import type {ClientState, ProxyChain, ProxyChainCustomHop, ProxyChainView, ProxyNode, SubscriptionProfile, SubscriptionProxyChain} from '@nodex/contracts';
import {useScopedUi, useUiActions, useVisualUi} from '../context';
import {Button, ButtonGroup, Card, Empty, Field, IconButton, InteractiveSwitch, Label, Row} from '../primitives';
import {chainDraft, normalizeChainDraft, subscriptionChainRows, type ChainHopDraft} from '../proxy-chain-form';
import {DropdownChoice} from './RoutingControls';

const HOP_MODES = [
  {value: 'subscription', label: '订阅节点'},
  {value: 'http', label: 'HTTP'},
  {value: 'socks5', label: 'SOCKS5'},
] as const;

const selectChains = (state: ClientState) => ({
  profiles: state.profiles, activeProfileId: state.activeProfileId,
  runtimeRevision: state.core.state === 'running' ? state.core.revision : undefined,
  runtimeNodes: state.core.state === 'running' ? state.core.nodes : undefined,
});

function catalogLabels(profiles: ProxyChainView['profiles']) {
  const counts = new Map<string, number>();
  for (const profile of profiles) counts.set(profile.name, (counts.get(profile.name) ?? 0) + 1);
  return new Map(profiles.map(profile => [profile.id,
    counts.get(profile.name) === 1 ? profile.name : `${profile.name} · ${profile.id.slice(-8)}`,
  ]));
}

function ChainHopCard({label, hop, nodes, profiles, valid, saving, patch}: {
  label: '前置' | '出口'; hop: ChainHopDraft; nodes: string[]; profiles: {value: string; label: string}[];
  valid: boolean; saving: boolean; patch: (fields: Partial<ChainHopDraft>) => void;
}) {
  const {colors} = useVisualUi();
  return <Card>
    <Label weight="600">{label}代理</Label>
    <ButtonGroup options={HOP_MODES} value={hop.mode} disabled={saving}
      onChange={mode => patch({mode: mode as ChainHopDraft['mode']})} stretch />
    {hop.mode === 'subscription' ? <>
      <DropdownChoice label={label + '订阅'} value={hop.profileId} disabled={saving}
        items={profiles} change={profileId => {
          if (hop.profileId !== profileId) patch({profileId, node: ''});
        }} />
      <DropdownChoice label={label + '节点'} value={hop.node} disabled={saving} items={nodes.map(node => ({value: node, label: node}))}
        change={node => patch({node})} />
      {!!hop.node && !valid && <Label size={12} style={{color: colors.warning}}>该{label}节点已不可用，请重新选择。</Label>}
    </> : <>
      <Field label="服务器地址" accessibilityLabel={label + '服务器地址'} placeholder="域名或 IP" value={hop.server}
        editable={!saving} maxLength={253} onChangeText={server => patch({server})} />
      <Field label="端口" accessibilityLabel={label + '端口'} placeholder={hop.mode === 'http' ? '8080' : '1080'}
        value={hop.port} editable={!saving} keyboardType="number-pad" maxLength={5} onChangeText={port => patch({port})} />
      <Field label="用户名（可选）" accessibilityLabel={label + '用户名'} value={hop.username}
        editable={!saving} maxLength={255} onChangeText={username => patch({username})} />
      <Field label="密码（可选）" accessibilityLabel={label + '密码'} value={hop.password}
        editable={!saving} secureTextEntry maxLength={255} onChangeText={password => patch({password})} />
      {!!hop.username !== !!hop.password
        ? <Label size={12} style={{color: colors.warning}}>用户名和密码需同时填写或同时留空。</Label>
        : !!hop.server && !!hop.port && !valid &&
          <Label size={12} style={{color: colors.warning}}>请检查服务器地址、端口或认证信息。</Label>}
    </>}
  </Card>;
}

function ProxyChainForm({chain, snapshot, owner, saving, saveBlocked, saveError, close, save}: {
  chain: ProxyChain; snapshot: ProxyChainView; owner: string; saving: boolean; saveBlocked: boolean;
  saveError?: string;
  close: () => void; save: (chain: ProxyChain) => void;
}) {
  const {colors} = useVisualUi();
  const [draft, setDraft] = useState(() => chainDraft(chain, owner));
  const patchHop = (key: 'entry' | 'exit', fields: Partial<ChainHopDraft>) =>
    setDraft(current => ({...current, [key]: {...current[key], ...fields}}));
  const profileOptions = useMemo(() => [...catalogLabels(snapshot.profiles)].map(([value, label]) => ({value, label})), [snapshot.profiles]);
  const value = normalizeChainDraft(chain, draft, snapshot, owner);
  const {entryNodes, exitNodes} = value;
  return <FormScrollView style={{flex: 1}} contentContainerStyle={{gap: 10, paddingBottom: 24}} keyboardShouldPersistTaps="handled">
    <Card>
      <Field label="链式节点名称" value={draft.name} editable={!saving} maxLength={80}
        onChangeText={name => setDraft(current => ({...current, name}))} />
      {value.nameTaken && <Label size={12} style={{color: colors.warning}}>该名称已被节点、策略组或其他链式节点使用。</Label>}
      {!!snapshot.unavailable?.[chain.id] && <Label size={12} style={{color: colors.warning}}>{snapshot.unavailable[chain.id]}</Label>}
    </Card>
    <ChainHopCard label="前置" hop={draft.entry} profiles={profileOptions} nodes={entryNodes} valid={value.entryValid}
      saving={saving} patch={fields => patchHop('entry', fields)} />
    <ChainHopCard label="出口" hop={draft.exit} profiles={profileOptions} nodes={exitNodes} valid={value.exitValid}
      saving={saving} patch={fields => patchHop('exit', fields)} />
    {!!saveError && <View accessibilityLiveRegion="polite">
      <Label size={12} style={{color: colors.negative}}>{saveError}</Label>
    </View>}
    <Row style={{justifyContent: 'flex-end', gap: 8}}>
      <Button title="取消" secondary disabled={saving} onPress={close} />
      <Button title="保存链式节点" disabled={!value.chain || saveBlocked} busy={saving} onPress={() => {
        if (value.chain) save(value.chain);
      }} />
    </Row>
  </FormScrollView>;
}

function chainDescription(chain: ProxyChain, names: ReadonlyMap<string, string>, owner: string) {
  const describe = (custom: ProxyChainCustomHop | undefined, profileId: string | undefined, name: string) => {
    if (custom) {
      const host = custom.server.includes(':') ? `[${custom.server}]` : custom.server;
      return `${custom.type.toUpperCase()} · ${host}:${custom.port}`;
    }
    const profile = profileId ?? owner;
    return `${names.get(profile) ?? '订阅已移除'} · ${name}`;
  };
  const first = describe(chain.customFirstHop, chain.firstHopProfileId, chain.firstHop);
  return `${first} → ${describe(chain.customExit, chain.exitProfileId, chain.exit)}`;
}

function ProxyChainWorkspace({profile, catalogRevision, runtimeNodes}: {
  profile: SubscriptionProfile; catalogRevision: string; runtimeNodes?: readonly ProxyNode[];
}) {
  const {client, colors, page, proxyChainId, proxyChainOrigin, openProxyChainEditor, navigate, registerEditorLeave, confirm, notify} = useUiActions();
  const [storedView, setSnapshot] = useState<ProxyChainView>();
  const snapshot = useMemo(() => storedView && {...storedView, subscriptionChains: subscriptionChainRows(storedView, runtimeNodes)},
    [storedView, runtimeNodes]);
  const [error, setError] = useState<string>();
  const [editFailure, setEditFailure] = useState<{id: string; message: string}>();
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(true);
  const readVersion = useRef(0);
  const editing = page === 'proxyChainEditor';
  const closeEditor = () => navigate(proxyChainOrigin ?? 'proxyChains');
  const draft = useMemo<ProxyChain>(() => ({
    id: `chain-${Date.now().toString(36)}`, name: '', firstHop: '', exit: '', enabled: true,
  }), [editing]);

  useEffect(() => {
    mounted.current = true;
    return () => {mounted.current = false;};
  }, []);
  useEffect(() => registerEditorLeave(after => {if (!pending.current) after();}), [registerEditorLeave]);
  useEffect(() => {setEditFailure(undefined);}, [editing, proxyChainId]);
  useEffect(() => {
    if (!client.readProxyChains) return;
    const read = ++readVersion.current;
    setError(undefined);
    void client.readProxyChains(profile.id).then(value => {
      if (readVersion.current === read) setSnapshot(value);
    }).catch(cause => {
      if (readVersion.current === read) setError(cause instanceof Error ? cause.message : '读取链式节点失败。');
    });
    return () => {if (readVersion.current === read) ++readVersion.current;};
  }, [client, profile.id, catalogRevision, attempt]);

  async function persist(chains: ProxyChain[], leaveEditor: boolean, editingChainId?: string) {
    if (!client.saveProxyChains || pending.current || !mounted.current) return;
    pending.current = true;
    setSaving(true);
    if (editingChainId) setEditFailure(undefined);
    let applied = false;
    try {
      if (editingChainId) await client.saveProxyChains(profile.id, chains, false, editingChainId);
      else await client.saveProxyChains(profile.id, chains);
      if (mounted.current) {
        ++readVersion.current;
        setSnapshot(current => current ? {...current, chains} : current);
        setAttempt(current => current + 1);
        applied = true;
      }
    } catch (cause) {
      if (mounted.current) {
        const message = cause instanceof Error ? cause.message : '保存链式节点失败。';
        if (editingChainId) {
          setEditFailure({id: editingChainId, message});
        } else {
          notify(message, 'error');
        }
      }
    } finally {
      pending.current = false;
      if (mounted.current) setSaving(false);
    }
    if (applied && leaveEditor) closeEditor();
  }

  const reload = () => setAttempt(current => current + 1);
  if (!snapshot) return error ? <Empty title="链式节点暂不可用" message={error}
    action={<Button title="重新读取" secondary onPress={reload} />} /> : <Empty title="正在读取链式节点…" />;
  // 后台重读失败时保留当前表单，用户可以重试读取而无需重新填写。
  const readError = error && <Row>
    <Label size={12} style={{color: colors.warning, flex: 1}}>{error}</Label>
    <Button title="重新读取" compact secondary disabled={saving} onPress={reload} />
  </Row>;
  const chains = snapshot.chains;
  const saveChain = (chain: ProxyChain) => {
    const existing = chains.some(item => item.id === chain.id);
    const next = existing ? chains.map(item => item.id === chain.id ? chain : item) : [...chains, chain];
    // 只给已有节点的编辑请求传入稳定 ID，由客户端按当前连接决定是否重连。
    const editingChainId = editing && proxyChainId === chain.id && existing ? chain.id : undefined;
    void persist(next, editing, editingChainId);
  };
  if (editing) {
    const chain = proxyChainId ? chains.find(item => item.id === proxyChainId) : draft;
    if (!chain) return <Empty title="链式节点已移除" action={<Button title="返回" secondary onPress={closeEditor} />} />;
    return <>{readError}<ProxyChainForm key={chain.id} chain={chain} snapshot={snapshot} owner={profile.id}
      saveError={editFailure?.id === chain.id ? editFailure.message : undefined}
      saving={saving} saveBlocked={!!error || !client.saveProxyChains} close={closeEditor} save={saveChain} /></>;
  }

  const names = catalogLabels(snapshot.profiles);
  const canSave = !!client.saveProxyChains && !error;
  const rows: Array<ProxyChain | SubscriptionProxyChain> = [...chains, ...(snapshot.subscriptionChains ?? [])];
  return <>
    {readError}
    <Row style={{justifyContent: 'space-between', marginBottom: 10}}>
      <Label muted lines={1} style={{flex: 1}}>{profile.name}</Label>
      <Button title="新增链式代理" compact secondary disabled={!canSave || saving} onPress={() => openProxyChainEditor()} />
    </Row>
    <FlatList style={{flex: 1}} contentContainerStyle={{gap: 8, paddingBottom: 16}} data={rows}
      keyExtractor={chain => 'id' in chain ? `local:${chain.id}` : `subscription:${chain.name}`}
      ListEmptyComponent={<Empty title="暂无链式节点" message="保存后可在节点列表选择。" />}
      renderItem={({item}) => 'id' in item ? <Card style={{borderRadius: 14}}>
        <Row style={{gap: 10}}>
          <View style={{flex: 1, minWidth: 0, gap: 4}}>
            <Label weight="600" lines={1}>{item.name}</Label>
            <Label size={12} muted lines={2}>{chainDescription(item, names, profile.id)}</Label>
            {!!snapshot.unavailable?.[item.id] &&
              <Label size={11} lines={2} style={{color: colors.warning}}>{snapshot.unavailable[item.id]}</Label>}
          </View>
          <InteractiveSwitch accessibilityLabel={`启用 ${item.name}`} value={item.enabled} disabled={saving || !canSave}
            trackColor={{false: colors.controlBorder, true: colors.accent}} onValueChange={enabled => saveChain({...item, enabled})} />
          <IconButton icon="edit" label={`编辑 ${item.name}`} disabled={saving || !canSave} onPress={() => openProxyChainEditor(item.id)} />
          <IconButton icon="trash" label={`移除 ${item.name}`} disabled={saving || !canSave} color={colors.negative}
            onPress={() => confirm('移除链式节点', `确定移除「${item.name}」？`, () => {
              void persist(chains.filter(chain => chain.id !== item.id), false);
            })} />
        </Row>
      </Card> : <Card style={{borderRadius: 14}}>
        <Row style={{gap: 10}}>
          <View style={{flex: 1, minWidth: 0, gap: 4}}>
            <Label weight="600" lines={1}>{item.name}</Label>
            <Label size={12} muted lines={2}>{item.firstHop} → {item.name}</Label>
          </View>
          <Label size={12} muted>订阅提供</Label>
        </Row>
      </Card>} />
  </>;
}

export function ProxyChainsScreen() {
  const {client, state, navigate} = useScopedUi(selectChains);
  // 进入管理页时固定链式节点的归属，后台切换订阅也不会误写其他订阅。
  const [owner] = useState(() => state.activeProfileId);
  const profile = state.profiles.find(item => item.id === owner);
  const runtimeNodes = profile?.id === state.activeProfileId && profile?.revision === state.runtimeRevision ? state.runtimeNodes : undefined;
  const catalogRevision = JSON.stringify(state.profiles.map(item => [item.id, item.revision]));
  const leave = useCallback(() => navigate('nodes'), [navigate]);
  if (!client.readProxyChains) return <Empty title="当前版本暂未提供链式代理管理" />;
  if (!profile) return <Empty title="当前订阅已移除" action={<Button title="返回节点" secondary onPress={leave} />} />;
  return <View style={{width: '100%', maxWidth: 680, alignSelf: 'center', flex: 1, minHeight: 0}}>
    <ProxyChainWorkspace key={profile.id} profile={profile} catalogRevision={catalogRevision} runtimeNodes={runtimeNodes} />
  </View>;
}
