import React, {useRef, useState} from 'react';
import {ActivityIndicator, View, type GestureResponderEvent} from 'react-native';
import {CLIENT_LIMITS, DEFAULT_PROFILE_UPDATE_HOURS, type ClientState, type SubscriptionProfile} from '@nodex/contracts';
import {useScopedUi, useVisualUi} from '../context';
import {Icon, type IconName} from '../icons';
import {Button, Field, Interactive, Overlay, Toggle} from '../primitives';
import {measureMenuAnchor} from '../menu-position';

/** 订阅卡片和节点信息条共用操作，防止两个入口的编辑、删除语义出现差异。 */
export function ProfileAction({icon, label, color, busy = false, disabled = false, onPress, onMenu}: {icon: IconName; label: string; color: string; busy?: boolean; disabled?: boolean; onPress?: (event: GestureResponderEvent) => void; onMenu?: (x: number, y: number) => void}) {
  const {desktop, colors} = useVisualUi();
  const anchor = useRef<View>(null);
  const [hovered, setHovered] = useState(false);
  return <Interactive viewRef={anchor} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{busy, disabled: busy || disabled}} disabled={busy || disabled}
    onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)} onPress={event => {
      event.stopPropagation();
      if (onMenu) measureMenuAnchor(anchor.current, onMenu);
      else onPress?.(event);
    }} style={({pressed}) => ({width: desktop ? 32 : 48, height: desktop ? 32 : 48, flexShrink: 0, alignItems: 'center', justifyContent: 'center', borderRadius: 9, backgroundColor: pressed || hovered ? colors.raised : 'transparent', opacity: busy || disabled ? .5 : 1})}>
    {busy ? <ActivityIndicator size="small" color={color} /> : <Icon name={icon} size={19} color={color} />}
  </Interactive>;
}

const selectEditing = (state: ClientState) => ({saving: state.busy.editProfile});

function EditProfile({profile, close}: {profile: SubscriptionProfile; close: () => void}) {
  const {state, run, notify} = useScopedUi(selectEditing);
  const [name, setName] = useState(profile.name);
  const [url, setUrl] = useState(profile.url ?? '');
  const [hours, setHours] = useState(String(profile.autoUpdateHours || DEFAULT_PROFILE_UPDATE_HOURS));
  const [enabled, setEnabled] = useState(profile.autoUpdateEnabled ?? (profile.kind !== 'file' && profile.autoUpdateHours !== 0));
  const save = () => {
    const value = Number(hours);
    if (!name.trim()) {notify('请输入订阅名称。', 'warning'); return;}
    if (!Number.isInteger(value) || value < 1 || value > CLIENT_LIMITS.profileUpdateHours) {
      notify(`自动更新间隔请输入 1～${CLIENT_LIMITS.profileUpdateHours} 小时。`, 'warning'); return;
    }
    if (profile.kind !== 'file' && !/^https?:\/\//i.test(url.trim())) {notify('请输入完整的订阅网址。', 'warning'); return;}
    void run('editProfile', {id: profile.id, name: name.trim(), url: profile.kind === 'file' ? undefined : url.trim(), autoUpdateEnabled: enabled, autoUpdateHours: value}).then(ok => {
      if (ok) close();
    });
  };
  return <Overlay title="编辑订阅信息" close={close} footer={<><Button title="取消" secondary onPress={close} /><Button title="保存" busy={state.saving} onPress={save} /></>}>
    <Field label="名称" value={name} onChangeText={setName} />
    {profile.kind !== 'file' && <><Field label="订阅网址" value={url} onChangeText={setUrl} keyboardType="url" /><Toggle title="自动更新" value={enabled} enabled onChange={setEnabled} /><Field label="更新间隔（小时）" value={hours} onChangeText={setHours} keyboardType="number-pad" /></>}
  </Overlay>;
}

const selectProfiles = (state: ClientState) => ({profiles: state.profiles, activeProfileId: state.activeProfileId});

export function useProfileActions() {
  const {state, run, confirm, openProfileDocument, openMenu} = useScopedUi(selectProfiles);
  const [editing, setEditing] = useState<SubscriptionProfile>();
  const menuFor = (profile: SubscriptionProfile, x: number, y: number) => openMenu(x, y, [
    {title: '编辑信息', icon: 'edit', action: () => setEditing(profile)},
    {title: '原始订阅', icon: 'eye', action: () => openProfileDocument(profile.id, 'raw')},
    {title: '自定义覆写', icon: 'settings', action: () => openProfileDocument(profile.id, 'override')},
    {title: '编辑配置', icon: 'file', action: () => openProfileDocument(profile.id, 'final')},
    {title: '删除订阅', icon: 'trash', danger: true, action: () => {
      const next = state.profiles.find(item => item.id !== profile.id);
      const effect = state.activeProfileId !== profile.id ? '' : next ? `删除后将切换到「${next.name}」。` : '删除后将关闭连接。';
      confirm('删除订阅', `确认删除「${profile.name}」？${effect}`, () => {void run('removeProfile', {id: profile.id, confirm: true});});
    }},
  ]);
  return {menuFor, editor: editing ? <EditProfile key={editing.id} profile={editing} close={() => setEditing(undefined)} /> : null};
}
