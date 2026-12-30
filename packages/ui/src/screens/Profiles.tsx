import React, {useRef, useState} from 'react';
import {ActivityIndicator, View} from 'react-native';
import {DEFAULT_PROFILE_UPDATE_HOURS, type ClientState} from '@nodex/contracts';
import {useScopedUi, type MenuItem} from '../context';
import {bytes, date, profileGrid, remaining} from '../model';
import {Empty, Field, IconButton, Interactive, Label, Row} from '../primitives';
import {subscriptionImportBusy, useLinkImport} from './ProfileImport';
import {ProfileAction, useProfileActions} from './ProfileActions';
import {ProfileUpdateTime} from './ProfileUpdateTime';
import {measureMenuAnchor} from '../menu-position';

// 核心每秒推送流量快照，只有订阅、选中项和操作状态变化才需要刷新卡片。
const selectProfilesScreen = (state: ClientState) => ({
  profiles: state.profiles, activeProfileId: state.requestedProfileId ?? state.activeProfileId,
  busy: state.busy,
});

export function ProfilesScreen() {
  const {client, state, colors, desktop, contentWidth, run, navigate, openMenu, openProfileDocument} = useScopedUi(selectProfilesScreen);
  const {menuFor, editor} = useProfileActions();
  const link = useLinkImport();
  const [width, setWidth] = useState<number>();
  const secondaryPointer = useRef(false);
  const cardAnchors = useRef(new Map<string, View>());
  const {cardWidth} = profileGrid(width ?? contentWidth, desktop);
  const importing = subscriptionImportBusy(state);
  const addMenu = (x: number, y: number) => {
    if (subscriptionImportBusy(client.getState())) return;
    const items: MenuItem[] = [
      ...(!desktop ? [{title: '扫一扫', icon: 'search' as const, action: () => {void run('scanSubscription');}}] : []),
      {title: '链接', icon: 'profiles', action: () => navigate('addProfileLink')},
      {title: '文件', icon: 'file', action: () => navigate('addProfileFile')},
      {title: '自定义', icon: 'edit', action: () => openProfileDocument('new-profile-draft', 'create')},
    ];
    // 外部链接可能在菜单打开后开始导入，执行菜单项前再核对一次。
    openMenu(x, y, items.map(item => ({...item, action: () => {
      if (!subscriptionImportBusy(client.getState())) item.action();
    }})));
  };
  return <View style={{gap: 12}}>
    <Row style={{gap: 8, justifyContent: 'flex-end'}}>
      {desktop && <>
        <View style={{flex: 1, minWidth: 0}}><Field placeholder="输入订阅或代理链接" value={link.url} onChangeText={link.setUrl}
          keyboardType="url" returnKeyType="done" onSubmitEditing={link.submit} /></View>
        <IconButton icon="download" label="导入订阅" disabled={importing || !link.url.trim()} onPress={link.submit} />
      </>}
      <IconButton icon="refresh" label="全部更新" busy={state.busy.refreshAllProfiles} disabled={!state.profiles.some(profile => !!profile.url)}
        onPress={() => {void run('refreshAllProfiles');}} />
      <ProfileAction icon="plus" label="添加订阅" color={colors.text} disabled={importing} onMenu={addMenu} />
    </Row>
    {importing && <View accessibilityLiveRegion="polite" style={{flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 8}}>
      <ActivityIndicator size="small" color={colors.accentText} />
      <Label muted size={12}>正在获取订阅</Label>
    </View>}
    {!state.profiles.length && <Empty title="尚未添加订阅" />}
    <View onLayout={event => setWidth(event.nativeEvent.layout.width)} style={{flexDirection: 'row', flexWrap: 'wrap', gap: 12, alignItems: 'stretch'}}>
    {state.profiles.map(profile => {
      const active = profile.id === state.activeProfileId;
      const choose = () => {
        // 连续点击可能早于下一次渲染，按最新意图判断是否需要切换回原订阅。
        const current = client.getState();
        if ((current.requestedProfileId ?? current.activeProfileId) !== profile.id) void run('activateProfile', {id: profile.id});
      };
      const cardColors = {backgroundColor: colors.card, borderColor: active ? colors.accentBorder : colors.border};
      const title = <View style={{flex: 1, minWidth: 0, gap: 4}}><Label size={16} weight="600" lines={1}>{profile.name}</Label>
        <ProfileUpdateTime size={desktop ? 10 : 12} value={profile.updatedAt} /></View>;
      const actions = <Row style={{gap: 0, flexShrink: 0}}>{profile.homepage && <ProfileAction icon="home" label="订阅主页" color={colors.text} onPress={() => {void run('openProfileHomepage', {id: profile.id, source: 'subscription'});}} />}{profile.url && <ProfileAction icon="refresh" label={`更新 ${profile.name}`} color={colors.text} busy={state.busy[`refreshProfile:${profile.id}`]} onPress={() => {void run('refreshProfile', {id: profile.id});}} />}
        <ProfileAction icon="more" label={`${profile.name} 更多操作`} color={colors.text} onMenu={(x, y) => menuFor(profile, x, y)} /></Row>;
      const detail = <><Row style={{justifyContent: 'space-between', flexWrap: 'wrap', gap: 5}}><Label size={desktop ? 11 : 12} muted>{profile.total !== undefined ? `${bytes(remaining(profile))} / ${bytes(profile.total)}` : profile.kind === 'file' ? '本地配置' : '订阅配置'}</Label>
        <Label size={desktop ? 11 : 12} muted>{profile.expire ? `到期 ${date(profile.expire, false)}` : profile.autoUpdateEnabled ? `每 ${profile.autoUpdateHours || DEFAULT_PROFILE_UPDATE_HOURS} 小时更新` : ''}</Label></Row>
        {profile.error && <Label size={11} style={{color: colors.warning}}>更新失败</Label>}</>;
      // 手机上切换订阅与更新、主页、菜单均为独立的按钮，便于读屏逐项访问。
      if (!desktop) return <View key={profile.id} style={{width: cardWidth, padding: 14, gap: 10, ...cardColors, borderWidth: 1, borderRadius: 16}}>
        <Row style={{justifyContent: 'space-between', gap: 5}}>
          <Interactive accessibilityRole="button" accessibilityLabel={`使用订阅 ${profile.name}`} accessibilityState={{selected: active}}
            style={{flex: 1, minWidth: 0, minHeight: 48, justifyContent: 'center'}} onPress={choose}>
            {title}
          </Interactive>{actions}
        </Row>{detail}
      </View>;
      return <Interactive key={profile.id} viewRef={view => {if (view) cardAnchors.current.set(profile.id, view); else cardAnchors.current.delete(profile.id);}} accessibilityRole="button" accessibilityLabel={`使用订阅 ${profile.name}`} accessibilityState={{selected: active}} onPress={() => {if (!secondaryPointer.current) choose();}} onPointerDown={event => {secondaryPointer.current = event.nativeEvent.button === 2;}} onPointerUp={event => {if (desktop && event.nativeEvent.button === 2) {event.stopPropagation(); measureMenuAnchor(cardAnchors.current.get(profile.id), (x, y) => menuFor(profile, x, y));}}}
        style={({pressed}) => ({width: cardWidth, padding: 16, borderRadius: 14, gap: 9, ...cardColors, borderWidth: 1, opacity: pressed ? .85 : 1})}>
        <Row style={{justifyContent: 'space-between', alignItems: 'flex-start', gap: 5}}>{title}{actions}</Row>{detail}
      </Interactive>;
    })}
    </View>
    {editor}
  </View>;
}
