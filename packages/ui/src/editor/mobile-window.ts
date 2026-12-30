import type {TextRange} from './mobile-search';

// Android EditText 为每个高亮片段创建 Span。只挂载一段，仍以完整原文执行查找、校验和保存。
const MAX_LINES = 180;
const MAX_UNITS = 24 * 1024;
// 横向原生视图也有尺寸限制；一条很长的 Base64 或内联 YAML 仍可逐段读到末尾。
export const MAX_LINE_UNITS = 1536;

function safeBoundary(text: string, index: number): number {
  if (index > 0 && index < text.length && /[\uDC00-\uDFFF]/.test(text[index]) && /[\uD800-\uDBFF]/.test(text[index - 1])) return index - 1;
  return index;
}

/** 从指定偏移向后取一段，优先在换行后切分；超长单行也限制长度。 */
export function nextWindow(text: string, start: number): TextRange {
  const limit = safeBoundary(text, Math.min(text.length, start + MAX_UNITS));
  let end = start;
  for (let i = 0; i < MAX_LINES && end < limit; i++) {
    const newline = text.indexOf('\n', end);
    if ((newline < 0 ? text.length : newline) - end > MAX_LINE_UNITS) {
      if (end === start) end = safeBoundary(text, end + MAX_LINE_UNITS);
      break;
    }
    if (newline < 0 || newline >= limit) {
      if (limit === text.length || end === start) end = limit;
      break;
    }
    end = newline + 1;
  }
  return {start, end};
}

/** 向前翻页时严格以当前段开头作为结束位置，确保相邻段无丢字或重复。 */
export function previousWindow(text: string, end: number): TextRange {
  const floor = safeBoundary(text, Math.max(0, end - MAX_UNITS));
  let start = end;
  for (let i = 0; i < MAX_LINES && start > floor; i++) {
    const newline = start < 2 ? -1 : text.lastIndexOf('\n', start - 2);
    if (start - newline - 1 > MAX_LINE_UNITS + 1) {
      if (start === end) start = safeBoundary(text, start - MAX_LINE_UNITS);
      break;
    }
    if (newline < floor) {
      if (floor === 0 || start === end) start = floor;
      break;
    }
    start = newline + 1;
  }
  return {start, end};
}

export function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) line++;
  return line;
}
