import type {AccountPortal, ClientState, SubscriptionProfile} from '@nodex/contracts';
import {effectiveSubscriptionUserAgent} from '@nodex/contracts';
import {ClientError, errorText, record, requiredText, safeWebUrl} from './native';
import {parseInstallLink} from './links';

/** 响应头声明的是通信基址，不是跳转指令；拒绝凭证、查询参数和片段。 */
export function normalizeClientApiUrl(value: unknown): string {
  const input = requiredText(value, '客户端通信地址');
  if (input.length > 4096 || /[\u0000-\u0020\u007f\\]/.test(input)) throw new ClientError('客户端通信地址格式无效', 'INVALID_URL');
  let url: URL;
  try {url = new URL(input);} catch {throw new ClientError('客户端通信地址格式无效', 'INVALID_URL');}
  if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) throw new ClientError('客户端通信地址需为不含凭证、查询参数或片段的 HTTP(S) 基础网址', 'INVALID_URL');
  // 在 URL 自动消去点段前检查原始路径，与面板及用户中心的前缀规则一致。
  // 保留普通 Unicode 部署目录，拒绝需再次解码或会改变路径/查询边界的字符。
  const parsedInput = /^https?:\/\/[^/?#]+([^?#]*)$/i.exec(input);
  if (!parsedInput) throw new ClientError('客户端通信地址格式无效', 'INVALID_URL');
  const rawPath = parsedInput[1];
  const prefix = rawPath.replace(/\/+$/, '');
  if (url.pathname.replace(/\/+$/, '').length > 1024) throw new ClientError('客户端通信地址的部署前缀过长', 'INVALID_URL');
  for (const part of prefix ? prefix.slice(1).split('/') : []) {
    let decoded: string;
    try {decoded = decodeURIComponent(part);} catch {throw new ClientError('客户端通信地址路径编码无效', 'INVALID_URL');}
    // 显式字符范围兼容各宿主的 JS 引擎，不依赖 Unicode 属性正则扩展。
    if (!decoded || decoded === '.' || decoded === '..' || /[\s\u0000-\u001f\u007f-\u009f\\/%?#]/.test(decoded)) throw new ClientError('客户端通信地址路径无效', 'INVALID_URL');
  }
  return url.href.replace(/\/+$/, '');
}

/** 账号入口须由订阅响应头声明，不能仅凭 kind 字段启用。 */
export function fboardProfiles(profiles: readonly SubscriptionProfile[]): SubscriptionProfile[] {
  return profiles.filter(profile => profile.apiType === 'fboard');
}

/** FBoard 优先使用用户中心。普通订阅可以用响应头声明一个独立的网页入口。 */
export function profileAccountDestination(profile: SubscriptionProfile):
  {kind: 'fboard'} | {kind: 'homepage'; url: string} | undefined {
  if (profile.apiType === 'fboard') return {kind: 'fboard'};
  if (!profile.homepage) return undefined;
  try {return {kind: 'homepage', url: safeWebUrl(profile.homepage, true)};} catch {return undefined;}
}

export interface PortalBounds {x: number; y: number; width: number; height: number;}
export function portalBounds(value: unknown): PortalBounds {
  const source = record(value), result = {} as PortalBounds;
  for (const name of ['x', 'y', 'width', 'height'] as const) {
    const number = source[name];
    if (typeof number !== 'number' || !Number.isFinite(number) || number < 0 || number > 32768) throw new ClientError('用户中心显示区域无效', 'INVALID_INPUT');
    result[name] = number;
  }
  if (result.width < 1 || result.height < 1) throw new ClientError('用户中心显示区域尚未就绪', 'PORTAL_NOT_READY');
  return result;
}

export function portalSession(value: unknown): string {
  const session = requiredText(value, '用户中心会话');
  if (session.length > 128 || !/^[a-zA-Z0-9._-]+$/.test(session)) throw new ClientError('用户中心会话标识无效', 'INVALID_INPUT');
  return session;
}

/** 原生状态只接受当前订阅/基址的会话，旧网页迟到事件不得盖住新站点。 */
export function portalSnapshot(value: unknown, expected: Pick<AccountPortal, 'session' | 'profileId' | 'baseUrl'>): AccountPortal {
  const source = record(value);
  if (source.session !== expected.session) throw new ClientError('用户中心会话已变化', 'SESSION_CHANGED');
  if (typeof source.url !== 'string' || source.url.length > 16384 || typeof source.loading !== 'boolean' || typeof source.canGoBack !== 'boolean' || typeof source.canGoForward !== 'boolean') throw new ClientError('用户中心状态无效', 'NATIVE_RESPONSE');
  let externalUrl: string | undefined, externalKind: 'browser' | 'import' | undefined;
  if (typeof source.externalUrl === 'string' && source.externalUrl.length <= 16384) {
    if (source.externalKind === 'import') {parseInstallLink(source.externalUrl, true); externalKind = 'import'; externalUrl = source.externalUrl;}
    else {externalKind = 'browser'; externalUrl = safeWebUrl(source.externalUrl, true);}
  }
  // 用户中心自身的 OAuth/支付等 URL 可能有查询参数，不能据此重写基址或会话身份。
  return {...expected, url: source.url, loading: source.loading, canGoBack: source.canGoBack, canGoForward: source.canGoForward,
    ...(typeof source.title === 'string' ? {title: source.title.slice(0, 200)} : {}),
    ...(externalUrl ? {externalUrl, externalKind} : {}),
    ...(typeof source.error === 'string' && source.error.trim() ? {error: source.error.slice(0, 500)} : {})};
}

export const PORTAL_COMMANDS = new Set(['openPortal', 'readPortal', 'updatePortal', 'closePortal', 'continuePortalExternal']);
interface PortalContext {
  getState(): ClientState;
  call(method: string, payload: Record<string, unknown>): Promise<unknown>;
  update(patch: Partial<ClientState>): void;
  platform?: string;
  importSubscription?(url: string): Promise<void>;
}

/** 用户中心在受限子窗口中运行，账号导航与刷新独立于内核生命周期队列。 */
export function createAccountPortal(context: PortalContext) {
  let requested: Pick<AccountPortal, 'session' | 'profileId' | 'baseUrl'> | undefined;
  let queue = Promise.resolve();
  let disposed = false;
  const pendingReads = new Set<string>();
  const source = (profileId: unknown) => {
    const profile = context.getState().profiles.find(item => item.id === profileId && item.apiType === 'fboard');
    if (!profile) throw new ClientError('该订阅尚未声明 FBoard 用户中心，请重新拉取订阅', 'PROFILE_CHANGED');
    return {profile, baseUrl: normalizeClientApiUrl(profile.apiUrl)};
  };
  async function execute(name: string, payload: Record<string, unknown>, session: string) {
    if (disposed) return;
    if (name === 'closePortal') {
      await context.call('portal.close', {session});
      if (context.getState().accountPortal?.session === session) context.update({accountPortal: undefined});
      return;
    }
    if (!requested || requested.session !== session) return;
    const expected = requested;
    const currentSource = source(expected.profileId);
    if (currentSource.baseUrl !== expected.baseUrl) throw new ClientError('订阅通信地址已变化，请重新打开用户中心', 'PROFILE_CHANGED');
    let result: unknown;
    if (name === 'continuePortalExternal') {
      const portal = context.getState().accountPortal;
      if (portal?.session !== session || !portal.externalUrl) throw new ClientError('当前没有待打开的外部页面', 'INVALID_INPUT');
      if (portal.externalKind === 'import') {
        parseInstallLink(portal.externalUrl, true);
        if (!context.importSubscription) throw new ClientError('当前宿主未提供订阅导入', 'UNSUPPORTED');
        await context.importSubscription(portal.externalUrl);
      } else await context.call('platform.openUrl', {url: safeWebUrl(portal.externalUrl, true)});
      return;
    }
    if (name === 'openPortal') {
      if (typeof payload.dark !== 'boolean') throw new ClientError('用户中心主题无效', 'INVALID_INPUT');
      const userAgent = effectiveSubscriptionUserAgent(context.getState().settings?.subscriptionUserAgent, context.platform);
      result = await context.call('portal.open', {...expected, url: `${expected.baseUrl}/portal?nodex-client=1`,
        bounds: portalBounds(payload.bounds), dark: payload.dark, userAgent});
    } else if (name === 'readPortal') result = await context.call('portal.read', {session});
    else {
      if (payload.dark !== undefined && typeof payload.dark !== 'boolean') throw new ClientError('用户中心主题无效', 'INVALID_INPUT');
      if (payload.visible !== undefined && typeof payload.visible !== 'boolean') throw new ClientError('用户中心可见状态无效', 'INVALID_INPUT');
      if (payload.action !== undefined && !['back', 'forward', 'reload'].includes(String(payload.action))) throw new ClientError('用户中心操作无效', 'INVALID_INPUT');
      result = await context.call('portal.update', {session,
        ...(payload.bounds === undefined ? {} : {bounds: portalBounds(payload.bounds)}),
        ...(payload.dark === undefined ? {} : {dark: payload.dark}),
        ...(payload.visible === undefined ? {} : {visible: payload.visible}),
        ...(payload.action === undefined ? {} : {action: payload.action})});
    }
    if (disposed || requested?.session !== session) return;
    const latest = source(expected.profileId);
    if (latest.baseUrl !== expected.baseUrl) return;
    context.update({accountPortal: portalSnapshot(result, expected)});
  }
  return {
    reconcile() {
      if (!requested) return;
      const expected = requested;
      try {
        const latest = source(expected.profileId);
        if (latest.baseUrl === expected.baseUrl) return;
      } catch {/* 删除、改网址或去掉能力声明都撤销原站点，不触发代理生命周期。 */}
      requested = undefined;
      context.update({accountPortal: undefined});
      queue = queue.catch(() => {}).then(async () => {await context.call('portal.close', {session: expected.session});}).catch(() => {});
    },
    run(name: string, payload: Record<string, unknown>): Promise<void> {
      let session: string;
      try {
        session = portalSession(payload.session);
        if (name === 'openPortal') {
          const {profile, baseUrl} = source(payload.profileId);
          requested = {session, profileId: profile.id, baseUrl};
          context.update({accountPortal: {...requested, url: `${baseUrl}/portal`, loading: true, canGoBack: false, canGoForward: false}, error: undefined});
        }
        if (name === 'closePortal' && requested?.session === session) requested = undefined;
      } catch (error) {context.update({error: errorText(error)}); return Promise.resolve();}
      if (name === 'readPortal' && (pendingReads.has(session) || requested?.session !== session || context.getState().accountPortal?.error)) return Promise.resolve();
      if (name === 'readPortal') pendingReads.add(session);
      const operation = queue.catch(() => {}).then(async () => {
        if (disposed) return;
        context.update({busy: {...context.getState().busy, [name]: true}, ...(name !== 'readPortal' && name !== 'closePortal' ? {error: undefined} : {})});
        try {await execute(name, payload, session);} catch (error) {
          if (requested?.session === session) {
            const current = context.getState().accountPortal;
            context.update({error: errorText(error), ...(current?.session === session ? {accountPortal: {...current, loading: false, error: errorText(error)}} : {})});
          }
        } finally {
          if (name === 'readPortal') pendingReads.delete(session);
          context.update({busy: {...context.getState().busy, [name]: false}});
        }
      });
      queue = operation;
      return operation;
    },
    dispose() {
      disposed = true;
      const session = requested?.session; requested = undefined;
      if (session) void queue.catch(() => {}).then(() => context.call('portal.close', {session})).catch(() => {});
    },
  };
}
