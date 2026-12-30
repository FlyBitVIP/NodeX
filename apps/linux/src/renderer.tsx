import React from 'react';
import {createRoot} from 'react-dom/client';
import type {NativeReply, NativeTransport} from '@nodex/contracts';
import {createClient} from '@nodex/client';
import {NodexApp} from '@nodex/ui';

declare global {
  interface Window {
    nodexDesktop: {
      invoke(method: string, payload: string): Promise<string>;
      onResume(listener: () => void): void;
    };
  }
}

const transport: NativeTransport = {
  invoke: (method, payload) => window.nodexDesktop.invoke(method, payload),
};

type FetchResult = {status: number; headers: Record<string, string>; text: string};

/** 浏览器同源策略保留在页面，订阅和面板请求仅由宿主的限权入口代发。 */
const desktopFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  if (request.signal.aborted) throw new DOMException('请求已取消', 'AbortError');
  const id = crypto.randomUUID();
  const abort = () => { void transport.invoke('platform.cancelFetch', JSON.stringify({id})); };
  const body = request.body ? await request.text() : undefined;
  if (request.signal.aborted) throw new DOMException('请求已取消', 'AbortError');
  request.signal.addEventListener('abort', abort, {once: true});
  try {
    const reply = JSON.parse(await transport.invoke('platform.fetch', JSON.stringify({
      id, url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body,
    }))) as NativeReply<FetchResult>;
    if (!reply.ok || !reply.data) throw new Error(reply.error?.message ?? '网络请求失败');
    const {status, headers, text} = reply.data;
    return new Response([204, 205, 304].includes(status) ? null : text, {status, headers});
  } finally {
    request.signal.removeEventListener('abort', abort);
  }
};

const client = createClient(transport, {platform: 'linux', separateSelections: true, fetch: desktopFetch, subscriptionViaCore: true});
window.nodexDesktop.onResume(() => { void client.command('checkAppUpdateOnResume'); });
document.addEventListener('visibilitychange', () => {
  void client.command('setViewActivity', {visible: !document.hidden});
});
createRoot(document.getElementById('root')!).render(<NodexApp client={client} desktopHost="linux" />);
