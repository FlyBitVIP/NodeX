import React, {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {BackHandler, Keyboard, Platform, TextInput, useWindowDimensions, View} from 'react-native';
import {FormScrollView} from '../keyboard';
import {CLIENT_LIMITS, type ClientState} from '@nodex/contracts';
import {parseDocument} from 'yaml';
import {useScopedUi} from '../context';
import {Button, Chip, Field, IconButton, Label, Row} from '../primitives';
import type {ConfigurationIssue} from '../editor/schema';
import {searchDocument, type TextRange} from '../editor/mobile-search';
import {MobileCodeEditor} from '../editor/MobileCodeEditor';
import {lineAt} from '../editor/mobile-window';
import {editorBackLabel, editorDocumentTitle} from '../profile-route';
import {useEdgeBackAction} from '../EdgeBackArea';

const LIVE_CHECK_MAX_BYTES = 1024 * 1024;

/** 不依赖各平台是否提供 TextEncoder；达到上限立即返回，避免复制大型配置。 */
function exceedsLiveCheckLimit(value: string): boolean {
  // UTF-16 码元至多占 3 个 UTF-8 字节。大多数文档仅比较长度即可确定是否超限。
  if (value.length > LIVE_CHECK_MAX_BYTES) return true;
  if (value.length * 3 <= LIVE_CHECK_MAX_BYTES) return false;
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x7f) bytes++;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length && value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) {bytes += 4; index++;}
    else bytes += 3;
    if (bytes > LIVE_CHECK_MAX_BYTES) return true;
  }
  return false;
}
function syntaxError(content: string): string | undefined {
  const document = parseDocument(content, {uniqueKeys: true});
  const error = document.errors[0];
  return error ? `${error.linePos?.[0] ? `第 ${error.linePos[0].line} 行：` : ''}${error.message}` : undefined;
}


const selectEditor = (s: ClientState) => ({profileDocument: s.profileDocument, validating: s.busy.validateProfileConfig});

