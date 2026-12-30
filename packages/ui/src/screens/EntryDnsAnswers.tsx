import React from 'react';
import {StyleSheet, View} from 'react-native';
import type {EntryDnsReference, EntryDnsResolution, NodeDiagnosis} from '@nodex/contracts';
import {useVisualUi} from '../context';
import {entryDnsAnswerHeading} from '../diagnosis-report';
import {dnsAnswerGroups, entryDnsAddressLists} from '../dns-records';
import {Label, Row} from '../primitives';

type Resolver = NonNullable<EntryDnsResolution['resolvers']>[number];

/** 按 IP 汇总的报告只提供汇总 TTL，无法区分同一 IP 各应答服务器的 TTL。 */
function resolverGroups(resolution?: EntryDnsResolution): Resolver[] {
  if (resolution?.resolvers?.length) return resolution.resolvers;
  const groups = new Map<string, Resolver>();
  for (const [address, sources] of Object.entries(resolution?.upstreams ?? {})) {
    const upstreams = new Set(sources);
    for (const upstream of upstreams) {
      let group = groups.get(upstream);
      if (!group) {
        group = {upstream, answers: []};
        groups.set(upstream, group);
      }
      group.answers.push({address, ttl: upstreams.size === 1 ? resolution?.ttl?.[address] : undefined});
    }
  }
  return [...groups.values()];
}

function ResolverCard({upstream, answers, size, showTtl = true}: Resolver & {size: number; showTtl?: boolean}) {
  const {colors} = useVisualUi();
  return <View testID="entry-dns-resolver" style={[styles.resolver, {backgroundColor: colors.raised}]}>
    <Label size={size} weight="600">{upstream === 'system' ? '系统 DNS' : upstream}</Label>
    {answers.length ? answers.map(({address, ttl}) => <Row key={address}
      style={[styles.answer, {borderTopColor: colors.border}]}>
      <Label size={size} style={{flexShrink: 1}}>{address}</Label>
      {showTtl && <Label size={size - 1} muted>{ttl === undefined ? 'TTL 未提供' : `TTL ${ttl} s`}</Label>}
    </Row>) : <Label size={size} muted>无地址应答</Label>}
  </View>;
}

const styles = StyleSheet.create({
  resolver: {paddingHorizontal: 12, paddingVertical: 9, borderRadius: 9, gap: 5},
  answer: {flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 12, rowGap: 2,
    paddingTop: 4, borderTopWidth: StyleSheet.hairlineWidth},
});

/** 先按 DNS 展示逐条应答，再汇总入口地址，独立核对的结果单独展示。 */
export function EntryDnsAnswers({answers = [], resolution, reference, unavailable, warning, size = 12, source}: {
  answers?: string[]; resolution?: EntryDnsResolution; reference?: EntryDnsReference;
  unavailable?: boolean; warning?: string; size?: number; source?: NodeDiagnosis['steps'][number]['source'];
}) {
  const {addresses, dialAnswers, verified} = entryDnsAddressLists(answers, resolution?.addresses, reference?.addresses);
  const observedHeading = source === 'configured_backup' ? '配置中的备用 DNS 应答' : '本次拨号的 DNS 应答';
  const byResolver = resolverGroups(resolution);
  return <>
    {!!resolution?.domain && <Label size={size}>入口域名：{resolution.domain}</Label>}
    {byResolver.map((resolver, index) => <ResolverCard key={`${resolver.upstream}:${index}`} {...resolver} size={size} />)}
    {addresses.length > 0 && <>
      <Label size={size} weight="600">{byResolver.length ? '去重后的解析地址' : entryDnsAnswerHeading(resolution?.source ?? source)} · {addresses.length} 个</Label>
      <Label size={size}>{addresses.map(ip => !resolution?.resolvers?.length && resolution?.ttl?.[ip] !== undefined
        ? `${ip} · TTL ${resolution.ttl[ip]} s` : ip).join('\n')}</Label>
    </>}
    {(dialAnswers.length > 0 || !resolution && addresses.length > 0 && source === 'configured_backup') && <Label size={size} muted={!!warning}>
      {warning ? '原始应答' : observedHeading}{dialAnswers.length ? '\n' + dialAnswers.join('\n') : ''}
    </Label>}
    {addresses.length === 0 && (unavailable || !!resolution || !!reference) && <Label size={size} muted>暂未取得节点 DNS 应答地址</Label>}
    {!!resolution?.failedTypes?.length && <Label size={size} muted>{resolution.failedTypes.join('、')} 查询未完成</Label>}
    {reference && verified.length > 0 && <>
      <Label size={size} weight="600">独立 DNS 核对 · {verified.length} 个</Label>
      {dnsAnswerGroups({answers: [], cached: false, reference: {...reference, addresses: verified}}).map(({server, answers: group}) =>
        <ResolverCard key={server} upstream={server} answers={group.map(address => ({address}))} size={size} showTtl={false} />)}
    </>}
    {!!warning && <Label size={10} muted>{warning}</Label>}
  </>;
}
