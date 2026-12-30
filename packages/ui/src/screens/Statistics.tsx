import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {BackHandler, FlatList, Platform, ScrollView, StyleSheet, View} from 'react-native';
import {useEdgeBackAction} from '../EdgeBackArea';
import type {ListRenderItemInfo, PointerEvent} from 'react-native';
import {DEFAULT_TRAFFIC_RETENTION_DAYS, MAX_TRAFFIC_RETENTION_DAYS} from '@nodex/contracts';
import type {ClientState, TrafficDay, TrafficStatistics} from '@nodex/contracts';
import {useScopedUi, useUiActions, useVisualUi} from '../context';
import {Icon} from '../icons';
import {bytes} from '../model';
import {Button, ButtonGroup, Card, Empty, IconButton, Interactive, Label, Row} from '../primitives';
import {trafficDateLabel, trafficPeriod, trafficPlotSegment, trafficRanges, TRAFFIC_PLOT_INSET} from '../traffic-statistics';
import {SettingInput} from './SettingInput';
import {SettingSectionTitle} from './SettingsLayout';
import {TrafficRanking, UsageList} from './TrafficLists';

const usageState = (state: ClientState) => ({profiles: state.profiles, running: state.core.state === 'running'});
const statisticsWidth = {width: '100%', maxWidth: 1120, alignSelf: 'center'} as const;
const subscriptionRowHeight = 42;
type SubscriptionOption = {id: string; name: string};
const subscriptionKey = (item: SubscriptionOption) => item.id;
const subscriptionRowLayout = (_items: ArrayLike<SubscriptionOption> | null | undefined, index: number) =>
  ({index, length: subscriptionRowHeight, offset: index * subscriptionRowHeight});

