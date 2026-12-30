import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {ActivityIndicator, Platform, View} from 'react-native';
import {profileAccountDestination} from '@nodex/client';
import {effectiveSubscriptionUserAgent} from '@nodex/contracts';
import type {ClientState, SubscriptionProfile} from '@nodex/contracts';
import {useScopedUi} from '../context';
import {Button, Card, Empty, IconButton, Interactive, Label, Row} from '../primitives';
import {Icon} from '../icons';
import {measureMenuAnchor} from '../menu-position';
import {MobilePortal} from './MobilePortal';

const newPortalSession = () => `portal-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const portalState = (state: ClientState) => ({accountPortal: state.accountPortal});
const accountState = (state: ClientState) => ({profiles: state.profiles, activeProfileId: state.activeProfileId,
  configuredUserAgent: state.settings?.subscriptionUserAgent});

/** 所有账号业务由真实 FBoard 用户中心提供；客户端只控制站点选择和安全浏览容器。 */
function PortalView({profile, userAgent, renderToolbar}: {
  profile: SubscriptionProfile; userAgent: string; renderToolbar: (actions?: React.ReactNode) => React.ReactNode;
}) {
  const {client, state, colors, run, nativeSurfaceBlocked} = useScopedUi(portalState);
  const body = useRef<View>(null);
  const [session, setSession] = useState(newPortalSession);
  const currentSession = useRef(session); currentSession.current = session;
  const opened = useRef(false), disposed = useRef(false), opening = useRef(false);
  const stalled = useRef(false);
  const attempts = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [failure, setFailure] = useState<string>();
  const dark = colors.dark;
  const latest = useRef({dark, blocked: nativeSurfaceBlocked}); latest.current = {dark, blocked: nativeSurfaceBlocked};
  const portal = state.accountPortal?.session === session ? state.accountPortal : undefined;
  const windows = Platform.OS === 'windows';

  const measure = useCallback(() => {
    if (!windows || disposed.current || currentSession.current !== session || opening.current || stalled.current) return;
    body.current?.measureInWindow((x, y, width, height) => {
      if (disposed.current || currentSession.current !== session || opening.current || stalled.current) return;
      if (![x, y, width, height].every(Number.isFinite) || width < 1 || height < 1) {
        if (!opened.current && ++attempts.current < 8) timer.current = setTimeout(measure, 100);
        else if (!opened.current) {stalled.current = true; setFailure('尚未取得用户中心显示区域，请重试。');}
        return;
      }
      const bounds = {x, y, width, height};
      if (opened.current) {void run('updatePortal', {session, bounds, dark: latest.current.dark, visible: !latest.current.blocked}); return;}
      opening.current = true;
      void run('openPortal', {session, profileId: profile.id, bounds, dark: latest.current.dark}).then(ok => {
        // 重试会创建新会话；旧 open 成败都不能覆盖新会话的 opened/failure。
        if (disposed.current || currentSession.current !== session) return;
        opening.current = false;
        if (!ok || client.getState().accountPortal?.session !== session || client.getState().accountPortal?.error) {
          stalled.current = true;
          setFailure(client.getState().accountPortal?.error || client.getState().error || '无法打开用户中心，请重试。');
          return;
        }
        opened.current = true; setFailure(undefined);
        void run('updatePortal', {session, dark: latest.current.dark, visible: !latest.current.blocked});
      });
    });
  }, [client, profile.id, run, session, windows]);
  const layout = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(measure, 60);
  }, [measure]);
  useEffect(() => {
    disposed.current = false; attempts.current = 0; opened.current = false; opening.current = false; stalled.current = false;
    if (!profile.apiUrl || !windows) return () => {disposed.current = true;};
    setFailure(undefined); layout();
    const poll = setInterval(() => {if (opened.current && !disposed.current && !client.getState().accountPortal?.error) void run('readPortal', {session});}, 700);
    return () => {disposed.current = true; if (timer.current) clearTimeout(timer.current); clearInterval(poll); void client.command('closePortal', {session});};
  }, [client, layout, profile.apiUrl, run, session, windows]);
  useEffect(() => {if (opened.current) void run('updatePortal', {session, dark, visible: !nativeSurfaceBlocked});}, [dark, nativeSurfaceBlocked, run, session]);

  if (!profile.apiUrl) return <>{renderToolbar()}<Empty title="订阅尚未提供有效的客户端通信地址"
    message="请更新订阅，或由站点管理员配置客户端通信地址。" /></>;
  if (Platform.OS === 'android' || Platform.OS === 'ios' || Platform.OS === 'macos') return <MobilePortal profile={profile} userAgent={userAgent} renderToolbar={renderToolbar} />;
  if (!windows) return <>{renderToolbar()}<Empty title="当前平台尚未接入内嵌用户中心"
    action={<Button title="打开用户中心" onPress={() => {void run('openExternal', {url: `${profile.apiUrl}/portal`});}} />} /></>;
  return <View style={{flex: 1, minHeight: 0, gap: 10}}>
    {renderToolbar(<Row style={{gap: 4}}>
      {portal?.loading && <ActivityIndicator size="small" color={colors.accent} />}
      <IconButton icon="back" label="后退" disabled={!portal?.canGoBack} onPress={() => {void run('updatePortal', {session, action: 'back'});}} />
      <IconButton icon="refresh" label="刷新用户中心" onPress={() => {
        if (failure || !opened.current) {setSession(newPortalSession()); return;}
        void run('updatePortal', {session, action: 'reload'});
      }} />
    </Row>)}
    {portal?.externalUrl && <Card style={{padding: 12}}><Row style={{justifyContent: 'space-between', flexWrap: 'wrap'}}><Label size={12} style={{flex: 1}}>{portal.externalKind === 'import' ? '站点请求导入订阅' : '此操作需要在浏览器继续'}</Label>
      <Button title={portal.externalKind === 'import' ? '导入此订阅' : '在浏览器继续'} compact onPress={() => {void run('continuePortalExternal', {session});}} /></Row></Card>}
    {(failure || portal?.error) && <Card style={{padding: 12}}><Label size={12} style={{color: colors.negative}}>{failure || portal?.error}</Label>
      <Button title="重新加载" compact secondary onPress={() => setSession(newPortalSession())} /></Card>}
    <View ref={body} collapsable={false} onLayout={layout} style={{flex: 1, minHeight: 100, borderRadius: 12, overflow: 'hidden', backgroundColor: colors.card}}>
      {!opened.current && !failure && <View style={{flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12}}><ActivityIndicator color={colors.accent} /><Label size={12} muted>正在打开用户中心</Label></View>}
    </View>
  </View>;
}

export function FBoardCenter() {
  const {state, desktop, desktopPlatform, colors, accountProfileId, openMenu, run} = useScopedUi(accountState);
  const selectorAnchor = useRef<View>(null);
  const entries = useMemo(() => state.profiles.flatMap(profile => {
    const destination = profileAccountDestination(profile);
    return destination ? [{profile, destination}] : [];
  }), [state.profiles]);
  const [selected, setSelected] = useState(() => accountProfileId ??
    (entries.some(({profile}) => profile.id === state.activeProfileId) ? state.activeProfileId : entries[0]?.profile.id));
  useEffect(() => {
    // 直达的订阅失效时保留手动选择机会，避免以另一个订阅的账户自动打开网页。
    if ((!accountProfileId || selected !== accountProfileId) && !entries.some(({profile}) => profile.id === selected)) {
      setSelected(entries[0]?.profile.id);
    }
  }, [entries, selected, accountProfileId]);
  const current = entries.find(({profile}) => profile.id === selected);
  if (!entries.length) return <Empty title="暂无可打开的订阅网站" />;

  function openHomepage(id: string) {
    void run('openProfileHomepage', {id});
  }

  function choose({profile, destination}: (typeof entries)[number]) {
    setSelected(profile.id);
    // 只有主动选择订阅或点击按钮时才打开浏览器。
    if (destination.kind === 'homepage') openHomepage(profile.id);
  }

  function renderDestination() {
    if (!current) return <>{renderToolbar()}<Empty title="该订阅的入口已不可用" message="请选择其他订阅。" /></>;
    const {profile, destination} = current;
    if (destination.kind === 'fboard') {
      const userAgent = effectiveSubscriptionUserAgent(state.configuredUserAgent, desktopPlatform ?? Platform.OS);
      // UA 变化时重开网页；原生存储分区仍只由订阅和通信地址决定。
      return <PortalView key={JSON.stringify([profile.id, profile.apiUrl, userAgent])}
        profile={profile} userAgent={userAgent} renderToolbar={renderToolbar} />;
    }
    return <>{renderToolbar()}<Empty title={profile.name}
      action={<Button title="打开订阅网站" onPress={() => openHomepage(profile.id)} />} /></>;
  }

  function renderToolbar(actions?: React.ReactNode) {
    const row = (
      <Row style={{gap: 6, justifyContent: 'space-between'}}>
        <Interactive viewRef={selectorAnchor} accessibilityRole="button" accessibilityLabel="选择订阅"
          accessibilityValue={{text: current?.profile.name ?? '未选择'}} accessibilityHint="展开订阅列表"
          onPress={() => measureMenuAnchor(selectorAnchor.current, (x, y, frame) => {
            openMenu(x, y, entries.map(item => ({
              id: item.profile.id, title: item.profile.name, selected: item.profile.id === selected, action: () => choose(item),
            })), frame);
          })}
          style={({pressed}) => ({flex: desktop ? undefined : 1, flexShrink: 1, width: desktop ? 260 : undefined,
            minWidth: 0, minHeight: desktop ? 36 : 44, flexDirection: 'row', alignItems: 'center', gap: 9,
            paddingHorizontal: 11, borderRadius: 10, backgroundColor: colors.raised, opacity: pressed ? .75 : 1})}>
          <Icon name="profiles" size={17} color={colors.accentText} />
          <Label size={13} weight="600" lines={1} style={{flex: 1, minWidth: 0}}>{current?.profile.name ?? '选择订阅'}</Label>
          <Icon name="chevronDown" size={14} color={colors.muted} />
        </Interactive>
        {actions}
      </Row>
    );
    return desktop ? row : <Card style={{padding: 5, borderRadius: 14}}>{row}</Card>;
  }

  return <View style={{flex: 1, minWidth: 0, minHeight: 0, gap: 8}}>
    {renderDestination()}
  </View>;
}
