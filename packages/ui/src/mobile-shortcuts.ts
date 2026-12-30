import {builtInProxyType, type ClientState, type ProxyGroup} from '@nodex/contracts';
import {bytes, nodePageGroup, remaining} from './model';

export const NATIVE_MOBILE_SHORTCUTS = ['scan', 'connect', 'disconnect', 'more', 'home', 'nodes', 'profiles'] as const;
export type NativeMobileShortcut = typeof NATIVE_MOBILE_SHORTCUTS[number];
export type MobileShortcut = NativeMobileShortcut | 'refresh' | 'rule' | 'global';

export type MobileWidgetSelection = {
  nodeName?: string; profileId?: string; profileName?: string; group?: string; mode?: ClientState['core']['mode'];
  quota?: {upload: string; download: string; remaining: string};
};
export interface MobileShortcutSource {
  subscribe(receive: (action: NativeMobileShortcut) => Promise<void>): () => void;
  setConnection(enabled: boolean): Promise<void>;
  scanSubscription(): Promise<boolean>;
  publishWidgets(selection: MobileWidgetSelection): Promise<void>;
}

export function mobileShortcutState(state: ClientState) {
  const active = state.profiles.find(profile => profile.id === state.activeProfileId);
  const connected = state.coreObserved === true && !state.coreError && state.core.state === 'running' && state.core.tun;
  const transitioning = state.core.state === 'starting' || state.core.state === 'stopping' ||
    state.busy.start || state.busy.stop || state.busy.activateProfile;
  return {
    connected: !!connected, mode: state.core.mode, transitioning: !!transitioning,
    storageBusy: !!state.busy.importConfig, profileId: active?.id, profileName: active?.name, refreshable: !!active?.url,
    refreshing: !!(state.busy.refreshAllProfiles || state.busy[`refreshProfile:${active?.id}`]),
    scanning: !!(state.busy.scanSubscription || state.busy.addProfile || state.busy.importUrlScheme ||
      state.busy.importFile || state.busy.addAccountProfile),
    switchingMode: !!state.busy.setMode,
  };
}

export function mobileShortcutDisabled(action: MobileShortcut, state: ReturnType<typeof mobileShortcutState>, connectionBusy: boolean) {
  switch (action) {
    case 'scan': return state.storageBusy || state.scanning;
    case 'connect': return state.storageBusy || state.transitioning || connectionBusy || state.connected;
    case 'disconnect': return state.storageBusy || state.transitioning || connectionBusy || !state.connected;
    case 'refresh': return state.storageBusy || !state.refreshable || state.refreshing;
    case 'rule': case 'global':
      return state.storageBusy || state.transitioning || connectionBusy || state.switchingMode || !state.connected || state.mode === action;
    default: return false;
  }
}

/** 沿节点页所选组找到具体节点。内置出口、环以及没有唯一选择的组都没有节点标题。 */
function widgetNodeName(groups: ProxyGroup[], group: ProxyGroup | undefined): string | undefined {
  const byName = new Map(groups.map(item => [item.name, item]));
  const visited = new Set<string>();
  while (group?.now && !visited.has(group.name) && !/^(load-?balance|relay)$/i.test(group.type)) {
    visited.add(group.name);
    const name = group.now;
    const child = byName.get(name);
    if (!child) {
      const member = group.members?.find(item => item.name === name);
      return (member ? member.kind === 'node' : !builtInProxyType(name)) ? name : undefined;
    }
    group = child;
  }
  return undefined;
}

/** 节点标题和出站模式独立。停核使用当前订阅的预览，运行中使用相同组的内核选择。 */
export function mobileWidgetSelection(state: ClientState, nodeGroup: string): MobileWidgetSelection {
  const profile = state.profiles.find(profile => profile.id === state.activeProfileId);
  const profileName = profile?.name;
  const running = state.coreObserved && !state.coreError && state.core.state === 'running' && state.core.tun;
  const preview = state.profilePreview?.profileId === state.activeProfileId ? state.profilePreview : undefined;
  const groups = running ? state.core.groups : preview?.groups ?? [];
  const mode = state.core.mode;
  const selectedGroup = nodePageGroup(groups, nodeGroup) ?? groups.find(group => group.name === 'GLOBAL');
  // 额度只取当前订阅最近一次报告的值。与首页使用相同的单位，不计入本次连接流量。
  const hasQuota = profile && [profile.upload, profile.download, profile.total].some(value => value !== undefined);
  return {profileName, profileId: profile?.id, group: selectedGroup?.name, nodeName: widgetNodeName(groups, selectedGroup),
    mode: state.coreObserved && profileName ? mode : undefined,
    ...(hasQuota ? {quota: {upload: bytes(profile.upload), download: bytes(profile.download), remaining: bytes(remaining(profile))}} : {})};
}
