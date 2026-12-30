import React, {useEffect, useRef, useState} from 'react';
import {FlatList, View} from 'react-native';
import {FormScrollView} from '../keyboard';
import type {RoutingRules, RoutingTraceInput, RoutingTraceResult} from '@nodex/contracts';
import {useUiActions, useVisualUi} from '../context';
import {Button, ButtonGroup, Card, Empty, Field, Label, Row} from '../primitives';
import {routingEndpoint, type RoutingTraceSeed} from '../routing-flow';
import {DropdownChoice} from './RoutingControls';

const inboundChoices = [
  {value: '', label: '自动（HTTPS）'}, ...['http', 'https', 'socks4', 'socks5', 'tun', 'redir', 'tproxy', 'inner']
    .map(value => ({value, label: value.toUpperCase()})),
];
const statuses: Record<string, string> = {disabled: '已关闭', miss: '未命中', pass: '继续匹配', unavailable: '出口不可用',
  'udp-unsupported': '出口不支持 UDP', matched: '命中', rematch: '重新匹配'};
const modeLabels: Record<string, string> = {rule: '规则', global: '全局', direct: '直连'};

function traceTarget(value: string): {host: string; port?: number} | undefined {
  const text = value.trim();
  if (!text || /\s/u.test(text)) return;
  if (/^https?:\/\//iu.test(text)) {
    try {
      const url = new URL(text);
      if (url.hostname && !url.username && !url.password) {
        return {host: routingEndpoint(url.hostname).host, port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80)};
      }
    } catch {return;}
    return;
  }
  if (/[/@?#]/u.test(text)) return;
  return routingEndpoint(text);
}

function validPort(value: string): boolean {
  return !value || /^\d{1,5}$/u.test(value) && Number(value) > 0 && Number(value) <= 65535;
}

export function RoutingTrace({profileId, revision, active, running, snapshot, seed}: {
  profileId: string; revision?: string; active: boolean; running: boolean; snapshot: RoutingRules; seed?: RoutingTraceSeed;
}) {
  const {client} = useUiActions();
  const {colors} = useVisualUi();
  const [host, setHost] = useState(seed?.host ?? '');
  const [port, setPort] = useState(seed?.port ? String(seed.port) : '');
  const [network, setNetwork] = useState<RoutingTraceInput['network']>(seed?.network ?? 'tcp');
  const [inbound, setInbound] = useState<RoutingTraceInput['inbound']>(seed?.inbound);
  const [process, setProcess] = useState(seed?.process ?? '');
  const [processPath, setProcessPath] = useState('');
  const [inboundName, setInboundName] = useState('');
  const [sourceIp, setSourceIp] = useState(seed?.sourceIp ?? '');
  const [sourcePort, setSourcePort] = useState(seed?.sourcePort ? String(seed.sourcePort) : '');
  const [inboundPort, setInboundPort] = useState('');
  const [destinationIp, setDestinationIp] = useState(seed?.destinationIp ?? '');
  const [advanced, setAdvanced] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [result, setResult] = useState<RoutingTraceResult>();
  const request = useRef(0);
  const inFlight = useRef(false);
  const target = traceTarget(host);
  const allowed = active && running && !!client.traceRouting;
  const valid = !!target && validPort(port) && validPort(sourcePort) && validPort(inboundPort);
  useEffect(() => {
    setResult(undefined);
    setNotice('');
    setPending(false);
    inFlight.current = false;
    return () => {++request.current;};
  }, [active, profileId, revision, running]);
  const invalidate = () => {
    ++request.current;
    inFlight.current = false;
    setPending(false);
    setNotice('');
    setResult(undefined);
  };
  const edit = <T,>(set: (value: T) => void) => (value: T) => {invalidate(); set(value);};
  async function trace() {
    if (!allowed || !valid || !target || inFlight.current || !client.traceRouting) return;
    const epoch = ++request.current;
    inFlight.current = true;
    setPending(true); setNotice(''); setResult(undefined);
    try {
      const next = await client.traceRouting(profileId, {host: target.host, port: Number(port) || target.port || 443,
        network, inbound, process: process.trim() || undefined, processPath: processPath.trim() || undefined,
        inboundName: inboundName.trim() || undefined, sourceIp: sourceIp.trim() || undefined, sourcePort: Number(sourcePort) || undefined,
        inboundPort: Number(inboundPort) || undefined, destinationIp: destinationIp.trim() || undefined});
      if (epoch === request.current) setResult(next);
    } catch (error) {
      if (epoch === request.current) setNotice(error instanceof Error ? error.message : '分流追踪失败');
    } finally {
      if (epoch === request.current) {inFlight.current = false; setPending(false);}
    }
  }
  const matched = result?.matchedRule;
  const matchedSource = matched && !matched.subRule && snapshot.revision && snapshot.revision === result?.revision ? snapshot.finalRules?.[matched.index]?.source : undefined;
  const header = <View style={{gap: 10, marginBottom: 8}}>
    <Card>
      <Field label="目标域名、IP 或 URL" placeholder="https://example.com" value={host} onChangeText={edit(setHost)} maxLength={2048} />
      <Row style={{justifyContent: 'space-between', alignItems: 'flex-end'}}>
        <View style={{flex: 1}}><Field label="目标端口" placeholder={String(target?.port ?? 443)} value={port} onChangeText={edit(setPort)}
          maxLength={5} keyboardType="number-pad" /></View>
        <ButtonGroup options={[{value: 'tcp', label: 'TCP'}, {value: 'udp', label: 'UDP'}]} value={network ?? 'tcp'}
          onChange={value => edit(setNetwork)(value as 'tcp' | 'udp')} />
      </Row>
      {advanced && <>
        <DropdownChoice label="入站协议" value={inbound ?? ''} items={inboundChoices} change={value => edit(setInbound)((value || undefined) as RoutingTraceInput['inbound'])} />
        <Field label="进程名称（可选）" value={process} onChangeText={edit(setProcess)} maxLength={260} />
        <Field label="进程路径（可选）" value={processPath} onChangeText={edit(setProcessPath)} maxLength={2048} />
        <Field label="入站名称（可选）" value={inboundName} onChangeText={edit(setInboundName)} maxLength={260} />
        <Field label="来源 IP（可选）" value={sourceIp} onChangeText={edit(setSourceIp)} maxLength={64} />
        <Field label="目标已知 IP（可选）" value={destinationIp} onChangeText={edit(setDestinationIp)} maxLength={64} />
        <Row>
          <View style={{flex: 1}}><Field label="来源端口（可选）" value={sourcePort} onChangeText={edit(setSourcePort)} maxLength={5} keyboardType="number-pad" /></View>
          <View style={{flex: 1}}><Field label="入站端口（可选）" value={inboundPort} onChangeText={edit(setInboundPort)} maxLength={5} keyboardType="number-pad" /></View>
        </Row>
      </>}
      <Row style={{justifyContent: 'space-between', flexWrap: 'wrap'}}>
        <Button title={advanced ? '收起连接条件' : '连接条件'} compact secondary onPress={() => setAdvanced(value => !value)} />
        <Button title="追踪" compact disabled={!allowed || !valid} busy={pending} onPress={() => {void trace();}} />
      </Row>
      {!allowed && <Label size={12} muted>{!client.traceRouting ? '当前宿主未提供分流追踪。'
        : !active ? '请先启用此订阅。' : '请先启动内核。'}</Label>}
      {!!notice && <Label size={12} style={{color: colors.negative}}>{notice}</Label>}
    </Card>
    {result && <Card>
      <Row style={{justifyContent: 'space-between', flexWrap: 'wrap'}}>
        <Label weight="600">{`出口 · ${result.outbound || '—'}`}</Label>
        <Label size={12} muted>{modeLabels[result.mode] ?? result.mode}</Label>
      </Row>
      {!!result.chain.length && <Label size={12}>{result.chain.join(' → ')}</Label>}
      <Label size={12} muted>{`目标 ${result.host}:${result.port} · ${result.network.toUpperCase()}`}</Label>
      <Label size={12} muted>{result.resolvedIp ? `用于匹配的 IP · ${result.resolvedIp}` : result.dnsAttempted ? 'DNS 未返回可用 IP' : '匹配过程未使用目标 IP'}</Label>
      {!!result.dnsError && <Label size={12} style={{color: colors.warning}}>{`DNS · ${result.dnsError}`}</Label>}
      {matched ? <Label size={12} style={{color: colors.accentText}}>{`命中规则 ${matched.subRule ? `${matched.subRule} ` : ''}#${matched.index + 1} · ${matched.type}${matched.payload ? ' ' + matched.payload : ''}${matchedSource ? ' · ' + matchedSource : ''}`}</Label>
        : <Label size={12} muted>{result.mode === 'rule' ? '未命中规则' : '当前出站模式直接决定出口'}</Label>}
      <Label size={12} muted>使用内核规则模拟匹配。追踪结果不会计入命中次数。</Label>
    </Card>}
    {result && !!result.steps.length && <Label size={13} weight="600">规则匹配过程</Label>}
  </View>;
  return <FlatList style={{flex: 1}} data={result?.steps ?? []} ListHeaderComponent={header} keyboardShouldPersistTaps="handled"
    renderScrollComponent={props => <FormScrollView {...props} />}
    keyExtractor={(item, index) => `${item.index}-${index}`} initialNumToRender={10} contentContainerStyle={{paddingBottom: 10}}
    ListFooterComponent={result?.omittedSteps ? <Empty title={`其余 ${result.omittedSteps} 步已省略`} /> : undefined}
    renderItem={({item}) => <Card style={{marginBottom: 6, padding: 8, gap: 3, borderRadius: 9}}>
      <Row style={{justifyContent: 'space-between', flexWrap: 'wrap'}}>
        <Label size={12} weight="600" style={{flexShrink: 1}}>{`${item.subRule ? `${item.subRule} ` : ''}#${item.index + 1} ${item.type}${item.payload ? ' ' + item.payload : ''}`}</Label>
        <Label size={12} muted={item.status !== 'matched'} style={{color: item.status === 'matched' ? colors.accentText : colors.muted}}>{statuses[item.status] ?? item.status}</Label>
      </Row>
      {!!item.adapter && <Label size={12} muted>{`→ ${item.adapter}`}</Label>}
    </Card>} />;
}
