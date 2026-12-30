import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {FlatList, ScrollView, View, useWindowDimensions, type LayoutChangeEvent} from 'react-native';
import {canSelectProxyGroupMember, DEFAULT_NODE_DISPLAY_MODE, DEFAULT_NODE_SORT_MODE, type ClientState, type ProxyNode} from '@nodex/contracts';
import {useScopedUi} from '../context';
import {nodeDelayAccess, nodeDelayFailed, nodeGrid, nodePageGroup, nodePageMembers, requestedProxyChoice, NODE_GRID_COLUMN_GAP, NODE_SORT_MODES,
  type NodePageMember, sortNodes, subscriptionGroups} from '../model';
import {Icon} from '../icons';
import {measureMenuAnchor} from '../menu-position';
import {HoverTip} from '../Tooltip';
import {NodeCard, NODE_NAME_HOVER_DELAY_MS, nodeCardHeight} from './NodeCard';
import {Button, ButtonGroup, Card, Chip, Empty, IconButton, Interactive, Label, Row} from '../primitives';
import {ProfileAction, useProfileActions} from './ProfileActions';
import {ProfileUpdateTime} from './ProfileUpdateTime';

const DISPLAY_MODES = [{value: 'default', label: '默认'}, {value: 'compact', label: '紧凑'}] as const;

const selectNodes = (state: ClientState) => ({
  profiles: state.profiles, activeProfileId: state.activeProfileId,
  switchingProfile: !!state.requestedProfileId, requestedProxySelections: state.requestedProxySelections,
  previewId: state.profilePreview?.profileId, previewRevision: state.profilePreview?.revision,
  previewNodes: state.profilePreview?.nodes, previewGroups: state.profilePreview?.groups, providerPending: state.profilePreview?.providerPending,
  previewLocalChains: state.profilePreview?.localChainNames,
  nodeDisplayMode: state.nodeDisplayMode, nodeSortMode: state.nodeSortMode, delayTesting: state.delayTesting,
  status: state.core.state, mode: state.core.mode, revision: state.core.revision,
  nodes: state.core.nodes, groups: state.core.groups, observed: state.coreObserved, error: state.coreError,
  changing: !!(state.busy.start || state.busy.stop || state.busy.activateProfile || state.requestedProfileId || state.busy.applySettings || state.busy.saveProfileConfig || state.busy.removeProfile),
  testingAll: state.busy.testDelayAll,
  refreshing: state.busy[`refreshProfile:${(state.core.state !== 'running' && state.profilePreview?.profileId) || state.activeProfileId}`],
  savingDisplayMode: state.busy.setNodeDisplayMode, savingSortMode: state.busy.setNodeSortMode,
});

