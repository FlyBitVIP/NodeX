import {CLIENT_LIMITS, CLIENT_TIMING} from '@nodex/contracts';
import {ClientError} from './native';

export type FetchLike = typeof fetch;

export interface HttpOptions {fetch?: FetchLike; timeoutMs?: number;}

/** AbortController 以外仍设置完成期限，兼容不正确处理 abort 的平台适配器。 */
export function createHttp(options: HttpOptions = {}) {
  const fetcher = options.fetch ?? globalThis.fetch;
  return async function request(url: string, init: RequestInit = {}, maxBytes: number = CLIENT_LIMITS.httpResponseBytes): Promise<{response: Response; text: string}> {
    if (!fetcher) throw new ClientError('当前宿主未提供网络请求能力', 'HTTP_UNAVAILABLE');
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const operation = (async () => {
        const response = await fetcher(url, {...init, signal: controller.signal});
        const declared = Number(response.headers.get('content-length') || 0);
        if (declared > maxBytes) throw new ClientError('下载内容超过大小限制', 'CONTENT_TOO_LARGE');
        const text = await response.text();
        // UTF-8 每个 UTF-16 单元最多三个字节；精确计数无需依赖 RN 的 TextEncoder。
        let bytes = 0;
        for (let i = 0; i < text.length; i++) {
          const code = text.charCodeAt(i);
          if (code < 0x80) bytes++;
          else if (code < 0x800) bytes += 2;
          else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) {bytes += 4; i++;}
          else bytes += 3;
          if (bytes > maxBytes) throw new ClientError('下载内容超过大小限制', 'CONTENT_TOO_LARGE');
        }
        return {response, text};
      })();
      return await Promise.race([operation, new Promise<never>((_, reject) => {
        timer = setTimeout(() => {controller.abort(); reject(new ClientError('请求超时，请稍后重试', 'TIMEOUT'));}, options.timeoutMs ?? CLIENT_TIMING.httpTimeoutMs);
      })]);
    } catch (error) {
      if (error instanceof ClientError) throw error;
      throw new ClientError('网络请求失败，请检查网络后重试', 'NETWORK');
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

export function decodeApi<T>(response: Response, text: string): T {
  let body: {code?: number; message?: string; data?: T};
  try { body = JSON.parse(text); } catch {
    throw new ClientError(response.status === 403 ? '访问被拒绝（403）' : `服务器响应格式无效（${response.status}）`, 'HTTP_RESPONSE', response.status);
  }
  if (!response.ok || body.code !== 0) {
    // 不展示服务器回显的堆栈、HTML或过长消息。
    const message = typeof body.message === 'string' ? body.message.slice(0, 400) : `请求失败（${response.status}）`;
    throw new ClientError(message, `HTTP_${response.status}`, response.status);
  }
  return body.data as T;
}
