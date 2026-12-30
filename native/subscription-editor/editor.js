import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js';
import 'monaco-editor/esm/vs/editor/contrib/find/browser/findController.js';
import 'monaco-editor/esm/vs/editor/contrib/hover/browser/hoverContribution.js';
import 'monaco-editor/esm/vs/editor/contrib/suggest/browser/suggestController.js';
import 'monaco-editor/esm/vs/editor/contrib/folding/browser/folding.js';
import 'monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution.js';
import 'monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css';
import {configureMonacoYaml} from 'monaco-yaml';
import surfaces from '../../packages/ui/src/surfaces.json';

const bridge = window.chrome.webview;
const editorFontSize = 15;
monaco.editor.defineTheme('nodex-dark', {
  base: 'vs-dark', inherit: true, rules: [],
  colors: {'editor.background': surfaces.dark.card, 'editor.foreground': surfaces.dark.text,
    'editorGutter.background': surfaces.dark.card, 'minimap.background': surfaces.dark.card,
    'editorWidget.background': surfaces.dark.raised, 'editorWidget.border': surfaces.dark.border},
});

function editorTheme(dark) {
  document.body.style.background = (dark ? surfaces.dark : surfaces.light).card;
  return dark ? 'nodex-dark' : 'vs';
}
let editor, model, yaml;
const workers = new Set();
self.MonacoEnvironment = {
  getWorker(_id, label) {
    const worker = new Worker(label === 'yaml' ? 'yaml.worker.js' : 'editor.worker.js');
    const terminate = worker.terminate.bind(worker);
    worker.terminate = () => {workers.delete(worker); terminate();};
    workers.add(worker);
    return worker;
  },
};

// 只读列表中所有非空、非注释行均为分享链接时，编辑器使用纯文本模式。
function isShareLinkList(content) {
  let found = false;
  for (const [source] of content.matchAll(/[^\r\n]+/g)) {
    const line = source.trim();
    if (!line || line.startsWith('#')) continue;
    if (!/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(line)) return false;
    found = true;
  }
  return found;
}

async function loadSchema() {
  const response = await fetch('meta-json-schema.json', {credentials: 'omit'});
  if (!response.ok) throw new Error('本地订阅 Schema 无法加载');
  return response.json();
}

