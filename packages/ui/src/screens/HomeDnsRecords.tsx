import React from 'react';
import {View} from 'react-native';
import type {DnsRecord} from '@nodex/contracts';
import {useVisualUi} from '../context';
import {recordTime} from '../model';
import {dnsAnswerGroups, dnsEmptyAnswer, dnsInitiatorLabel} from '../dns-records';
import {HomeRecordTable, RecordCell, RecordLine, type RecordColumn} from './HomeRecordTable';
import {Label, Row} from '../primitives';

const columns = [
  {title: '时间', width: 82},
  {title: '域名', flex: 1.35},
  {title: '类型', width: 43},
  {title: '发起', width: 61},
  {title: '结果', flex: 1.3},
  {title: '解析 DNS', flex: 1.15},
  {title: '耗时', width: 53, align: 'right'},
] as const satisfies readonly RecordColumn[];

function CacheBadge() {
  const {colors} = useVisualUi();
  return <View style={{alignSelf: 'flex-start', backgroundColor: colors.border, borderRadius: 8, paddingHorizontal: 5}}>
    <Label size={10} muted weight="600">缓存</Label>
  </View>;
}

/** 一条查询对应一个统计数。不同 DNS 的答案分行对齐，共享同一时间、域名和耗时。 */
const DnsRow = React.memo(function DnsRow({item}: {item: DnsRecord}) {
  const {colors} = useVisualUi();
  const groups = dnsAnswerGroups(item);
  const cachedAddresses = item.cached ? new Set(item.answers) : undefined;
  // Mihomo 的单上游应答日志和缓存日志只记录发生时间，缺少开始时间。
  const elapsed = item.source === 'upstream' || item.source === 'cache' ? '—' : `${item.delay} ms`;
  return <>{groups.map(({server, answers}, index) => {
    const first = index === 0;
    return <RecordLine key={server}>
      <RecordCell column={columns[0]}>{first && <Label size={11} muted>{recordTime(item.time)}</Label>}</RecordCell>
      <RecordCell column={columns[1]}>{first && <Label size={12} weight="600">{item.domain}</Label>}</RecordCell>
      <RecordCell column={columns[2]}>{first && <Label size={11} muted>{item.type}</Label>}</RecordCell>
      <RecordCell column={columns[3]}>{first && <Label size={11} muted>{dnsInitiatorLabel(item)}</Label>}</RecordCell>
      <RecordCell column={columns[4]}>
        {answers.map(answer => <Row key={answer} style={{alignItems: 'flex-start', gap: 5}}>
          {cachedAddresses?.has(answer) && <CacheBadge />}
          <Label size={11} style={{flexShrink: 1}}>{answer}</Label>
        </Row>)}
        {!answers.length && !item.error && <Row style={{alignItems: 'flex-start', gap: 5}}>
          {item.cached && <CacheBadge />}
          <Label size={11} muted style={{flexShrink: 1}}>{item.entryAddressUnavailable ? '暂未取得入口 IP' : dnsEmptyAnswer(item)}</Label>
        </Row>}
        {first && !!item.error && <Label size={11} style={{color: colors.negative}}>{item.error}</Label>}
        {first && !item.error && answers.length > 0 && item.rcode === 'NXDOMAIN' && <Label size={11} muted>{dnsEmptyAnswer(item)}</Label>}
        {first && !!item.addressWarning && !item.reference && <Label size={10} style={{color: colors.warning}}>{item.addressWarning}</Label>}
      </RecordCell>
      <RecordCell column={columns[5]}><Label size={11} muted>{server}</Label></RecordCell>
      <RecordCell column={columns[6]}>{first && <Label size={11} muted style={{textAlign: 'right'}}>{elapsed}</Label>}</RecordCell>
    </RecordLine>;
  })}</>;
});

const renderDnsRow = (item: DnsRecord) => <DnsRow item={item} />;
const dnsRowKey = (item: DnsRecord, index: number) => `${item.time}:${item.domain}:${item.type}:${index}`;

export const HomeDnsRecords = React.memo(function HomeDnsRecords({items}: {items: DnsRecord[]}) {
  return <HomeRecordTable columns={columns} minWidth={630} items={items}
    renderRow={renderDnsRow} keyExtractor={dnsRowKey} emptyTitle="暂无 DNS 查询记录" />;
});
