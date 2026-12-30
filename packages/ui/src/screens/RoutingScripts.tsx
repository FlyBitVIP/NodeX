import React, {useCallback, useEffect, useRef, useState} from 'react';
import {FlatList, View} from 'react-native';
import {CLIENT_LIMITS, type ClientState, type GlobalRoutingScript} from '@nodex/contracts';
import {useScopedUi, useVisualUi} from '../context';
import {Button, Card, Empty, Field, IconButton, Interactive, InteractiveSwitch, Label, Overlay, Row} from '../primitives';

const example = 'function main(config, options) {\n  return config;\n}';
const emptyScripts: GlobalRoutingScript[] = [];
const selectScripts = (state: ClientState) => ({scripts: state.routingScripts ?? emptyScripts, opening: state.busy.viewProfile});

function ScriptDetails({script, names, busy, error, close, save}: {
  script?: GlobalRoutingScript; names: readonly string[]; busy: boolean; error?: string; close: () => void;
  save: (name: string, options: Record<string, boolean>) => void;
}) {
  const {colors} = useVisualUi();
  const [name, setName] = useState(script?.name ?? '');
  const [options, setOptions] = useState(script?.options ?? {});
  const [newOption, setNewOption] = useState('');
  const [addingOption, setAddingOption] = useState(false);
  const title = name.trim(), key = newOption.trim();
  const duplicate = names.some(value => value === title);
  const valid = title.length > 0 && !/[\x00-\x1f\x7f]/u.test(title) && !duplicate;
  const canAdd = /^[a-z_][a-z_\d]{0,63}$/iu.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key)
    && !Object.hasOwn(options, key) && Object.keys(options).length < 64;
  return <Overlay title={script ? '脚本设置' : '新增脚本'} close={() => {if (!busy) close();}} footer={<>
    <Button title="取消" secondary disabled={busy} onPress={close} />
    <Button title={script ? '保存' : '创建并编辑'} busy={busy} disabled={!valid} onPress={() => save(title, options)} />
  </>}>
    <Field label="脚本名称" value={name} onChangeText={setName} editable={!busy} maxLength={CLIENT_LIMITS.scriptNameLength} />
    {duplicate && <Label size={12} style={{color: colors.warning}}>脚本名称已被使用。</Label>}
    {!!error && <Label size={12} style={{color: colors.negative}}>{error}</Label>}
    {script && <>
      <Row style={{justifyContent: 'space-between'}}>
        <Label weight="600">脚本参数开关</Label>
        {!addingOption && <Button title="添加开关" compact secondary disabled={busy} onPress={() => setAddingOption(true)} />}
      </Row>
      <Label size={12} muted>仅在脚本读取 options 中的同名参数时生效。</Label>
      {Object.entries(options).map(([key, enabled]) => <Row key={key} style={{justifyContent: 'space-between'}}>
        <Label style={{flex: 1}}>{key}</Label>
        <InteractiveSwitch value={enabled} disabled={busy} accessibilityLabel={`启用脚本选项 ${key}`}
          trackColor={{false: colors.controlBorder, true: colors.accent}} onValueChange={value => setOptions(current => ({...current, [key]: value}))} />
        <IconButton icon="trash" label={`删除脚本选项 ${key}`} disabled={busy} onPress={() => {
          setOptions(current => Object.fromEntries(Object.entries(current).filter(([name]) => name !== key)));
        }} />
      </Row>)}
      {addingOption && <View style={{gap: 6}}>
        <Field label="脚本中使用的参数名" placeholder="blockExample" maxLength={64} value={newOption} onChangeText={setNewOption} editable={!busy} />
        <Label size={12} muted>{canAdd ? `在代码中读取 options.${key}，开启为 true，关闭为 false。` :
          key ? '请输入未使用的参数名，以英文字母或下划线开头，可包含数字。' : '例如脚本使用 options.blockExample，这里就填 blockExample。'}</Label>
        <Button title="添加到脚本" compact secondary disabled={busy || !canAdd} onPress={() => {
          setOptions(current => ({...current, [key]: false})); setNewOption(''); setAddingOption(false);
        }} />
      </View>}
    </>}
  </Overlay>;
}

