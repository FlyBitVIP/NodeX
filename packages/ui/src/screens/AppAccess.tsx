import React, {memo, useCallback, useDeferredValue, useEffect, useMemo, useState} from 'react';
import {ActivityIndicator, FlatList, Image, StyleSheet, View} from 'react-native';
import type {AppAccessApp, AppAccessPolicy, ClientState} from '@nodex/contracts';
import {useScopedUi, useVisualUi} from '../context';
import {Icon} from '../icons';
import {Button, ButtonGroup, Chip, Empty, Field, IconButton, Interactive, Label, Row} from '../primitives';

const policies = [
  {value: 'all', label: '全部APP'},
  {value: 'allow', label: '白名单模式'},
  {value: 'deny', label: '黑名单模式'},
] as const;

const descriptions: Record<AppAccessPolicy['mode'], string> = {
  all: '所有应用都可以使用 VPN。',
  allow: '仅勾选的应用可以使用 VPN。Nodex 会保留在白名单内。',
  deny: '勾选的应用绕过 VPN，其余应用可以使用 VPN。',
};

const selectAccess = (state: ClientState) => ({
  saved: state.appAccessPolicy,
  apps: state.appAccessApps,
  error: state.appAccessError,
  loading: !!state.busy.loadAppAccess,
  saving: !!state.busy.saveAppAccess,
});

const packageKey = (app: AppAccessApp) => app.packageName;
const noPackages: readonly string[] = [];
const noApps: AppAccessApp[] = [];

function samePackages(first: readonly string[], second: readonly string[]) {
  if (first === second) return true;
  const names = new Set(second);
  return first.length === names.size && first.every(name => names.has(name));
}

function samePolicy(first: AppAccessPolicy, second: AppAccessPolicy) {
  return first.mode === second.mode && samePackages(first.allow, second.allow) && samePackages(first.deny, second.deny);
}

const AppRow = memo(function AppRow({app, checked, disabled, onToggle}: {
  app: AppAccessApp;
  checked: boolean;
  disabled: boolean;
  onToggle: (name: string) => void;
}) {
  const {colors} = useVisualUi();
  return <Interactive accessibilityRole="checkbox" accessibilityLabel={app.name} accessibilityHint={app.packageName}
    accessibilityState={{checked, disabled}} disabled={disabled} onPress={() => onToggle(app.packageName)}
    style={({pressed}) => [styles.appRow, {
      borderColor: colors.divider, backgroundColor: pressed ? colors.raised : colors.card,
    }]}>
    <View style={[styles.iconTile, {backgroundColor: colors.raised}]}>
      {app.icon ? <Image source={{uri: app.icon}} accessible={false} style={styles.appIcon} /> :
        <Icon name="nodes" size={22} color={colors.muted} />}
    </View>
    <View style={styles.appText}>
      <Label weight="600" lines={1}>{app.name}</Label>
      <Label size={12} muted lines={1}>{app.packageName}</Label>
    </View>
    <View style={[styles.checkbox, {borderColor: checked ? colors.accentBorder : colors.controlBorder,
      backgroundColor: checked ? colors.accent : 'transparent'}]}>
      {checked && <Icon name="check" size={16} color={colors.onAccent} />}
    </View>
  </Interactive>;
});

