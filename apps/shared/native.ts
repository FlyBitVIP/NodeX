import {NativeModules, TurboModuleRegistry, type TurboModule} from 'react-native';
import type {NativeTransport} from '@nodex/contracts';

interface NodexBridgeSpec extends TurboModule {
  invoke(method: string, payload: string): Promise<string>;
}

/** 宿主缺少原生桥时返回明确的调用错误。 */
export const nativeTransport: NativeTransport = {
  async invoke(method, payload) {
    const bridge = TurboModuleRegistry.get<NodexBridgeSpec>('NodexBridge')
      ?? NativeModules.NodexBridge as NodexBridgeSpec | undefined;
    if (!bridge?.invoke) {
      return JSON.stringify({ok: false, error: {
        code: 'NATIVE_UNAVAILABLE',
        message: '当前安装包没有加载 Nodex 原生服务，请使用完整原生构建。',
        retryable: false,
      }});
    }
    return bridge.invoke(method, payload);
  },
};
