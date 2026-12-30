import React from 'react';
import {StyleSheet, View} from 'react-native';
import type {TrafficBreakdown, TrafficBreakdownRow, TrafficDay} from '@nodex/contracts';
import {useVisualUi} from '../context';
import {Icon} from '../icons';
import {bytes} from '../model';
import {Button, Empty, Label, Row} from '../primitives';
import {trafficDateLabel, TRAFFIC_PAGE_SIZE} from '../traffic-statistics';

type Pagination = {page: number; setPage: (page: number) => void};

function Pager({page, pages, setPage, busy}: Pagination & {pages: number; busy?: boolean}) {
  if (pages <= 1) return null;
  return <Row style={{justifyContent: 'flex-end', flexWrap: 'wrap'}}>
    <Button title="上一页" secondary compact disabled={busy || page <= 1} onPress={() => setPage(page - 1)} />
    <Label muted size={12}>{page} / {pages}</Label>
    <Button title="下一页" secondary compact disabled={busy || page >= pages} onPress={() => setPage(page + 1)} />
  </Row>;
}

export function UsageList({rows, page, setPage}: Pagination & {rows: readonly TrafficDay[]}) {
  const {colors, desktop} = useVisualUi();
  if (!rows.length) return <Empty title="暂无统计数据" />;
  const pages = Math.ceil(rows.length / TRAFFIC_PAGE_SIZE);
  const current = Math.min(page, pages);
  const displayed = rows.slice((current - 1) * TRAFFIC_PAGE_SIZE, current * TRAFFIC_PAGE_SIZE);
  const columns = {flex: 1, textAlign: 'right' as const};
  const size = desktop ? 13 : 12;
  return <View style={{gap: 8}}>
    <Row style={{padding: 8, borderRadius: 8, backgroundColor: colors.raised}}>
      <Label size={size} weight="600" style={{flex: 1.2}}>日期</Label>
      <Label size={size} weight="600" style={columns}>上传</Label>
      <Label size={size} weight="600" style={columns}>下载</Label>
    </Row>
    {displayed.map(row => <Row key={row.date} style={{paddingHorizontal: 8, minHeight: 36,
      borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border}}>
      <Label size={size} style={{flex: 1.2}}>{trafficDateLabel(row.date)}</Label>
      <Label size={size} style={columns}>{bytes(row.upload)}</Label>
      <Label size={size} style={columns}>{bytes(row.download)}</Label>
    </Row>)}
    <Pager page={current} pages={pages} setPage={setPage} />
  </View>;
}

function RankingRow({row, rank, app, total}: {row: TrafficBreakdownRow; rank: number; app: boolean; total: number}) {
  const {colors, desktop} = useVisualUi();
  // 应用名可重复，保留包名便于区分。聚合项不能和未识别流量混在一起。
  const name = row.other ? '其他' : row.name || (app ? '未识别应用' : '未识别域名');
  const label = app && row.name && !row.other ? row.label?.trim() : undefined;
  const amount = row.upload + row.download;
  const share = total > 0 ? Math.min(1, amount / total) : 0;
  // 宽屏把上下行并排放在域名右侧。手机保留整行给应用名和包名，流量放在条形图下方。
  const directions = <Row style={{columnGap: 12, rowGap: 2, flexWrap: 'wrap', maxWidth: desktop ? '50%' : '100%'}}>
    <Row style={{gap: 3}}>
      {!desktop && <Icon name="upload" size={13} color={colors.accentText} />}
      <Label size={11} style={{color: desktop ? colors.accentText : colors.muted}}>{`上传 ${bytes(row.upload)}`}</Label>
    </Row>
    <Row style={{gap: 3}}>
      {!desktop && <Icon name="download" size={13} color={colors.positive} />}
      <Label size={11} style={{color: desktop ? colors.positive : colors.muted}}>{`下载 ${bytes(row.download)}`}</Label>
    </Row>
  </Row>;
  return <Row style={{alignItems: 'flex-start', gap: 8}}>
    <Label size={12} weight="600" style={{minWidth: 20, textAlign: 'center', color: rank <= 3 ? colors.accentText : colors.muted}}>
      {rank}
    </Label>
    <View style={{flex: 1, minWidth: 0, gap: 4}}>
      <Row style={{alignItems: 'flex-start', gap: 8}}>
        <View style={{flex: 1, minWidth: 0}}>
          <Label size={13} weight="600" lines={2}>{label || name}</Label>
          {!!label && label !== name && <Label size={11} muted lines={2}>{name}</Label>}
        </View>
        {desktop && directions}
        <Label size={13} weight="600" style={desktop && {minWidth: 68, textAlign: 'right'}}>{bytes(amount)}</Label>
      </Row>
      {/* 所有页都以同一时间段的总流量为分母，翻页后条形长度仍可比较。 */}
      <View style={{height: 4, backgroundColor: colors.raised, borderRadius: 2, overflow: 'hidden'}}>
        <View style={{width: `${share * 100}%`, height: 4, backgroundColor: colors.positive}}>
          <View style={{width: `${amount ? row.upload / amount * 100 : 0}%`, height: 4, backgroundColor: colors.accentText}} />
        </View>
      </View>
      {!desktop && directions}
    </View>
  </Row>;
}

/** 排名和页码直接使用内核聚合结果，不在当前页重新排序或累计。 */
export function TrafficRanking({data, total, setPage, busy}: {
  data: TrafficBreakdown; total: number; setPage: (page: number) => void; busy: boolean;
}) {
  const app = data.kind === 'app';
  const offset = (data.page - 1) * data.pageSize;
  return <View style={{gap: 14}}>
    <Row style={{justifyContent: 'space-between', minHeight: 36}}>
      <Label size={15} weight="600">{app ? '应用流量排行' : '域名流量排行'}</Label>
      <Label size={12} muted>共 {data.total} 项</Label>
    </Row>
    {data.rows.length ? data.rows.map((row, index) =>
      <RankingRow key={row.other ? 'other' : `name:${row.name}`} row={row} app={app} rank={offset + index + 1} total={total} />)
      : <Empty title={app ? '暂无应用流量记录' : '暂无域名流量记录'} />}
    <Pager page={data.page} pages={Math.ceil(data.total / data.pageSize)} setPage={setPage} busy={busy} />
  </View>;
}
