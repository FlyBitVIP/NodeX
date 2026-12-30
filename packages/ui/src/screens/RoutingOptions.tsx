import React, {useEffect, useMemo, useRef, useState} from 'react';
import {ActivityIndicator, FlatList, View} from 'react-native';
import {CLIENT_LIMITS} from '@nodex/contracts';
import type {BuiltInRuleUpdate, RemoteRuleProvider, RemoteRuleProviderDraft, Resource, RoutingRules, RuleSetContentPage} from '@nodex/contracts';
import {useVisualUi} from '../context';
import {date} from '../model';
import {Button, Card, Empty, Field, IconButton, InteractiveSwitch, Label, Overlay, Row} from '../primitives';
import {FormChoice} from './RoutingControls';

const behaviors = [
  {value: 'auto', label: '自动识别'},
  {value: 'domain', label: '域名（domain）'},
  {value: 'ipcidr', label: 'IP 网段（ipcidr）'},
  {value: 'classical', label: '经典规则（classical）'},
];
const formats = ['yaml', 'text', 'mrs'].map(value => ({value, label: value.toUpperCase()}));
const headerToken = /^[!#$%&'*+.^_`|~\w-]+$/u;
type BuiltInProvider = NonNullable<RoutingRules['builtInProviders']>[number];
type ProviderRow = {kind: 'remote'; provider: RemoteRuleProvider} | {kind: 'builtin'; provider: BuiltInProvider};
type PreviewLoader = (name: string, offset: number) => Promise<RuleSetContentPage>;

function parseHeaders(text: string): RemoteRuleProvider['headers'] | null {
  const entries = new Map<string, string[]>();
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const colon = line.indexOf(':');
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (colon < 1 || !headerToken.test(name) || /[\u0000-\u0008\u000a-\u001f\u007f]/u.test(value)) return null;
    const values = entries.get(name) ?? [];
    values.push(value);
    entries.set(name, values);
  }
  return entries.size ? Object.fromEntries([...entries].map(([name, values]) => [name, values.length === 1 ? values[0] : values])) : undefined;
}

function validRuleUrl(text: string) {
  if (!/^https?:\/\/[^\s\\]+$/iu.test(text)) return false;
  try {
    const url = new URL(text);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !!url.hostname;
  } catch {return false;}
}

function suggestedRuleName(text: string) {
  try {
    const url = new URL(text);
    const filename = decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) ?? '');
    const name = filename.replace(/\.(?:ya?ml|txt|list|mrs)$/iu, '').replace(/[,\x00-\x1f\x7f/\\]/gu, '-').trim();
    return (name || url.hostname).slice(0, CLIENT_LIMITS.remoteRuleNameLength);
  } catch {return '';}
}

function intervalLabel(seconds: number) {
  if (!seconds) return '仅手动更新';
  for (const [length, unit] of [[86400, '天'], [3600, '小时'], [60, '分钟']] as const) {
    if (seconds % length === 0) return `每 ${seconds / length} ${unit}更新`;
  }
  return `每 ${seconds} 秒更新`;
}

