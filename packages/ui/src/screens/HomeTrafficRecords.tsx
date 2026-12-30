import React from 'react';
import {View} from 'react-native';
import type {ConnectionRecord} from '@nodex/contracts';
import {useVisualUi} from '../context';
import {connectionAge, requestTraffic} from '../home-traffic';
import {nativeTimestamp} from '../device-time';
import {bytes, first, recordTime, text} from '../model';
import {NodeName} from '../NodeName';
import {Label, Row} from '../primitives';
import {HomeRecordTable, RecordCell, RecordLine, type RecordColumn} from './HomeRecordTable';

const connections: RecordColumn[] = [
  {title: '来源', flex: 1.15}, {title: '目标', flex: 2}, {title: '协议', width: 38},
  {title: '规则', flex: 1.35}, {title: '出口', flex: 1.1}, {title: '下载', width: 58, align: 'right'},
  {title: '上传', width: 58, align: 'right'}, {title: '时长', width: 48, align: 'right'},
];
const requests: RecordColumn[] = [
  {title: '时间', width: 82}, {title: '来源', flex: 1}, {title: '目标', flex: 2.1},
  {title: '规则', flex: 1.8}, {title: '出口', flex: 1.15}, {title: '流量', width: 65, align: 'right'},
];

function Source({process, address}: {process?: unknown; address?: unknown}) {
  const {colors} = useVisualUi();
  const name = text(process, '');
  // invalid IP:0 表示来源地址无效，显示时省略。
  const src = address === 'invalid IP:0' ? '' : text(address, '');
  return <Row style={{gap: 6}}>
    <View style={{width: 22, height: 22, alignItems: 'center', justifyContent: 'center', borderRadius: 6, backgroundColor: colors.border}}>
      <Label size={10} muted weight="600">{Array.from(name)[0] || '?'}</Label>
    </View>
    <Label size={11} lines={1} weight={name ? '600' : '400'} style={{flexShrink: 1}}>{name || src || '—'}</Label>
  </Row>;
}

/** Windows 使用节点页的旗帜位图，普通出口名称按单行显示。 */
function Outbound({value}: {value: string}) {
  return <View style={{flexDirection: 'row', alignItems: 'center', minHeight: 18}}>
    <NodeName name={value || '—'} size={11} lines={1} />
  </View>;
}

type TrafficProps = {tab: 'connections'; connections: ConnectionRecord[]; sampledAt?: string}
  | {tab: 'requests'; requests: Record<string, unknown>[]};

export const HomeTrafficRecords = React.memo(function HomeTrafficRecords(props: TrafficProps) {
  if (props.tab === 'requests') return <HomeRecordTable columns={requests} minWidth={625} items={props.requests}
    keyExtractor={(row, index) => text(row.id, String(index))} emptyTitle="暂无最近请求" renderRow={row => <RecordLine>
      <RecordCell column={requests[0]}><Label size={11} muted>{recordTime(row.startedAt ?? row.time)}</Label></RecordCell>
      <RecordCell column={requests[1]}><Source process={row.process} address={row.source} /></RecordCell>
      <RecordCell column={requests[2]}><Label size={12} lines={1} weight="500">{first(row, ['destination', 'host', 'domain', 'name'])}</Label></RecordCell>
      <RecordCell column={requests[3]}><Label size={11} muted lines={1}>{text(row.rule, '')}</Label></RecordCell>
      <RecordCell column={requests[4]}><Outbound value={first(row, ['outbound', 'chain'])} /></RecordCell>
      <RecordCell column={requests[5]}><Label size={11}>{requestTraffic(row)}</Label></RecordCell>
    </RecordLine>} />;
  const sample = props.sampledAt ? nativeTimestamp(props.sampledAt) : Date.now();
  return <HomeRecordTable columns={connections} minWidth={615} items={props.connections}
    keyExtractor={row => row.id} emptyTitle="暂无实时连接" renderRow={row => <RecordLine>
      <RecordCell column={connections[0]}><Source process={row.process} address={row.source} /></RecordCell>
      <RecordCell column={connections[1]}><Label size={12} lines={1} weight="500">{text(row.destination)}</Label></RecordCell>
      <RecordCell column={connections[2]}><Label size={11} muted>{text(row.network).toUpperCase()}</Label></RecordCell>
      <RecordCell column={connections[3]}><Label size={11} muted lines={1}>{row.rule}</Label></RecordCell>
      <RecordCell column={connections[4]}><Outbound value={row.outbound || row.chain} /></RecordCell>
      <RecordCell column={connections[5]}><Label size={11}>{bytes(row.download)}</Label></RecordCell>
      <RecordCell column={connections[6]}><Label size={11}>{bytes(row.upload)}</Label></RecordCell>
      <RecordCell column={connections[7]}><Label size={11} muted>{connectionAge(row.startedAt, sample)}</Label></RecordCell>
    </RecordLine>} />;
});
