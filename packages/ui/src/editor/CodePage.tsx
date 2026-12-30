import React, {useEffect, useMemo, useRef, useState} from 'react';
import {Platform, ScrollView, Text, TextInput, View, type NativeScrollEvent, type NativeSyntheticEvent} from 'react-native';
import {useVisualUi} from '../context';
import {DESKTOP_FONT_OFFSET} from '../model';
import {Row} from '../primitives';
import type {TextRange} from './mobile-search';
import type {ScriptSpan} from './javascript-colors';

export const CODE_LINE_HEIGHT = 21;
// 小段和超长单行同样能上下滑到邻段；保留短暂的原生滚动距离以区分滑动与点选文本。
const PAGE_EDGE = 40;

/** 每行独立记忆。非常长的行只为开头分词，其余文本仍完整可选、可编辑。 */
const CodeLine = React.memo(function CodeLine({line, newline, from, to, script}: {line: string; newline: boolean; from?: number; to?: number; script?: ScriptSpan[]}) {
  const {colors} = useVisualUi();
  const limit = 1024;
  const prefix = line.slice(0, limit);
  const parts: React.ReactNode[] = [];
  function add(start: number, stop: number, color?: string) {
    const left = Math.max(start, from ?? stop), right = Math.min(stop, to ?? start);
    if (left < right) {
      if (left > start) parts.push(<Text key={start} style={{color}}>{line.slice(start, left)}</Text>);
      parts.push(<Text key={left} style={{color: colors.dark ? color ?? colors.text : colors.onAccent,
        backgroundColor: colors.dark ? colors.raised : colors.accent,
        textDecorationLine: colors.dark ? 'underline' : undefined}}>{line.slice(left, right)}</Text>);
      if (stop > right) parts.push(<Text key={right} style={{color}}>{line.slice(right, stop)}</Text>);
    } else if (color) {
      parts.push(<Text key={start} style={{color}}>{line.slice(start, stop)}</Text>);
    } else {
      parts.push(line.slice(start, stop));
    }
  }
  let end = 0;
  if (script) {
    for (const span of script) {
      if (span.start > end) add(end, span.start);
      add(span.start, span.end, colors[span.color]);
      end = span.end;
    }
    if (end < line.length) add(end, line.length);
    return <Text>{parts}{newline ? '\n' : ''}</Text>;
  }
  // 普通单词一次消耗完，避免长域名或 base64 行在查找冒号时反复回溯。
  for (const token of prefix.matchAll(/#[^\n]*|"(?:[^"\\]|\\.)*(?:"|$)|'[^']*(?:'|$)|[\w.-]+/g)) {
    const tokenStart = token.index, value = token[0];
    const color = value[0] === '#' ? colors.muted : /^['"]/.test(value) ? colors.positive :
      /^\s*:/.test(prefix.slice(tokenStart + value.length, tokenStart + value.length + 16)) ? colors.accentText :
      /^(?:true|false|null|-?\d+(?:\.\d+)?)$/.test(value) ? colors.warning : undefined;
    if (color) {
      if (tokenStart > end) add(end, tokenStart);
      add(tokenStart, tokenStart + value.length, color);
      end = tokenStart + value.length;
    }
  }
  if (end < line.length) add(end, line.length);
  return <Text>{parts}{newline ? '\n' : ''}</Text>;
});

interface PageProps {
  scriptRows?: ScriptSpan[][];
  content: string; firstLine: number; readOnly: boolean;
  change(value: string): void;
  onViewport?(top: number, rows: number): void;
  hasPrevious: boolean; hasNext: boolean; advance(forward: boolean): void;
  match?: TextRange;
  jump?: {line: number};
}
export const CodePage = React.memo(function CodePage({content, change, readOnly, match, firstLine, jump, onViewport, hasPrevious, hasNext, advance, scriptRows}: PageProps) {
  const {colors, desktop} = useVisualUi();
  const lines = useMemo(() => content.split('\n'), [content]);
  const fontSize = 13 + (desktop ? DESKTOP_FONT_OFFSET : 0);
  // 文字、行号、全文定位和选区共用同一行高，避免字体放大后内容与光标错位。
  const lineHeight = Math.round(CODE_LINE_HEIGHT * fontSize / 13);
  const glyphWidth = fontSize * .6;
  const gutterWidth = desktop ? Math.max(44, Math.ceil(String(firstLine + lines.length - 1).length * glyphWidth) + 12) : 44;
  const [width, setWidth] = useState(240);
  const [visibleHeight, setHeight] = useState(320);
  const vertical = useRef<ScrollView>(null), horizontal = useRef<ScrollView>(null), input = useRef<TextInput>(null);
  const scrollTop = useRef(0);
  const dragging = useRef(false);
  const contentLaidOut = useRef(false);
  const leading = hasPrevious ? PAGE_EDGE : 0;
  const trailing = hasNext ? PAGE_EDGE : 0;
  const matchLine = useMemo(() => match ? content.slice(0, match.start).split('\n').length - 1 : -1, [match, content]);
  const target = match ? matchLine : jump ? jump.line - firstLine : undefined;
  const height = Math.max(visibleHeight, lines.length * lineHeight + 26);
  const targetOffset = leading + Math.min(height - visibleHeight, Math.max(0, (target ?? 0) * lineHeight - (match ? 30 : 0)));
  // 切换大文档分段后，等原生滚动视图布局完再定位；普通输入不会主动移动光标。
  useEffect(() => {
    if (target === undefined) return;
    const frame = requestAnimationFrame(() => {
      vertical.current?.scrollTo({y: targetOffset, animated: false});
      if (match) {
        const column = match.start - content.lastIndexOf('\n', match.start - 1) - 1;
        horizontal.current?.scrollTo({x: Math.max(0, column * glyphWidth - 24), animated: false});
        input.current?.setSelection(match.start, match.end);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [jump, target, match, targetOffset, glyphWidth]);
  const codeWidth = Math.max(width - gutterWidth, Math.min(24000, lines.reduce((n, line) => Math.max(n, line.length), 20) * Math.max(14, fontSize) + 32));
  // Android 以 assets/fonts 下的文件名加载，CoreText 则使用字体内部的 PostScript 名称。
  const codeStyle = {fontFamily: 'JetBrainsMono-Regular', fontSize, lineHeight, color: colors.text, includeFontPadding: false};
  const highlighted = useMemo(() => {
    let offset = 0;
    return lines.map((line, i) => {
      const hit = readOnly && match && match.start < offset + line.length && match.end > offset ? match : undefined;
      const element = <CodeLine key={i} line={line} newline={i < lines.length - 1} script={scriptRows?.[i]}
        from={hit ? hit.start - offset : undefined} to={hit ? hit.end - offset : undefined} />;
      offset += line.length + 1;
      return element;
    });
  }, [lines, match, readOnly, scriptRows]);
  const numbers = useMemo(() => lines.map((_, i) => firstLine + i).join('\n'), [lines.length, firstLine]);
  const rows = Math.max(1, Math.floor((visibleHeight - 24) / lineHeight));
  useEffect(() => {onViewport?.(firstLine + scrollTop.current, rows);}, [rows, firstLine, onViewport]);
  const scroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const {contentOffset} = event.nativeEvent;
    const y = contentOffset.y;
    scrollTop.current = Math.max(0, Math.floor((y - leading) / lineHeight));
    onViewport?.(firstLine + scrollTop.current, rows);
  };
  const settle = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const {contentOffset, contentSize, layoutMeasurement} = event.nativeEvent;
    if (!dragging.current || layoutMeasurement.height <= 0) return;
    // Android 在顶端向下拖动时，开始和结束的 offset 均可能为零。以原生手势结束时
    // 是否碰到边界判定翻段；搜索、布局或单纯滚动到指定位置都不会触发。
    const next = hasNext && contentOffset.y >= contentSize.height - layoutMeasurement.height - 2;
    const previous = hasPrevious && contentOffset.y <= 2;
    if (next || previous) {
      dragging.current = false;
      advance(next);
    }
  };
  // 正文滚动区提供上一段和下一段的无障碍操作。
  const pagingActions = [
    ...(hasPrevious ? [{name: 'decrement' as const, label: '向前浏览正文'}] : []),
    ...(hasNext ? [{name: 'increment' as const, label: '向后浏览正文'}] : []),
  ];

  return <View onLayout={e => {setWidth(e.nativeEvent.layout.width); setHeight(e.nativeEvent.layout.height);}} style={{flex: 1, minWidth: 0, backgroundColor: colors.card}}>
    <ScrollView ref={vertical} nestedScrollEnabled keyboardShouldPersistTaps="handled" scrollEventThrottle={16}
      accessibilityActions={pagingActions}
      onAccessibilityAction={e => {
        if (hasNext && e.nativeEvent.actionName === 'increment') advance(true);
        else if (hasPrevious && e.nativeEvent.actionName === 'decrement') advance(false);
      }}
      contentOffset={{x: 0, y: leading}} contentContainerStyle={{paddingTop: leading, paddingBottom: trailing}}
      onContentSizeChange={() => {
        if (contentLaidOut.current) return;
        contentLaidOut.current = true;
        if (targetOffset) vertical.current?.scrollTo({y: targetOffset, animated: false});
      }}
      onScrollBeginDrag={() => {dragging.current = true;}}
      onScrollEndDrag={settle}
      onMomentumScrollEnd={e => {settle(e); dragging.current = false;}}
      onScroll={scroll}>
      <ScrollView ref={horizontal} horizontal nestedScrollEnabled keyboardShouldPersistTaps="handled">
        <Row style={{gap: 0, alignItems: 'flex-start', minHeight: height}}>
          <View pointerEvents="none" style={{width: gutterWidth, paddingTop: 12, paddingRight: 8, backgroundColor: colors.raised, alignSelf: 'stretch'}}>
            <Text style={[codeStyle, {textAlign: 'right', color: colors.muted}]}>{numbers}</Text>
          </View>
          <View style={{width: codeWidth, minHeight: height}}>
            {readOnly ? <Text selectable style={[codeStyle, {padding: 12}]}>{highlighted}</Text> : Platform.OS === 'android' ?
              <TextInput ref={input} multiline onChangeText={change} scrollEnabled={false} autoCapitalize="none" autoCorrect={false} spellCheck={false}
                accessibilityLabel="配置编辑器" selectionColor={colors.accent} style={[codeStyle, {height, padding: 12, textAlignVertical: 'top'}]}>
                <Text style={codeStyle}>{highlighted}</Text>
              </TextInput> : <>
                <View pointerEvents="none" style={{position: 'absolute', left: 12, top: 12, right: 12}}><Text style={codeStyle}>{highlighted}</Text></View>
                <TextInput ref={input} multiline value={content} onChangeText={change} scrollEnabled={false} autoCapitalize="none" autoCorrect={false} spellCheck={false}
                  accessibilityLabel="配置编辑器" selectionColor={colors.accent} style={[codeStyle, {height, padding: 12, color: 'transparent', textAlignVertical: 'top'}]} />
              </>}
          </View>
        </Row>
      </ScrollView>
    </ScrollView>
  </View>;
});
