import React, {useEffect, useMemo, useRef, useState} from 'react';
import {ActivityIndicator, BackHandler, Platform, requireNativeComponent, View} from 'react-native';
import type {NativeSyntheticEvent, ViewProps} from 'react-native';
import type {SubscriptionProfile} from '@nodex/contracts';
import {parseInstallLink} from '@nodex/client';
import {useUiActions} from '../context';
import {Button, Card, IconButton, Label, Row} from '../primitives';

type PortalEvent = {kind: 'ready' | 'loading' | 'history' | 'error' | 'notice' | 'browser' | 'import'; value: string; canGoBack: boolean};
interface PortalProps extends ViewProps {
  site: string; userAgent: string; dark: boolean; navigation?: string; onPortalState: (event: NativeSyntheticEvent<PortalEvent>) => void;
}
// Android 和 Apple 宿主使用同一视图契约，网页会话按订阅隔离。
const Portal = ['android', 'ios', 'macos'].includes(Platform.OS) ? requireNativeComponent<PortalProps>('NodexPortalView') : undefined;

/** 浏览器数据按站点和订阅隔离，影响客户端的网页操作需要用户确认。 */
export function MobilePortal({profile, userAgent, renderToolbar}: {
  profile: SubscriptionProfile; userAgent: string; renderToolbar?: (actions: React.ReactNode) => React.ReactNode;
}) {
  const {colors, run, confirm, notify} = useUiActions();
  const [revision, setRevision] = useState(0);
  const [command, setCommand] = useState<string>();
  const sequence = useRef(0);
  const [canBack, setCanBack] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState('');
  const [link, setLink] = useState<{kind: 'browser' | 'import'; url: string}>();
  const site = useMemo(() => JSON.stringify([profile.id, profile.apiUrl]), [profile.id, profile.apiUrl]);
  useEffect(() => {
    if (Platform.OS !== 'android' || (!canBack && !link)) return;
    const handler = BackHandler.addEventListener('hardwareBackPress', () => {
      if (link) setLink(undefined);
      else setCommand(`back:${++sequence.current}`);
      return true;
    });
    return () => handler.remove();
  }, [canBack, link]);
  function refresh() {
    setLink(undefined);
    if (failure) {setCanBack(false); setFailure(''); setLoading(true); setRevision(v => v + 1);}
    else setCommand(`reload:${++sequence.current}`);
  }
  function receive({nativeEvent: event}: NativeSyntheticEvent<PortalEvent>) {
    setCanBack(event.canGoBack);
    switch (event.kind) {
      case 'loading': setLoading(true); setFailure(''); setLink(undefined); break;
      case 'ready': setLoading(false); setFailure(''); break;
      case 'error': setLoading(false); setFailure(event.value); break;
      case 'notice': notify(event.value, 'warning'); break;
      case 'import':
        try {parseInstallLink(event.value, true);} catch {return;}
        setLink({kind: event.kind, url: event.value}); break;
      case 'browser': setLink({kind: event.kind, url: event.value}); break;
    }
  }
  if (!Portal || !profile.apiUrl) return null;
  const actions = <Row style={{gap: 2}}>
    {loading && <ActivityIndicator color={colors.accent} size="small" />}
    <IconButton icon="back" label="用户中心后退" disabled={!canBack} onPress={() => setCommand(`back:${++sequence.current}`)} />
    <IconButton icon="refresh" label="刷新用户中心" onPress={refresh} />
  </Row>;
  return <View style={{flex: 1, minHeight: 0, gap: 8}}>
    {renderToolbar ? renderToolbar(actions) : actions}
    {link && <Card style={{padding: 10, gap: 6}}><Label size={12}>{link.kind === 'import' ? '站点请求导入订阅' : `在浏览器打开 ${new URL(link.url).host}`}</Label>
      <Row><Button compact secondary title="取消" onPress={() => setLink(undefined)} />
        <Button compact title={link.kind === 'import' ? '导入订阅' : '在浏览器继续'} onPress={() => {
          const pending = link; setLink(undefined);
          if (pending.kind === 'import') void run('importUrlScheme', {url: pending.url, allowHttp: true});
          else void run('openExternal', {url: pending.url});
        }} /></Row></Card>}
    {!!failure && <Card style={{gap: 8}}><Label weight="600">用户中心未能加载</Label><Label size={12} muted>{failure}</Label>
      <Row style={{flexWrap: 'wrap'}}><Button compact title="重试" onPress={refresh} />
        <Button compact secondary title="在浏览器打开" onPress={() => confirm('在浏览器继续', '将使用系统浏览器的登录状态。', () => {void run('openExternal', {url: `${profile.apiUrl}/portal`});})} /></Row></Card>}
    <View style={{flex: 1, minHeight: 0, overflow: 'hidden', borderRadius: 12, backgroundColor: colors.card, display: failure ? 'none' : 'flex'}}>
      <Portal key={revision} site={site} userAgent={userAgent} dark={colors.dark} navigation={command} onPortalState={receive} style={{flex: 1}} />
    </View>
  </View>;
}
