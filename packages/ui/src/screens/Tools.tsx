import React, {useEffect, useRef, useState} from 'react';
import {FlatList, View} from 'react-native';
import {FormScrollView} from '../keyboard';
import {DEFAULT_DNS_QUERY_TYPE, DNS_QUERY_TYPES, type ClientState, type DnsRecord} from '@nodex/contracts';
import {useScopedUi} from '../context';
import {bytes, date} from '../model';
import {dnsInitiatorLabel, dnsSourceLabel} from '../dns-records';
import {DnsAnswerColumns, DnsAnswerHeading} from './DnsAnswerColumns';
import {Button, ButtonGroup, Card, Chip, Empty, Field, Label, Row} from '../primitives';
export {NodeDiagnosisScreen} from './NodeDiagnosis';

const resourceState = (state: ClientState) => ({resources: state.resources, busy: state.busy, failure: state.resourceUpdateFailure});
const dnsState = (state: ClientState) => ({
  dnsResult: state.dnsResult, dnsRecords: state.dnsRecords, dnsCategory: state.dnsCategory,
  supported: state.core.capabilities.dnsRecords === true, busy: state.busy,
});

export function ResourcesScreen() {
  const {state, colors, run} = useScopedUi(resourceState);
  const [updating, setUpdating] = useState<string>();
  async function update(id: string) {
    setUpdating(id);
    try {await run('updateResource', {id});} finally {setUpdating(undefined);}
  }
  const items = state.resources;
  return <View style={{gap: 16}}>
    {!items.length ? <Empty title="暂无资源" message="连接后可查看订阅实际使用的代理和规则资源。" /> : items.map(item => <Card key={item.id}>
      <Row style={{justifyContent: 'space-between', flexWrap: 'wrap'}}><View style={{flex: 1, minWidth: 100}}><Label weight="600">{item.name}</Label><Label size={11} muted>{({proxy: '代理资源', rule: '规则资源', geo: '地理数据'})[item.kind]}{item.vehicleType ? ` · ${item.vehicleType}` : ''}</Label></View>
        <Button title={item.updating || updating === item.id ? '正在更新' : '更新'} secondary compact disabled={!item.canUpdate || item.updating || !!updating || state.busy.updateResource} busy={item.updating || updating === item.id} onPress={() => {void update(item.id);}} />
      </Row>
      <Row style={{flexWrap: 'wrap'}}>{item.kind !== 'geo' && <Label size={12} muted>{item.count} 项</Label>}<Label size={12} muted>{bytes(item.size)}</Label><Label size={12} muted>更新于 {date(item.updatedAt)}</Label></Row>
      {!item.canUpdate && <Label size={11} style={{color: colors.muted}}>该资源未提供在线更新。</Label>}
      {state.failure?.id === item.id && <Label size={12} style={{color: colors.negative}}>{state.failure.message}</Label>}
    </Card>)}
  </View>;
}

function DnsResult({item, activeQuery = false}: {item: DnsRecord; activeQuery?: boolean}) {
  return <View style={{gap: 6}}>
    <Row style={{justifyContent: 'space-between', flexWrap: 'wrap'}}><Label weight="500" style={{flexShrink: 1}}>{item.domain}</Label><Label size={11} muted>{item.type}{item.source !== 'upstream' && item.source !== 'cache' ? ` · ${item.delay} ms` : ''}</Label></Row>
    {activeQuery && <DnsAnswerHeading />}
    <DnsAnswerColumns item={item} activeQuery={activeQuery} />
    <Label size={10} muted>{[dnsInitiatorLabel(item), dnsSourceLabel(item), item.rcode, item.cached ? '命中缓存' : '', date(item.time)].filter(Boolean).join(' · ')}</Label>
  </View>;
}

