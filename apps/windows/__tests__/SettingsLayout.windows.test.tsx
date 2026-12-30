import React from 'react';
import {Platform} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {createClient} from '@nodex/client';
import {INITIAL_CORE} from '@nodex/contracts';
import {initialPreferences} from '../../../packages/client/src/preferences';
import {UiContext, UiVisualContext, type UiContextValue} from '../../../packages/ui/src/context';
import {Button, Toggle} from '../../../packages/ui/src/primitives';
import {AboutScreen, GeneralScreen} from '../../../packages/ui/src/screens/Settings';
import {SettingsScreen} from '../../../packages/ui/src/screens/SettingsLayout';
import {UpdateScreen} from '../../../packages/ui/src/screens/System';
import {colorsFor} from '../../../packages/ui/src/theme';

test('三个桌面平台均显示在线更新，Linux 关于页保留备用下载入口', async () => {
  for (const desktopPlatform of ['windows', 'linux', 'macos'] as const) {
    const visual = {desktop: true, colors: colorsFor(true, true), desktopPlatform};
    const invoke = jest.fn(async (_name: string, _payload: string) => '{"ok":true,"data":{}}');
    const client = createClient({invoke}, {platform: desktopPlatform});
    const run = async (name: string) => {await client.command(name); return true;};
    const ui = {...visual, client, run, contentWidth: 1280, navigate: jest.fn()} as unknown as UiContextValue;
    let tree: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        tree = create(<UiContext.Provider value={ui}>
          <UiVisualContext.Provider value={visual}><SettingsScreen /><AboutScreen /></UiVisualContext.Provider>
        </UiContext.Provider>);
      });
      const button = (accessibilityLabel: string) => tree!.root.findAllByProps({accessibilityLabel})
        .find(item => typeof item.props.onPress === 'function');
      expect(button('关于 Nodex')).toBeDefined();
      expect(button('在线更新')).toBeDefined();
      const download = button('手动下载更新');
      expect(!!download).toBe(desktopPlatform === 'linux');
      expect(invoke).not.toHaveBeenCalled();
      if (download) {
        await act(async () => {download.props.onPress();});
        expect(invoke).toHaveBeenCalledTimes(1);
        expect(invoke).toHaveBeenCalledWith('platform.openLinuxUpdate', '{}');
      }
    } finally {
      await act(async () => {tree?.unmount();});
      client.dispose?.();
    }
  }
});

test.each(['windows', 'macos', 'linux', 'android', 'ios'] as const)('%s 常规设置和更新页使用对应平台的更新方式', async platform => {
  const originalOS = Object.getOwnPropertyDescriptor(Platform, 'OS')!;
  const desktop = platform !== 'android' && platform !== 'ios';
  const visual = {desktop, desktopPlatform: desktop ? platform : undefined, colors: colorsFor(false, desktop)};
  const run = jest.fn(async () => true);
  const state = {core: INITIAL_CORE, settings: initialPreferences(platform), busy: {},
    update: {verified: true, status: 'available', storeUrl: 'https://apps.apple.com/app/id6846163339'}};
  const client = {getState: () => state, subscribe: () => () => {}};
  const ui = {...visual, client, run, contentWidth: 1280} as unknown as UiContextValue;
  let tree: ReactTestRenderer | undefined;
  try {
    // Linux 使用 Web 渲染器，必须靠桌面宿主标识启用在线更新。
    Object.defineProperty(Platform, 'OS', {value: platform === 'linux' ? 'web' : platform, configurable: true});
    await act(async () => {
      tree = create(<UiContext.Provider value={ui}>
        <UiVisualContext.Provider value={visual}><GeneralScreen /><UpdateScreen /></UiVisualContext.Provider>
      </UiContext.Provider>);
    });
    const toggle = tree!.root.findAllByType(Toggle).find(item => item.props.title === '自动更新');
    const buttons = tree!.root.findAllByType(Button).map(item => item.props.title);
    if (platform === 'ios') {
      expect(toggle).toBeUndefined();
      expect(buttons).toEqual(expect.arrayContaining(['检查商店更新', '前往 App Store']));
      expect(buttons).not.toContain('更新');
    } else {
      expect(buttons).toEqual(expect.arrayContaining(['检查更新', '更新']));
      expect(toggle?.props).toMatchObject({enabled: true, value: true});
      await act(async () => {toggle!.props.onChange(false);});
      expect(run).toHaveBeenCalledWith('saveSettings', {patch: {autoUpdateApp: false}, automatic: true});
    }
  } finally {
    if (tree) await act(async () => {tree?.unmount();});
    Object.defineProperty(Platform, 'OS', originalOS);
  }
});
