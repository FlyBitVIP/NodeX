import React, {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {View} from 'react-native';
import {CLIENT_LIMITS, type ClientState} from '@nodex/contracts';
import {useScopedUi} from '../context';
import {Button, Field, IconButton, Label, Row} from '../primitives';
import {requestEditorLeave} from '../editor/leave';
import {createEditorMount, type EditorMountPhase, type EditorRect} from '../editor/native-mount';
import {editorBackLabel, editorDocumentTitle} from '../profile-route';
import {useEdgeBackAction} from '../EdgeBackArea';

const selectEditor = (s: ClientState) => ({document: s.profileDocument, validating: s.busy.validateProfileConfig});

/** 全文、撤销栈、语法服务属于当前 WebView。RN 仅在显式校验或保存时读取快照。 */
export function ProfileEditorScreen() {
  const {state: {document, validating}, client, colors, run, notify, confirm, registerEditorLeave, editorOrigin, nativeSurfaceBlocked} = useScopedUi(selectEditor);
  const [session] = useState(() => `editor-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const [phase, setPhase] = useState<EditorMountPhase>('loading');
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const body = useRef<View>(null);
  const mount = useRef<ReturnType<typeof createEditorMount> | undefined>(undefined);
  const alive = useRef(true);
  const frame = useRef<number | undefined>(undefined);
  const rect = useRef<EditorRect | undefined>(undefined);
  const raw = document?.kind === 'raw';
  const creating = document?.kind === 'create';
  const script = document?.kind === 'scriptOverride';
  const [name, setName] = useState('');
  const dark = colors.dark;
  const options = useRef({dark, visible: !nativeSurfaceBlocked});
  options.current = {dark, visible: !nativeSurfaceBlocked};
  const initial = useRef(document);
  initial.current = document;

  const layout = useCallback(() => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      if (!alive.current) return;
      if (client.getState().editor?.session !== session) {void mount.current?.start(); return;}
      body.current?.measureInWindow((x, y, width, height) => {
        if (!alive.current || width < 1 || height < 1) return;
        rect.current = {x,y,width,height};
        void run('layoutEditor', {session, rect: rect.current, ...options.current});
      });
    });
  }, [client, run, session]);

  useEffect(() => {
    alive.current = true;
    mount.current = createEditorMount({
      measure: callback => body.current?.measureInWindow(callback),
      open: async bounds => {
        const doc = initial.current;
        if (!doc || doc.error) throw new Error(doc?.error || '订阅尚未读取');
        rect.current = bounds;
        await client.command('openEditor', {session, content: doc.content, readOnly: doc.kind === 'raw', rect: bounds, ...options.current,
          ...(doc.kind === 'scriptOverride' && {language: 'javascript'})});
      },
      confirmed: () => client.getState().editor?.session === session,
      failure: () => client.getState().error,
      changed: (next, reason) => {
        if (!alive.current) return;
        setPhase(next); setError(reason);
        if (next === 'error' && reason) notify(reason, 'error');
        if (next === 'ready') layout();
      },
    });
    layout();
    return () => {
      alive.current = false; mount.current?.dispose();
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
      void client.command('closeEditor', {session}).catch(() => {});
    };
  }, [client, layout, notify, session]);
  useEffect(layout, [dark, nativeSurfaceBlocked, layout]);

  const close = async () => {
    await run('closeEditor', {session});
    await run('closeProfileDocument');
  };
  const read = async (version?: number) => {
    if (!await run('readEditor', {session, version}) || !alive.current) return;
    const snapshot = client.getState().editor;
    return snapshot?.session === session ? snapshot : undefined;
  };
  const requestClose = async (after?: () => void) => {
    const leave = () => {void close().then(after);};
    if (saving || nativeSurfaceBlocked) return;
    if (creating && name.trim()) {confirm('放弃未保存的修改？', '返回后不会创建此订阅。', leave); return;}
    if (!raw && phase === 'ready' && document) {
      await requestEditorLeave({
        original: document.content ?? '', current: () => alive.current && client.getState().profileDocument === document, leave, confirm,
        read: async () => {
          // 离页失败由本次确认处理，单次条件读取避免同时出现全局错误和放弃草稿两层弹窗。
          const prior = client.getState().editor;
          if (prior?.session !== session) return;
          await client.command('readEditor', {session, version: prior.version, background: true});
          const snapshot = client.getState().editor;
          return snapshot?.session === session ? snapshot.content : undefined;
        },
      });
      return;
    }
    leave();
  };
  const leaveRef = useRef(requestClose);
  leaveRef.current = requestClose;
  useLayoutEffect(() => registerEditorLeave(after => {void leaveRef.current(after);}), [registerEditorLeave]);
  const back = useCallback(() => {void leaveRef.current();}, []);
  useEdgeBackAction(back);
  const validate = async (save: boolean) => {
    if (saving || !document || phase !== 'ready') return;
    if (creating && save && !name.trim()) return;
    setSaving(true);
    try {
      const snapshot = await read(); if (!snapshot) return;
      const metadata = script && document.title ? {name: document.title} : {};
      if (!await run('validateProfileConfig', {id: document.profileId, kind: document.kind, ...metadata, content: snapshot.content}) || !alive.current) return;
      const result = client.getState().profileValidation;
      if (!result?.valid) {
        const reason = result?.error || '配置校验失败';
        if (creating) setMessage(reason); else notify(reason, 'error');
        return;
      }
      if (!save) {setMessage(script ? 'JavaScript 语法检查通过' : result.validationLevel === 'full' ? '内核校验通过' : '基础校验通过'); return;}
      // 版本相同时 WebView 只回传编号；校验、持久化期间允许继续输入，保留新改动。
      if ((await read(snapshot.version))?.version !== snapshot.version) {setMessage('校验期间内容已变化，请再次保存'); return;}
      if (!await run('saveProfileConfig', {id: document.profileId, kind: document.kind, ...(creating ? {name} : metadata), content: snapshot.content}) || !alive.current) return;
      if ((await read(snapshot.version))?.version !== snapshot.version) {setMessage('配置已保存，仍有未保存的修改'); return;}
      await close();
    } finally {if (alive.current) setSaving(false);}
  };
  if (!document) return null;
  return <View style={{flex: 1, minHeight: 0, gap: 8}}>
    <Row>
      <IconButton icon="back" label={editorBackLabel(editorOrigin)} disabled={saving} onPress={back} />
      <Label size={16} weight="600" lines={1} style={{flex: 1}}>{document.title || editorDocumentTitle(document.kind)}</Label>
      <IconButton icon="search" label="查找 Ctrl+F" disabled={phase !== 'ready'} onPress={() => {
        if (rect.current) void run('layoutEditor', {session, rect: rect.current, ...options.current, showFind: true});
      }} />
      {!raw && <><Button title="校验" secondary compact busy={validating} disabled={phase !== 'ready' || saving} onPress={() => void validate(false)} />
        <Button title="保存" compact busy={saving} disabled={phase !== 'ready' || creating && !name.trim()} onPress={() => void validate(true)} /></>}
    </Row>
    {creating && <Field label="订阅名称" value={name} onChangeText={setName} maxLength={CLIENT_LIMITS.profileNameLength} editable={!saving} />}
    {!!message && <Label muted size={12}>{message}</Label>}
    {(!!document.error || !!error) && <Row><Label style={{flex: 1, color: colors.negative}}>{document.error || error}</Label>
      {!document.error && <Button title="重试" secondary compact onPress={() => void mount.current?.start()} />}</Row>}
    {!document.error && <View ref={body} collapsable={false} onLayout={layout} style={{flex: 1, minHeight: 0, backgroundColor: colors.card}}>
      {phase === 'loading' && !nativeSurfaceBlocked && <View pointerEvents="none" style={{flex: 1, overflow: 'hidden'}}>
        {/* 原生编辑器启动时仅渲染短预览，避免重复排版整份订阅。 */}
        {!!document.content && <Label size={15} lines={32} style={{fontFamily: 'Consolas', paddingLeft: 56, lineHeight: 20}}>
          {document.content.slice(0, 2048)}
        </Label>}
        <Label muted size={12} style={{position: 'absolute', right: 8, top: 6, backgroundColor: colors.card, paddingHorizontal: 6}}>
          正在打开编辑器…
        </Label>
      </View>}
    </View>}
  </View>;
}
