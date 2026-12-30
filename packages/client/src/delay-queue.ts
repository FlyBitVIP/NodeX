interface DelayJob {
  name: string;
  run(): Promise<void>;
  done: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

/** 一份控制器共用一个有界测速池。订阅切换时释放待执行队列，已进入原生的探测仍占用名额直到返回。 */
export class DelayQueue {
  private scope?: string;
  private isCurrent?: () => boolean;
  private active = 0;
  private bulk?: object;
  private readonly jobs = new Map<string, DelayJob>();
  private readonly background = new Set<DelayJob>();
  private readonly manual = new Set<DelayJob>();

  constructor(private readonly limit: () => number, private readonly changed: (defer?: boolean) => void) {}

  get batchRunning() {return !!this.bulk;}
  get testing() {
    // 已排队和正在执行的节点都显示进度；单个结果返回后从集合移除。
    return [...this.jobs.keys()];
  }

  invalidateIfStale() {
    if (!this.isCurrent || this.isCurrent()) return false;
    this.clear();
    return true;
  }

  clear() {
    for (const job of this.background) job.resolve();
    for (const job of this.manual) job.resolve();
    this.background.clear(); this.manual.clear(); this.jobs.clear();
    this.scope = undefined; this.isCurrent = undefined; this.bulk = undefined;
  }

  async schedule(scope: string, current: () => boolean, names: string[], single: boolean, probe: (name: string) => Promise<void>) {
    if (!names.length || !current()) return false;
    if (scope !== this.scope) {this.clear(); this.scope = scope; this.isCurrent = current;}
    if (!single && this.bulk) return false;
    const batch = single ? undefined : (this.bulk = {});
    const pending: Promise<void>[] = [];
    for (const name of names) {
      let job = this.jobs.get(name);
      if (!job) {
        let resolve!: () => void, reject!: (error: unknown) => void;
        const done = new Promise<void>((yes, no) => {resolve = yes; reject = no;});
        job = {name, done, resolve, reject, run: () => probe(name)};
        this.jobs.set(name, job);
        (single ? this.manual : this.background).add(job);
      } else if (single && this.background.delete(job)) {
        this.manual.add(job);
      }
      pending.push(job.done);
    }
    this.drain();
    this.changed();
    try {
      await Promise.all(pending);
      // 配置变化会主动释放排队请求，不能把被取消的批次当成完成。
      return (!batch || this.bulk === batch) && current();
    }
    finally {
      if (batch && this.bulk === batch) {this.bulk = undefined; this.changed();}
    }
  }

  private drain() {
    this.invalidateIfStale();
    while (this.active < this.limit()) {
      const queue = this.manual.size ? this.manual : this.background;
      const job = queue.values().next().value;
      if (!job) return;
      queue.delete(job);
      this.active++;
      // 空闲名额立即分配给下一项，同名节点复用进行中的测速请求。
      void job.run().then(job.resolve, job.reject).finally(() => {
        this.active--;
        if (this.jobs.get(job.name) === job) this.jobs.delete(job.name);
        this.drain();
        this.changed(!!this.bulk && this.jobs.size > 32);
      });
    }
  }
}