/** 移动输入法使用原生分段编辑，避免长文档放入单个文本控件。 */
export function ProfileEditorScreen() {
  const {state, client, colors, desktop, run, editorOrigin, notify, confirm, registerEditorLeave, nativeSurfaceBlocked} = useScopedUi(selectEditor);
  const document = state.profileDocument;
  const raw = document?.kind === 'raw';
  const creating = document?.kind === 'create';
  const script = document?.kind === 'scriptOverride';
  const [name, setName] = useState('');
  const [content, setContent] = useState(document?.content ?? '');
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const [issues, setIssues] = useState<ConfigurationIssue[]>([]);
  const [schemaUnavailable, setSchemaUnavailable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [searchMode, setSearchMode] = useState<'find' | 'replace'>();
  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [searchResult, setSearchResult] = useState('');
  const [match, setMatch] = useState<TextRange>();
  const cursor = useRef<TextRange | undefined>(undefined);
  const android = Platform.OS === 'android';
  const window = useWindowDimensions();
  const shallow = android && window.height < 450;
  const searchInput = useRef<TextInput>(null);
  const contentRef = useRef(content);
  const reportedError = useRef<string | undefined>(undefined);
  contentRef.current = content;
  const reportError = useCallback((reason: string) => {
    setError(reason);
    if (!creating && reportedError.current !== reason) {reportedError.current = reason; notify(reason, 'error');}
  }, [creating, notify]);
  useEffect(() => {
    setIssues(current => current.length ? [] : current);
    setSchemaUnavailable(false);
    if (!document || raw || script || exceedsLiveCheckLimit(content)) return;
    // 空覆写和纯注释文档代表取消全局覆写，无需用完整订阅的 Schema 提示缺少配置。
    if (document.kind === 'globalOverride' && !content.replace(/^\s*#.*$/gm, '').trim()) return;
    let idle: number | undefined;
    const check = () => {
      try {
        // 输入停止并且 JS 队列空闲才运行检查，正文仅在变化时解析。
        const schema = require('../editor/schema') as typeof import('../editor/schema');
        setIssues(schema.checkConfiguration(content));
      } catch {
        setSchemaUnavailable(true);
      }
    };
    const timer = setTimeout(() => {
      if (typeof requestIdleCallback === 'function') idle = requestIdleCallback(check, {timeout: 1200});
      else check();
    }, 650);
    return () => {clearTimeout(timer); if (idle !== undefined) cancelIdleCallback(idle);};
  }, [content, document?.profileId, document?.kind, raw, script]);

  const close = useCallback(async () => {
    await run('closeProfileDocument');
  }, [run]);
  const requestClose = useCallback((after?: () => void) => {
    const leave = () => {void close().then(after);};
    if (saving || nativeSurfaceBlocked) return;
    Keyboard.dismiss();
    if (!raw && document && (contentRef.current !== document.content || (creating && name.trim()))) {
      confirm('放弃未保存的修改？', '返回后将保留上次保存的配置。', leave);
    } else leave();
  }, [close, confirm, document, nativeSurfaceBlocked, raw, saving, creating, name]);
  const leaveRef = useRef(requestClose);
  leaveRef.current = requestClose;
  useLayoutEffect(() => registerEditorLeave(after => {void leaveRef.current(after);}), [registerEditorLeave]);
  const back = useCallback(() => {
    if (searchMode) {setSearchMode(undefined); setMatch(undefined);}
    else requestClose();
  }, [requestClose, searchMode]);
  useEdgeBackAction(back);
  useEffect(() => {
    if (!android || nativeSurfaceBlocked) return;
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {back(); return true;});
    return () => listener.remove();
  }, [android, nativeSurfaceBlocked, back]);
  useEffect(() => {cursor.current = undefined; setMatch(undefined); setSearchResult('');}, [query, caseSensitive, wholeWord]);
  const edit = useCallback((value: string) => {
    contentRef.current = value; setContent(value); cursor.current = undefined; setMatch(undefined); setSearchResult('');
  }, []);
  const validate = async (text: string) => {
    const local = script ? undefined : syntaxError(text);
    if (local) {reportError(local); return false;}
    const ok = await run('validateProfileConfig', {id: document!.profileId, kind: document!.kind,
      ...(script && document?.title && {name: document.title}), content: text});
    const validation = client.getState().profileValidation;
    if (!ok || !validation?.valid) {if (ok) reportError(validation?.error || '配置校验失败。'); return false;}
    setMessage(script ? 'JavaScript 语法检查通过。' :
      validation.validationLevel === 'full' ? '内核校验通过。' : '基础校验通过，完整校验将在应用配置时执行。');
    reportedError.current = undefined; setError(undefined); return true;
  };
  const search = async (direction = 'next', replace = false, all = false) => {
    if (!query.length) return;
    try {
      const found = searchDocument(contentRef.current, query, {caseSensitive, wholeWord, previous: direction === 'previous', cursor: cursor.current, replacement: replace && !raw ? replacement : undefined, all});
      if (found.content !== undefined) {contentRef.current = found.content; setContent(found.content);}
      cursor.current = replace && found.range ? {start: found.range.end, end: found.range.end} : found.range;
      setMatch(found.range);
      setSearchResult(replace ? `已替换 ${found.replaced} 处` : found.range ? `第 ${lineAt(contentRef.current, found.range.start)} 行${found.wrapped ? ' · 已循环' : ''}` : '未找到匹配');
      Keyboard.dismiss();
    } catch (error) {notify(error instanceof Error ? error.message : '查找失败', 'warning');}
  };
  const save = async () => {
    if (!document || raw || saving) return;
    if (creating && !name.trim()) return;
    setSaving(true);
    try {
      const latest = contentRef.current;
      if (!await validate(latest)) return;
      const afterValidation = contentRef.current;
      if (afterValidation !== latest) {setMessage('校验期间内容已变化，请再次保存。'); return;}
      const ok = await run('saveProfileConfig', {id: document.profileId, kind: document.kind,
        ...(creating ? {name} : script && document.title ? {name: document.title} : {}), content: latest});
      if (!ok) {setError(client.getState().error || '未能保存配置。'); return;}
      const afterSave = contentRef.current;
      if (afterSave !== latest) {setMessage('配置已保存，编辑器中仍有未保存的修改。'); return;}
      await close();
    } finally {setSaving(false);}
  };
  if (!document) return <View />;
  return <View style={{flex: 1, minHeight: 0, gap: shallow ? 3 : 10}}>
    <Row style={{justifyContent: 'space-between', gap: android ? 2 : 10}}><Row style={{flex: 1, minWidth: 0, gap: android ? 3 : 10}}><IconButton icon="back" label={editorBackLabel(editorOrigin)} onPress={() => requestClose()} /><Label size={16} weight="600" lines={1} style={{flexShrink: 1}}>{document.title || editorDocumentTitle(document.kind)}</Label></Row>
      <IconButton icon="search" label="查找配置" onPress={() => {setSearchMode('find'); setTimeout(() => searchInput.current?.focus(), 60);}} />
      {!raw && <Row><Button title="校验" secondary compact busy={state.validating} onPress={() => {void validate(contentRef.current);}} /><Button title="保存" compact busy={saving} disabled={creating && !name.trim()} onPress={() => {void save();}} /></Row>}
    </Row>
    {creating && <Field label="订阅名称" value={name} onChangeText={setName} maxLength={CLIENT_LIMITS.profileNameLength} editable={!saving} />}
    {searchMode && <FormScrollView style={{flexGrow: 0, maxHeight: android ? (shallow ? '38%' : '48%') : undefined}} keyboardShouldPersistTaps="handled" contentContainerStyle={{gap: 7, padding: shallow ? 5 : 10, borderRadius: 12, backgroundColor: colors.raised}}>
      <Row style={{flexWrap: 'wrap', gap: 7}}><View style={{flex: 1, minWidth: 180}}><Field inputRef={searchInput} placeholder="查找内容" value={query} onChangeText={setQuery} autoFocus onSubmitEditing={() => {void search();}} style={{minHeight: 34, paddingVertical: 6}} /></View>
        <Chip title="区分大小写" selected={caseSensitive} onPress={() => setCaseSensitive(!caseSensitive)} /><Chip title="全字匹配" selected={wholeWord} onPress={() => setWholeWord(!wholeWord)} />
        <Button title="上一处" secondary compact disabled={!query.length} onPress={() => {void search('previous');}} /><Button title="下一处" secondary compact disabled={!query.length} onPress={() => {void search();}} />
        {!raw && <Button title={searchMode === 'replace' ? '收起替换' : '替换'} secondary compact onPress={() => setSearchMode(searchMode === 'replace' ? 'find' : 'replace')} />}
        <IconButton icon="close" label="关闭查找" onPress={() => setSearchMode(undefined)} />
      </Row>
      {searchMode === 'replace' && !raw && <Row style={{flexWrap: 'wrap', gap: 7}}><View style={{flex: 1, minWidth: 180}}><Field placeholder="替换为" value={replacement} onChangeText={setReplacement} onSubmitEditing={() => {void search('next', true);}} style={{minHeight: 34, paddingVertical: 6}} /></View>
        <Button title="替换一处" secondary compact disabled={!query.length} onPress={() => {void search('next', true);}} /><Button title="全部替换" secondary compact disabled={!query.length} onPress={() => {void search('next', true, true);}} />
      </Row>}
      {!!searchResult && <Label size={11} muted>{searchResult}</Label>}
    </FormScrollView>}
    {(!!error || !!message) && <Row>
      <Label size={12} style={{flex: 1, color: error ? colors.negative : colors.muted}}>{error || message}</Label>
    </Row>}
    {!raw && issues.length > 0 && <View style={{gap: 2}}>
      {issues.slice(0, shallow ? 1 : 3).map((issue, index) => <Label key={index} size={11} lines={2} style={{color: issue.source === 'yaml' ? colors.negative : colors.warning}}>{`第 ${issue.line} 行，第 ${issue.column} 列${issue.path ? ' · ' + issue.path : ''}：${issue.message}`}</Label>)}
    </View>}
    {schemaUnavailable && <Label size={11} style={{color: colors.warning}}>Schema 检查暂时不可用</Label>}
    {document.error ? <Label style={{color: colors.negative}}>{document.error}</Label> : <MobileCodeEditor content={content} change={edit}
      language={script ? 'javascript' : 'yaml'} readOnly={raw} showPageButtons={creating || document.kind === 'override'} showMinimap={desktop || creating}
      showLineRange={desktop || creating} match={match} />}
  </View>;
}