export function RoutingScriptsScreen() {
  const {client, state, confirm, navigate, openProfileDocument, registerEditorLeave} = useScopedUi(selectScripts);
  const {colors} = useVisualUi();
  const [details, setDetails] = useState<{script?: GlobalRoutingScript}>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const pending = useRef(false), mounted = useRef(false);
  const scripts = state.scripts;
  useEffect(() => {mounted.current = true; return () => {mounted.current = false;};}, []);
  const leave = useCallback((next: () => void) => {if (!pending.current) next();}, []);
  useEffect(() => registerEditorLeave(leave), [leave, registerEditorLeave]);

  async function change(action: () => Promise<void>): Promise<boolean> {
    if (pending.current) return false;
    pending.current = true;
    setBusy(true); setError(undefined);
    try {await action(); return true;}
    catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : '更新脚本覆写失败');
      return false;
    } finally {pending.current = false; if (mounted.current) setBusy(false);}
  }

  async function saveDetails(name: string, options: Record<string, boolean>) {
    const write = client.saveGlobalRoutingScript;
    if (!write || !details) return;
    const existing = details.script;
    const script = existing ? {...existing, name, options}
      : {id: `script-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`, name, options, enabled: false, source: example};
    if (!await change(() => write(script)) || !mounted.current) return;
    setDetails(undefined);
    if (!existing) openProfileDocument(script.id, 'scriptOverride');
  }

  const write = client.saveGlobalRoutingScript, remove = client.deleteGlobalRoutingScript;
  const supported = !!write;
  const locked = busy || state.opening;
  return <View style={{flex: 1, width: '100%', maxWidth: 1080, alignSelf: 'center', gap: 10}}>
    <FlatList style={{flex: 1}} contentContainerStyle={{gap: 8, paddingBottom: 10}} data={scripts} keyExtractor={script => script.id}
      ListHeaderComponent={<View style={{gap: 10, marginBottom: 8}}>
        <Row style={{justifyContent: 'flex-end', flexWrap: 'wrap'}}>
          <Button title="编写帮助" compact secondary onPress={() => navigate('routingScriptHelp')} />
          <Button title="新增脚本" compact secondary disabled={!supported || locked} onPress={() => {setError(undefined); setDetails({});}} />
        </Row>
        {!details && !!error && <Label size={12} style={{color: colors.negative}}>{error}</Label>}
      </View>}
      ListEmptyComponent={<Empty title={supported ? '暂无脚本' : '当前版本暂未提供脚本覆写'} />}
      renderItem={({item, index}) => <Card style={{padding: 8, gap: 3, borderRadius: 12}}>
        <Row>
          <Label size={11} muted style={{minWidth: 20, textAlign: 'center'}}>{index + 1}</Label>
          <Interactive accessibilityRole="button" accessibilityLabel={`编辑 ${item.name}`} disabled={locked}
            onPress={() => openProfileDocument(item.id, 'scriptOverride')}
            style={{minHeight: 44, flex: 1, minWidth: 0, justifyContent: 'center'}}>
            <Label weight="600" lines={2}>{item.name}</Label>
          </Interactive>
          <InteractiveSwitch accessibilityLabel={`启用 ${item.name}`} value={item.enabled} disabled={locked || !supported}
            trackColor={{false: colors.controlBorder, true: colors.accent}} onValueChange={enabled => {
              if (write) void change(() => write({...item, enabled}));
            }} />
          <IconButton icon="settings" label={`${item.name} 的设置`} disabled={locked || !supported} onPress={() => {setError(undefined); setDetails({script: item});}} />
          <IconButton icon="trash" label={`删除 ${item.name}`} disabled={locked || !remove} color={colors.negative}
            onPress={() => confirm('删除脚本', `确定删除「${item.name}」？`, () => {
              if (remove) void change(() => remove(item.id));
            })} />
        </Row>
      </Card>} />
    {details && <ScriptDetails script={details.script} names={scripts.filter(item => item.id !== details.script?.id).map(item => item.name)}
      busy={busy} error={error} close={() => {setDetails(undefined); setError(undefined);}} save={(name, options) => {void saveDetails(name, options);}} />}
  </View>;
}
