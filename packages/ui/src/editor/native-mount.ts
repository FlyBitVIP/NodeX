export interface EditorRect {x: number; y: number; width: number; height: number}
export type EditorMountPhase = 'loading' | 'ready' | 'error';
interface Options {
  measure: (callback: (x: number, y: number, width: number, height: number) => void) => void;
  open: (rect: EditorRect) => Promise<void>;
  confirmed: () => boolean;
  failure: () => string | undefined;
  changed: (phase: EditorMountPhase, error?: string) => void;
  attempts?: number;
  timeoutMs?: number;
  retryMs?: number;
}

/** 首次挂载可等待测量后重试，同一已确认的编辑会话只打开一次。 */
export function createEditorMount(options: Options) {
  let active = true;
  let confirmed = false;
  let pending: Promise<boolean> | undefined;
  let cancelMeasurement: (() => void) | undefined;
  const measure = () => new Promise<EditorRect | undefined>(resolve => {
    let settled = false;
    const finish = (rect?: EditorRect) => {
      if (settled) return;
      settled = true; clearTimeout(timer); cancelMeasurement = undefined; resolve(rect);
    };
    const timer = setTimeout(() => finish(), options.timeoutMs ?? 400);
    cancelMeasurement = () => finish();
    try {
      options.measure((x, y, width, height) => {
        if (!active || settled) return;
        const valid = [x, y, width, height].every(value => Number.isFinite(value) && value >= 0 && value <= 32768) && width > 0 && height > 0;
        finish(valid ? {x, y, width, height} : undefined);
      });
    } catch {finish();}
  });
  const start = (): Promise<boolean> => {
    if (!active) return Promise.resolve(false);
    if (pending) return pending;
    pending = (async () => {
      options.changed('loading');
      try {
        // RPC 的布尔返回不代表 open 已执行，必须核对共享层的当前会话确认。
        if (options.confirmed()) {confirmed = true; options.changed('ready'); return true;}
        if (confirmed) throw new Error('编辑会话已结束，请返回订阅后重新打开；未自动覆盖原内容。');
        for (let attempt = 0; attempt < (options.attempts ?? 4); attempt++) {
          const rect = await measure();
          if (!active) return false;
          if (rect) {
            await options.open(rect);
            if (!active) return false;
            if (!options.confirmed()) throw new Error(options.failure() || '未收到当前编辑会话的打开确认，请重试。');
            confirmed = true; options.changed('ready'); return true;
          }
          if (attempt + 1 < (options.attempts ?? 4)) await new Promise(resolve => setTimeout(resolve, options.retryMs ?? 100));
          if (!active) return false;
        }
        throw new Error('未能取得编辑区域的有效位置和尺寸，请重试。');
      } catch (error) {
        if (active) options.changed('error', error instanceof Error ? error.message : '无法打开编辑器，请重试。');
        return false;
      }
    })().finally(() => {pending = undefined;});
    return pending;
  };
  return {start, dispose() {active = false; cancelMeasurement?.();}};
}
