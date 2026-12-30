const childProcess = require('node:child_process');
const {defaults, limits} = require('../shared-config');

const MAX_FRAME = 16 * 1024 * 1024;
const MAX_IN_FLIGHT = 32;
const MAX_PROBES = 64;
// 单次定时器可接受的最大毫秒数，超过时分段计时。
const MAX_TIMER_DELAY = 2_147_483_647;
// 在探测或订阅下载超时之外，为进程间响应传输预留的毫秒数。
const RESPONSE_GRACE_MS = 5_000;

function failure(code, message, retryable = false) {
  return {ok: false, error: {code, message, retryable}};
}

function success(data) { return {ok: true, data}; }

/** 系统代理解析和内核下载共用订阅超时预算，IPC 另留响应时间。 */
function subscriptionTimeout(value) {
  return Number.isInteger(value) && value >= 1 && value <= limits.maxSubscriptionTimeoutMs
    ? value : defaults.subscriptionTimeoutMs;
}

function requestTimeout(method, payload) {
  // 更新请求允许一次直连回退。IPC 在内核三分钟限时之外预留十秒写入签名清单。
  if (method === 'updates.check' || method === 'updates.download' || method === 'updates.prepareInstall') return 190_000;
  if (method === 'core.delay' || method === 'core.previewDelay') {
    const timeout = payload?.timeout;
    return Number.isSafeInteger(timeout) && timeout > 0 && timeout <= MAX_TIMER_DELAY ? Math.max(30_000, timeout + RESPONSE_GRACE_MS) : 30_000;
  }
  if (method === 'core.subscriptionDownload') {
    return subscriptionTimeout(payload?.timeout) + RESPONSE_GRACE_MS;
  }
  return ['core.services', 'resources.update', 'core.start', 'core.desktopExit'].includes(method) ? 85_000 : 30_000;
}

/** 内核的标准输入输出是继承的私有管道，外部进程无法访问 TCP RPC。 */
class CoreBridge {
  #active;
  #sequence = 0;
  #closing;
  #needsRecovery = false;

  constructor(binary, directory) {
    this.binary = binary;
    this.directory = directory;
  }

