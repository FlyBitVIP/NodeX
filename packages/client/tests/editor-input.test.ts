import assert from 'node:assert/strict';
import test from 'node:test';
import {createClient} from '../src/index';
import {editorPayload} from '../src/editor';

const session = 'editor-test-session';
const rect = {x: 92, y: 80, width: 1000, height: 600};

test('编辑页空闲轮询不重绘整个客户端；正文或快捷键变化时才发布快照', async () => {
  let snapshot: Record<string, unknown> = {session, version: 1};
  const client = createClient({async invoke() {return JSON.stringify({ok: true, data: snapshot});}},
    {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.command('openEditor', {session, content: 'name: one', readOnly: false, dark: true, rect});
    const idle = client.getState();
    const poll = (version: number) => client.command('readEditor', {session, version, background: true});
    await Promise.all([poll(1), poll(1), poll(1)]);
    assert.equal(client.getState(), idle);
    snapshot = {session, version: 1, shortcut: {id: 1, kind: 'find'}};
    await poll(1);
    assert.equal(client.getState().editor?.shortcut?.kind, 'find');
    const received = client.getState();
    await poll(1);
    assert.equal(client.getState(), received);
    snapshot = {session, version: 2, content: 'name: two'};
    await poll(1);
    assert.equal(client.getState().editor?.content, 'name: two');
  } finally {client.dispose();}
});

test('查找保留首尾及纯空白内容，空替换合法，方向和布尔选项明确透传', () => {
  assert.deepEqual(editorPayload('findEditor', {session, query: '  节点 🔎  ', direction: 'previous', caseSensitive: true, wholeWord: false}), {session, query: '  节点 🔎  ', direction: 'previous', caseSensitive: true, wholeWord: false});
  assert.equal(editorPayload('findEditor', {session, query: ' \t '}).query, ' \t ');
  assert.deepEqual(editorPayload('replaceEditor', {session, query: '  ', replacement: '', all: true}), {session, query: '  ', replacement: '', caseSensitive: false, wholeWord: false, all: true});
});

test('查找替换拒绝NUL、超长内容、非法方向和非布尔标志', () => {
  for (const query of ['', 'x\0y', 'x'.repeat(65537), null, 1]) assert.throws(() => editorPayload('findEditor', {session, query}));
  for (const replacement of ['x\0y', 'x'.repeat(10 * 1024 * 1024 + 1), null, 123]) assert.throws(() => editorPayload('replaceEditor', {session, query: 'x', replacement}));
  for (const flag of ['caseSensitive', 'wholeWord', 'all']) for (const invalid of [1, 'true', null]) assert.throws(() => editorPayload('findEditor', {session, query: 'x', [flag]: invalid}));
  for (const direction of ['forward', 1, '']) assert.throws(() => editorPayload('findEditor', {session, query: 'x', direction}));
});

test('原生快捷键状态经编辑器队列保留，查找和空替换串行且不调用核心', async () => {
  const calls: Array<{method: string; payload: Record<string, any>}> = [];
  let release!: (value: unknown) => void;
  const client = createClient({async invoke(method, raw) {
    const payload = JSON.parse(raw); calls.push({method, payload});
    let data: unknown = {session, version: 0};
    if (method === 'editor.read') data = {session, version: 0, content: 'a  b', shortcut: {id: 1, kind: 'find'}};
    if (method === 'editor.find') data = await new Promise(resolve => {release = resolve;});
    if (method === 'editor.replace') data = {session, version: 1, content: 'ab', replaced: 1, selection: {start: 1, end: 1}};
    return JSON.stringify({ok: true, data});
  }}, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.command('openEditor', {session, content: 'a  b', readOnly: false, dark: true, rect});
    await client.command('readEditor', {session});
    assert.deepEqual(client.getState().editor?.shortcut, {id: 1, kind: 'find'});
    const finding = client.command('findEditor', {session, query: '  '});
    for (let i = 0; i < 100 && !release; i++) await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(release);
    const replacing = client.command('replaceEditor', {session, query: '  ', replacement: '', all: false});
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(calls.some(call => call.method === 'editor.replace'), false);
    release({session, version: 0, found: true, wrapped: false, shortcut: {id: 2, kind: 'replace'}, selection: {start: 1, end: 3}});
    await Promise.all([finding, replacing]);
    assert.equal(calls.find(call => call.method === 'editor.find')!.payload.query, '  ');
    assert.equal(calls.find(call => call.method === 'editor.replace')!.payload.replacement, '');
    assert.equal(client.getState().editor?.content, 'ab');
    assert.deepEqual(client.getState().editor?.shortcut, {id: 2, kind: 'replace'});
    assert.equal(client.getState().editor?.replaced, 1);
    assert.equal(calls.some(call => !call.method.startsWith('editor.')), false);
  } finally {client.dispose();}
});

test('原始只读文档由原生拒绝替换后内容版本不变，错误不变成替换成功', async () => {
  let readOnly = false;
  const client = createClient({async invoke(method, raw) {
    const payload = JSON.parse(raw);
    if (method === 'editor.open') readOnly = payload.readOnly;
    if (method === 'editor.replace' && readOnly) return JSON.stringify({ok: false, error: {code: 'EDITOR_READ_ONLY', message: '原始订阅为只读，不能替换'}});
    return JSON.stringify({ok: true, data: {session, version: 0}});
  }}, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  try {
    await client.command('openEditor', {session, content: '原文  保留', readOnly: true, dark: true, rect});
    await client.command('replaceEditor', {session, query: '  ', replacement: ''});
    assert.match(client.getState().error!, /只读/);
    assert.equal(client.getState().editor?.content, '原文  保留');
    assert.equal(client.getState().editor?.version, 0);
    assert.equal(client.getState().editor?.replaced, undefined);
  } finally {client.dispose();}
});
test('Monaco 只允许 YAML 与 JavaScript，保留脚本打开时的语言字段', () => {
  const base = {session, rect, content: 'function main(c) { return c; }', readOnly: false, dark: true};
  assert.deepEqual(editorPayload('openEditor', {...base, language: 'javascript'}), {...base, language: 'javascript'});
  assert.deepEqual(editorPayload('openEditor', base), base);
  assert.throws(() => editorPayload('openEditor', {...base, language: 'html'}));
});