function UsageChart({rows}: {rows: readonly TrafficDay[]}) {
  const {colors, desktop, desktopPlatform} = useVisualUi();
  const [width, setWidth] = useState(0);
  const [hoveredDate, setHoveredDate] = useState<string>();
  const singleDay = rows.length === 1;
  const height = singleDay ? 124 : desktop ? 240 : 160;
  // 纵轴按实际用量缩放，刚启用统计时也能看到 KB 级别的变化。
  const peak = Math.max(4, ...rows.map(row => Math.max(row.upload, row.download)));
  const maxBytes = Math.ceil(peak / 4) * 4;
  const plotWidth = width - TRAFFIC_PLOT_INSET * 2;
  const step = plotWidth / Math.max(1, rows.length - 1);
  const series = useMemo(() => ([
    {name: '上传', key: 'upload', color: colors.accentText},
    {name: '下载', key: 'download', color: colors.positive},
  ] as const).map(item => {
    const points = rows.map((row, index) => ({
      x: TRAFFIC_PLOT_INSET + index * step,
      y: height - TRAFFIC_PLOT_INSET - row[item.key] / maxBytes * (height - TRAFFIC_PLOT_INSET * 2),
    }));
    const lines = plotWidth > 0 ? points.slice(1).map((point, index) => <View key={rows[index + 1].date}
      style={{position: 'absolute', backgroundColor: item.color, borderRadius: 1,
        ...trafficPlotSegment(points[index], point, desktopPlatform === 'windows')}} />) : null;
    return {...item, points, lines};
  }), [colors.accentText, colors.positive, desktopPlatform, height, maxBytes, plotWidth, rows, step]);
  const axis = rows.length > Math.max(3, Math.min(7, Math.floor(width / 45)))
    ? [0, Math.floor((rows.length - 1) / 2), rows.length - 1] : rows.map((_, index) => index);
  const hoveredIndex = rows.findIndex(row => row.date === hoveredDate);
  const hovered = plotWidth > 0 ? rows[hoveredIndex] : undefined;
  const guideX = TRAFFIC_PLOT_INSET + hoveredIndex * step;
  const tooltipWidth = Math.min(156, width - 16);
  const tooltipLeft = guideX + 10 + tooltipWidth <= width - 8 ? guideX + 10 : Math.max(8, guideX - 10 - tooltipWidth);

  function trackHover(event: PointerEvent) {
    const {offsetX} = event.nativeEvent;
    if (step <= 0 || !Number.isFinite(offsetX)) return;
    // 取鼠标横坐标最近的日期，提示框直接使用该日的统计值。
    const index = Math.round((offsetX - TRAFFIC_PLOT_INSET) / step);
    setHoveredDate(rows[Math.max(0, Math.min(rows.length - 1, index))]?.date);
  }
  return <View style={{gap: 10}}>
    <Row style={{gap: 14, justifyContent: 'flex-end'}}>
      {series.map(item => <Row key={item.key} style={{gap: 6}}>
        <View style={{width: 10, height: 3, borderRadius: 2, backgroundColor: item.color}} />
        <Label size={12}>{item.name}</Label>
      </Row>)}
    </Row>
    <Row style={{alignItems: 'stretch', gap: 8}}>
      <View style={{width: 60, height, justifyContent: 'space-between'}}>
        {[1, .75, .5, .25, 0].map(fraction => <Label key={fraction} muted size={10} lines={1}>{bytes(maxBytes * fraction, '', 1)}</Label>)}
      </View>
      <View accessibilityLabel={singleDay ? '今日上传和下载柱状图' : '每日上传和下载折线图'} accessible pointerEvents={desktop ? 'box-only' : undefined}
        onLayout={event => setWidth(event.nativeEvent.layout.width)}
        onPointerMove={desktop && !singleDay ? trackHover : undefined} onPointerLeave={desktop ? () => setHoveredDate(undefined) : undefined}
        style={{flex: 1, height, overflow: 'hidden', minWidth: 0}}>
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          {[0, .25, .5, .75, 1].map(fraction => <View key={fraction} style={{position: 'absolute', left: 0, right: 0,
            top: Math.round(fraction * (height - 1)), height: StyleSheet.hairlineWidth, backgroundColor: colors.border}} />)}
          {/* 一天只有一个采样点，使用成对的柱子，避免折线区域完全空白。 */}
          {singleDay ? <Row style={{flex: 1, alignItems: 'flex-end', justifyContent: 'center'}}>
            {series.map(item => <View key={item.key} style={{width: 32, height: height * rows[0][item.key] / maxBytes,
              backgroundColor: item.color, borderTopLeftRadius: 5, borderTopRightRadius: 5}} />)}
          </Row> : series.map(item => <React.Fragment key={item.key}>{item.lines}</React.Fragment>)}
          {hovered && <>
            <View style={{position: 'absolute', left: guideX, top: 0, bottom: 0, width: StyleSheet.hairlineWidth,
              backgroundColor: colors.muted}} />
            {series.map(item => <View key={item.key} style={{position: 'absolute', left: guideX - 3, top: item.points[hoveredIndex].y - 3,
              width: 6, height: 6, borderRadius: 3, backgroundColor: item.color}} />)}
            {tooltipWidth > 0 && <View style={{position: 'absolute', left: tooltipLeft, top: 8, width: tooltipWidth, padding: 8,
              borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.controlBorder, backgroundColor: colors.raised}}>
              <Label size={12} weight="600">{trafficDateLabel(hovered.date)}</Label>
              {series.map(item => <Label key={item.key} size={12} style={{color: item.color}}>{`${item.name} ${bytes(hovered[item.key])}`}</Label>)}
            </View>}
          </>}
        </View>
      </View>
    </Row>
    <Row style={{marginLeft: 68, justifyContent: singleDay ? 'center' : 'space-between', gap: 2}}>
      {axis.map(index => <Label key={index} size={10} muted>{trafficDateLabel(rows[index].date, true)}</Label>)}
    </Row>
  </View>;
}

