import assert from 'node:assert/strict';
import test from 'node:test';
import {documentOutline, editOutline, lineOfOffset, offsetOfLine, sampleOutline} from '../src/editor/document-outline';

test('大文档缩略图定位到整份 YAML，采样数量有上限，保留空行和缩进', () => {
  const source = Array.from({length: 50000}, (_, i) => i === 0 ? '# profile' : '  - 节点📡: ' + i).join('\r\n') + '\n';
  const index = documentOutline(source);
  assert.equal(index.lines, 50001);
  assert(index.anchors.length < 400);
  for (const i of [0, 1, 127, 128, 500, 15500, 49999, 50000]) {
    const offset = offsetOfLine(source, index, i + 1);
    assert.equal(lineOfOffset(source, index, offset), i + 1);
    assert(source.startsWith(i === 50000 ? '' : i === 0 ? '# profile' : '  - 节点📡: ' + i + (i === 49999 ? '\n' : '\r\n'), offset));
  }
  const bars = sampleOutline(source, index, 64);
  assert.equal(bars.length, 64);
  assert.deepEqual(bars[0], {indent: 0, width: 9, kind: 'comment'});
  assert.equal(bars[10].kind, 'key');
  assert.equal(bars[10].indent, 2);
  assert.equal(bars[63].width, 0);
});

test('插入、删除、跨索引替换和撤销后，缩略图与全文索引逐行一致', () => {
  let text = Array.from({length: 1200}, (_, i) => 'line ' + i + '\r\n').join('');
  let index = documentOutline(text);
  for (const [from, to, replacement] of [[0, 0, '\nnew\n'], [125, 390, '🌏'], [128, 128, 'x\n'.repeat(260)], [790, 914, ''], [1164, 1167, '\r\nend']] as const) {
    const start = offsetOfLine(text, index, from + 1), end = offsetOfLine(text, index, to + 1);
    text = text.slice(0, start) + replacement + text.slice(end);
    index = editOutline(index, text, start, end, start + replacement.length);
    const expected = [0];
    for (let i = 0; i < text.length; i++) if (text[i] === '\n') expected.push(i + 1);
    assert.equal(index.lines, expected.length);
    expected.forEach((offset, i) => {
      assert.equal(offsetOfLine(text, index, i + 1), offset);
      assert.equal(lineOfOffset(text, index, offset), i + 1);
    });
  }
  for (const source of ['', '\n', '📡'.repeat(100000)]) {
    const initial = documentOutline(source);
    assert.equal(lineOfOffset(source, initial, source.length), initial.lines);
    assert.equal(sampleOutline(source, initial, 80).length, initial.lines);
  }
});