export function AppAccessScreen() {
  const {state: {saved, apps, error, loading, saving}, client, colors} = useScopedUi(selectAccess);
  const [draft, setDraft] = useState<AppAccessPolicy>();
  const [search, setSearch] = useState('');
  const [selectedOnly, setSelectedOnly] = useState(false);
  const searchTerm = useDeferredValue(search.trim().toLowerCase());
  const load = useCallback(() => {void client.command('loadAppAccess');}, [client]);
  useEffect(load, [load]);
  // 仅在系统确认了当前草稿时切换到已保存状态；刷新应用列表和保存失败都保留草稿。
  useEffect(() => {
    if (saved) setDraft(current => current && samePolicy(current, saved) ? undefined : current);
  }, [saved]);

  const policy = draft ?? saved;
  const mode = policy?.mode ?? 'all';
  const listKey = mode === 'deny' ? 'deny' : 'allow';
  const selected = useMemo(() => new Set(mode === 'all' ? noPackages : policy?.[listKey] ?? noPackages),
    [mode, policy, listKey]);
  const installed = useMemo(() => new Set(apps?.map(packageKey)), [apps]);
  const selectedCount = useMemo(() => Array.from(selected).filter(name => installed.has(name)).length, [installed, selected]);
  const searchResults = useMemo(() => {
    const catalog = apps ?? noApps;
    return searchTerm ? catalog.filter(app => app.name.toLowerCase().includes(searchTerm) ||
      app.packageName.toLowerCase().includes(searchTerm)) : catalog;
  }, [apps, searchTerm]);
  const shownApps = useMemo(() => selectedOnly ? searchResults.filter(app => selected.has(app.packageName)) : searchResults,
    [searchResults, selected, selectedOnly]);
  const changed = !!policy && !!saved && !samePolicy(policy, saved);
  const valid = mode !== 'allow' || selectedCount > 0;
  const changeMode = (value: string) => {
    if (!policy || policy.mode === value) return;
    setDraft({...policy, mode: value as AppAccessPolicy['mode']});
    setSelectedOnly(false);
  };
  const toggleApp = useCallback((name: string) => {
    if (mode === 'all') return;
    setDraft(current => {
      const previous = current ?? saved;
      if (!previous) return current;
      const packages = previous[listKey];
      return {...previous, [listKey]: packages.includes(name) ? packages.filter(item => item !== name) : [...packages, name]};
    });
  }, [listKey, mode, saved]);
  const renderApp = useCallback(({item}: {item: AppAccessApp}) =>
    <AppRow app={item} checked={selected.has(item.packageName)} disabled={saving} onToggle={toggleApp} />,
  [saving, selected, toggleApp]);

  if (!policy) return <Empty title={loading ? '正在读取应用访问设置' : '应用访问设置未载入'} message={error}
    action={loading ? <ActivityIndicator color={colors.accent} /> : <Button title="重试" secondary onPress={load} />} />;

  return <View style={styles.screen}>
    <ButtonGroup options={policies} value={mode} onChange={changeMode} disabled={saving} stretch />
    <Label size={12} muted>{descriptions[mode]}</Label>
    {mode !== 'all' ? <>
      <Row style={styles.searchBar}>
        <View style={styles.searchField}><Field placeholder="搜索应用名称或包名" value={search} onChangeText={setSearch} /></View>
        <IconButton icon="refresh" label="刷新应用列表" onPress={load} busy={loading} disabled={saving} />
      </Row>
      <FlatList style={styles.list} data={shownApps} renderItem={renderApp} keyExtractor={packageKey}
        keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
        initialNumToRender={10} maxToRenderPerBatch={12} windowSize={5}
        ListEmptyComponent={loading ? <ActivityIndicator style={styles.loader} color={colors.accent} /> :
          <Empty title={!apps ? '应用列表未载入' : searchTerm ? '没有匹配的应用' : selectedOnly ? '尚未勾选应用' : '没有可选应用'} />} />
    </> : null}
    {!!error && <Label size={12} style={{color: colors.negative}}>{error}</Label>}
    {!error && !valid && <Label size={12} style={{color: colors.warning}}>请至少勾选一个已安装的应用。</Label>}
    <Row style={[styles.footer, {backgroundColor: colors.card, borderColor: colors.border}]}>
      <View style={styles.summary}>
        {mode !== 'all' && <Row style={styles.selection}>
          <Label size={13} weight="600">已选 {selectedCount}</Label>
          <Chip title="仅已选" selected={selectedOnly} onPress={() => setSelectedOnly(value => !value)} />
        </Row>}
      </View>
      <Button title="应用" disabled={!changed || !valid || loading} busy={saving}
        onPress={() => {void client.command('saveAppAccess', {...policy});}} />
    </Row>
  </View>;
}

const styles = StyleSheet.create({
  screen: {flex: 1, minHeight: 0, gap: 9},
  list: {flex: 1, minHeight: 0, borderRadius: 15},
  searchBar: {gap: 6},
  searchField: {flex: 1, minWidth: 0},
  loader: {marginTop: 30},
  appRow: {minHeight: 66, flexDirection: 'row', alignItems: 'center', gap: 13, paddingHorizontal: 12,
    paddingVertical: 9, borderBottomWidth: StyleSheet.hairlineWidth},
  iconTile: {width: 44, height: 44, borderRadius: 10, overflow: 'hidden', alignItems: 'center', justifyContent: 'center'},
  appIcon: {width: 44, height: 44},
  appText: {flex: 1, minWidth: 0, gap: 2},
  checkbox: {width: 23, height: 23, borderWidth: 1.5, borderRadius: 6, alignItems: 'center', justifyContent: 'center'},
  footer: {padding: 8, paddingLeft: 13, minHeight: 56, borderWidth: StyleSheet.hairlineWidth, borderRadius: 15},
  summary: {flex: 1, minWidth: 0},
  selection: {flexWrap: 'wrap', gap: 7},
});