export function NodesScreen({scrollPadding = 0, bottomInset = 0, visible = true, isActive}: {visible?: boolean; scrollPadding?: number; bottomInset?: number; isActive?: () => boolean}) {
  const {client, state, colors, desktop, desktopPlatform, contentWidth, nodeGroup, setNodeGroup, run, navigate, openProfileAccount, openProxyChainEditor, openMenu, hideTooltip, openRouting} = useScopedUi(selectNodes, visible);
  const windows = desktopPlatform === 'windows';
  const {height: windowHeight} = useWindowDimensions();
  const groupAnchor = useRef<View>(null);
  const lastScroll = useRef(-Infinity);
  const markScroll = useCallback(() => {
    const now = performance.now();
    if (now - lastScroll.current >= NODE_NAME_HOVER_DELAY_MS) hideTooltip();
    lastScroll.current = now;
  }, [hideTooltip]);
  const canShowNodeName = useCallback(() => (isActive?.() ?? true) && performance.now() - lastScroll.current >= NODE_NAME_HOVER_DELAY_MS, [isActive]);
  const [headerHeight, setHeaderHeight] = useState<number>();
  const measureHeader = useCallback((event: LayoutChangeEvent) => setHeaderHeight(event.nativeEvent.layout.height), []);
  const order = state.nodeSortMode ?? DEFAULT_NODE_SORT_MODE;
  const [hideInvalid, setHideInvalid] = useState(false);
  const compact = (state.nodeDisplayMode ?? DEFAULT_NODE_DISPLAY_MODE) === 'compact';
  const sortMode = NODE_SORT_MODES[order];
  const sortLabel = `节点排序：${sortMode.label}，点击切换为${NODE_SORT_MODES[sortMode.next].label}`;
  const visibilityLabel = hideInvalid ? '显示无效节点' : '隐藏无效节点';
  const testing = useMemo(() => new Set(state.delayTesting ?? []), [state.delayTesting]);
  const {menuFor, editor} = useProfileActions();
  // App 已按原生内容容器算出可用宽度；避免进页首帧再次测量触发网格重挂载。
  const gutter = desktop ? 12 : 4;
  const gridWidth = Math.max(1, contentWidth - gutter);
  const {columns, cardWidth} = nodeGrid(gridWidth, desktop, compact);
  const rowGap = compact ? 5 : desktop ? 12 : 8;
  const rowHeight = nodeCardHeight(desktop, compact);
  const rowStride = rowHeight + rowGap;
  const headerOffset = windows && scrollPadding > 0 ? scrollPadding + (headerHeight ?? 0) : 0;
  const getRowLayout = useCallback((_: ArrayLike<NodePageMember> | null | undefined, index: number) =>
    ({length: rowHeight, offset: headerOffset + rowStride * index, index}), [headerOffset, rowHeight, rowStride]);
  // 桌面一屏能容纳多行节点，先填满可视区，再分批补充。紧凑模式仍保留窗口化渲染。
  const visibleRows = Math.max(1, Math.ceil(windowHeight / rowStride));
  const rowSeparator = useCallback(() => <View style={{height: rowGap}} />, [rowGap]);
  const previewId = state.status !== 'running' ? state.previewId : undefined;
  const preview = !!previewId;
  const providerPending = preview && state.providerPending;
  const profile = state.profiles.find(item => item.id === (previewId ?? state.activeProfileId));
  const matchingPreview = state.previewId === profile?.id && (preview || state.previewRevision === state.revision);
  const chainIds = useMemo(() => {
    const localNames = new Set(matchingPreview ? state.previewLocalChains : undefined);
    return new Map(profile?.proxyChains?.filter(chain => localNames.has(chain.name)).map(chain => [chain.name, chain.id]));
  }, [matchingPreview, profile?.proxyChains, state.previewLocalChains]);
  // 独立测速前需同步设置，从点击到请求入队期间逐节点显示进度。
  const listScope = previewId || state.activeProfileId || 'runtime';
  const nodeKey = useCallback((member: NodePageMember) => `${listScope}:${member.name}`, [listScope]);
  const batchScope = JSON.stringify([profile?.id, preview ? state.previewRevision : state.revision, state.status]);
  const [preparing, setPreparing] = useState<string>();
  const preparingBatch = preparing === batchScope && !state.testingAll;
  useEffect(() => {if (state.testingAll) setPreparing(undefined);}, [state.testingAll]);
  const delayAccess = nodeDelayAccess({state: state.status, observed: state.observed, error: state.error,
    changing: state.changing, activeProfileId: state.activeProfileId, previewProfileId: previewId});
  const nodes = useMemo(() => {
    if (preview && state.previewNodes) return state.previewNodes;
    if (!matchingPreview || !state.previewNodes || !chainIds.size) return state.nodes;
    // 部分宿主快照只返回出口协议。仅允许同一订阅、同一版本的自建链路补齐缺失字段，
    // 已解析的运行时入口（尤其是自动组的实际成员）始终优先。
    const local = new Map(state.previewNodes.filter(item => chainIds.has(item.name)).map(item => [item.name, item]));
    return state.nodes.map(node => {
      if (node.dialerProtocol) return node;
      const saved = local.get(node.name);
      if (!saved?.dialerProxy || (node.dialerProxy && node.dialerProxy !== saved.dialerProxy)) return node;
      return {...node, dialerProxy: saved.dialerProxy, dialerProtocol: saved.dialerProtocol};
    });
  }, [preview, matchingPreview, chainIds, state.nodes, state.previewNodes]);
  const allGroups = (preview && state.previewGroups) || state.groups;
  const groups = useMemo(() => subscriptionGroups(allGroups), [allGroups]);
  const globalMode = !preview && state.mode === 'global';
  const global = allGroups.find(item => item.name === 'GLOBAL');
  const group = nodePageGroup(allGroups, nodeGroup, globalMode);
  const selectedGroupName = group?.name ?? '';
  // 筛选仅影响当前组的显示；全部测速仍须覆盖已隐藏的节点，使恢复正常的节点能重新出现。
  const members = useMemo(() => nodePageMembers(nodes, allGroups, group), [nodes, allGroups, group]);
  // 在线快照按名称传输节点；同一配置的预览还保留 inline provider 的声明顺序。
  // 本地订阅与运行版本不一致时，只采信当前内核的 GLOBAL 成员顺序。
  const subscriptionOrder = useMemo(() => {
    if (group) return group.all;
    if (!preview && state.previewNodes && state.previewId === profile?.id && state.previewRevision === state.revision) {
      return [...state.previewNodes.map(node => node.name), ...(global?.all ?? [])];
    }
    return global?.all;
  }, [group?.all, global?.all, preview, state.previewNodes, state.previewId, state.previewRevision, profile?.id, state.revision]);
  const data = useMemo(() => {
    const visible = hideInvalid ? members.filter(member => member.kind !== 'node' || !nodeDelayFailed(member)) : members;
    // 当前分组已按成员声明顺序投影，链式别名也按当前组内的实际位置展示。
    return group && order === 'default' ? visible : sortNodes(visible, order, subscriptionOrder, chainIds);
  }, [members, hideInvalid, order, group, subscriptionOrder, chainIds]);
  const allHidden = hideInvalid && members.length > 0 && data.length === 0;
  const canSelectMember = !state.switchingProfile && !!group && canSelectProxyGroupMember(group);
  const requestedMember = requestedProxyChoice(state, selectedGroupName);
  const selectedMember = requestedMember?.member ?? group?.now;
  const requestedGlobal = requestedProxyChoice(state, 'GLOBAL');
  const globalTarget = requestedGlobal?.member ?? global?.now;
  const chooseGroup = useCallback((name: string) => {
    // 自动、故障转移和负载均衡组仅作为 GLOBAL 的目标，不固定组内当前成员。
    // 自定义 GLOBAL 本身已是根选择器，选择其页签不能写成 GLOBAL → GLOBAL。
    setNodeGroup(name);
    if (!state.switchingProfile && globalMode && name !== 'GLOBAL') void run('selectGlobalGroup', {group: name});
  }, [globalMode, run, setNodeGroup, state.switchingProfile]);
  const choose = useCallback((name: string) => {
    if (!canSelectMember || !selectedGroupName) return;
    // 父组保存成员名称，子组当前使用的线路由内核管理。
    void run('selectProxy', {group: selectedGroupName, node: name,
      ...(globalMode && selectedGroupName !== 'GLOBAL' ? {globalGroup: true} : {})});
  }, [canSelectMember, selectedGroupName, run, globalMode]);
  const delay = useCallback((name: string) => {void run('testDelay', {node: name, all: false});}, [run]);
  const diagnose = useCallback((node: ProxyNode) => {
    void run('diagnoseNode', {name: node.name, profileId: profile?.id});
    navigate('nodeDiagnosis', node.name);
  }, [navigate, run, profile?.id]);
  const renderNode = useCallback(({item}: {item: NodePageMember}) => <NodeCard member={item}
    selected={group ? selectedMember === item.name : item.kind === 'node' && !!item.selected}
    selectionPending={requestedMember?.member === item.name}
    preview={preview} desktop={desktop} width={cardWidth} colors={colors} compact={compact} delayEnabled={delayAccess.enabled} testing={preparingBatch || testing.has(item.name)}
    select={canSelectMember ? choose : undefined} delay={delay} diagnose={diagnose} chainId={item.kind === 'node' ? chainIds.get(item.name) : undefined} editChain={openProxyChainEditor}
    canShowName={windows ? canShowNodeName : undefined} />,
  [selectedMember, requestedMember, !!group, preview, desktop, cardWidth, colors, compact, delayAccess.enabled, preparingBatch, testing, canSelectMember, choose, delay, diagnose, chainIds, openProxyChainEditor, windows, canShowNodeName]);
  const batchDelayLabel = delayAccess.independent ? '全部独立测速' : '全部测速';
  const profileActions = profile && <Row style={{gap: desktop ? 1 : 0}}>
    {profile.url && <HoverTip text="更新订阅"><ProfileAction icon="refresh" label={`更新 ${profile.name}`} color={colors.text}
      busy={state.refreshing} onPress={() => {void run('refreshProfile', {id: profile.id});}} /></HoverTip>}
    {profile.homepage && <HoverTip text="订阅主页"><ProfileAction icon="home" label="订阅主页" color={colors.text}
      onPress={() => {void run('openProfileHomepage', {id: profile.id, source: 'subscription'});}} /></HoverTip>}
    {profile.apiType === 'fboard' && <HoverTip text={`我的 - ${profile.name}`}><ProfileAction icon="user" label={`我的 - ${profile.name}`} color={colors.text} onPress={() => openProfileAccount(profile.id)} /></HoverTip>}
  </Row>;
  const nodeActions = <Row style={{gap: 4}}>
    {profile && client.saveRoutingNodeGroups && <HoverTip text="节点组">
      <IconButton icon="ruleMode" label="节点组" onPress={() => openRouting({tab: 'groups', profileId: profile.id})} />
    </HoverTip>}
    {profile && client.readProxyChains && <HoverTip text="链式代理">
      <IconButton icon="network" label="链式代理" onPress={() => navigate('proxyChains')} />
    </HoverTip>}
    <HoverTip text={sortLabel}><IconButton icon={sortMode.icon} label={sortLabel} disabled={state.savingSortMode}
      onPress={() => {void run('setNodeSortMode', {mode: sortMode.next});}} /></HoverTip>
    <HoverTip text={visibilityLabel}><IconButton icon={hideInvalid ? 'eyeOff' : 'eye'} label={visibilityLabel}
      color={hideInvalid ? colors.accentText : colors.text} onPress={() => setHideInvalid(current => !current)} /></HoverTip>
    <HoverTip text={batchDelayLabel}><IconButton icon="speed" label={batchDelayLabel} disabled={!nodes.length || !delayAccess.enabled}
      busy={state.testingAll || preparingBatch} onPress={() => {
        setPreparing(batchScope);
        void run('testDelay', {node: 'all'}).finally(() => setPreparing(current => current === batchScope ? undefined : current));
      }} /></HoverTip>
    {profile && <HoverTip text="更多操作"><ProfileAction icon="more" label={`${profile.name} 更多操作`} color={colors.text}
      onMenu={(x, y) => menuFor(profile, x, y)} /></HoverTip>}
  </Row>;
  const openGroupMenu = () => measureMenuAnchor(groupAnchor.current, (x, y, frame) => {
    openMenu(x, y, groups.map(item => ({
      title: item.name, selected: selectedGroupName === item.name, action: () => {
        // 菜单展开时订阅可能自动更新或内核可能切换模式，旧菜单不能操作新配置。
        const current = client.getState();
        if (current.activeProfileId !== state.activeProfileId || current.core.state !== state.status
          || current.core.mode !== state.mode || current.core.revision !== state.revision
          || (preview && current.profilePreview?.revision !== state.previewRevision)) return;
        void chooseGroup(item.name);
      },
    })), frame);
  });
  if (!desktop && !state.profiles.length && !nodes.length) {
    return <ScrollView contentContainerStyle={{flexGrow: 1, paddingBottom: bottomInset, alignItems: 'center', justifyContent: 'center', gap: 12}}>
      <View style={{height: 64, width: 64, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.card}}>
        <Icon name="nodes" color={colors.accentText} size={30} />
      </View>
      <Label size={19} weight="600">暂无节点</Label>
      <Label size={13} muted>添加订阅后即可选择节点和测速。</Label>
      <Button title="添加订阅" onPress={() => navigate('profiles')} />
    </ScrollView>;
  }
  const wideHeader = gridWidth >= (desktop ? 548 : 530);
  const controls = <>
    <Card style={{paddingVertical: desktop ? 11 : 6, paddingHorizontal: desktop ? 18 : 12, borderRadius: 18, gap: 2}}>
      <Row style={{justifyContent: 'space-between', flexWrap: 'wrap', gap: 6}}>
        <View style={{flex: 1, minWidth: desktop ? 120 : 72, gap: 2}}><Label size={15} weight="600" lines={1}>{profile?.name || '未选择订阅'}</Label>
          {profile && <ProfileUpdateTime value={profile.updatedAt} />}</View>
        {profileActions}
        {wideHeader && profile && <View style={{width: 1, height: 20, backgroundColor: colors.border, marginHorizontal: 5}} />}
        {wideHeader && nodeActions}
      </Row>
      {!wideHeader && <Row style={{justifyContent: 'space-between', borderTopColor: colors.border, borderTopWidth: .5}}>
        <Label size={12} muted>{`${data.length} ${data.some(item => item.kind !== 'node') ? '个成员' : '个节点'}`}</Label>{nodeActions}
      </Row>}
    {delayAccess.reason && <Label size={11} muted>{delayAccess.reason}</Label>}
    </Card>
    {providerPending && <Label size={11} muted>provider 节点尚未加载；独立测速只测试当前预览中已有的静态节点。</Label>}
    <View style={{gap: 8, paddingVertical: groups.length ? (desktop ? 14 : 9) : 4}}>
      {globalMode && <Row><Label size={12} muted>{requestedGlobal ? '所选全局出口' : '全局出口'}</Label><Label size={12}>{globalTarget || '尚未选择'}</Label></Row>}
      <Row>
        <View style={{flex: 1, minWidth: 0}}>
          {!!groups.length && (desktop ? <Row style={{flexWrap: 'wrap'}}>{groups.map(item =>
            <Chip key={item.name} title={item.name} selected={selectedGroupName === item.name} onPress={() => {void chooseGroup(item.name);}} />)}</Row>
            : <Interactive viewRef={groupAnchor} accessibilityRole="button" accessibilityLabel={`节点分组：${selectedGroupName}`}
              accessibilityHint="展开分组列表" onPress={openGroupMenu}
              style={({pressed}) => ({minHeight: 44, paddingHorizontal: 12, gap: 8, borderRadius: 12, flexDirection: 'row',
                alignItems: 'center', backgroundColor: colors.raised, opacity: pressed ? .75 : 1})}>
              <Icon name="nodes" size={16} color={colors.accentText} />
              <Label size={13} weight="600" lines={1} style={{flex: 1, minWidth: 0}}>{selectedGroupName}</Label>
              <Icon name="chevronDown" size={14} color={colors.muted} />
            </Interactive>)}
        </View>
        <ButtonGroup options={DISPLAY_MODES} value={compact ? 'compact' : 'default'} disabled={!!state.savingDisplayMode}
          onChange={mode => {void run('setNodeDisplayMode', {mode});}} />
      </Row>
    </View></>;
  // Windows 按光标位置把滚轮事件传给父级。顶部控件和四周留白都放进同一个原生滚动容器。
  const scrollControls = !desktop || scrollPadding > 0;
  return <View style={{flex: 1, minHeight: 0, width: '100%'}}>
    {!scrollControls && controls}
    <FlatList key={`nodes-${columns}-${compact ? 'compact' : 'default'}`} data={data} numColumns={columns} keyExtractor={nodeKey} onScroll={windows ? markScroll : undefined}
      // RNW 会将滚轮吸附到初始布局边界。虚拟列表按需增长，挂载时即启用自由滚动。
      snapToStart={windows ? false : undefined} snapToEnd={windows ? false : undefined}
      initialNumToRender={windows ? visibleRows : desktop ? 2 : 6} maxToRenderPerBatch={windows ? Math.max(6, Math.ceil(visibleRows / 2)) : desktop ? 2 : 6}
      // 可见时只预渲染前后各一屏；离开后保留当前位置和筛选状态，释放额外预渲染的卡片。
      updateCellsBatchingPeriod={windows ? 16 : 24} windowSize={visible ? 3 : 1}
      // 测量会换行的列表头，随后直接计算固定节点行的位置，避免滚动范围卡在已测量的最后一行。
      getItemLayout={!scrollControls || (windows && headerHeight !== undefined) ? getRowLayout : undefined} ItemSeparatorComponent={rowSeparator}
      style={{flex: 1, width: '100%'}} contentContainerStyle={{paddingTop: scrollPadding, paddingLeft: scrollPadding, paddingRight: scrollPadding + gutter, paddingBottom: scrollPadding + 24 + bottomInset}}
      scrollIndicatorInsets={bottomInset ? {bottom: bottomInset} : undefined}
      columnWrapperStyle={columns > 1 ? {gap: NODE_GRID_COLUMN_GAP, alignItems: 'flex-start', overflow: windows ? 'hidden' : undefined} : undefined}
      ListHeaderComponent={scrollControls ? (windows ? <View onLayout={measureHeader}>{controls}</View> : controls) : null}
      ListHeaderComponentStyle={desktop ? undefined : {marginBottom: rowGap}}
      ListEmptyComponent={allHidden ? <Empty title="当前分组的无效节点已隐藏" /> :
        <Empty title={selectedGroupName ? '没有匹配的节点' : '暂无节点'} message={providerPending ? '提供者节点尚未加载，当前分组没有可独立测速的静态节点。' : state.profiles.length ? '请先启用有效订阅，静态节点可在连接前预选。' : '请先添加订阅。'} />}
      renderItem={renderNode} />
    {editor}
  </View>;
}
