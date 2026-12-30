import {AppState, NativeEventEmitter} from 'react-native';
import {client} from '../../shared/client';
import {nativeTransport} from '../../shared/native';
import {changeAndroidWidgetMode, connectFromAndroidTile, listenForIosVpnControl} from '../systemVpnControl';

jest.mock('react-native', () => ({
  Platform: {OS: 'ios', Version: '18.0'},
  NativeModules: {NodexControlEvents: {}},
  NativeEventEmitter: jest.fn(),
  AppState: {addEventListener: jest.fn()},
}));
jest.mock('../../shared/client', () => ({client: {setSystemVpnEnabled: jest.fn(), setWidgetMode: jest.fn()}}));
jest.mock('../../shared/native', () => ({nativeTransport: {invoke: jest.fn()}}));

test('iOS 冷启动领取一次，重复前台唤醒与热启动信号不会并发执行，下一条带上独立 ID', async () => {
  let wake!: () => void, foreground!: (state: string) => void, finishStart!: () => void;
  const remove = jest.fn();
  jest.mocked(NativeEventEmitter).mockImplementation(() => ({
    addListener: (_name: string, handler: () => void) => {wake = handler; return {remove};},
  } as unknown as NativeEventEmitter));
  jest.mocked(AppState.addEventListener).mockImplementation((_name, handler) => {
    foreground = handler as (state: string) => void;
    return {remove};
  });
  const requests = [{id: 'connect', enabled: true}, {id: 'mode', action: 'global'}, {id: 'disconnect', enabled: false}];
  const settled: unknown[] = [];
  jest.mocked(nativeTransport.invoke).mockImplementation(async (method, payload) => {
    if (method === 'vpnControl.take') return JSON.stringify({ok: true, data: requests.shift() ?? null});
    settled.push(JSON.parse(payload));
    return '{"ok":true}';
  });
  jest.mocked(client.setSystemVpnEnabled).mockImplementationOnce(() => new Promise<void>(resolve => {finishStart = resolve;}))
    .mockResolvedValueOnce(undefined);
  const stopListening = listenForIosVpnControl();
  await new Promise(resolve => setImmediate(resolve));
  expect(client.setSystemVpnEnabled).toHaveBeenCalledWith(true, 'connect');
  wake();
  foreground('active');
  expect(client.setSystemVpnEnabled).toHaveBeenCalledTimes(1);
  finishStart();
  await new Promise(resolve => setImmediate(resolve));
  expect(client.setSystemVpnEnabled).toHaveBeenCalledWith(false, 'disconnect');
  expect(client.setWidgetMode).toHaveBeenCalledWith('global');
  expect(settled).toEqual([{id: 'connect'}, {id: 'mode'}, {id: 'disconnect'}]);
  stopListening?.();
  expect(remove).toHaveBeenCalledTimes(2);
});

test('安卓小组件切换模式后只刷新状态，内核拒绝时保留连接并显示错误', async () => {
  jest.clearAllMocks();
  jest.mocked(nativeTransport.invoke).mockResolvedValue('{"ok":true}');
  jest.mocked(client.setWidgetMode).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('内核拒绝切换'));
  await changeAndroidWidgetMode({mode: 'global'});
  await changeAndroidWidgetMode({mode: 'direct'});
  expect(jest.mocked(client.setWidgetMode).mock.calls).toEqual([['global'], ['direct']]);
  expect(jest.mocked(nativeTransport.invoke).mock.calls.map(([method]) => method))
    .toEqual(['mobileWidget.refresh', 'mobileWidget.failure', 'mobileWidget.refresh']);
  expect(client.setSystemVpnEnabled).not.toHaveBeenCalled();
});

test('Android 后台任务失败时回传明确原因并释放同一个请求', async () => {
  jest.clearAllMocks();
  jest.mocked(nativeTransport.invoke).mockResolvedValue('{"ok":true}');
  jest.mocked(client.setSystemVpnEnabled).mockRejectedValue(new Error('请先导入订阅'));
  await connectFromAndroidTile({requestId: 'tap'});
  expect(client.setSystemVpnEnabled).toHaveBeenCalledWith(true, 'tap');
  expect(jest.mocked(nativeTransport.invoke).mock.calls.map(([method, raw]) => [method, JSON.parse(raw)])).toEqual([
    ['controlTile.failure', {requestId: 'tap', message: '请先导入订阅'}],
    ['controlTile.finish', {requestId: 'tap'}],
  ]);
});
