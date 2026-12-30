/** UTF-16 偏移与 TextInput、查找结果一致。稀疏索引每 128 行保留一个锚点。 */
interface Anchor {offset: number; line: number}
export interface DocumentOutline {anchors: Anchor[]; lines: number}
const STRIDE = 128;

function preceding(anchors: readonly Anchor[], value: number, key: keyof Anchor): number {
  let lo = 0, hi = anchors.length;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (anchors[mid][key] <= value) lo = mid;
    else hi = mid;
  }
  return lo;
}

function scan(text: string, start: Anchor, end: number, anchors: Anchor[]) {
  let line = start.line;
  for (let i = text.indexOf('\n', start.offset); i !== -1 && i < end; i = text.indexOf('\n', i + 1)) {
    line++;
    if ((line - start.line) % STRIDE === 0 && i + 1 < end) anchors.push({offset: i + 1, line});
  }
  return line;
}

export function documentOutline(text: string): DocumentOutline {
  const anchors = [{offset: 0, line: 1}];
  return {anchors, lines: scan(text, anchors[0], text.length, anchors)};
}

/** 输入时只重扫编辑段及两侧相邻锚点，后面的行号和字符位置整体平移。 */
export function editOutline(index: DocumentOutline, text: string, start: number, oldEnd: number, newEnd: number): DocumentOutline {
  const left = preceding(index.anchors, start, 'offset');
  const right = preceding(index.anchors, oldEnd, 'offset') + 1;
  const anchors = index.anchors.slice(0, left + 1);
  const suffix = index.anchors[right];
  const delta = newEnd - oldEnd;
  const line = scan(text, anchors[left], suffix ? suffix.offset + delta : text.length, anchors);
  if (!suffix) return {anchors, lines: line};
  const added = line - suffix.line;
  for (let i = right; i < index.anchors.length; i++) {
    const anchor = index.anchors[i];
    anchors.push({offset: anchor.offset + delta, line: anchor.line + added});
  }
  return {anchors, lines: index.lines + added};
}

export function offsetOfLine(text: string, index: DocumentOutline, line: number): number {
  line = Math.max(1, Math.min(index.lines, Math.floor(line)));
  const anchor = index.anchors[preceding(index.anchors, line, 'line')];
  let offset = anchor.offset;
  for (let i = anchor.line; i < line; i++) offset = text.indexOf('\n', offset) + 1;
  return offset;
}

export function lineOfOffset(text: string, index: DocumentOutline, offset: number): number {
  const anchor = index.anchors[preceding(index.anchors, offset, 'offset')];
  let line = anchor.line;
  for (let i = text.indexOf('\n', anchor.offset); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) line++;
  return line;
}

/** 缩略图只采样有限行和每行开头，节点内容始终留在编辑器内。 */
export function sampleOutline(text: string, index: DocumentOutline, limit: number, byOffset = false) {
  const count = Math.max(1, Math.min(byOffset ? text.length : index.lines, Math.floor(limit)));
  return Array.from({length: count}, (_, i) => {
    const fraction = i / Math.max(1, count - 1);
    // 字符模式直接采样附近的片段，避免为每个采样点重复扫描同一条很长的订阅链接。
    const offset = byOffset ? Math.floor(fraction * Math.max(0, text.length - 1))
      : offsetOfLine(text, index, 1 + Math.round(fraction * (index.lines - 1)));
    const prefix = text.slice(offset, offset + 96).split(/[\r\n]/, 1)[0];
    const indent = prefix.search(/\S/);
    return {indent: indent < 0 ? 0 : Math.min(indent, 18), width: indent < 0 ? 0 : Math.min(64, prefix.trimEnd().length - indent),
      kind: prefix.trimStart().startsWith('#') ? 'comment' : prefix.includes(':') ? 'key' : 'text'};
  });
}
