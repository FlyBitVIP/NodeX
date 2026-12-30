import React, {createContext, useContext} from 'react';
import {Platform, StyleSheet, Text, type StyleProp, type TextProps, type TextStyle} from 'react-native';

/** 正文默认使用系统字体。Apple 平台由系统按字号选择 SF Text 或 SF Display。 */
export const bodyFontFamily = Platform.select({windows: 'Segoe UI', android: 'sans-serif',
  default: Platform.OS === 'web' ? 'system-ui, sans-serif' : 'System'});
const primary = {fontFamily: bodyFontFamily};
const hanRun = /([\u2e80-\u2fff\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff01-\uff60]+)/u;
const allHan = /^[\u2e80-\u2fff\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff01-\uff60]+$/u;

export function desktopHanFamily(platform: string, locale: string) {
  if (platform !== 'windows' && platform !== 'macos') return undefined;
  const win = platform === 'windows';
  if (/^ja\b/i.test(locale)) return win ? 'Yu Gothic UI' : 'Hiragino Sans';
  if (/^ko\b/i.test(locale)) return win ? 'Malgun Gothic' : 'Apple SD Gothic Neo';
  if (/^zh\b/i.test(locale) && !/\bHans\b/i.test(locale) && /\b(Hant|TW|HK|MO)\b/i.test(locale)) return win ? 'Microsoft JhengHei UI' : 'PingFang TC';
  return win ? 'Microsoft YaHei UI' : 'PingFang SC';
}

function deviceLocale() {
  try {return Intl.DateTimeFormat().resolvedOptions().locale;} catch {return 'zh-Hans';}
}
const han = desktopHanFamily(Platform.OS, deviceLocale());
const fallback = {fontFamily: han};

export const TextSizeOffsetContext = createContext(0);

/** 只在有字号偏移的页面展开样式；保留各文本原有的行高比例。 */
export function useTextSizeOffset(style: StyleProp<TextStyle>): StyleProp<TextStyle> {
  const offset = useContext(TextSizeOffsetContext);
  if (!offset) return style;
  const {fontSize, lineHeight} = StyleSheet.flatten(style) ?? {};
  if (!fontSize) return style;
  return [style, {fontSize: fontSize + offset, ...(lineHeight !== undefined && {lineHeight: lineHeight * (fontSize + offset) / fontSize})}];
}

function fontRuns(child: React.ReactNode, position: number): React.ReactNode {
  if (!han || typeof child !== 'string' || !hanRun.test(child)) return child;
  return child.split(hanRun).map((run, i) => i % 2 === 1 ? <Text key={position + '-' + i} style={fallback}>{run}</Text> : run);
}

/** RNW/DirectWrite 每段只接受单个字体名。中西文混排单独指定汉字段，保留原生选中、字重及省略行为。 */
export function UiText({children, style, ...props}: TextProps) {
  const textStyle = useTextSizeOffset(style);
  if (han && typeof children === 'string' && allHan.test(children)) {
    return <Text {...props} style={[fallback, textStyle]}>{children}</Text>;
  }
  const content = !han ? children : Array.isArray(children) ? children.map(fontRuns) : fontRuns(children, 0);
  return <Text {...props} style={[primary, textStyle]}>{content}</Text>;
}
