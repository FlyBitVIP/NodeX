import React from 'react';
import {NativeModules} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import type {ClientState, CoreState} from '@nodex/contracts';
import {client} from '../../shared/client';
import App from '../App';

test('托盘同步实际明暗模式和内核状态，流量采样不会反复更新图标', async () => {
  let state = {...client.getState(), theme: 'system' as ClientState['theme']};
  const listeners = new Set<() => void>();
  const setTrayState = jest.fn();
  const originalBridge = NativeModules.NodexBridge;
  let systemScheme: 'dark' | 'light' = 'dark';
  jest.spyOn(require('react-native'), 'useColorScheme', 'get').mockReturnValue(() => systemScheme);
  jest.spyOn(client, 'initialize').mockResolvedValue(undefined);
  jest.spyOn(client, 'command').mockResolvedValue(undefined);
  jest.spyOn(client, 'getState').mockImplementation(() => state);
  jest.spyOn(client, 'subscribe').mockImplementation(listener => {
    listeners.add(listener);
    return () => {listeners.delete(listener);};
  });
  const publish = async (patch: Partial<ClientState>, status: CoreState = state.core.state) => {
    await act(async () => {
      state = {...state, ...patch, core: {...state.core, state: status}};
      listeners.forEach(listener => listener());
    });
  };
  let tree: ReactTestRenderer | undefined;
  try {
    NativeModules.NodexBridge = {setTrayState};
    await act(async () => {tree = create(<App />);});
    expect(setTrayState).toHaveBeenLastCalledWith(true, false);
    await publish({coreObserved: true}, 'starting');
    expect(setTrayState).toHaveBeenCalledTimes(1);
    await publish({}, 'running');
    expect(setTrayState).toHaveBeenLastCalledWith(true, true);
    await publish({coreLoading: true});
    expect(setTrayState).toHaveBeenCalledTimes(2);
    await publish({theme: 'light'});
    expect(setTrayState).toHaveBeenLastCalledWith(false, true);
    await publish({theme: 'dark'}, 'stopped');
    expect(setTrayState).toHaveBeenLastCalledWith(true, false);
    systemScheme = 'light';
    await publish({theme: 'system'});
    expect(setTrayState).toHaveBeenLastCalledWith(false, false);
    await publish({coreError: '核心不在线'}, 'running');
    expect(setTrayState).toHaveBeenCalledTimes(5);
  } finally {
    await act(async () => {tree?.unmount();});
    if (originalBridge === undefined) delete NativeModules.NodexBridge;
    else NativeModules.NodexBridge = originalBridge;
    jest.restoreAllMocks();
  }
});
