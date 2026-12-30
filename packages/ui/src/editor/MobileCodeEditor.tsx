import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {View} from 'react-native';
import {useVisualUi} from '../context';
import {Button, handTarget, Label, Row} from '../primitives';
import {CodePage} from './CodePage';
import {scriptPageColors} from './javascript-colors';
import {documentOutline, editOutline, lineOfOffset, offsetOfLine, sampleOutline} from './document-outline';
import {MAX_LINE_UNITS, nextWindow, previousWindow} from './mobile-window';
import type {TextRange} from './mobile-search';

interface Props {
  content: string; change(value: string): void; readOnly: boolean;
  showPageButtons: boolean; showMinimap: boolean; showLineRange: boolean; match?: TextRange; language?: 'yaml' | 'javascript';
}
function initialPage(content: string) {
  return {content, index: documentOutline(content), range: nextWindow(content, 0)};
}

/** 主文档保留原文，原生文本控件只挂载当前段。缩略图与搜索都以整份文档定位。 */
export const MobileCodeEditor = React.memo(function MobileCodeEditor({content, change, readOnly, showPageButtons, showMinimap, showLineRange, match, language}: Props) {
  const {colors, desktop} = useVisualUi();
  const [page, setPage] = useState(() => initialPage(content));
  const [jump, setJump] = useState<{line: number}>();
  const [viewport, setViewport] = useState({line: 1, rows: 12});
  const [mapHeight, setMapHeight] = useState(1);
  const ignoredMatch = useRef<TextRange | undefined>(undefined);
  const frame = useRef<ReturnType<typeof requestAnimationFrame> | undefined>(undefined);
  const pendingY = useRef(0);
  const grabOffset = useRef(0);
  useEffect(() => () => {if (frame.current !== undefined) cancelAnimationFrame(frame.current);}, []);
  let current = page;
  if (page.content !== content) {
    current = initialPage(content);
    setPage(current);
  }
  const activeMatch = match === ignoredMatch.current ? undefined : match;
  if (activeMatch && (activeMatch.start < current.range.start || activeMatch.end > current.range.end)) {
    const first = content.lastIndexOf('\n', activeMatch.start - 1) + 1;
    const range = nextWindow(content, activeMatch.start - first >= MAX_LINE_UNITS ? activeMatch.start : first);
    current = {...current, range: {start: range.start, end: Math.max(range.end, activeMatch.end)}};
    setPage(current);
  }
  const {range, index} = current, {start, end} = range;
  const scriptRows = useMemo(() => language === 'javascript' ? scriptPageColors(content, start, end) : undefined, [content, start, end, language]);
  const firstLine = useMemo(() => lineOfOffset(content, index, start), [content, index, start]);
  const lastLine = useMemo(() => lineOfOffset(content, index, end === content.length ? end : Math.max(start, end - 1)), [content, index, start, end]);
  const localMatch = useMemo(() => activeMatch && ({start: activeMatch.start - start, end: activeMatch.end - start}), [activeMatch, start]);
  const update = useCallback((value: string) => {
    const revised = content.slice(0, start) + value + content.slice(end);
    const newEnd = start + value.length;
    const revisedIndex = editOutline(index, revised, start, end, newEnd);
    // 大段粘贴时重新限制原生文本控件的大小。整个粘贴内容保留在主文档中。
    const bounded = value.length > 32 * 1024 || lineOfOffset(revised, revisedIndex, newEnd) - firstLine > 240;
    setPage({content: revised, index: revisedIndex, range: bounded ? nextWindow(revised, start) : {start, end: newEnd}});
    setJump(undefined);
    change(revised);
  }, [change, content, start, end, firstLine, index]);
  const onViewport = useCallback((line: number, rows: number) => {
    setViewport(old => old.line === line && old.rows === rows ? old : {line, rows});
  }, []);
  const move = (next: TextRange) => {
    ignoredMatch.current = match;
    setJump(undefined);
    setPage({...current, range: next});
  };
  const hasPages = start > 0 || end < content.length;
  function advance(forward: boolean) {
    if (forward && end < content.length) move(nextWindow(content, end));
    if (!forward && start > 0) {
      move(previousWindow(content, start));
      // 向上翻回时，从上一段的末行继续阅读。
      setJump({line: lineOfOffset(content, index, start - 1)});
    }
  }
  // 缩略图支持同一行内的分段定位，包括末尾带换行的 Base64 文本。
  const useOffsets = showMinimap && hasPages && (!showPageButtons || index.lines === 1);
  const samples = useMemo(() => showMinimap ? sampleOutline(content, index, Math.max(1, Math.min(96, mapHeight / 3)), useOffsets) : [], [content, index, mapHeight, useOffsets, showMinimap]);
  const mapWidth = desktop ? 60 : 36;
  const drawingHeight = useOffsets ? mapHeight : Math.min(mapHeight, index.lines * 3);
  const topLine = Math.max(firstLine, Math.min(lastLine, viewport.line));
  const topOffset = useOffsets ? Math.max(start, offsetOfLine(content, index, topLine)) : start;
  const bottomOffset = useOffsets && topLine + viewport.rows <= lastLine ? offsetOfLine(content, index, topLine + viewport.rows) : end;
  const fraction = useOffsets ? topOffset / content.length : (viewport.line - 1) / index.lines;
  const visible = useOffsets ? (bottomOffset - topOffset) / content.length : viewport.rows / index.lines;
  const thumbHeight = Math.min(drawingHeight, Math.max(6, visible * drawingHeight));
  const thumbTop = Math.max(0, Math.min(drawingHeight - thumbHeight, fraction * drawingHeight));

  const seek = (position: number) => {
    ignoredMatch.current = match;
    const ratio = Math.max(0, Math.min(1, position / Math.max(1, drawingHeight)));
    if (useOffsets) {
      if (ratio === 1) {
        if (end !== content.length) move(previousWindow(content, content.length));
        setJump({line: index.lines});
        return;
      }
      const at = Math.min(content.length - 1, Math.floor(ratio * content.length));
      const line = lineOfOffset(content, index, at);
      const lineStart = offsetOfLine(content, index, line);
      let offset = lineStart + Math.floor((at - lineStart) / MAX_LINE_UNITS) * MAX_LINE_UNITS;
      if (offset > 0 && /[\uDC00-\uDFFF]/.test(content.charAt(offset))) offset--;
      if (at < start || at >= end) move(nextWindow(content, offset));
      setJump({line});
      return;
    }
    const line = Math.min(Math.max(1, index.lines - viewport.rows + 1), 1 + Math.floor(ratio * index.lines));
    if (line < firstLine || line + viewport.rows - 1 > lastLine && end !== content.length) {
      setPage({...current, range: nextWindow(content, offsetOfLine(content, index, line))});
    }
    setJump({line});
  };
  // 手指拖动时每帧只处理最后一次命中，避免同一帧反复构建编辑段。
  const seekRef = useRef(seek);
  seekRef.current = seek;
  const scheduleSeek = (touchY: number) => {
    pendingY.current = useOffsets && touchY >= drawingHeight - 1 ? drawingHeight : touchY - grabOffset.current;
    if (frame.current === undefined) frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      seekRef.current(pendingY.current);
    });
  };
  const miniature = useMemo(() => samples.map((sample, i) => sample.width > 0 && <View key={i} style={{
    position: 'absolute', top: i / samples.length * drawingHeight, left: 3 + sample.indent * (mapWidth - 6) / 84,
    width: Math.max(1, sample.width * (mapWidth - 6) / 84), height: 2, borderRadius: 1,
    backgroundColor: sample.kind === 'key' ? colors.accentText : colors.muted, opacity: sample.kind === 'comment' ? .35 : .7,
  }} />), [samples, drawingHeight, mapWidth, colors.accentText, colors.muted]);
  return <View style={{flex: 1, minHeight: 0}}>
    {hasPages && (showPageButtons || showLineRange) && <Row style={{justifyContent: showPageButtons ? 'space-between' : 'center'}}>
      {showPageButtons && <Button title="上一段" compact secondary disabled={start === 0} onPress={() => move(previousWindow(content, start))} />}
      {showLineRange && <Label muted size={12}>{`第 ${firstLine}–${lastLine} 行`}</Label>}
      {showPageButtons && <Button title="下一段" compact secondary disabled={end >= content.length} onPress={() => move(nextWindow(content, end))} />}
    </Row>}
    <View style={{flex: 1, flexDirection: 'row', minHeight: 0}}>
      <CodePage key={start} content={content.slice(start, end)} scriptRows={scriptRows} change={update} readOnly={readOnly} firstLine={firstLine} match={localMatch} jump={jump}
        onViewport={showMinimap ? onViewport : undefined} hasPrevious={!showMinimap && start > 0} hasNext={!showMinimap && end < content.length} advance={advance} />
      {showMinimap && <View accessible accessibilityRole="adjustable" accessibilityLabel="文档缩略图" accessibilityValue={{min: 1, max: index.lines, now: Math.min(index.lines, viewport.line)}}
        accessibilityActions={[{name: 'increment'}, {name: 'decrement'}]}
        onAccessibilityAction={e => {
          const forward = e.nativeEvent.actionName === 'increment';
          if (hasPages && !showPageButtons) {
            if (forward && end < content.length) move(nextWindow(content, end));
            if (!forward && start > 0) move(previousWindow(content, start));
          } else seek(thumbTop + (forward ? thumbHeight : -thumbHeight));
        }}
        onLayout={e => setMapHeight(Math.max(1, e.nativeEvent.layout.height))} onStartShouldSetResponder={() => true}
        onResponderGrant={e => {
          const y = e.nativeEvent.locationY;
          grabOffset.current = y >= thumbTop && y <= thumbTop + thumbHeight ? y - thumbTop : 0;
          scheduleSeek(y);
        }}
        onResponderMove={e => scheduleSeek(e.nativeEvent.locationY)}
        {...handTarget({width: mapWidth, borderLeftWidth: .5, borderColor: colors.border, backgroundColor: colors.card, overflow: 'hidden'})}>
        <View pointerEvents="none" style={{flex: 1}}>{miniature}
          <View style={{position: 'absolute', left: 0, right: 0, top: thumbTop, height: thumbHeight, backgroundColor: colors.accent, opacity: .18}} />
        </View>
      </View>}
    </View>
  </View>;
});
