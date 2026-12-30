import React from 'react';
import {View} from 'react-native';
import type {DnsRecord} from '@nodex/contracts';
import {useVisualUi} from '../context';
import {dnsAnswerGroups, dnsEmptyAnswer} from '../dns-records';
import {Label, Row} from '../primitives';

export function DnsAnswerHeading() {
  return <Row style={{alignItems: 'flex-start'}}>
    {['DNS 应答', '解析 DNS'].map(title => <View key={title} style={{flex: 1, minWidth: 0}}><Label size={10} muted>{title}</Label></View>)}
  </Row>;
}

/** 地址和应答服务器共用一行，行高取两列内容所需高度的较大值。 */
export function DnsAnswerColumns({item, activeQuery, size = 12}: {item: DnsRecord; activeQuery?: boolean; size?: number}) {
  const {colors} = useVisualUi();
  return <View style={{gap: 4}}>
    {dnsAnswerGroups(item).map(({server, answers}) => <Row key={server} style={{alignItems: 'flex-start'}}>
      <View style={{flex: 1, minWidth: 0}}>
        {answers.length > 0 ? <Label size={size}>{answers.map(ip => item.ttl?.[ip] === undefined ? ip : `${ip} · TTL ${item.ttl[ip]} s`).join('\n')}</Label>
          : !item.error && <Label size={size} muted>{item.entryAddressUnavailable ? '暂未取得入口 IP' : dnsEmptyAnswer(item)}</Label>}
      </View>
      <View style={{flex: 1, minWidth: 0}}><Label size={size} muted>{server}</Label></View>
    </Row>)}
    {!!item.error && <Label size={size} style={{color: activeQuery ? colors.muted : colors.negative}}>{activeQuery ? '查询未成功' : item.error}</Label>}
    {!item.error && item.answers.length > 0 && item.rcode === 'NXDOMAIN' && <Label size={size} muted>{dnsEmptyAnswer(item)}</Label>}
    {!!item.addressWarning && !item.reference && <Label size={10} muted>{item.addressWarning}</Label>}
  </View>;
}
