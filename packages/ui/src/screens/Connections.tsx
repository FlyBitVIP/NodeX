import React, {memo, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {ActivityIndicator, AppState, FlatList, View} from 'react-native';
import type {ClientState, ConnectionPage, ConnectionQuery, ConnectionRecord, ConnectionSort} from '@nodex/contracts';
import {useScopedUi, useVisualUi} from '../context';
import {Icon} from '../icons';
import {bytes, connectionDestination, connectionMatchContext} from '../model';
import {date, nativeTimestamp} from '../device-time';
import {measureMenuAnchor} from '../menu-position';
import {Button, Empty, Field, IconButton, Interactive, Label, Row} from '../primitives';
import {NodeName} from '../NodeName';
import {ruleSeedFromConnection, traceSeedFromConnection} from '../routing-flow';

const options: Record<ConnectionSort, string> = {time: '时间', traffic: '总流量', upload: '上传', download: '下载'};
const selectCore = ({core, activeProfileId}: ClientState) => ({instance: core.instanceId, activeProfileId,
  running: core.state === 'running', supported: !!core.capabilities.connectionManagement});
const rowKey = (row: ConnectionRecord) => row.id;
type Rate = {up: number; down: number};

/** 速率取同一内核、同一连接的两次实际字节差。刚进入列表没有基线时仅展示流量。 */
export function connectionRates(previous: ConnectionPage | undefined, next: ConnectionPage): Map<string, Rate> {
  const rates = new Map<string, Rate>();
  if (!previous || previous.instanceId !== next.instanceId) return rates;
  const elapsed = (nativeTimestamp(next.sampledAt) - nativeTimestamp(previous.sampledAt)) / 1000;
  if (!(elapsed > 0)) return rates;
  const before = new Map(previous.rows.map(row => [row.id, row]));
  for (const row of next.rows) {
    const old = before.get(row.id);
    if (!old || old.upload > row.upload || old.download > row.download) continue;
    rates.set(row.id, {up: (row.upload - old.upload) / elapsed, down: (row.download - old.download) / elapsed});
  }
  return rates;
}

function elapsedLabel(start: string, sample: string) {
  const seconds = Math.floor((nativeTimestamp(sample) - nativeTimestamp(start)) / 1000);
  if (!Number.isFinite(seconds)) return '—';
  if (seconds < 60) return '刚刚';
  if (seconds < 3600) return Math.floor(seconds / 60) + ' 分钟前';
  if (seconds < 86400) return Math.floor(seconds / 3600) + ' 小时前';
  return Math.floor(seconds / 86400) + ' 天前';
}

function Tag({children, accent = false}: {children: React.ReactNode; accent?: boolean}) {
  const {colors} = useVisualUi();
  return <View style={{flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: colors.raised, borderRadius: 7, borderWidth: .5,
    borderColor: accent ? colors.accentBorder : 'transparent', paddingHorizontal: 7, paddingVertical: 2, maxWidth: '100%'}}>{children}</View>;
}

const ConnectionItem = memo(function ConnectionItem({row, rate, sampledAt, searchTerms, close, closing, actions}: {
  row: ConnectionRecord; rate?: Rate; sampledAt: string; searchTerms: readonly string[]; close?: (id: string) => void; closing: boolean;
  actions?: (row: ConnectionRecord, view: View | null) => void;
}) {
  const {colors, desktop} = useVisualUi();
  const actionAnchor = useRef<View>(null);
  const protocol = row.network.toUpperCase();
  const destination = connectionDestination(row);
  const matchContext = connectionMatchContext(row, searchTerms);
  return <Row style={{alignItems: 'flex-start', borderRadius: 15, paddingHorizontal: desktop ? 14 : 10, paddingVertical: 10, gap: 10, backgroundColor: colors.card}}>
    <View style={{marginTop: 1, width: desktop ? 32 : 28, height: desktop ? 32 : 28, borderRadius: 9, backgroundColor: colors.raised, justifyContent: 'center', alignItems: 'center'}}><Icon name={row.process ? 'file' : 'network'} size={16} color={colors.muted} /></View>
    <View style={{flex: 1, minWidth: 0, gap: 5}}>
      <Label size={desktop ? 14 : 13} weight="600" lines={2}>{`${row.source || row.process || '—'} -> ${destination}`}</Label>
      <Row style={{gap: 5, flexWrap: 'wrap'}}>
        <Tag><View style={{width: 6, height: 6, borderRadius: 3, backgroundColor: colors.accent}} /><Label size={11} muted>{row.inbound ? row.inbound + ' (' + protocol + ')' : protocol}</Label></Tag>
        {!!(row.outbound || row.chain) && <Tag><NodeName size={11} name={row.outbound || row.chain} lines={1} compact /></Tag>}
        <Tag><Label size={11} muted>↑ {bytes(row.upload)}　↓ {bytes(row.download)}</Label></Tag>
        {rate && (rate.up > 0 || rate.down > 0) && <Tag accent><Label size={11} style={{color: colors.accentText}}>↑ {bytes(rate.up, '/s')}　↓ {bytes(rate.down, '/s')}</Label></Tag>}
        {matchContext.map(({label, value}) => <Tag key={label}><Label size={11} muted style={{flexShrink: 1}}>{`${label} ${value}`}</Label></Tag>)}
      </Row>
    </View>
    <View style={{flexDirection: desktop ? 'row-reverse' : 'column', alignItems: desktop ? 'center' : 'flex-end', gap: 2}}>
      {(actions || close) && <Row style={{gap: 0}}>
        {actions && <View ref={actionAnchor} collapsable={false}>
          <IconButton icon="more" label={`分流操作 ${destination}`} onPress={() => actions(row, actionAnchor.current)} />
        </View>}
        {close && <IconButton icon="close" label={'关闭连接 ' + destination} onPress={() => close(row.id)} busy={closing} />}
      </Row>}
      <View accessible accessibilityLabel={'开始于 ' + date(row.startedAt)}><Label size={11} muted>{elapsedLabel(row.startedAt, sampledAt)}</Label></View>
    </View>
  </Row>;
});

const Separator = () => <View style={{height: 6}} />;

export function ConnectionsScreen() {
  const {client, state, desktop, contentWidth, colors, notify, openMenu, openRouting} = useScopedUi(selectCore);
  const [tab, setTab] = useState<ConnectionQuery['tab']>('active');
  const [input, setInput] = useState('');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<ConnectionSort>('time');
  const [descending, setDescending] = useState(false);
  const [page, setPage] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [foreground, setForeground] = useState(AppState.currentState !== 'background' && AppState.currentState !== 'inactive');
  const [closing, setClosing] = useState<ReadonlySet<string>>(new Set());
  const closingIds = useRef(new Set<string>());
  const query = useMemo(() => ({tab, search, sort, descending, page}), [tab, search, sort, descending, page]);
  const searchTerms = useMemo(() => search.toLowerCase().split(/\s+/).filter(Boolean), [search]);
  const [response, setResponse] = useState<{query: ConnectionQuery; data: ConnectionPage; rates: Map<string, Rate>}>();
  const [error, setError] = useState('');
  const sortAnchor = useRef<View>(null);
  const list = useRef<FlatList<ConnectionRecord>>(null);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', status => setForeground(status === 'active'));
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    const timeout = setTimeout(() => {setSearch(input.trim()); setPage(0);}, 180);
    return () => clearTimeout(timeout);
  }, [input]);
  useEffect(() => {
    list.current?.scrollToOffset({offset: 0, animated: false});
  }, [query]);
  useEffect(() => {
    if (!foreground || !state.supported || !client.readConnections) return;
    const read = client.readConnections;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let previous: ConnectionPage | undefined;
    setError('');
    async function poll() {
      try {
        const data = await read(query);
        if (!active || (state.instance && data.instanceId !== state.instance)) return;
        const rates = tab === 'active' ? connectionRates(previous, data) : new Map<string, Rate>();
        previous = data;
        setResponse({query, data, rates});
        setError('');
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : '读取连接失败');
      } finally {
        // 上一次返回后再安排下一次；退出页面、切换条件或进入后台时取消整条轮询链。
        if (active && state.running) timer = setTimeout(poll, 1500);
      }
    }
    void poll();
    return () => {active = false; clearTimeout(timer);};
  }, [client, foreground, query, refresh, state.instance, state.running, state.supported, tab]);

  const data = state.supported && response?.query === query && (!state.instance || state.instance === response.data.instanceId) ? response.data : undefined;
  const counts = state.supported && response?.data.instanceId === state.instance ? response?.data : undefined;
  const instanceId = data?.instanceId;
  const close = useCallback(async (id: string) => {
    if (!instanceId || !client.closeConnection || closingIds.current.has(id)) return;
    closingIds.current.add(id);
    setClosing(new Set(closingIds.current));
    try {
      await client.closeConnection(instanceId, id);
      setRefresh(value => value + 1);
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : '关闭连接失败');
    } finally {
      closingIds.current.delete(id);
      setClosing(new Set(closingIds.current));
    }
  }, [client, instanceId, notify]);
  const actions = useCallback((row: ConnectionRecord, view: View | null) => {
    const profileId = client.getState().activeProfileId;
    if (!profileId) return;
    const rule = client.saveRoutingRules ? ruleSeedFromConnection(row) : undefined;
    const trace = client.traceRouting ? traceSeedFromConnection(row) : undefined;
    if (!rule && !trace) return;
    measureMenuAnchor(view, (x, y, frame) => openMenu(x, y, [
      ...(rule ? [{title: '按目标新增规则', icon: 'ruleMode' as const, action: () => openRouting({profileId, tab: 'local', rule})}] : []),
      ...(trace ? [{title: '追踪当前分流', icon: 'activity' as const, action: () => openRouting({profileId, tab: 'trace', trace})}] : []),
    ], frame));
  }, [client, openMenu, openRouting]);

  const tight = !desktop || contentWidth < 740;
  const tabs = <Row style={{gap: 2, padding: 3, backgroundColor: colors.card, borderRadius: 12}}>
    {(['active', 'closed'] as const).map(key => {
      const selected = key === tab, title = key === 'active' ? '活动中' : '已关闭';
      return <Interactive key={key} accessibilityRole="tab" accessibilityLabel={title} accessibilityState={{selected}}
        onPress={() => {setTab(key); setPage(0);}} style={{minHeight: desktop ? 32 : 40, paddingHorizontal: 9, borderRadius: 9, flexDirection: 'row', alignItems: 'center', gap: 5, backgroundColor: selected ? colors.accentFill : colors.card}}>
        <Label size={12} weight="600" style={{color: selected ? colors.accentFillMuted : colors.muted}}>{title}</Label>
        <View style={{minWidth: 20, paddingHorizontal: 4, borderRadius: 7, backgroundColor: selected && !colors.dark ? colors.onAccent : colors.raised}}><Label size={10} weight="600" style={{textAlign: 'center', color: selected && !colors.dark ? colors.accent : colors.muted}}>{counts?.[key] ?? '—'}</Label></View>
      </Interactive>;
    })}
  </Row>;
  const filter = <View style={{minWidth: 0, flex: tight ? undefined : 1}}><Field placeholder="筛选连接" value={input} onChangeText={setInput} maxLength={240} /></View>;
  const order = <Row style={{gap: 2}}>
    <Interactive viewRef={sortAnchor} accessibilityRole="button" accessibilityLabel={'排序：' + options[sort]} onPress={() => measureMenuAnchor(sortAnchor.current, (x, y, frame) => {
      openMenu(x, y, (Object.keys(options) as ConnectionSort[]).map(key => ({title: options[key], selected: sort === key, action: () => {setSort(key); setPage(0);}})), frame);
    })} style={{minHeight: desktop ? 36 : 44, flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 9, borderRadius: 9, backgroundColor: colors.card}}>
      <Label size={12}>{options[sort]}</Label><Icon name="chevronDown" size={13} color={colors.muted} />
    </Interactive>
    <IconButton icon={descending ? 'sortDescending' : 'sortAscending'} label={descending ? '降序，切换为升序' : '升序，切换为降序'} onPress={() => {setDescending(value => !value); setPage(0);}} />
  </Row>;
  const pages = data ? Math.ceil(data.matched / data.pageSize) : 0;
  return <View style={{flex: 1, minHeight: 0, gap: 8}}>
    <Row style={{gap: 8, justifyContent: 'space-between'}}>{tabs}{!tight && filter}{order}</Row>
    {tight && filter}
    {!!error && <Row style={{justifyContent: 'space-between'}}><Label size={12} style={{flexShrink: 1, color: colors.negative}}>{error}</Label><Button compact secondary title="重试" onPress={() => setRefresh(v => v + 1)} /></Row>}
    <FlatList ref={list} style={{flex: 1, minHeight: 0}} data={data?.rows ?? []} keyExtractor={rowKey}
      keyboardShouldPersistTaps="handled" initialNumToRender={12} maxToRenderPerBatch={12} windowSize={5} ItemSeparatorComponent={Separator}
      renderItem={({item}) => <ConnectionItem row={item} sampledAt={data?.sampledAt ?? ''} searchTerms={searchTerms} rate={response?.rates.get(item.id)}
        close={tab === 'active' && client.closeConnection ? close : undefined} closing={closing.has(item.id)}
        actions={state.activeProfileId && (client.saveRoutingRules || client.traceRouting) && traceSeedFromConnection(item) ? actions : undefined} />}
      ListEmptyComponent={state.supported && !data && !error ? <ActivityIndicator color={colors.accent} /> :
        <Empty title={search ? '没有匹配的连接' : tab === 'active' ? (state.running ? '暂无活动连接' : '内核未运行') : '暂无已关闭连接'} />} />
    {data && pages > 1 && <Row style={{justifyContent: 'center'}}>
      <IconButton label="上一页" icon="back" disabled={data.page === 0} onPress={() => setPage(data.page - 1)} />
      <Label size={12} muted>{data.page + 1} / {pages}</Label>
      <IconButton label="下一页" icon="chevron" disabled={data.page + 1 >= pages} onPress={() => setPage(data.page + 1)} />
    </Row>}
  </View>;
}