export function RemoteRuleForm({provider, originalName, names, targets, close, save}: {
  provider: RemoteRuleProviderDraft; originalName?: string; names: readonly string[]; targets: readonly string[];
  close: () => void; save: (provider: RemoteRuleProviderDraft, target?: string) => void;
}) {
  const {colors} = useVisualUi();
  const [value, setValue] = useState(provider);
  const [interval, setInterval] = useState(String(provider.interval));
  const [addRule, setAddRule] = useState(false);
  const [target, setTarget] = useState(targets[0] ?? '');
  const [headers, setHeaders] = useState(() => Object.entries(provider.headers ?? {}).flatMap(([name, entry]) =>
    (Array.isArray(entry) ? entry : [entry]).map(item => `${name}: ${item}`)).join('\n'));
  const patch = (fields: Partial<RemoteRuleProviderDraft>) => setValue(current => ({...current, ...fields}));
  const {detect, ...config} = value;
  const url = value.url.trim();
  const suggestedName = suggestedRuleName(url);
  const name = value.name.trim() || suggestedName;
  const parsedHeaders = parseHeaders(headers);
  const parsedInterval = Number(interval);
  const duplicate = name !== originalName && names.includes(name);
  const valid = name.length > 0 && !/[,\x00-\x1f\x7f]/u.test(name) && !duplicate && validRuleUrl(url)
    && /^\d+$/u.test(interval) && parsedInterval <= CLIENT_LIMITS.remoteRuleIntervalSeconds && parsedHeaders !== null && (!addRule || targets.includes(target));
  return <Overlay title={originalName ? '编辑远程规则集' : '新增远程规则集'} close={close} dropdowns footer={<>
    <Button title="取消" secondary onPress={close} />
    <Button title="确定" disabled={!valid} onPress={() => save({
      ...config, ...(detect ? {detect: true} : {}), name, url, interval: parsedInterval, headers: parsedHeaders ?? undefined,
    }, addRule ? target : undefined)} />
  </>}>
    <Field label="下载 URL" value={value.url} maxLength={CLIENT_LIMITS.remoteRuleUrlLength} keyboardType="url" placeholder="https://example.com/rules.yaml"
      onChangeText={url => patch({url})} />
    <Field label="规则集名称" value={value.name} placeholder={suggestedName || '留空时使用链接中的名称'} maxLength={CLIENT_LIMITS.remoteRuleNameLength}
      onChangeText={name => patch({name})} />
    {duplicate && <Label size={12} style={{color: colors.warning}}>该规则集名称已被使用。</Label>}
    <FormChoice label="规则类型" value={detect ? 'auto' : value.behavior} items={behaviors} change={selection => {
      if (selection === 'auto') {patch({detect: true}); return;}
      const behavior = selection as RemoteRuleProvider['behavior'];
      patch({detect: false, behavior, format: behavior === 'classical' && value.format === 'mrs' ? 'yaml' : value.format});
    }} />
    {!detect && <FormChoice label="文件格式" value={value.format} items={value.behavior === 'classical' ? formats.slice(0, 2) : formats}
      change={selection => patch({format: selection as RemoteRuleProvider['format']})} />}
    <Field label="自动更新间隔（秒，0 为手动）" value={interval} maxLength={10} keyboardType="number-pad" onChangeText={setInterval} />
    <Field label="请求头（可选，每行一个）" value={headers} multiline maxLength={CLIENT_LIMITS.remoteRuleHeaderUnits} placeholder="Accept: application/yaml"
      onChangeText={setHeaders} />
    {parsedHeaders === null && <Label size={12} style={{color: colors.warning}}>请输入「名称: 值」格式的请求头。</Label>}
    {!originalName && !!targets.length && <>
      <Row style={{justifyContent: 'space-between'}}>
        <Label>同时添加本地匹配规则</Label>
        <InteractiveSwitch value={addRule} onValueChange={setAddRule} accessibilityLabel="同时添加本地匹配规则"
          trackColor={{false: colors.controlBorder, true: colors.accent}} />
      </Row>
      {addRule && <FormChoice label="转发到" value={target} items={targets.map(value => ({value, label: value}))} change={setTarget} searchable />}
    </>}
  </Overlay>;
}

function RuleSetPreview({name, title, read, close}: {name: string; title: string; read: PreviewLoader; close: () => void}) {
  const {colors} = useVisualUi();
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [page, setPage] = useState<RuleSetContentPage>();
  const [error, setError] = useState('');
  const reader = useRef(read);
  reader.current = read;
  useEffect(() => {
    let cancelled = false;
    setError('');
    setPage(undefined);
    void reader.current(name, offset).then(data => {
      if (!cancelled) setPage(data);
    }).catch(reason => {
      if (!cancelled) setError(reason instanceof Error ? reason.message : '无法读取规则集内容');
    });
    return () => {cancelled = true;};
  }, [name, offset, retry]);
  const next = page ? page.offset + page.entries.length : 0;
  const canPrev = !!page && page.offset > 0;
  const canNext = !!page && next < page.count;
  return <Overlay title={title} close={close} wide footer={<>
    {error ? <Button title="重试" compact secondary onPress={() => setRetry(value => value + 1)} /> : <>
      <Button title="上一页" compact secondary disabled={!canPrev} onPress={() => setOffset(value => Math.max(0, value - 100))} />
      <Button title="下一页" compact secondary disabled={!canNext} onPress={() => setOffset(next)} />
    </>}
    <Button title="关闭" compact onPress={close} />
  </>}>
    {error ? <Label style={{color: colors.negative}}>{error}</Label> : page ? <>
      <Label muted size={12}>
        {page.source === 'bundle' ? '安装包内置' : '本地下载缓存'} · {page.format.toUpperCase()} · 共 {page.count} 条
      </Label>
      {page.updatedAt && <Label muted size={12}>{`更新于 ${date(page.updatedAt)}`}</Label>}
      {!page.entries.length && <Empty title="没有规则内容" />}
      {page.entries.map((entry, index) => <Row key={page.offset + index} style={{alignItems: 'flex-start', gap: 12}}>
        <Label size={12} muted style={{minWidth: 35}}>{page.offset + index + 1}</Label>
        <Label size={13} style={{flex: 1}}>{entry}</Label>
      </Row>)}
    </> : <ActivityIndicator color={colors.accent} accessibilityLabel="读取规则集内容" />}
  </Overlay>;
}

