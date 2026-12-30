import React, {useMemo, useState} from 'react';
import {ActivityIndicator, FlatList, Platform, ScrollView, StyleSheet, View} from 'react-native';
import type {AppUpdateDownloadProgress, ClientState} from '@nodex/contracts';
import {useScopedUi, useVisualUi} from '../context';
import {bytes, first, text} from '../model';
import {Button, ButtonGroup, Card, Empty, IconButton, Interactive, Label, Row} from '../primitives';
import {LOG_LEVEL_FILTERS, type LogLevelFilter, selectLogRows, formatLogLevel} from '../log-model';
import {date} from '../device-time';
import {NODEX_VERSION} from '../version';

const logState = (state: ClientState) => ({logs: state.logs, busy: state.busy});
const updateState = (state: ClientState) => ({update: state.update, busy: state.busy});
const downloadState = (state: ClientState) => ({status: state.update?.status, progress: state.update?.downloadProgress});
type LogItem = ClientState['logs'][number];

const LogRow = React.memo(function LogRow({item}: {item: LogItem}) {
  const {colors} = useVisualUi();
  const level = item.level?.trim().toLowerCase();
  const color = level === 'error' ? colors.negative : level === 'warning' || level === 'warn' ? colors.warning : colors.muted;
  return <View style={{paddingVertical: 8, gap: 4, borderBottomColor: colors.border, borderBottomWidth: .5}}>
    <Label size={11} style={{color}}>{date(item.time)} {formatLogLevel(item.level)}</Label><Label size={12}>{item.message}</Label>
  </View>;
});

type LogListItem = ReturnType<typeof selectLogRows>[number];
const renderLog = ({item}: {item: LogListItem}) => <LogRow item={item.record} />;
const logKey = (item: LogListItem) => item.key;
export function LogsScreen() {
  const {state, run, colors, desktop} = useScopedUi(logState);
  const [filter, setFilter] = useState<LogLevelFilter>(LOG_LEVEL_FILTERS[0].value);
  // 新记录从顶部进入，切换等级时重建列表回到首行，不向已卸载的原生列表发送滚动命令。
  const logs = useMemo(() => selectLogRows(state.logs, filter), [state.logs, filter]);
  return <View style={{flex: 1, minHeight: 0, gap: 12}}>
    <Row style={{justifyContent: 'space-between', gap: desktop ? 6 : 4}}>
      {desktop ? <ButtonGroup options={LOG_LEVEL_FILTERS} value={filter} onChange={value => setFilter(value as LogLevelFilter)} style={{flexShrink: 1}} /> :
        <ScrollView horizontal style={{flexShrink: 1}} showsHorizontalScrollIndicator={false} contentContainerStyle={{alignItems: 'center'}}>
          <Row style={{gap: 2, padding: 2, borderRadius: 12, backgroundColor: colors.raised}}>
            {LOG_LEVEL_FILTERS.map(option => <Interactive key={option.value} accessibilityRole="button" accessibilityLabel={option.label} accessibilityState={{selected: filter === option.value}}
              onPress={() => setFilter(option.value)} style={{minHeight: 44, minWidth: 40, paddingHorizontal: 6, alignItems: 'center', justifyContent: 'center', borderRadius: 9, backgroundColor: filter === option.value ? colors.accentFill : colors.raised}}>
              <Label size={12} lines={1} style={{color: filter === option.value ? colors.accentFillMuted : colors.muted}}>{option.label}</Label>
            </Interactive>)}
          </Row>
        </ScrollView>}
      <Row style={{gap: 0}}><IconButton icon="trash" label="清空日志" disabled={!state.logs.length} busy={state.busy.clearLogs} onPress={() => {void run('clearLogs');}} /><IconButton icon="refresh" label="刷新日志" busy={state.busy.loadLogs} onPress={() => {void run('loadLogs');}} /></Row></Row>
    <Card style={{flex: 1, minHeight: 0, padding: 0, borderRadius: 14, overflow: 'hidden'}}>
      {logs.length ? <FlatList key={filter} data={logs} renderItem={renderLog}
        keyExtractor={logKey}
        initialNumToRender={12} maxToRenderPerBatch={12} windowSize={3}
        style={{flex: 1, minHeight: 0}} contentContainerStyle={{padding: 16, justifyContent: 'flex-start'}} />
        : <Empty title={state.logs.length ? '当前等级暂无日志' : '暂无日志'} />}
    </Card>
  </View>;
}

