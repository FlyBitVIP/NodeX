import assert from 'node:assert/strict';
import test from 'node:test';
import {searchDocument} from '../src/editor/mobile-search';
import {lineAt, MAX_LINE_UNITS, nextWindow, previousWindow} from '../src/editor/mobile-window';

const options = {caseSensitive: false, wholeWord: false};

test('单行原始订阅可翻到末尾，各段宽度适合原生横向编辑区', () => {
  const source = 'prefix: ' + '📡'.repeat(15000) + '-last';
  for (const forward of [true, false]) {
    const segments: string[] = [];
    let position = forward ? 0 : source.length;
    while (forward ? position < source.length : position > 0) {
      const part = forward ? nextWindow(source, position) : previousWindow(source, position);
      const segment = source.slice(part.start, part.end);
      assert(segment.length > 0 && segment.length <= MAX_LINE_UNITS + 1);
      assert.doesNotMatch(segment, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
      segments.push(segment);
      position = forward ? part.end : part.start;
    }
    assert.equal((forward ? segments : segments.reverse()).join(''), source);
  }
});

test('移动编辑器按字面识别符号，偏移与 Android 的 UTF-16 一致', () => {
  const source = '📡 A.B / a.b / axb';
  const first = searchDocument(source, 'a.b', options);
  assert.deepEqual(first.range, {start: 3, end: 6});
  const next = searchDocument(source, 'a.b', {...options, cursor: first.range});
  assert.deepEqual(next.range, {start: 9, end: 12});
  assert.equal(searchDocument(source, 'a.b', {...options, cursor: next.range}).wrapped, true);
  assert.deepEqual(searchDocument(source, 'a.b', {...options, cursor: first.range, previous: true}).range, next.range);
  assert.deepEqual(searchDocument(source, 'a.b', {...options, caseSensitive: true}).range, next.range);
});

test('安卓编辑器替换当前命中并区分中文词边界，保留 $ 和反斜线', () => {
  const source = '节点 节点组 x节点 _节点\n节点';
  const opts = {...options, wholeWord: true};
  const first = searchDocument(source, '节点', opts).range;
  assert.deepEqual(first, {start: 0, end: 2});
  const single = searchDocument(source, '节点', {...opts, cursor: first, replacement: '$1'});
  assert.equal(single.content, '$1 节点组 x节点 _节点\n节点');
  const all = searchDocument(source, '节点', {...opts, replacement: '$&\\', all: true});
  assert.equal(all.replaced, 2);
  assert.equal(all.content, '$&\\ 节点组 x节点 _节点\n$&\\');
  assert.equal(searchDocument(source, '', opts).range, undefined);
});

test('超大替换在构造结果前停止，原文不受影响', () => {
  assert.throws(() => searchDocument('ab'.repeat(1025), 'a', {...options, replacement: 'x'.repeat(10240), all: true}), /过大/);
});

test('大配置前后分段可还原完整原文，保留 CRLF、超长行和代理对', () => {
  const rows = Array.from({length: 505}, (_, index) => `  - 节点 ${index}📡\r\n`);
  const source = rows.join('') + 'x'.repeat(24575) + '📡'.repeat(15000);
  const parts: string[] = [];
  for (let at = 0; at < source.length;) {
    const part = nextWindow(source, at);
    assert.ok(part.end > at && part.end - at <= 24 * 1024);
    const text = source.slice(part.start, part.end);
    assert.doesNotMatch(text, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    parts.push(text);
    at = part.end;
  }
  assert.equal(parts.join(''), source);
  assert.equal(lineAt(source, rows.slice(0, 180).join('').length), 181);
  assert.deepEqual(nextWindow('', 0), {start: 0, end: 0});
  const backwards: string[] = [];
  for (let at = source.length; at > 0;) {
    const part = previousWindow(source, at);
    assert.ok(part.start < at);
    const text = source.slice(part.start, part.end);
    assert.doesNotMatch(text, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    backwards.unshift(text);
    at = part.start;
  }
  assert.equal(backwards.join(''), source);
});
