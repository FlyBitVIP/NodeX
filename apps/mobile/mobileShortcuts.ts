import {AppState, NativeEventEmitter, NativeModules, Platform} from 'react-native';
import {nativeCaller} from '@nodex/client';
import {NATIVE_MOBILE_SHORTCUTS, type MobileShortcutSource, type NativeMobileShortcut} from '@nodex/ui';
import {client} from '../shared/client';
import {nativeTransport} from '../shared/native';

const call = nativeCaller(nativeTransport);
const allowed: ReadonlySet<string> = new Set(NATIVE_MOBILE_SHORTCUTS);

function subscribe(receive: (action: NativeMobileShortcut) => Promise<void>) {
  const events = Platform.OS === 'ios' ? NativeModules.NodexControlEvents : NativeModules.NodexShortcutEvents;
  let listening = true;
  let draining = false;
  let requested = false;
  const handled = new Set<string>();
  const foreground = () => AppState.currentState !== 'background' && AppState.currentState !== 'inactive';

  async function consume() {
    requested = true;
    if (draining || !listening || !foreground()) return;
    draining = true;
    try {
      while (listening && requested && foreground()) {
        requested = false;
        const request = await call<{id: string; action: string} | null>('mobileShortcuts.take');
        if (!listening || !request) continue;
        requested = true;
        if (typeof request.id !== 'string' || !request.id || !allowed.has(request.action) || handled.has(request.id)) continue;
        // 摄像头和授权界面必须串行，重复的冷启动和恢复通知只领取一次。
        handled.add(request.id);
        if (handled.size > 32) handled.delete(handled.values().next().value!);
        await receive(request.action as NativeMobileShortcut);
      }
    } catch {
      // 退后台或宿主重建时，下一次前台事件会重新尝试读取原生队列。
    } finally {draining = false;}
  }

  const subscription = events ? new NativeEventEmitter(events).addListener('NodexMobileShortcutRequested', consume) : undefined;
  const appState = AppState.addEventListener('change', state => {
    if (state === 'active') void consume();
  });
  void consume();
  return () => {listening = false; subscription?.remove(); appState.remove();};
}

export const mobileShortcutSource: MobileShortcutSource = {
  subscribe,
  setConnection: enabled => client.setSystemVpnEnabled(enabled),
  scanSubscription: () => client.scanAndImportSubscription(),
  async publishWidgets(selection) {await call('mobileShortcuts.widgets', selection);},
};
