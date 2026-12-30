import React, {useEffect, useRef, useState} from 'react';
import {Keyboard, View} from 'react-native';
import {CLIENT_LIMITS, type ClientState} from '@nodex/contracts';
import {useScopedUi, useUiActions} from '../context';
import {Button, Card, Field, Label, Row} from '../primitives';

export function subscriptionImportBusy({busy}: Pick<ClientState, 'busy'>): boolean {
  return !!(busy.addProfile || busy.importUrlScheme || busy.scanSubscription || busy.importFile || busy.addAccountProfile);
}

const selectImport = (state: ClientState) => ({importing: subscriptionImportBusy(state)});

/** 两个 URL 入口共享提交逻辑。一次回车和随即点击导入只产生一个请求。 */
export function useLinkImport(onImported?: () => void) {
  const {client, run} = useUiActions();
  const [url, setUrlValue] = useState('');
  const currentUrl = useRef('');
  const sending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {mounted.current = true; return () => {mounted.current = false;};}, []);
  const setUrl = (value: string) => {
    currentUrl.current = value;
    setUrlValue(value);
  };
  const submit = async () => {
    if (sending.current || subscriptionImportBusy(client.getState())) return;
    const input = currentUrl.current.trim();
    if (!input) return;
    sending.current = true; Keyboard.dismiss();
    try {
      // 等待时仍可输入下一条地址，旧请求成功后只清空本次提交的地址。
      if (await run('addProfile', {url: input}) && mounted.current && currentUrl.current.trim() === input) {
        setUrl(''); onImported?.();
      }
    } finally {
      sending.current = false;
    }
  };
  return {url, setUrl, submit};
}

function LinkForm() {
  const {state: {importing}, navigate} = useScopedUi(selectImport);
  const link = useLinkImport(() => navigate('profiles'));
  return <Card>
    <Field label="订阅或代理链接" placeholder="https:// 或 socks://" value={link.url} onChangeText={link.setUrl}
      keyboardType="url" returnKeyType="done" onSubmitEditing={link.submit} />
    <View style={{alignSelf: 'flex-end'}}><Button title={importing ? '正在获取订阅' : '导入'} busy={importing} disabled={!link.url.trim()} onPress={link.submit} /></View>
  </Card>;
}

function FileForm({profileDraft}: {profileDraft?: string}) {
  const {client, state: {importing}, run, navigate} = useScopedUi(selectImport);
  const [name, setName] = useState(profileDraft ?? '');
  const [file, setFile] = useState<{name: string; content: string}>();
  const [picking, setPicking] = useState(false);
  const pendingPick = useRef(false), sending = useRef(false), mounted = useRef(true);
  const draftVersion = useRef(0);
  useEffect(() => {mounted.current = true; return () => {mounted.current = false;};}, []);
  const choose = async (resume = false) => {
    if (pendingPick.current) return;
    ++draftVersion.current;
    pendingPick.current = true; setPicking(true);
    if (!resume) Keyboard.dismiss();
    try {
      const selected = resume ? await client.pickProfileFile('resumeProfile') : await client.pickProfileFile(undefined, name);
      if (selected && mounted.current) {setFile(selected); setName(previous => previous || selected.name.slice(0, CLIENT_LIMITS.profileNameLength));}
    } catch {
      // 保留填写的名称，允许直接重新选文件。
      if (mounted.current) setFile(undefined);
    } finally {pendingPick.current = false; if (mounted.current) setPicking(false);}
  };
  const restored = useRef(false);
  useEffect(() => {
    if (profileDraft === undefined || restored.current) return;
    // 只恢复已选择的文件，保留用户点击“导入”确认的步骤。
    restored.current = true;
    void choose(true);
  }, [profileDraft]);
  const submit = async () => {
    if (pendingPick.current || sending.current || subscriptionImportBusy(client.getState())) return;
    if (!name.trim() || !file) return;
    const version = draftVersion.current;
    sending.current = true; Keyboard.dismiss();
    try {
      if (await run('addProfile', {name: name.trim(), content: file.content}) && mounted.current && draftVersion.current === version) navigate('profiles');
    } finally {sending.current = false;}
  };
  return <Card>
    <Field label="订阅名称" value={name} onChangeText={value => {++draftVersion.current; setName(value);}} maxLength={CLIENT_LIMITS.profileNameLength} />
    <Row>
      <Button title="选择文件" secondary busy={picking} onPress={() => choose()} />
      {!!file && <Label size={13} lines={1} style={{flex: 1}}>{file.name}</Label>}
    </Row>
    <View style={{alignSelf: 'flex-end'}}><Button title={importing ? '正在导入订阅' : '导入'} disabled={picking || !name.trim() || !file} busy={importing} onPress={submit} /></View>
  </Card>;
}

export function ProfileImportScreen({kind, profileDraft}: {kind: 'addProfileLink' | 'addProfileFile'; profileDraft?: string}) {
  return kind === 'addProfileLink' ? <LinkForm /> : <FileForm profileDraft={profileDraft} />;
}