  #start() {
    const child = childProcess.spawn(this.binary, ['--desktop-stdio', '--data-dir', this.directory], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const peer = {child, pending: new Map(), pendingOperations: 0, probes: 0, exited: undefined};
    this.#active = peer;
    let finish;
    peer.exited = new Promise(resolve => { finish = resolve; });
    const cleanup = code => {
      if (this.#active !== peer) return;
      this.#active = undefined;
      // 未经确认的异常退出可能遗留 GNOME 代理，退出重试时启动新内核恢复备份。
      this.#needsRecovery = code !== 0;
      for (const waiter of peer.pending.values()) waiter(failure('CORE_UNAVAILABLE', 'Linux 内核通信中断，请检查安装后重试', true));
      peer.pending.clear();
      finish(code);
    };
    child.once('error', cleanup);
    child.once('exit', cleanup);
    child.stdin.on('error', () => {});
    child.stdout.on('error', () => child.kill());

    // 按字节只扫描新到的分片，完整一帧后再解码。跨分片的 UTF-8 和多帧粘包共用这条路径。
    const parts = [];
    let length = 0;
    let dropping = false;
    child.stdout.on('data', bytes => {
      let start = 0;
      while (start < bytes.length) {
        const end = bytes.indexOf(10, start);
        const part = bytes.subarray(start, end < 0 ? bytes.length : end);
        if (dropping) {
          if (end < 0) return;
          dropping = false;
          start = end + 1;
          continue;
        }
        length += part.length;
        if (length > MAX_FRAME) {
          // 内核响应以数字 id 开头。超长帧只保留定位请求所需的帧头，
          // 丢弃余下分片直至下一行；完全不符合通道格式时才按损坏处理。
          parts.push(part);
          const header = Buffer.concat(parts, 64).toString('ascii');
          const match = /^\{"id":(\d+),/.exec(header);
          if (!match || !Number.isSafeInteger(Number(match[1]))) { child.kill(); return; }
          const id = Number(match[1]);
          const waiter = peer.pending.get(id);
          peer.pending.delete(id);
          parts.length = 0;
          length = 0;
          waiter?.(failure('RESPONSE_TOO_LARGE', '内核响应过大，请缩小请求范围后重试'));
          dropping = end < 0;
          if (dropping) return;
          start = end + 1;
          continue;
        }
        if (end < 0) { parts.push(part); return; }
        const line = parts.length ? Buffer.concat([...parts, part], length).toString('utf8') : part.toString('utf8');
        parts.length = 0;
        length = 0;
        start = end + 1;
        let packet;
        try { packet = JSON.parse(line); } catch { child.kill(); return; }
        if (!packet || !Number.isSafeInteger(packet.id) || typeof packet.ok !== 'boolean') { child.kill(); return; }
        const waiter = peer.pending.get(packet.id);
        if (!waiter) continue;
        peer.pending.delete(packet.id);
        const {id, ...result} = packet;
        waiter(result);
      }
    });
    return peer;
  }

  async invoke(method, payload) {
    if (this.#closing) return failure('CORE_CLOSING', 'Nodex 正在退出');
    const peer = this.#active ?? this.#start();
    return this.#request(peer, method, payload);
  }

  async #request(peer, method, payload) {
    // 普通测速由客户端限流，避免占用生命周期与快照操作的 IPC 名额。
    const speedTest = method === 'core.delay' || method === 'core.previewDelay';
    if (speedTest ? peer.probes >= MAX_PROBES : peer.pendingOperations >= MAX_IN_FLIGHT) return failure('CORE_BUSY', 'Linux 内核正在处理其他请求，请稍后重试', true);
    const id = ++this.#sequence;
    const frame = JSON.stringify({id, method, payload}) + '\n';
    if (Buffer.byteLength(frame) > MAX_FRAME) return failure('REQUEST_TOO_LARGE', '内核请求超过大小限制');
    return new Promise(resolve => {
      const deadline = performance.now() + requestTimeout(method, payload);
      let timeout;
      const finish = result => {
        clearTimeout(timeout);
        if (speedTest) peer.probes--; else peer.pendingOperations--;
        resolve(result);
      };
      const expire = () => {
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining > 0) {
          // 超过 Node 单段计时上限会被当成 1 毫秒，长订阅请求分段等待。
          timeout = setTimeout(expire, Math.min(remaining, MAX_TIMER_DELAY));
          timeout.unref();
          return;
        }
        peer.pending.delete(id);
        finish(failure('CORE_TIMEOUT', '等待内核响应超时，请刷新状态', true));
      };
      if (speedTest) peer.probes++; else peer.pendingOperations++;
      peer.pending.set(id, finish);
      expire();
      peer.child.stdin.write(frame, error => {
        if (!error) return;
        const waiter = peer.pending.get(id);
        peer.pending.delete(id);
        waiter?.(failure('CORE_UNAVAILABLE', '无法发送内核请求，请检查安装后重试', true));
      });
    });
  }

  close() {
    if (this.#closing) return this.#closing;
    const closing = this.#shutdown().catch(() => failure('DESKTOP_EXIT_FAILED', '无法确认内核已安全退出，请重试', true));
    this.#closing = closing;
    closing.then(result => {
      // 失败时保留进程及管道，用户可修正权限后再试；成功后持续阻止轮询重启内核。
      if (!result.ok) this.#closing = undefined;
    });
    return closing;
  }

  async #shutdown() {
    const peer = this.#active ?? (this.#needsRecovery ? this.#start() : undefined);
    if (!peer) return success({stopped: true});
    // 退出操作与配置变更共用队列。内核确认代理恢复、网卡拆除及开关状态保存后才发送 EOF。
    const result = await this.#request(peer, 'core.desktopExit', {});
    if (!result.ok) return result;
    if (result.data?.stopped !== true) return failure('DESKTOP_EXIT_FAILED', '内核未确认网络设置恢复，请重试', true);
    peer.child.stdin.end();
    const terminate = setTimeout(() => peer.child.kill('SIGTERM'), 8_000);
    // 候选配置的独立校验最长约 30 秒，给系统设置恢复留出完整窗口。
    const retry = setTimeout(() => peer.child.kill('SIGKILL'), 45_000);
    try {
      const code = await peer.exited;
      return code === 0 ? result : failure('DESKTOP_EXIT_FAILED', '内核异常退出，请重试以检查系统代理设置', true);
    } finally { clearTimeout(terminate); clearTimeout(retry); }
  }
}

module.exports = {CoreBridge, failure, success, subscriptionTimeout, MAX_FRAME};
