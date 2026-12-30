import React from 'react';
import {ScrollView} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {MobileCodeEditor} from '../../../packages/ui/src/editor/MobileCodeEditor';
import type {TextRange} from '../../../packages/ui/src/editor/mobile-search';
import {Label} from '../../../packages/ui/src/primitives';
import {colorsFor} from '../../../packages/ui/src/theme';

const mockVisual = {desktop: false, colors: colorsFor(true, true)};
jest.mock('../../../packages/ui/src/context', () => ({
  useUi: () => mockVisual,
  useVisualUi: () => mockVisual,
}));

const head = 'BEGINMARKER';
const tail = 'ENDMARKER';
const yaml = [head, ...Array.from({length: 360}, (_, i) => `# row ${i}`), tail].join('\n');
const documents = [
  {label: '原始订阅含超长 Base64 和尾部换行', readOnly: true, buttons: false, content: head + 'A'.repeat(8000) + tail + '\n'},
  {label: '编辑多行配置', readOnly: false, buttons: false, content: yaml},
  {label: '编辑自定义覆写', readOnly: false, buttons: true, content: yaml},
];

test.each(documents)('$label 隐藏缩略图，正文可连续向前、向后浏览和跨段搜索', async ({content, readOnly, buttons}) => {
  jest.useFakeTimers();
  let tree: ReactTestRenderer | undefined;
  const change = jest.fn();
  const editor = (match?: TextRange) => <MobileCodeEditor content={content} readOnly={readOnly} change={change} showPageButtons={buttons} showMinimap={false} showLineRange={false} match={match} />;
  try {
    await act(async () => {tree = create(editor());});
    const root = tree!.root;
    const page = () => root.find(v => typeof v.props.advance === 'function' && typeof v.props.firstLine === 'number').props;
    const scroll = () => root.findAllByType(ScrollView).find(v => !v.props.horizontal)!;
    expect(root.findAllByProps({accessibilityLabel: '文档缩略图'})).toHaveLength(0);
    expect(root.findAllByType(Label).some(node => /^第 \d+–\d+ 行$/.test(String(node.props.children)))).toBe(false);
    for (const title of ['上一段', '下一段']) expect(root.findAllByProps({accessibilityLabel: title}).length > 0).toBe(buttons);
    expect(page().firstLine).toBe(1);

    // 正文区域提供无障碍翻段操作。
    expect(scroll().props.accessibilityActions).toContainEqual({name: 'increment', label: '向后浏览正文'});
    await act(async () => {scroll().props.onAccessibilityAction({nativeEvent: {actionName: 'increment'}});});
    expect(page().content).not.toContain(head);
    await act(async () => {scroll().props.onAccessibilityAction({nativeEvent: {actionName: 'decrement'}});});
    expect(page().content).toContain(head);

    // 只注入原生滚动几何信息。页面边界、分段偏移与保存使用真实组件的回调。
    const event = (y: number) => ({nativeEvent: {contentOffset: {y}, contentSize: {height: 1000}, layoutMeasurement: {height: 300}}});
    const swipe = async (forward: boolean) => {
      const props = scroll().props;
      await act(async () => {
        props.onScrollBeginDrag(event(forward ? 500 : 200));
        props.onScroll(event(forward ? 700 : 0));
        props.onScrollEndDrag(event(forward ? 700 : 0));
      });
    };
    await act(async () => {scroll().props.onScroll(event(700));});
    expect(page().content).toContain(head);
    const chunks = [page().content];
    for (let i = 0; page().hasNext && i < 12; i++) {await swipe(true); chunks.push(page().content);}
    expect(chunks.join('')).toBe(content);
    expect(page().content).toContain(tail);
    for (let i = 0; page().hasPrevious && i < 12; i++) await swipe(false);
    expect(page().content).toContain(head);
    const start = content.indexOf(tail);
    await act(async () => {tree!.update(editor({start, end: start + tail.length}));});
    expect(page().content.slice(page().match.start, page().match.end)).toBe(tail);
    if (!readOnly) {
      const last = String(page().content);
      await act(async () => page().change(last.replace(tail, '已修改')));
      expect(change).toHaveBeenCalledWith(content.replace(tail, '已修改'));
    }
  } finally {
    if (tree) await act(async () => {tree?.unmount();});
    jest.useRealTimers();
  }
});

test('新建自定义订阅保留原有缩略图和行范围', async () => {
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<MobileCodeEditor content={yaml} readOnly={false} showPageButtons showMinimap showLineRange change={() => {}} />);});
    expect(tree!.root.findAllByProps({accessibilityLabel: '文档缩略图'}).length).toBeGreaterThan(0);
    expect(tree!.root.findAllByType(Label).some(node => node.props.children === '第 1–180 行')).toBe(true);
  } finally {if (tree) await act(async () => {tree?.unmount();});}
});