async function open(doc) {
  const theme = editorTheme(doc.dark);
  // 字体加载后刷新 Monaco 的字宽缓存，加载失败时使用系统等宽字体。
  void document.fonts.load(`${editorFontSize}px "JetBrains Mono"`).then(() => monaco.editor.remeasureFonts(), () => {});
  const script = doc.language === 'javascript';
  const modelUri = monaco.Uri.parse(script ? 'file:///routing.js' : 'file:///subscription.yaml');
  const plainLinks = !script && doc.readOnly && isShareLinkList(doc.content);
  // 仅 YAML 模式需要本地 Schema。
  const schema = script || plainLinks ? undefined : loadSchema();
  model = monaco.editor.createModel(doc.content, script ? 'javascript' : plainLinks ? 'plaintext' : 'yaml', modelUri);
  editor = monaco.editor.create(document.getElementById('editor'), {
    model, readOnly: doc.readOnly, domReadOnly: doc.readOnly, theme,
    fontSize: editorFontSize, fontFamily: '"JetBrains Mono","Segoe UI","Microsoft YaHei UI",monospace', automaticLayout: true,
    // YAML worker 提供补全和悬浮说明，按词匹配会重复扫描整份文档。
    wordBasedSuggestions: 'off', occurrencesHighlight: 'off', selectionHighlight: false,
    stickyScroll: {enabled: false}, codeLens: false, inlayHints: {enabled: 'off'},
    tabSize: 2, insertSpaces: true, scrollBeyondLastLine: false, links: false, folding: !plainLinks, glyphMargin: false,
    minimap: {enabled: true, renderCharacters: false, maxColumn: 65},
    scrollbar: {verticalScrollbarSize: 9, horizontalScrollbarSize: 9}, accessibilitySupport: 'auto',
  });
  // 隐藏的 WebView 可能暂停动画帧，首屏需要显式布局和绘制。
  editor.layout();
  editor.render(true);
  if (schema) {
    yaml = configureMonacoYaml(monaco, {
      enableSchemaRequest: false, schemas: [{uri: new URL('meta-json-schema.json', location.href).href, fileMatch: [modelUri.toString()], schema: await schema}],
      hover: true, hoverSchemaSource: true, completion: true, validate: !doc.readOnly, format: {enable: false},
    });
  }
  editor.focus();
}
function search(input, replace) {
  if (replace && editor.getOption(monaco.editor.EditorOption.readOnly)) throw new Error('原始订阅只读');
  const separators = input.wholeWord ? editor.getOption(monaco.editor.EditorOption.wordSeparators) : null;
  const args = [false, !!input.caseSensitive, separators, false];
  if (replace && input.all) {
    const matches = model.findMatches(input.query, true, ...args, 100001);
    if (matches.length > 100000) throw new Error('匹配超过十万处，请缩小范围');
    const newLength = model.getValueLength() + matches.length * (input.replacement.length - input.query.length);
    if (newLength > 10 * 1024 * 1024) throw new Error('替换后的订阅超过 10 MiB');
    editor.pushUndoStop();
    editor.executeEdits('replaceAll', matches.map(({range}) => ({range, text: input.replacement})));
    editor.pushUndoStop();
    return {replaced: matches.length, content: model.getValue()};
  }
  const previous = input.direction === 'previous';
  const selection = editor.getSelection();
  const position = previous ? selection.getStartPosition() : selection.getEndPosition();
  const selected = replace && model.getValueInRange(selection) === input.query && !input.wholeWord;
  const match = selected ? {range: selection} : previous
    ? model.findPreviousMatch(input.query, position, ...args)
    : model.findNextMatch(input.query, position, ...args);
  if (!match) return replace ? {replaced: 0, content: model.getValue()} : {found: false};
  const {range} = match;
  if (replace) {
    if (model.getValueLength() - model.getValueLengthInRange(range) + input.replacement.length > 10 * 1024 * 1024) throw new Error('替换后的订阅超过 10 MiB');
    editor.pushUndoStop();
    editor.executeEdits('replace', [{range,text: input.replacement}]);
    editor.pushUndoStop();
    return {replaced: 1, content: model.getValue()};
  }
  editor.setSelection(range);
  editor.revealRangeInCenterIfOutsideViewport(range);
  return {found: true, selection: {start: model.getOffsetAt(range.getStartPosition()), end: model.getOffsetAt(range.getEndPosition())}, wrapped: previous ? range.getEndPosition().isAfter(position) : range.getStartPosition().isBefore(position)};
}

bridge.addEventListener('message', async ({data}) => {
  try {
    let result = {};
    switch (data.op) {
      case 'open': await open(data); break;
      case 'showFind': editor.focus(); await editor.getAction('actions.find').run(); return;
      case 'theme': monaco.editor.setTheme(editorTheme(data.dark)); return;
      case 'read':
        if (data.version !== model.getVersionId()) result.content = model.getValue();
        break;
      case 'find': result = search(data, false); break;
      case 'replace': result = search(data, true); break;
      default: throw new Error('无法识别的编辑器命令');
    }
    bridge.postMessage({id: data.id, version: model.getVersionId(), ...result});
  } catch (reason) {
    bridge.postMessage({id: data.id, error: reason instanceof Error ? reason.message : '编辑器操作失败'});
  }
});
window.addEventListener('pagehide', () => {
  yaml?.dispose(); editor?.dispose(); model?.dispose();
  for (const worker of workers) worker.terminate();
  workers.clear();
}, {once: true});
bridge.postMessage({ready: true});
