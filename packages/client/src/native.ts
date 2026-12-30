import type {NativeReply, NativeTransport} from '@nodex/contracts';

/** 错误保留稳定代码供业务判断，展示时不附带请求正文、令牌或配置。 */
export class ClientError extends Error {
  constructor(message: string, readonly code = 'CLIENT_ERROR', readonly status?: number) {
    super(message);
    this.name = 'ClientError';
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败，请重试';
}

export function nativeCaller(transport: NativeTransport) {
  return async function call<T = Record<string, unknown>>(method: string, payload: unknown = {}): Promise<T> {
    let reply: NativeReply<T>;
    try {
      const raw = await transport.invoke(method, JSON.stringify(payload));
      reply = JSON.parse(raw) as NativeReply<T>;
    } catch {
      throw new ClientError('原生服务通信失败，请检查安装及服务状态', 'NATIVE_TRANSPORT');
    }
    if (!reply || typeof reply.ok !== 'boolean') {
      throw new ClientError('原生服务返回了无效响应', 'NATIVE_RESPONSE');
    }
    if (!reply.ok) {
      throw new ClientError(reply.error?.message || '原生服务未完成操作', reply.error?.code || 'NATIVE_ERROR');
    }
    return reply.data as T;
  };
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ClientError(`请填写${label}`, 'INVALID_INPUT');
  return value.trim();
}

/** 代理名称是内核键，保留配置中定义的完整字符串。 */
export function requiredProxyName(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.length) throw new ClientError(`请填写${label}`, 'INVALID_INPUT');
  return value;
}

export function safeWebUrl(value: unknown, allowHttp = false): string {
  let url: URL;
  try { url = new URL(requiredText(value, '网址')); } catch { throw new ClientError('网址格式无效', 'INVALID_URL'); }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
    throw new ClientError('请使用 HTTPS 网址', 'INVALID_URL');
  }
  if (url.username || url.password) throw new ClientError('网址不能包含登录用户名或密码', 'INVALID_URL');
  return url.href;
}

export function uniqueId(prefix: string): string {
  // 仅用于本地标识和请求去重，不作为身份、支付或下载凭证。
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}