function UsageOverview({period, retention, range, onChange}: {
  period: ReturnType<typeof trafficPeriod>; retention: number; range: number; onChange: (days: number) => void;
}) {
  const {colors, desktop} = useVisualUi();
  const metrics = [
    {label: '总流量', value: period.total, icon: 'outbound', color: colors.text},
    {label: '上传', value: period.upload, icon: 'upload', color: colors.accentText},
    {label: '下载', value: period.download, icon: 'download', color: colors.positive},
  ] as const;
  return <Card style={{gap: 14}}>
    <Row style={{justifyContent: 'space-between', flexWrap: 'wrap'}}>
      {desktop && <Label size={15} weight="600">流量概览</Label>}
      <Row style={{gap: 3, padding: 3, borderRadius: 12, backgroundColor: colors.raised, flexWrap: 'wrap', flexGrow: desktop ? 0 : 1}}>
        {trafficRanges(retention).map(days => {
          const label = days === 1 ? '今天' : `近${days}天`;
          const selected = range === days;
          return <Interactive key={days} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{selected}}
            onPress={() => onChange(days)} style={({pressed}) => ({minHeight: desktop ? 30 : 40, borderRadius: 9,
              paddingHorizontal: desktop ? 12 : 3, flexGrow: 1, alignItems: 'center', justifyContent: 'center',
              backgroundColor: selected ? colors.accentFill : undefined, opacity: pressed ? .76 : 1})}>
            <Label size={12} weight={selected ? '600' : '400'} style={{color: selected ? colors.accentFillText : colors.muted}}>{label}</Label>
          </Interactive>;
        })}
      </Row>
    </Row>
    <Row style={{gap: 6, alignItems: 'flex-start'}}>
      {metrics.map(item => <View key={item.label} style={{flex: 1, gap: 2, minWidth: 0, alignItems: 'center'}}>
        <Row style={{gap: 4}}>
          <Icon name={item.icon} size={15} color={item.color} />
          <Label size={12} muted>{item.label}</Label>
        </Row>
        <Label size={desktop ? 22 : 15} weight="600" style={{textAlign: 'center'}}>{bytes(item.value)}</Label>
      </View>)}
    </Row>
  </Card>;
}

