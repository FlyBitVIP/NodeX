const {failure, success, subscriptionTimeout} = require('./core.cjs');

const BODY_MAX = 10 * 1024 * 1024;
const REQUEST_MAX = 2 * 1024 * 1024;
const headersAllowed = new Set(['accept', 'authorization', 'content-type', 'if-modified-since', 'if-none-match', 'user-agent']);
const methodsAllowed = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const statusesRedirect = new Set([301, 302, 303, 307, 308]);

function webUrl(value) {
  if (typeof value !== 'string' || value.length > 8192) throw new Error('网址无效');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('仅允许普通 HTTP(S) 网址');
  return url;
}

// Chromium 报告按优先级排列的系统代理。DIRECT 在首位时，此 URL 命中系统例外。
function subscriptionProxyUrl(resolved) {
  const schemes = {PROXY: 'http', HTTPS: 'https', SOCKS: 'socks5', SOCKS5: 'socks5'};
  const [type, endpoint] = resolved.split(';', 1)[0].trim().split(/\s+/);
  if (!Object.hasOwn(schemes, type) || !endpoint) return undefined;
  const proxy = new URL(`${schemes[type]}://${endpoint}`);
  if (!proxy.hostname || proxy.username || proxy.password || !['', '/'].includes(proxy.pathname) || proxy.search || proxy.hash) return undefined;
  return `${proxy.protocol}//${proxy.host}`;
}

// PAC 解析与下载共享等待时间。超时后按系统直连例外处理，解析完成时及时撤销定时器。
async function resolveSystemProxy(resolveProxy, url, timeout) {
  let timer;
  try {
    const selected = await Promise.race([
      resolveProxy(webUrl(url).href),
      new Promise(resolve => { timer = setTimeout(() => resolve('DIRECT'), timeout); }),
    ]);
    return subscriptionProxyUrl(selected);
  } finally {
    clearTimeout(timer);
  }
}

// 系统代理地址由宿主解析，直连和节点路由忽略界面传入的代理地址。
async function prepareSubscriptionProxy(data, resolveProxy) {
  delete data.systemProxy;
  if (data.route !== 'system-proxy') return;

  const started = performance.now();
  const timeout = subscriptionTimeout(data.timeout);
  data.systemProxy = await resolveSystemProxy(resolveProxy, data.url, timeout);
  const remaining = timeout - Math.floor(performance.now() - started);
  if (remaining <= 0) return failure('SUBSCRIPTION_TIMEOUT', '更新订阅超时', true);
  data.timeout = remaining;
}

async function prepareRuleProxy(data, resolveProxy) {
  delete data.systemProxy;
  try {
    // 只把去除认证信息和片段的副本交给 PAC，保留内核下载规则时使用的原始 URL。
    const target = new URL(data.url);
    target.username = target.password = target.hash = '';
    data.systemProxy = await resolveSystemProxy(resolveProxy, target.href, 3000);
  } catch {
    // 规则下载可以继续尝试直连和当前连接，系统代理不可用时不阻断请求。
  }
}

async function readBody(response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) return Buffer.concat(chunks, size).toString('utf8');
      size += value.byteLength;
      if (size > BODY_MAX) throw new Error('响应超过大小限制');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
}

class DesktopNetwork {
  operations = new Map();
  constructor(fetcher = fetch) { this.fetcher = fetcher; }

  cancel(id) { this.operations.get(id)?.abort(); }

  close() {
    for (const operation of this.operations.values()) operation.abort();
  }

  async request(data) {
    const {id} = data;
    if (typeof id !== 'string' || !/^[\da-f-]{36}$/i.test(id) || this.operations.has(id) || this.operations.size >= 16) {
      return failure('NETWORK_BUSY', '网络请求无效或过多，请稍后重试', true);
    }
    let url;
    try { url = webUrl(data.url); } catch { return failure('URL_INVALID', '网络请求的网址无效'); }
    let {method, body} = data;
    if (!methodsAllowed.has(method) || (body !== undefined && (typeof body !== 'string' || Buffer.byteLength(body) > REQUEST_MAX))
      || ((method === 'GET' || method === 'HEAD') && body !== undefined)) return failure('REQUEST_INVALID', '网络请求内容无效');
    const headers = new Headers();
    for (const [key, value] of Object.entries(data.headers ?? {})) {
      if (headersAllowed.has(key) && typeof value === 'string' && value.length <= 8192) headers.set(key, value);
    }
    const operation = new AbortController();
    this.operations.set(id, operation);
    const timeout = setTimeout(() => operation.abort(), 20_000);
    timeout.unref();
    try {
      for (let hop = 0; hop <= 5; hop++) {
        const response = await this.fetcher(url, {method, headers, body, redirect: 'manual', signal: operation.signal});
        const location = response.headers.get('location');
        if (!statusesRedirect.has(response.status) || !location) {
          if (Number(response.headers.get('content-length')) > BODY_MAX) {
            await response.body?.cancel();
            return failure('CONTENT_TOO_LARGE', '网络响应超过大小限制');
          }
          const headers = Object.fromEntries(response.headers);
          // 浏览器界面不会持久化远端 cookie 或认证挑战。
          delete headers['set-cookie'];
          return success({status: response.status, headers, text: await readBody(response)});
        }
        await response.body?.cancel();
        const next = webUrl(new URL(location, url).href);
        if (url.protocol === 'https:' && next.protocol !== 'https:') return failure('INSECURE_REDIRECT', '网络请求拒绝降级到明文连接');
        const dropsBody = (response.status === 303 && method !== 'HEAD') || ([301, 302].includes(response.status) && method === 'POST');
        if (next.origin !== url.origin) {
          headers.delete('authorization');
          if (body !== undefined && !dropsBody) return failure('INSECURE_REDIRECT', '网络请求拒绝跨站重发请求正文');
        }
        if (dropsBody) {
          method = 'GET';
          body = undefined;
          headers.delete('content-type');
        }
        url = next;
      }
      return failure('NETWORK_REDIRECT', '请求跳转次数过多');
    } catch {
      return failure('NETWORK', operation.signal.aborted ? '网络请求已取消或超时' : '网络请求失败，请检查网络后重试', true);
    } finally {
      clearTimeout(timeout);
      this.operations.delete(id);
    }
  }
}

module.exports = {DesktopNetwork, prepareRuleProxy, prepareSubscriptionProxy, subscriptionProxyUrl, webUrl};
