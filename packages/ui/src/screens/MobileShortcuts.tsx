import React, {useCallback, useEffect, useRef, useState} from 'react';
import {View} from 'react-native';
import type {ClientController} from '@nodex/contracts';
import {useScopedUi, type Page} from '../context';
import {Icon, type IconName} from '../icons';
import {mobileShortcutDisabled, mobileShortcutState, mobileWidgetSelection, type MobileShortcut, type MobileShortcutSource} from '../mobile-shortcuts';
import {nodePageGroup} from '../model';
import {Card, Interactive, Label} from '../primitives';

const SHORTCUTS: ReadonlyArray<{action: MobileShortcut; label: string; icon: IconName}> = [
  {action: 'scan', label: '扫一扫', icon: 'diagnoseScan'},
  {action: 'connect', label: '连接', icon: 'play'},
  {action: 'disconnect', label: '断开', icon: 'power'},
  {action: 'refresh', label: '更新订阅', icon: 'refresh'},
  {action: 'rule', label: '规则模式', icon: 'ruleMode'},
  {action: 'global', label: '全局模式', icon: 'globalMode'},
  {action: 'nodes', label: '节点', icon: 'nodes'},
  {action: 'profiles', label: '订阅', icon: 'profiles'},
];

export function useMobileShortcuts({source, client, ready, navigate, notify, run, nodeGroup, setNodeGroup}: {
  source?: MobileShortcutSource;
  client: ClientController;
  ready: boolean;
  navigate(page: Page): void;
  notify(message: string, level?: 'error' | 'warning'): void;
  run(command: string, payload: Record<string, unknown>): Promise<boolean>;
  nodeGroup: string;
  setNodeGroup(group: string): void;
}) {
  const connectionPending = useRef(false);
  const widgetQueue = useRef(Promise.resolve());
  const [connectionBusy, setConnectionBusy] = useState(false);
  const perform = useCallback(async (action: MobileShortcut, fromSystem = false) => {
    if (!source || !client.getState().ready) return;
    if (action === 'more' || action === 'home' || action === 'nodes' || action === 'profiles') {
      navigate(action === 'more' ? 'mobileShortcuts' : action);
      return;
    }
    const current = client.getState();
    const state = mobileShortcutState(current);
    const connectionAction = action === 'connect' || action === 'disconnect';
    // 系统入口可能在快照刷新之前到达，显式连接/断开由原生状态复核。
    if (fromSystem && connectionAction
      ? state.storageBusy || connectionPending.current
      : mobileShortcutDisabled(action, state, connectionPending.current)) return;
    try {
      if (connectionAction) {
        const enabled = action === 'connect';
        if (enabled && !state.profileId) {
          navigate('profiles');
          notify('请先导入并选择订阅');
          return;
        }
        if (fromSystem) navigate('home');
        connectionPending.current = true;
        setConnectionBusy(true);
        try {await source.setConnection(enabled);}
        finally {
          connectionPending.current = false;
          setConnectionBusy(false);
        }
      } else if (action === 'scan') {
        if (await source.scanSubscription()) navigate('profiles');
      } else if (action === 'refresh') {
        await run('refreshProfile', {id: state.profileId});
      } else {
        const group = nodePageGroup(current.core.groups, nodeGroup, state.mode === 'global');
        if (state.mode === 'global' && group && group.source !== 'internal') setNodeGroup(group.name);
        await run('setMode', {mode: action, onlyWhileConnected: true,
          ...(action === 'global' && group && group.name !== 'GLOBAL' ? {group: group.name} : {})});
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : '快捷操作失败，请重试。', 'error');
    }
  }, [source, client, navigate, notify, run, nodeGroup, setNodeGroup]);

  const latest = useRef(perform);
  latest.current = perform;
  useEffect(() => {
    if (ready && source) return source.subscribe(action => latest.current(action, true));
  }, [ready, source]);
  useEffect(() => {
    if (!ready || !source) return;
    const host = source;
    let previous = '';
    let active = true;
    function publish() {
      const selection = mobileWidgetSelection(client.getState(), nodeGroup);
      const key = JSON.stringify(selection);
      if (previous === key) return;
      previous = key;
      widgetQueue.current = widgetQueue.current.then(async () => {
        if (active) await host.publishWidgets(selection);
      }).catch(() => {});
    }
    const unsubscribe = client.subscribe(publish);
    publish();
    return () => {active = false; unsubscribe();};
  }, [client, nodeGroup, ready, source]);
  return {perform, connectionBusy};
}

export function MobileShortcutsScreen({perform, connectionBusy}: ReturnType<typeof useMobileShortcuts>) {
  const {colors, state} = useScopedUi(mobileShortcutState);
  return <Card style={{padding: 8, gap: 2}}>
    {SHORTCUTS.map(({action, label, icon}) => {
      const disabled = mobileShortcutDisabled(action, state, connectionBusy);
      const busy = action === 'refresh' && state.refreshing || action === 'scan' && state.scanning ||
        (action === 'rule' || action === 'global') && state.switchingMode;
      return <Interactive key={action} testID={`mobile-shortcut-${action}`} accessibilityRole="button" accessibilityLabel={label}
        accessibilityState={{disabled, busy}} disabled={disabled} onPress={() => {void perform(action);}}
        style={({pressed}) => ({flexDirection: 'row', alignItems: 'center', minHeight: 52, gap: 12, paddingHorizontal: 12,
          borderRadius: 10, opacity: disabled ? .45 : 1, backgroundColor: pressed ? colors.raised : 'transparent'})}>
        <Icon name={icon} size={20} color={disabled ? colors.muted : colors.accentText} />
        <View style={{flex: 1}}>
          <Label weight="500">{label}</Label>
          {action === 'refresh' && (busy || state.profileName) &&
            <Label lines={1} muted size={11}>{busy ? '正在更新…' : state.profileName}</Label>}
        </View>
        {(action === 'rule' || action === 'global') && state.connected && state.mode === action &&
          <Icon name="check" size={16} color={colors.muted} />}
      </Interactive>;
    })}
  </Card>;
}