export function StatisticsScreen() {
  const {client, state, colors, desktop, contentWidth, confirm, notify} = useScopedUi(usageState);
  const [selected, setSelected] = useState<ReadonlySet<string> | null>(null);
  const [picker, setPicker] = useState(false);
  const [viewportHeight, setViewportHeight] = useState(274);
  const [mode, setMode] = useState('chart');
  const [range, setRange] = useState(DEFAULT_TRAFFIC_RETENTION_DAYS);
  const [page, setPage] = useState(1);
  const [rankingPage, setRankingPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [reading, setReading] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [result, setResult] = useState<{key: string; data?: TrafficStatistics; error?: string}>();
  const profileIds = useMemo(() => state.profiles.map(profile => profile.id), [state.profiles]);
  const subscriptionOptions = useMemo(() => [{id: '', name: '全选'}, ...state.profiles], [state.profiles]);
  const ids = useMemo(() => selected === null ? profileIds : profileIds.filter(id => selected.has(id)), [profileIds, selected]);
  const activeIds = useMemo(() => new Set(ids), [ids]);
  const query = JSON.stringify(ids);
  const data = result?.key === query ? result.data : undefined;
  const error = result?.key === query ? result.error : undefined;
  const period = useMemo(() => data && trafficPeriod(data.rows, data.today, range), [data, range]);
  const columns = desktop && contentWidth >= 840 && !!data?.breakdown;

  useEffect(() => {
    const read = client.readTrafficStatistics;
    if (!read || !ids.length || clearing) {
      setReading(false);
      return;
    }
    const profiles: string[] = JSON.parse(query);
    let active = true;
    let loading = false;
    const load = () => {
      if (loading) return;
      loading = true;
      setReading(true);
      void read(profiles, {days: range, page: rankingPage}).then(data => {
        if (!active) return;
        // 首次读取才知道实际保存期。缩短保存期后，按已有天数重查明细，避免总览与排行口径不同。
        if (!trafficRanges(data.retentionDays).includes(range)) {
          setRange(Math.min(data.retentionDays, DEFAULT_TRAFFIC_RETENTION_DAYS));
          setPage(1);
          setRankingPage(1);
        } else if (data.breakdown) {
          // 跨天清理历史记录后，末页可能已不存在。
          const {total, pageSize} = data.breakdown;
          setRankingPage(Math.min(rankingPage, Math.max(1, Math.ceil(total / pageSize))));
        }
        setResult({key: query, data});
      }).catch(error => {
        if (active) setResult({key: query, error: error instanceof Error ? error.message : '读取流量统计失败'});
      }).finally(() => {
        loading = false;
        if (active) setReading(false);
      });
    };
    load();
    const timer = state.running ? setInterval(load, 15_000) : undefined;
    return () => {active = false; if (timer !== undefined) clearInterval(timer);};
  }, [client, query, ids.length, range, rankingPage, refresh, state.running, clearing]);

  const closePicker = useCallback(() => setPicker(false), []);
  useEdgeBackAction(picker ? closePicker : undefined);
  useEffect(() => {
    if (!picker || Platform.OS !== 'android') return;
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {closePicker(); return true;});
    return () => listener.remove();
  }, [picker, closePicker]);

  function reload() {
    setPicker(false);
    if (!reading && !clearing) setRefresh(previous => previous + 1);
  }

  function changeRange(days: number) {
    if (days === range) return;
    setRange(days);
    setPage(1);
    setRankingPage(1);
  }

  const allSelected = ids.length === profileIds.length;
  const select = useCallback((id: string) => {
    setSelected(previous => {
      const selectedIds = previous === null ? profileIds : profileIds.filter(item => previous.has(item));
      if (!id) return selectedIds.length === profileIds.length ? new Set<string>() : null;
      const next = new Set(selectedIds);
      if (!next.delete(id)) next.add(id);
      return next.size === profileIds.length ? null : next;
    });
    setPage(1);
    setRankingPage(1);
  }, [profileIds]);
  const renderSubscription = useCallback(({item}: ListRenderItemInfo<SubscriptionOption>) => {
    const checked = item.id ? activeIds.has(item.id) : allSelected;
    return <Interactive accessibilityRole="checkbox" accessibilityLabel={item.name} accessibilityState={{checked}} onPress={() => select(item.id)}
      style={{height: subscriptionRowHeight, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 6,
        borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border}}>
      <View style={{width: 17, height: 17, borderRadius: 4, borderWidth: 1, alignItems: 'center',
        justifyContent: 'center', borderColor: checked ? colors.accentBorder : colors.controlBorder}}>
        {checked && <Icon name="check" size={13} color={colors.accentText} />}
      </View>
      <Label lines={1} style={{flex: 1}}>{item.name}</Label>
    </Interactive>;
  }, [activeIds, allSelected, colors, select]);
  function clear() {
    setPicker(false);
    const action = client.clearTrafficStatistics;
    if (!action || !ids.length || clearing) return;
    confirm('清空流量统计', `清空所选 ${ids.length} 个订阅的统计数据？`, () => {
      setClearing(true);
      void action(ids).then(data => {
        setResult({key: query, data});
        setPage(1);
        setRankingPage(1);
      }).catch(error => notify(error instanceof Error ? error.message : '清空流量统计失败', 'error')).finally(() => setClearing(false));
    });
  }

  if (!state.profiles.length) return <Empty title="暂无订阅" />;
  if (!client.readTrafficStatistics) return <Empty title="当前内核无法读取流量统计" />;
  return <View style={{flex: 1, minHeight: 0}}>
    {/* 子按钮优先响应；点工具栏内边距、按钮间隙或宽窗口两侧时，由外层收起菜单。 */}
    <View testID="statistics-toolbar" style={picker && {backgroundColor: 'rgba(0,0,0,0.01)'}}
      onStartShouldSetResponder={picker ? () => true : undefined}
      onResponderRelease={picker ? () => setPicker(false) : undefined}>
      <Card style={statisticsWidth}>
        <Row style={{gap: 8}}>
          <Interactive accessibilityRole="button" accessibilityLabel="选择订阅" accessibilityState={{expanded: picker}} onPress={() => setPicker(open => !open)}
            style={{flex: 1, minHeight: 40, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
              paddingHorizontal: 12, borderRadius: 10, backgroundColor: colors.raised}}>
            <Label lines={1} style={{flex: 1}}>{allSelected ? '全部订阅' : ids.length === 1
              ? state.profiles.find(profile => profile.id === ids[0])?.name : ids.length ? `已选 ${ids.length} 个订阅` : '选择订阅'}</Label>
            <Icon name={picker ? 'chevronUp' : 'chevronDown'} size={14} color={colors.muted} />
          </Interactive>
          <IconButton icon="refresh" label="刷新流量统计" busy={reading} disabled={!ids.length || reading || clearing} onPress={reload} />
          <Button title="清空" secondary compact disabled={!ids.length || !client.clearTrafficStatistics || clearing} busy={clearing} onPress={clear} />
        </Row>
      </Card>
    </View>
    <View style={{flex: 1, minHeight: 0}} onLayout={event => setViewportHeight(event.nativeEvent.layout.height)}>
      <ScrollView pointerEvents={picker ? 'none' : 'auto'} style={{flex: 1}} contentContainerStyle={{paddingTop: 14, paddingBottom: 4}}
        accessibilityElementsHidden={picker} importantForAccessibility={picker ? 'no-hide-descendants' : 'auto'}>
        {!ids.length || !data || !period ? <Card style={statisticsWidth}>
          {!ids.length ? <Empty title="请先选择订阅" /> : error ? <Empty title={error} action={
            <Button title="重试" secondary busy={reading} disabled={reading || clearing} onPress={reload} />} />
            : <Empty title="正在读取流量统计" />}
        </Card> : <View style={[statisticsWidth, {gap: 14}]}>
          <UsageOverview period={period} range={range} retention={data.retentionDays} onChange={changeRange} />
          <View style={{flexDirection: columns ? 'row' : 'column', alignItems: columns ? 'flex-start' : 'stretch', gap: 14}}>
            <Card style={columns && {flex: 1, minWidth: 0}}>
              <Row style={{justifyContent: 'space-between', flexWrap: 'wrap'}}>
                <Label size={15} weight="600">每日流量</Label>
                <ButtonGroup options={[{value: 'chart', label: '图表'}, {value: 'list', label: '列表'}]} value={mode} onChange={setMode} />
              </Row>
              {mode === 'chart' ? <UsageChart key={range} rows={period.chart} />
                : <UsageList rows={period.list} page={page} setPage={setPage} />}
            </Card>
            {/* 仅有每日统计时不显示排行，切换区间后清除上一时段的排行。 */}
            {data.breakdown && <Card style={columns && {flex: 1, minWidth: 0}}>
              {data.breakdown.days === range
                ? <TrafficRanking data={data.breakdown} total={period.total} setPage={setRankingPage} busy={reading || clearing} />
                : <Empty title="正在读取流量排行" />}
            </Card>}
          </View>
        </View>}
      </ScrollView>
      {/* 列表和统计内容分层，展开时不重新布局图表。工具栏在遮罩外，首次点击仍可操作。 */}
      {picker && <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, {zIndex: 1}]}>
        <Interactive hand={false} accessibilityRole="button" accessibilityLabel="关闭订阅选择" onPress={() => setPicker(false)}
          style={[StyleSheet.absoluteFill, {backgroundColor: 'rgba(0,0,0,0.015)'}]} />
        <View pointerEvents="box-none" style={[statisticsWidth, {marginTop: 4, paddingHorizontal: desktop ? 16 : 20, zIndex: 1}]}>
          <View style={{borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
            backgroundColor: colors.raised, paddingHorizontal: 8}}>
            <FlatList data={subscriptionOptions} keyExtractor={subscriptionKey} renderItem={renderSubscription}
              initialNumToRender={6} maxToRenderPerBatch={6} windowSize={3} getItemLayout={subscriptionRowLayout}
              style={{height: Math.min(subscriptionOptions.length * subscriptionRowHeight, 218, Math.max(1, viewportHeight - 62))}}
              keyboardShouldPersistTaps="handled" />
            <View style={{alignSelf: 'flex-end', marginVertical: 6}}>
              <Button title="完成" compact secondary onPress={() => setPicker(false)} />
            </View>
          </View>
        </View>
      </View>}
    </View>
  </View>;
}