function UpdateDownloadProgress({progress, compact = false}: {progress?: AppUpdateDownloadProgress; compact?: boolean}) {
  const {colors} = useVisualUi();
  if (!progress) return <Row>
    <ActivityIndicator size="small" color={colors.accent} accessibilityLabel="正在下载更新包" />
    <Label size={12} muted>{compact ? '正在下载更新…' : '正在获取下载进度…'}</Label>
  </Row>;
  const percentage = progress.receivedBytes / progress.totalBytes * 100;
  const receivedPercentage = Math.floor(percentage);
  const route = progress.route === 'proxy' ? '代理' : progress.route === 'direct' ? '直连' : undefined;
  const details = [compact && '更新下载', route, `${bytes(progress.receivedBytes)} / ${bytes(progress.totalBytes)}`].filter(Boolean).join(' · ');
  const trackHeight = compact ? 4 : 6;
  return <View style={{flexDirection: compact ? 'column-reverse' : 'column', gap: compact ? 4 : 8}}>
    <View accessible accessibilityRole="progressbar" accessibilityLabel="更新包下载进度"
      accessibilityValue={{min: 0, max: 100, now: receivedPercentage}}
      style={{height: trackHeight, backgroundColor: colors.raised, borderRadius: 3, overflow: 'hidden'}}>
      <View style={{height: trackHeight, width: `${percentage}%`, backgroundColor: colors.accent, borderRadius: 3}} />
    </View>
    <Row style={{justifyContent: 'space-between', flexWrap: 'wrap'}}>
      <Label size={12} muted>{details}</Label>
      <Label size={12} muted>{receivedPercentage}%</Label>
    </Row>
  </View>;
}

/** 独立订阅下载状态，后台更新期间只重绘进度区域。 */
export function BackgroundUpdateProgress() {
  const {state, colors, desktop} = useScopedUi(downloadState);
  if (state.status !== 'downloading') return null;
  return <View style={{paddingHorizontal: desktop ? 20 : 16, paddingVertical: 8,
    backgroundColor: colors.card, borderBottomColor: colors.divider, borderBottomWidth: StyleSheet.hairlineWidth}}>
    <UpdateDownloadProgress progress={state.progress} compact />
  </View>;
}

export function UpdateScreen() {
  const {state, colors, run} = useScopedUi(updateState);
  const update = state.update ?? {};
  const status = text(update.status, 'idle');
  const appStore = Platform.OS === 'ios';
  const verified = update.verified === true;
  const labels: Record<string, string> = {idle: '检查是否有新版本', checking: '正在检查更新', available: '发现新版本', upToDate: '当前已是最新版本', downloading: '正在下载', ready: '更新已准备好', installing: '正在安装', error: '更新失败'};
  return <View style={{gap: 16}}>
    <Card><Label size={23} weight="600">{labels[status] || '版本信息'}</Label><Label size={13} muted>当前版本 {first(update, ['currentVersion', 'current_version'], NODEX_VERSION)}</Label>
      {update.version !== undefined && <Label>新版本 {text(update.version)}</Label>}
      {appStore && <Label size={12} muted>通过 App Store 更新 iPhone 和 iPad 版本。</Label>}
      {update.notes !== undefined && <Label size={13}>{text(update.notes, '')}</Label>}
      {status === 'downloading' && <UpdateDownloadProgress progress={state.update?.downloadProgress} />}
      <Row style={{flexWrap: 'wrap'}}>
        <Button title={appStore ? '检查商店更新' : '检查更新'} secondary disabled={state.busy.installUpdate || status === 'downloading' || status === 'installing'} busy={state.busy.checkUpdate || status === 'checking'} onPress={() => {void run('checkUpdate');}} />
        {!appStore && (status === 'available' || status === 'ready') && <Button title="更新" disabled={!verified} busy={state.busy.installUpdate} onPress={() => {void run('installUpdate');}} />}
        {appStore && (update.storeUrl || update.store_url) !== undefined && <Button title="前往 App Store" onPress={() => {void run('openExternal', {url: update.storeUrl ?? update.store_url});}} />}
      </Row>
      {['available', 'ready'].includes(status) && !appStore && !verified && <Label size={12} style={{color: colors.warning}}>更新包尚未通过验证，暂不能安装。</Label>}
      {update.error !== undefined && <Label size={12} style={{color: colors.negative}}>{text(update.error)}</Label>}
    </Card>
  </View>;
}
