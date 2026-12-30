export type CodeColor = 'accentText' | 'muted' | 'positive' | 'warning';
export interface ScriptSpan {start: number; end: number; color: CodeColor}

const keywords = new Set(('async await break case catch class const continue debugger default delete do else export extends finally for ' +
  'from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield').split(' '));
const values = new Set(['true', 'false', 'null', 'undefined', 'Infinity', 'NaN']);
// 语法着色将注释、字符串和模板作为完整词元处理，允许编辑未闭合内容。语法校验由 QuickJS 执行。
const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\r\n])*"?|'(?:\\[\s\S]|[^'\\\r\n])*'?|`(?:\\[\s\S]|[^`\\])*`?|[$A-Z_a-z][$\w]*|(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)n?/g;

/** 读取到本页末尾以保留跨段的注释状态，只为当前页生成样式，并限制每行原生 Span 的范围。 */
export function scriptPageColors(source: string, start: number, end: number): ScriptSpan[][] {
  const visible = source.slice(start, end);
  const rows: ScriptSpan[][] = [[]];
  const lines = [start];
  for (let i = visible.indexOf('\n'); i >= 0; i = visible.indexOf('\n', i + 1)) {
    rows.push([]); lines.push(start + i + 1);
  }
  let row = 0;
  for (const token of source.slice(0, end).matchAll(tokens)) {
    const value = token[0], stop = token.index + value.length;
    if (stop <= start) continue;
    let color: CodeColor;
    if (value.startsWith('/')) color = 'muted';
    else if (/^['"`]/.test(value)) color = 'positive';
    else if (values.has(value) || /^[.\d]/.test(value)) color = 'warning';
    else if (keywords.has(value)) color = 'accentText';
    else continue;
    const pos = Math.max(token.index, start);
    while (row + 1 < lines.length && lines[row + 1] <= pos) row++;
    for (let i = row; i < lines.length && lines[i] < stop; i++) {
      const left = Math.max(pos, lines[i]) - lines[i];
      const right = Math.min(stop, i + 1 < lines.length ? lines[i + 1] - 1 : end, lines[i] + 1024) - lines[i];
      if (left < right) rows[i].push({start: left, end: right, color});
    }
  }
  return rows;
}