export function DnsScreen() {
  const {state, colors, run, notify, confirm} = useScopedUi(dnsState);
  const [domain, setDomain] = useState('');
  const [type, setType] = useState<string>(DEFAULT_DNS_QUERY_TYPE);
  const [tab, setTab] = useState('query');
  const requested = useRef(false);
  const query = () => {
    if (state.busy.queryDns) return;
    if (!domain.trim()) {notify('请输入要查询的域名。', 'warning'); return;}
    requested.current = true;
    void run('queryDns', {domain: domain.trim(), type}).then(ok => {if (!ok) requested.current = false;});
  };
  useEffect(() => {
    // 只有当前页面主动提交的新结果弹出错误；读取历史记录不会弹出历史失败。
    if (requested.current && state.dnsResult) {
      requested.current = false;
      if (state.dnsResult.error) notify(state.dnsResult.error, 'error');
    }
  }, [state.dnsResult, notify]);
  const supported = state.supported;
  const category = state.dnsCategory ?? 'all';
  const categories = [['all', '全部'], ['direct', '直连'], ['proxy', '代理'], ['node', '节点入口'], ['cache', '缓存'], ['other', '其他']] as const;
  const tabs = <ButtonGroup options={[{value: 'query', label: '查询', icon: 'search'}, {value: 'records', label: '解析记录', icon: 'logs'}]}
    value={tab} style={{alignSelf: 'flex-start'}} onChange={next => {setTab(next); if (next === 'records') void run('loadDnsRecords', {category});}} />;
  if (tab === 'query') return <FormScrollView style={{flex: 1}} contentContainerStyle={{gap: 12, paddingBottom: 20}} keyboardShouldPersistTaps="handled">
      {tabs}
      <Card><Field label="域名" placeholder="example.com" value={domain} onChangeText={setDomain} keyboardType="url" onSubmitEditing={query} />
        <Row style={{flexWrap: 'wrap'}}>{DNS_QUERY_TYPES.map(value => <Chip key={value} title={value} selected={type === value} onPress={() => setType(value)} />)}</Row>
        <Button title="查询" busy={state.busy.queryDns} onPress={query} />
      </Card>
      {state.dnsResult && <Card><DnsResult item={state.dnsResult} activeQuery /></Card>}
    </FormScrollView>;
  const filters = <View style={{gap: 12, paddingBottom: 12}}>{tabs}
      <Row style={{flexWrap: 'wrap'}}>{categories.map(([key, title]) => <Chip key={key} title={title} selected={category === key} onPress={() => {void run('loadDnsRecords', {category: key});}} />)}</Row>
      <Row style={{justifyContent: 'flex-end', flexWrap: 'wrap'}}><Button title="刷新" secondary compact busy={state.busy.loadDnsRecords} onPress={() => {void run('loadDnsRecords', {category});}} />
        <Button title="清空记录" secondary compact disabled={!state.dnsRecords.length} onPress={() => confirm('清空 DNS 记录', '只清除当前分类的查询记录，不影响连接和 DNS 缓存。是否继续？', () => {void run('clearDnsRecords', {category});})} />
      </Row>
      {state.dnsRecords.length > 0 && <View style={{paddingHorizontal: 14}}><DnsAnswerHeading /></View>}
    </View>;
  // 滚动容器直接承载每条历史；窄屏或横屏时筛选区也可滚出，长历史仅挂载可视项。
  return <FlatList data={state.dnsRecords} style={{flex: 1}} contentContainerStyle={{paddingBottom: 16}}
    keyExtractor={(item, index) => `${item.time}:${item.domain}:${item.type}:${index}`}
    initialNumToRender={12} maxToRenderPerBatch={12} windowSize={5} ListHeaderComponent={filters}
    ListEmptyComponent={<Empty title={supported ? '暂无解析记录' : '当前未提供解析记录'} />}
    renderItem={({item}) => <View style={{paddingHorizontal: 14, paddingVertical: 12, backgroundColor: colors.card, borderBottomWidth: .5, borderColor: colors.border}}><DnsResult item={item} /></View>} />;
}

