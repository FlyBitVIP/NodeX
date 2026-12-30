/** 外部 store 使用不可变快照。只在所选字段变化时向 React 提供新引用，
 * 避免节点流量、内存或未读日志的更新反复触发布局及设置表单的渲染。 */
export function selectSnapshot<State extends object, Slice extends object>(
  read: () => State, select: (state: State) => Slice,
): () => Slice {
  let previous: State | undefined;
  let slice: Slice | undefined;
  return () => {
    const state = read();
    if (state === previous && slice) return slice;
    const next = select(state);
    previous = state;
    const last = slice;
    if (last) {
      const keys = Object.keys(next) as (keyof Slice)[];
      if (keys.length === Object.keys(last).length && keys.every(key =>
        Object.prototype.hasOwnProperty.call(last, key) && Object.is(last[key], next[key]))) return last;
    }
    slice = next;
    return next;
  };
}
