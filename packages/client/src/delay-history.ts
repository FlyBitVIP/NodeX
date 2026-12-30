import {CLIENT_TIMING, DEFAULT_TEST_TIMEOUT, DEFAULT_TEST_URL, type ApplicationPreferences, type ProxyNode} from '@nodex/contracts';
import {record} from './native';

export type DelayResult = Pick<ProxyNode, 'delay' | 'failed' | 'error' | 'delayStatus' | 'delayErrorCode'>;
export type UnboundDelay = 'all' | 'chain';
type Measurement = number | 'DELAY_FAILED' | 'DELAY_TIMEOUT';
type Entry = {revision: string; scope: string; completedAt?: number; unsupported?: Set<string>; results: Map<string, DelayResult>};
const targetOf = (scope: string) => scope.split('/chain', 1)[0];

/** 仅作本机测速缓存的区分标识，不把测试网址（可能带查询串）及前置组选择明文写到历史文件。 */
export function delayScopeTag(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193);
  return `:${value.length}:${hash >>> 0}`;
}

export function delayTarget(settings: Pick<ApplicationPreferences, 'testUrl' | 'testTimeout'>): string {
  const url = settings.testUrl || DEFAULT_TEST_URL;
  // 默认测速网址和超时时间共用空标识，匹配未标记作用域的历史记录。
  return url === DEFAULT_TEST_URL && settings.testTimeout === DEFAULT_TEST_TIMEOUT ? '' : delayScopeTag(JSON.stringify([url, settings.testTimeout]));
}

/** 测速快照的 delayStatus 可缺省，存在 delay 时仍有实测结果。 */
export function withoutMeasuredDelay(node: ProxyNode): ProxyNode {
  return node.delay !== undefined || node.delayStatus || node.failed || node.delayErrorCode || node.error || node.history?.length
    ? {...node, delay: undefined, delayStatus: undefined, delayErrorCode: undefined, failed: undefined, error: undefined, history: undefined}
    : node;
}

function measurement(node: DelayResult): Measurement | undefined {
  if (node.delayStatus === 'failed') return node.delayErrorCode === 'DELAY_TIMEOUT' ? 'DELAY_TIMEOUT' : 'DELAY_FAILED';
  if (node.delayStatus === 'success' && typeof node.delay === 'number' && Number.isFinite(node.delay) && node.delay >= 0) return node.delay;
}

/** 宿主繁忙、IPC 中断等未实际测速时，继续显示上一次实测。真实失败或超时照常替换。 */
export function visibleDelay(current?: DelayResult, saved?: DelayResult) {
  return current?.delayStatus === 'not_executed' && saved ? saved : current ?? saved;
}

function result(value: unknown): DelayResult | undefined {
  if (value === 'DELAY_FAILED' || value === 'DELAY_TIMEOUT') {
    return {delayStatus: 'failed', failed: true, delayErrorCode: value, delay: undefined, error: undefined};
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return {delayStatus: 'success', delay: value, failed: false, delayErrorCode: undefined, error: undefined};
  }
}

/** 展示用的最近一次实测。只存节点名、延迟或失败类型，不保存订阅正文、地址及原始报错。 */
export class DelayHistory {
  private readonly entries = new Map<string, Entry>();
  private unbound?: {runtime: string; kind: UnboundDelay};

  restore(raw: unknown, ids: Set<string>) {
    const saved = record(raw);
    // 只有完成时间而无成绩的记录在首次进入节点页时触发重测。
    if (saved.version !== 2 || !Array.isArray(saved.profiles)) return;
    const {runtime, kind} = record(saved.unbound);
    if (typeof runtime === 'string' && runtime.length <= 64 && (kind === 'all' || kind === 'chain')) this.unbound = {runtime, kind};
    for (const row of saved.profiles) {
      const {id, revision, scope, completedAt, nodes, unsupported} = record(row);
      if (typeof id !== 'string' || !ids.has(id) || typeof revision !== 'string' || !revision || !Array.isArray(nodes)) continue;
      const results = new Map<string, DelayResult>();
      for (const item of nodes) {
        if (!Array.isArray(item) || typeof item[0] !== 'string' || !item[0]) continue;
        const value = result(item[1]);
        if (value) results.set(item[0], value);
      }
      const skipped = new Set<string>(Array.isArray(unsupported) ? unsupported.filter(name => typeof name === 'string' && name) : []);
      if (!results.size && !skipped.size) continue;
      this.entries.set(id, {revision, scope: typeof scope === 'string' ? scope : '', results, unsupported: skipped, completedAt: typeof completedAt === 'number' &&
        Number.isSafeInteger(completedAt) && completedAt >= 0 ? completedAt : undefined});
    }
  }

