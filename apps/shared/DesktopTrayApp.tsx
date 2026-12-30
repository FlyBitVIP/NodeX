import React, {useCallback, useEffect, useRef, useState} from 'react';
import {NodexApp, nodePageGroup} from '@nodex/ui';
import {client} from './client';
import {runTrayCommand, trayFlags} from './trayCommands';

export interface TrayBridge {
  setTrayState?: (dark: boolean, connected: boolean) => void;
  setTrayCommands?: (flags: number) => void;
  onTrayCommand?: (handler: (action: string) => void) => {remove(): void};
  finishTrayCommand?: (show: boolean) => void;
  onWindowHidden?: (handler: () => void) => {remove(): void};
  onWindowRestored?: (handler: () => void) => {remove(): void};
  setWindowRestoreEvents?: (enabled: boolean) => void;
}

export function DesktopTrayApp({getBridge}: {getBridge: () => TrayBridge | undefined}) {
  // 在宿主挂载时取原生桥，所有菜单操作都使用与主窗口相同的控制器。
  const [bridge] = useState(getBridge);
  const selectedGroup = useRef('');
  const selectGroup = useRef<((name: string) => void) | undefined>(undefined);
  const iconState = useRef<{dark: boolean; connected: boolean} | undefined>(undefined);
  const updateTray = useCallback((dark: boolean, connected: boolean, group?: string, setGroup?: (name: string) => void) => {
    selectedGroup.current = group ?? '';
    selectGroup.current = setGroup;
    if (iconState.current?.dark !== dark || iconState.current.connected !== connected) {
      iconState.current = {dark, connected};
      bridge?.setTrayState?.(dark, connected);
    }
  }, [bridge]);
  useEffect(() => {
    if (!bridge?.onTrayCommand || !bridge.setTrayCommands) return;
    let lastFlags = -1;
    let startupRequested = false;
    const refresh = () => {
      const state = client.getState();
      const flags = trayFlags(state);
      if (flags !== lastFlags) {lastFlags = flags; bridge.setTrayCommands?.(flags);}
      if (!startupRequested && state.ready && state.core.capabilities.startup) {
        startupRequested = true;
        if (!state.startup && !state.busy.loadStartup) void client.command('loadStartup');
      }
    };
    const subscription = bridge.onTrayCommand(async action => {
      const before = client.getState();
      const group = nodePageGroup(before.core.groups, selectedGroup.current, before.core.mode === 'global');
      try {
        if (before.core.mode === 'global' && (action === 'rule' || action === 'direct') && group && group.source !== 'internal') {
          selectGroup.current?.(group.name);
        }
        await runTrayCommand(client, action, group?.name);
      } catch {
        await client.command('reportAlert', {level: 'error', message: '托盘操作失败，请重试'});
      } finally {
        const after = client.getState();
        bridge.finishTrayCommand?.(!!((after.error && after.error !== before.error) || after.alerts?.some(alert => !before.alerts?.some(previous => previous.id === alert.id)) ||
          (after.pendingActivation && after.pendingActivation !== before.pendingActivation)));
      }
    });
    const unsubscribe = client.subscribe(refresh);
    refresh();
    return () => {unsubscribe(); subscription.remove(); bridge.setTrayCommands?.(0); bridge.finishTrayCommand?.(false);};
  }, [bridge]);
  useEffect(() => {
    if (!bridge?.onWindowRestored || !bridge.setWindowRestoreEvents) return;
    // RNW 的 Win32 AppState 不报告托盘隐藏或最小化，使用宿主的实际窗口恢复事件。
    const subscription = bridge.onWindowRestored(() => {
      void client.command('setViewActivity', {visible: true});
      void client.command('checkAppUpdateOnResume');
    });
    const hidden = bridge.onWindowHidden?.(() => {void client.command('setViewActivity', {visible: false});});
    bridge.setWindowRestoreEvents(true);
    return () => {subscription.remove(); hidden?.remove(); bridge.setWindowRestoreEvents?.(false);};
  }, [bridge]);
  return <NodexApp client={client} onTrayChange={updateTray} />;
}
