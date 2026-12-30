import {AppState, NativeEventEmitter, NativeModules, Platform} from 'react-native';
import {ClientError, nativeCaller} from '@nodex/client';
import {client} from '../shared/client';
import {nativeTransport} from '../shared/native';

const call = nativeCaller(nativeTransport);

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : 'VPN 操作失败，请打开 Nodex 重试';
}

/** 任务由用户点击磁贴触发。权限交给 Android，订阅、节点和覆写交给首页同一个控制器。 */
export async function connectFromAndroidTile({requestId}: {requestId: string}) {
  if (!requestId) return;
  try {
    await client.setSystemVpnEnabled(true, requestId);
  } catch (error) {
    await call('controlTile.failure', {requestId, message: messageOf(error)});
  } finally {
    await call('controlTile.finish', {requestId});
  }
}

type WidgetMode = 'rule' | 'global' | 'direct';

export async function changeAndroidWidgetMode({mode}: {mode: WidgetMode}) {
  try {await client.setWidgetMode(mode);}
  catch (error) {await call('mobileWidget.failure', {message: messageOf(error)});}
  finally {await call('mobileWidget.refresh');}
}

/** 系统可能先唤醒扩展再打开主应用。先注册热启动通知，再主动领取冷启动时留下的请求。 */
export function listenForIosVpnControl() {
  if (Platform.OS !== 'ios' || !NativeModules.NodexControlEvents) return;
  let active = true;
  let processing = false;
  let requested = false;
  async function consume() {
    requested = true;
    if (processing) return;
    processing = true;
    try {
      while (active && requested) {
        requested = false;
        const request = await call<{id: string; enabled?: boolean; action?: WidgetMode; widget?: boolean} | null>('vpnControl.take');
        if (!request) continue;
        let error: string | undefined;
        try {
          if (request.action) await client.setWidgetMode(request.action);
          else if (typeof request.enabled === 'boolean') await client.setSystemVpnEnabled(request.enabled, request.id);
          else throw new Error('无法识别小组件操作');
        }
        catch (failure) {
          error = messageOf(failure);
          if (failure instanceof ClientError && failure.code === 'VPN_PERMISSION_REQUIRED') {
            // 控制器已显示重新授权提示，跳过通用错误弹窗。
            await call('vpnControl.finish', {id: request.id, error});
            requested = true;
            continue;
          }
        }
        const result = await call<{error?: string} | null>('vpnControl.finish', {id: request.id, error});
        if (request.widget && (result?.error || error)) {
          await client.command('reportAlert', {level: 'error', message: result?.error || error});
        }
        requested = true;
      }
    } catch {
      // 领取或回传期间宿主失效，由原生请求超时处理；下次实际唤醒再领取。
    } finally {processing = false;}
  }
  const emitter = new NativeEventEmitter(NativeModules.NodexControlEvents);
  const events = emitter.addListener('NodexVpnControlRequested', consume);
  const foreground = AppState.addEventListener('change', state => {
    if (state === 'active') void consume();
  });
  void consume();
  return () => {active = false; events.remove(); foreground.remove();};
}