  snapshot() {
    return {version: 2, ...(this.unbound && {unbound: this.unbound}), profiles: Array.from(this.entries, ([id, {revision, scope, completedAt, results, unsupported}]) => ({
      id, revision, ...(scope && {scope}), completedAt, ...(unsupported?.size && {unsupported: [...unsupported]}), nodes: Array.from(results, ([name, value]) => [name, measurement(value)]),
    }))};
  }

  retain(ids: Set<string>) {
    let changed = false;
    for (const id of this.entries.keys()) if (!ids.has(id)) {this.entries.delete(id); changed = true;}
    return changed;
  }

  get(id: string, revision: string, scope: string, nodes: ProxyNode[]) {
    const entry = this.entries.get(id);
    if (!entry || entry.revision !== revision) return;
    if (entry.scope === scope) return entry;
    if (targetOf(entry.scope) !== targetOf(scope)) return;
    // 自动组切换前置出口只会影响链式节点。普通节点的测速和订阅的计时继续有效。
    const direct = new Set(nodes.filter(node => !node.dialerProxy).map(node => node.name));
    const retained = {...entry, scope, results: new Map([...entry.results].filter(([name]) => direct.has(name))),
      unsupported: new Set([...(entry.unsupported ?? [])].filter(name => direct.has(name)))};
    this.entries.set(id, retained);
    return retained;
  }

  /** 更新成功后即使配置正文相同也要重测，等待新结果时保留旧成绩。 */
  expire(id: string) {
    const entry = this.entries.get(id);
    if (entry?.completedAt === undefined) return false;
    entry.completedAt = undefined;
    return true;
  }

  /** 界面可能在首个请求完成前关闭，而独立运行的系统隧道仍会把结果写回。
   * 只记录对当前运行实例的隔离范围，不覆盖已有实测和自动测速时间。 */
  unboundFor(runtime: string) {
    return this.unbound?.runtime === runtime ? this.unbound.kind : undefined;
  }
  markUnbound(runtime: string, kind: UnboundDelay) {
    if (this.unboundFor(runtime) === kind) return false;
    this.unbound = {runtime, kind};
    return true;
  }

  fresh(id: string, revision: string, now: number, target: string) {
    const entry = this.entries.get(id);
    // 只在进入页面或恢复时判断，计时到期不删除成绩。运行时新增成员也不重测整份订阅。
    return entry?.revision === revision && targetOf(entry.scope) === target && entry.completedAt !== undefined &&
      now >= entry.completedAt && now - entry.completedAt <= CLIENT_TIMING.delayRefreshMs;
  }

  /** 点测只更新对应节点。整批完成后才推进计时，宿主不可用等未执行结果不能覆盖真实成绩。 */
  remember(id: string, revision: string, nodes: ProxyNode[], now: number, single?: string, preview = false, scope = '', attempts?: ReadonlyMap<string, DelayResult>) {
    const previous = this.get(id, revision, scope, nodes);
    const results = new Map(previous?.results);
    // 展示可能回用了上次成绩。计时只读取本次原始结果，整批都因临时错误未执行时不推进。
    const unsupported = new Set(previous?.unsupported);
    let measured = 0, skipped = 0;
    for (const node of nodes) {
      if (single !== undefined && node.name !== single) continue;
      const attempt = attempts?.get(node.name) ?? node;
      const value = result(measurement(attempt));
      if (!value) {
        if (preview && attempt.delayStatus === 'not_executed' && attempt.delayErrorCode === 'PREVIEW_UNSUPPORTED') {
          unsupported.add(node.name);
          ++skipped;
        }
        continue;
      }
      unsupported.delete(node.name);
      results.set(node.name, value);
      ++measured;
    }
    if (!measured && !skipped) return false;
    if (single === undefined) {
      const visible = new Set(nodes.map(node => node.name));
      for (const name of unsupported) if (!visible.has(name)) unsupported.delete(name);
      for (const name of results.keys()) if (!visible.has(name)) results.delete(name);
    }
    // 部分节点因宿主繁忙未执行，不应导致每次返回时重新探测所有节点。
    this.entries.set(id, {revision, scope, results, unsupported, completedAt: single === undefined ? now : previous?.completedAt});
    return true;
  }
}