export function RemoteRulesTab({providers, builtInProviders, resources, references, downloading, batch, readStatus, error, retry, disabled, canRefresh, refresh, edit, remove, addRule, view}: {
  providers: RemoteRuleProvider[]; builtInProviders?: readonly BuiltInProvider[];
  resources: ReadonlyMap<string, Resource>; references?: Readonly<Record<string, number>>;
  downloading?: readonly string[]; batch?: BuiltInRuleUpdate; readStatus: (names: readonly string[]) => void;
  error?: string; retry?: () => void; disabled: boolean; canRefresh: boolean;
  refresh: (name: string) => void; edit: (provider: RemoteRuleProvider) => void; remove: (name: string) => void;
  addRule?: (name: string) => void;
  view?: PreviewLoader;
}) {
  const {colors} = useVisualUi();
  const [viewing, setViewing] = useState<{name: string; title: string}>();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const rows = useMemo(() => {
    const customNames = new Set(providers.map(item => item.name));
    const all = [...providers.map((provider): ProviderRow => ({kind: 'remote', provider})),
      ...(builtInProviders ?? []).filter(provider => !customNames.has(provider.name)).map((provider): ProviderRow => ({kind: 'builtin', provider}))];
    const query = search.trim().toLowerCase();
    return !query ? all : all.filter(row => row.provider.name.toLowerCase().includes(query) ||
      (row.kind === 'builtin' && [row.provider.title, row.provider.tag, row.provider.category].some(value => value?.toLowerCase().includes(query))));
  }, [providers, builtInProviders, search]);
  // 数千份远程目录项只为当前页查询本地状态，翻页或搜索均不会触发网络下载。
  const size = 50, last = Math.max(0, Math.ceil(rows.length / size) - 1), current = Math.min(page, last);
  const visible = useMemo(() => rows.slice(current * size, (current + 1) * size), [current, rows]);
  const listRef = useRef<FlatList<ProviderRow>>(null);
  useEffect(() => {
    readStatus(visible.map(row => row.provider.name));
    listRef.current?.scrollToOffset({offset: 0, animated: false});
  }, [readStatus, visible]);
  return <>
    {batch && <Label size={12} muted>{`${batch.running ? '正在更新内置规则集' : '内置规则集更新结束'}　${batch.results.size} / ${batch.total}，失败 ${batch.failed} 项`}</Label>}
    {!!builtInProviders?.length && <Field placeholder="搜索规则集名称或标签" value={search} onChangeText={value => {setSearch(value); setPage(0);}} />}
    <FlatList ref={listRef} style={{flex: 1}} contentContainerStyle={{gap: 8, paddingBottom: 10}} data={visible} keyExtractor={item => `${item.kind}:${item.provider.name}`}
    ListHeaderComponent={error ? <Row style={{justifyContent: 'space-between', paddingVertical: 8}}>
      <Label size={12} style={{color: colors.negative, flex: 1}}>{error}</Label>
      {retry && <Button title="重试" compact secondary disabled={disabled} onPress={retry} />}
    </Row> : null}
      ListEmptyComponent={search ? <Empty title="未找到匹配的规则集" /> : <Empty title="暂无远程规则集" message="添加 Mihomo 规则集的下载地址后，可在「配置规则」中引用。" />}
    renderItem={({item: row, index}) => {
      if (row.kind === 'builtin') {
        const item = row.provider;
        const result = batch?.results.get(item.name);
        const cached = resources.get(item.name);
        const latest = typeof result === 'object' ? result : undefined;
        const resource = latest?.updatedAt && (!cached?.updatedAt || Date.parse(latest.updatedAt) > Date.parse(cached.updatedAt)) ? latest : cached;
        const inProgress = downloading?.includes(item.name);
        const count = resource?.count || (!resource?.updatedAt ? item.count : 0);
        return <>
          {(index === 0 || visible[index - 1].kind !== 'builtin') && <Label size={12} muted weight="600" style={{paddingVertical: 6, paddingLeft: 3}}>内置规则集</Label>}
          <Card style={{padding: 10, borderRadius: 12}}>
            <Row style={{justifyContent: 'space-between', flexWrap: 'wrap', gap: 4}}>
              <View style={{flex: 1, minWidth: 120, gap: 3}}>
                <Label weight="600" lines={2}>{item.title}</Label>
                <Label size={11} muted>{count ? `${item.category} · ${count} 条` : item.category}</Label>
                {resource?.updatedAt && <Label size={11} muted>{`更新于 ${date(resource.updatedAt)}`}</Label>}
                {inProgress ? <Label size={11} muted>正在更新…</Label> : typeof result === 'string'
                  ? <Label size={11} style={{color: colors.negative}}>更新失败 · {result}</Label>
                  : batch?.running && !result ? <Label size={11} muted>等待更新</Label> : null}
                {!!references && <Label size={11} muted>{`引用 ${references[item.name] ?? 0} 次`}</Label>}
              </View>
              <Row style={{gap: 0}}>
                {addRule && <Button title="添加匹配规则" compact secondary disabled={disabled} onPress={() => addRule(item.name)} />}
                {view && <IconButton icon="eye" label={`查看规则集 ${item.title}`} onPress={() => setViewing({name: item.name, title: item.title})} />}
                <IconButton icon="refresh" label={`手动更新 ${item.title}`} busy={inProgress} disabled={!canRefresh || batch?.running} onPress={() => refresh(item.name)} />
              </Row>
            </Row>
          </Card>
        </>;
      }
      const item = row.provider;
      const resource = resources.get(item.name);
      const count = resource && resource.count > 0 ? `${resource.count} 条 · ` : '';
      return <Card style={{padding: 10, borderRadius: 12}}>
        <Row style={{justifyContent: 'space-between', flexWrap: 'wrap', gap: 4}}>
          <View style={{flex: 1, minWidth: 120, gap: 3}}>
            <Label weight="600" lines={2}>{item.name}</Label>
            <Label size={11} muted>{[item.behavior, item.format.toUpperCase(), intervalLabel(item.interval)].join(' · ')}</Label>
            {resource?.updatedAt && <Label size={11} muted>{`${count}更新于 ${date(resource.updatedAt)}`}</Label>}
            {!!references && <Label size={11} muted>{`引用 ${references[item.name] ?? 0} 次`}</Label>}
          </View>
          <Row style={{gap: 0}}>
            {addRule && <Button title="添加匹配规则" compact secondary disabled={disabled} onPress={() => addRule(item.name)} />}
            {view && <IconButton icon="eye" label={`查看规则集 ${item.name}`} onPress={() => setViewing({name: item.name, title: item.name})} />}
            <IconButton icon="refresh" label={`手动更新 ${item.name}`} busy={downloading?.includes(item.name)} disabled={!canRefresh}
              onPress={() => refresh(item.name)} />
            <IconButton icon="edit" label={`编辑 ${item.name}`} disabled={disabled || downloading?.includes(item.name)} onPress={() => edit(item)} />
            <IconButton icon="trash" label={`移除 ${item.name}`} disabled={disabled || downloading?.includes(item.name)} onPress={() => remove(item.name)} color={colors.negative} />
          </Row>
        </Row>
      </Card>;
    }} />
    {last > 0 && <Row style={{justifyContent: 'center'}}>
      <Button title="上一页" compact secondary disabled={!current} onPress={() => setPage(current - 1)} />
      <Label muted size={12}>{`${current + 1} / ${last + 1}`}</Label>
      <Button title="下一页" compact secondary disabled={current >= last} onPress={() => setPage(current + 1)} />
    </Row>}
    {viewing && view && <RuleSetPreview key={viewing.name} {...viewing} read={view} close={() => setViewing(undefined)} />}
  </>;
}

