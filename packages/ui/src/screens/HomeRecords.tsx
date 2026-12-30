import React, {useEffect, useState} from 'react';
import {AppState, View} from 'react-native';
import {useUi, useVisualUi} from '../context';
import {canReadRecords} from '../model';
import {Card, Empty, Interactive, Label, Row} from '../primitives';
import {HomeDnsRecords} from './HomeDnsRecords';
import {HomeTrafficRecords} from './HomeTrafficRecords';

const tabs = {connections: '实时连接', requests: '最近请求', dns: 'DNS 查询'} as const;
type Tab = keyof typeof tabs;
const tabOrder: readonly Tab[] = ['connections', 'requests', 'dns'];
const emptyRequests: Record<string, unknown>[] = [];

function CountBadge({count, selected = false}: {count?: number; selected?: boolean}) {
  const {colors} = useVisualUi();
  return <View style={{minWidth: 20, paddingHorizontal: 5, paddingVertical: 1, alignItems: 'center', borderRadius: 8,
    backgroundColor: selected && !colors.dark ? colors.onAccent + '26' : colors.card}}>
    <Label size={11} weight="600" style={{color: selected && !colors.dark ? colors.onAccent : colors.text, fontVariant: ['tabular-nums']}}>{count ?? '—'}</Label>
  </View>;
}

function ProtocolCount({protocol, count}: {protocol: string; count?: number}) {
  const {colors} = useVisualUi();
  return <Row style={{gap: 4, paddingLeft: 8, paddingRight: 3, paddingVertical: 3, backgroundColor: colors.raised, borderRadius: 12}}>
    <Label size={10} muted weight="600">{protocol}</Label><CountBadge count={count} />
  </Row>;
}

export function HomeRecords() {
  const {state, colors, desktop, contentWidth, client, run} = useUi();
  const [tab, setTab] = useState<Tab>('connections');
  const supported = canReadRecords(tab, state.core.capabilities);
  const running = state.core.state === 'running';
  const counts = state.core.recordCounts;
  const connections = state.core.connections;
  const requests = state.records ?? emptyRequests;
  const dns = state.homeDnsRecords;
  const values = {
    connections: counts?.connections ?? (state.coreObserved ? connections.length : undefined),
    requests: counts?.requests,
    dns: counts?.dns ?? dns?.length,
  };

  // 快照提供三个徽标。只在可见的历史页读取明细；慢响应完成后才开始下一次等待。
  useEffect(() => {
    if (tab === 'connections' || !supported) return;
    let disposed = false, reading = false;
    let visible = AppState.currentState !== 'background' && AppState.currentState !== 'inactive';
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      clearTimeout(timer);
      if (disposed || !visible || reading) return;
      reading = true;
      try {
        if (tab === 'dns') await client.command('loadHomeDnsRecords', {background: true});
        else await client.command('loadRecords', {kind: 'requests', background: true});
      } finally {
        reading = false;
        if (!disposed && visible && running) timer = setTimeout(refresh, 2500);
      }
    }
    void refresh();
    const listener = AppState.addEventListener('change', next => {
      visible = next === 'active';
      if (visible) void refresh(); else clearTimeout(timer);
    });
    return () => {disposed = true; clearTimeout(timer); listener.remove();};
  }, [client, tab, supported, running, state.core.instanceId]);

  function select(next: Tab) {
    if (next !== tab) {setTab(next); return;}
    if (supported && next === 'dns') void run('loadHomeDnsRecords');
    if (supported && next === 'requests') void run('loadRecords', {kind: 'requests'});
  }

  const wide = desktop && contentWidth >= 880;
  return <Card style={{minWidth: 0, flex: wide ? 3 : undefined, minHeight: wide ? 0 : 210,
    height: desktop && !wide ? 380 : undefined,
    padding: desktop ? 12 : 14, gap: 10}}>
    <Row style={{flexWrap: 'wrap', justifyContent: 'space-between', gap: 6}}>
      <Row style={{flexWrap: 'wrap', gap: 3}}>
        {tabOrder.map(key => {
          const selected = key === tab;
          return <Interactive key={key} accessibilityRole="tab" accessibilityState={{selected}}
            accessibilityLabel={values[key] === undefined ? tabs[key] : `${tabs[key]}，${values[key]} 条`}
            accessibilityHint={selected && key !== 'connections' && supported ? '再次点击刷新记录' : undefined}
            onPress={() => select(key)} style={({pressed}) => ({flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5,
              minHeight: desktop ? 34 : 40, paddingHorizontal: desktop ? 9 : 7, borderRadius: selected ? 17 : 10,
              backgroundColor: selected ? colors.accentFill : colors.raised, opacity: pressed ? .8 : 1})}>
            <CountBadge count={values[key]} selected={selected} />
            <Label size={12} weight="600" style={{color: selected ? colors.accentFillMuted : colors.muted}}>{tabs[key]}</Label>
          </Interactive>;
        })}
      </Row>
      {tab === 'connections' && <Row style={{marginLeft: 'auto', gap: 5}}>
        <ProtocolCount protocol="TCP" count={counts?.tcp ?? (state.coreObserved ? connections.filter(c => c.network.toLowerCase() === 'tcp').length : undefined)} />
        <ProtocolCount protocol="UDP" count={counts?.udp ?? (state.coreObserved ? connections.filter(c => c.network.toLowerCase() === 'udp').length : undefined)} />
      </Row>}
    </Row>
    {!supported ? <Empty title={tab === 'dns' ? '当前版本未提供 DNS 查询记录' : '当前版本未提供最近请求记录'} />
      : tab === 'dns' ? <HomeDnsRecords items={dns ?? []} />
      : tab === 'requests' ? <HomeTrafficRecords key={tab} tab={tab} requests={requests} />
      : <HomeTrafficRecords key={tab} tab={tab} connections={connections} sampledAt={state.core.sampledAt} />}
  </Card>;
}