export function TrafficRetentionSetting() {
  const {client, notify} = useUiActions();
  const [saved, setSaved] = useState<number>();
  const [edit, setEdit] = useState(0);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!client.readTrafficStatistics) return;
    let active = true;
    setFailed(false);
    void client.readTrafficStatistics([]).then(result => {
      if (active) setSaved(result.retentionDays);
    }).catch(() => {if (active) setFailed(true);});
    return () => {active = false;};
  }, [client, revision]);
  if (!client.readTrafficStatistics || !client.setTrafficRetention) return null;
  function save(value: string) {
    if (saved === undefined || saving || !client.setTrafficRetention) return;
    // 失焦和直接离页均由 SettingInput 提交。重新编辑时始终以已保存的实际值为准。
    const resetInput = () => setEdit(previous => previous + 1);
    const input = value.trim();
    const next = input ? Number(input) : DEFAULT_TRAFFIC_RETENTION_DAYS;
    if ((input && !/^\d+$/.test(input)) || !Number.isInteger(next) || next < 1 || next > MAX_TRAFFIC_RETENTION_DAYS) {
      resetInput();
      notify(`流量保存天数必须为 1～${MAX_TRAFFIC_RETENTION_DAYS} 天`, 'warning');
      return;
    }
    if (saved === next) return resetInput();
    setSaving(true);
    void client.setTrafficRetention(next).then(result => {
      setSaved(result.retentionDays);
    }).catch(error => {
      resetInput();
      notify(error instanceof Error ? error.message : '保存流量统计设置失败', 'error');
    }).finally(() => setSaving(false));
  }
  return <Card>
    <SettingSectionTitle icon="outbound" title="流量统计" />
    {failed ? <Row style={{justifyContent: 'space-between'}}>
      <Label muted size={12}>无法读取流量保存天数</Label>
      <Button title="重试" secondary compact onPress={() => setRevision(previous => previous + 1)} />
    </Row> : <Row style={{justifyContent: 'space-between'}}>
      <View style={{flex: 1, gap: 3}}>
        <Label weight="500">保存天数</Label>
        <Label muted size={12}>可填 1～{MAX_TRAFFIC_RETENTION_DAYS} 天，留空恢复默认 {DEFAULT_TRAFFIC_RETENTION_DAYS} 天</Label>
      </View>
      <View style={{width: 82}}>
        <SettingInput key={edit} accessibilityLabel="流量保存天数" value={saved === undefined ? '' : String(saved)}
          placeholder={String(DEFAULT_TRAFFIC_RETENTION_DAYS)} style={{textAlign: 'center'}}
          editable={saved !== undefined && !saving} keyboardType="number-pad" onChangeText={save} />
      </View>
    </Row>}
  </Card>;
}
