import type {AccountSession} from '@nodex/contracts';
import {createHttp, decodeApi, type HttpOptions} from './http';
import {ClientError, record, requiredText, safeWebUrl} from './native';

export function normalizeBaseUrl(value: unknown): string {
  const input = requiredText(value, '面板地址');
  let url: URL;
  try {url = new URL(input);} catch {throw new ClientError('面板地址格式无效，请填写 HTTPS 网址', 'INVALID_URL');}
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  safeWebUrl(url.href, local);
  if (url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) throw new ClientError('面板地址请仅填写网站来源，不带路径或查询参数', 'INVALID_URL');
  return url.origin;
}

export interface AuthCallbacks {
  getSession(): AccountSession | undefined;
  setSession(session: AccountSession | undefined): Promise<void>;
}

export class FBoardApi {
  private readonly http: ReturnType<typeof createHttp>;
  // 每次重新登录都开启独立会话，只有该次登录自己的续签可以继承身份。
  private readonly lineages = new WeakMap<AccountSession, object>();
  private readonly flights = new WeakMap<AccountSession, Promise<AccountSession>>();

  private lineage(session: AccountSession) {
    let key = this.lineages.get(session);
    if (!key) {key = {}; this.lineages.set(session, key);}
    return key;
  }

  private currentFor(active: AccountSession) {
    const current = this.callbacks.getSession();
    if (!current || this.lineage(current) !== this.lineage(active) || current.baseUrl !== active.baseUrl ||
      String(current.user.id) !== String(active.user.id)) {
      throw new ClientError('账户会话已改变，已丢弃旧账户响应', 'SESSION_CHANGED');
    }
    return current;
  }
  private uncertainRefreshToken?: string;

  constructor(private readonly callbacks: AuthCallbacks, options: HttpOptions = {}) {this.http = createHttp(options);}

  async publicRequest<T = Record<string, unknown>>(base: string, path: string, body?: unknown): Promise<T> {
    const {response, text} = await this.http(normalizeBaseUrl(base) + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {'Accept': 'application/json', ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
      ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    });
    return decodeApi<T>(response, text);
  }

  async acceptLogin(base: string, result: Record<string, unknown>): Promise<boolean> {
    return this.storeLogin(base, result);
  }

  private async storeLogin(base: string, result: Record<string, unknown>, previous?: AccountSession): Promise<boolean> {
    if (result.requires_two_factor === true) return false;
    const accessToken = requiredText(result.access_token, '访问凭证');
    const refreshToken = requiredText(result.refresh_token, '刷新凭证');
    const expiresAt = requiredText(result.expires_at, '凭证到期时间');
    if (!Number.isFinite(Date.parse(expiresAt))) throw new ClientError('服务器返回的凭证到期时间无效', 'AUTH_RESPONSE');
    const session = {baseUrl: normalizeBaseUrl(base), accessToken, refreshToken, expiresAt, user: record(result.user)};
    if (previous) {
      if (String(session.user.id) !== String(previous.user.id)) throw new ClientError('续签返回了其他账户', 'SESSION_CHANGED');
      this.lineages.set(session, this.lineage(previous));
    }
    this.uncertainRefreshToken = undefined;
    await this.callbacks.setSession(session);
    return true;
  }

  async request<T = Record<string, unknown>>(path: string, body?: unknown, method?: string): Promise<T> {
    let session = this.callbacks.getSession();
    if (!session) throw new ClientError('请先登录 FBoard 账户', 'LOGIN_REQUIRED');
    if (Date.parse(session.expiresAt) <= Date.now() + 10_000) session = await this.refresh(session);
    const send = async (active: AccountSession) => {
      this.currentFor(active);
      const {response, text} = await this.http(active.baseUrl + path, {
        method: method || (body === undefined ? 'GET' : 'POST'),
        headers: {Accept: 'application/json', Authorization: `Bearer ${active.accessToken}`, ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
      });
      const result = decodeApi<T>(response, text);
      this.currentFor(active);
      return result;
    };
    try {return await send(session);} catch (error) {
      if (!(error instanceof ClientError) || error.status !== 401) throw error;
      const current = this.currentFor(session);
      const refreshed = current.accessToken !== session.accessToken ? current : await this.refresh(session);
      // 授权重试最多一次；无网络错误或业务错误的自动重放。
      return send(refreshed);
    }
  }

  async refresh(expected: AccountSession): Promise<AccountSession> {
    const active = this.currentFor(expected);
    if (active !== expected) return active;
    const flight = this.flights.get(expected);
    if (flight) return flight;
    if (this.uncertainRefreshToken === expected.refreshToken) throw new ClientError('上次刷新响应未确认，请重新登录以恢复账户操作；已有连接继续运行', 'REFRESH_UNCERTAIN');
    const pending = (async () => {
      try {
        const result = await this.publicRequest(expected.baseUrl, '/api/auth/refresh', {refresh_token: expected.refreshToken});
        const current = this.callbacks.getSession();
        if (!current || current.refreshToken !== expected.refreshToken || current.baseUrl !== expected.baseUrl) throw new ClientError('账户会话已改变，已丢弃旧续签响应', 'SESSION_CHANGED');
        this.currentFor(expected);
        if (!await this.storeLogin(expected.baseUrl, result, expected)) throw new ClientError('续签未返回有效账户', 'AUTH_RESPONSE');
        return this.currentFor(expected);
      } catch (error) {
        const current = this.callbacks.getSession();
        if (current === expected) {
          if (error instanceof ClientError && error.status === 401) await this.callbacks.setSession(undefined);
          // 超时可能发生在服务器提交轮换以后：保留凭据，不无限重放旧 token。
          else if (error instanceof ClientError && ['TIMEOUT', 'NETWORK'].includes(error.code)) this.uncertainRefreshToken = expected.refreshToken;
        }
        throw error;
      }
    })();
    this.flights.set(expected, pending);
    try {return await pending;} finally {this.flights.delete(expected);}
  }
}

export function rows(value: unknown): Array<Record<string, unknown>> {
  const source = Array.isArray(value) ? value : record(value).items;
  return Array.isArray(source) ? source.map(record) : [];
}
