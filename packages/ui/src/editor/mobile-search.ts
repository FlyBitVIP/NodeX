import {CLIENT_LIMITS} from '@nodex/contracts';

export interface TextRange {start: number; end: number}

function checkReplacementSize(length: number) {
  if (length > CLIENT_LIMITS.documentUnits) throw new Error('替换后的配置过大，请缩小替换范围。');
}

/** 偏移与 Android EditText 一致，使用 UTF-16。查找文字按字面匹配，替换值中的 $ 也按原文保留。 */
export function searchDocument(content: string, query: string, options: {
  caseSensitive: boolean; wholeWord: boolean; previous?: boolean; cursor?: TextRange; replacement?: string; all?: boolean;
}): {range?: TextRange; content?: string; replaced: number; wrapped?: boolean} {
  if (!query || query.length > CLIENT_LIMITS.editorQueryUnits) return {replaced: 0};
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), options.caseSensitive ? 'gu' : 'giu');
  const word = /[\p{L}\p{N}_]/u;
  const boundary = (start: number, end: number) => !options.wholeWord ||
    (!word.test(content.slice(Math.max(0, start - 2), start).match(/.$/u)?.[0] || '') &&
      !word.test(content.slice(end, end + 2).match(/^./u)?.[0] || ''));
  let first: TextRange | undefined, last: TextRange | undefined, next: TextRange | undefined, previous: TextRange | undefined;
  let count = 0, totalLength = content.length;
  for (let hit = pattern.exec(content); hit; hit = pattern.exec(content)) {
    const range = {start: hit.index, end: pattern.lastIndex};
    if (!boundary(range.start, range.end)) continue;
    first ??= range; last = range; count++;
    const cursor = options.cursor;
    if (!next && ((!cursor || range.start >= cursor.end) ||
        (options.replacement !== undefined && range.start === cursor.start && range.end === cursor.end))) next = range;
    if (cursor && range.end <= cursor.start) previous = range;
    if (options.replacement !== undefined && options.all) totalLength += options.replacement.length - hit[0].length;
    else if (options.previous ? previous && cursor && range.start >= cursor.start : next) break;
  }
  if (!first) return {replaced: 0};
  if (options.all && options.replacement !== undefined) {
    checkReplacementSize(totalLength);
    return {content: content.replace(pattern, (match, offset: number) => boundary(offset, offset + match.length) ? options.replacement! : match), replaced: count};
  }
  const range = (options.previous ? previous || last : next || first)!;
  if (options.replacement === undefined) return {range, replaced: 0, wrapped: !!options.cursor && !(options.previous ? previous : next)};
  checkReplacementSize(content.length - range.end + range.start + options.replacement.length);
  return {content: content.slice(0, range.start) + options.replacement + content.slice(range.end), replaced: 1,
    range: {start: range.start, end: range.start + options.replacement.length}};
}
