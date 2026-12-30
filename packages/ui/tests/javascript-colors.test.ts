import assert from 'node:assert/strict';
import test from 'node:test';
import {scriptPageColors} from '../src/editor/javascript-colors';

test('脚本的关键字、数字、注释和字符串使用不同颜色，同时保留正文偏移', () => {
  const source = 'function main(c) { // 注释\n  const label = "https://site.test"; return 42;\n}';
  const lines = source.split('\n');
  const actual = scriptPageColors(source, 0, source.length).map((row, i) =>
    row.map(span => [lines[i].slice(span.start, span.end), span.color]));
  assert.deepEqual(actual, [
    [['function', 'accentText'], ['// 注释', 'muted']],
    [['const', 'accentText'], ['"https://site.test"', 'positive'], ['return', 'accentText'], ['42', 'warning']], [],
  ]);
});

test('翻页从分块注释或者模板字符串内部开始时能恢复着色状态', () => {
  for (const [source, color] of [['/* previous\ncontinued */', 'muted'], ['`previous\ncontinued`', 'positive']]) {
    const start = source.indexOf('continued');
    assert.deepEqual(scriptPageColors(source, start, source.length), [[{start: 0, end: source.length - start, color}]]);
  }
});
