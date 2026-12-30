import React from 'react';
import {Platform, StyleSheet, Text} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {bodyFontFamily, desktopHanFamily, UiText} from '../../../packages/ui/src/typography';

test('桌面按语言选择系统汉字字体，移动端由原生排版回退', () => {
  expect(desktopHanFamily('windows', 'en-US')).toBe('Microsoft YaHei UI');
  expect(desktopHanFamily('windows', 'zh-Hans-HK')).toBe('Microsoft YaHei UI');
  expect(desktopHanFamily('windows', 'zh-Hant')).toBe('Microsoft JhengHei UI');
  expect(desktopHanFamily('windows', 'ja-JP')).toBe('Yu Gothic UI');
  expect(desktopHanFamily('macos', 'zh-TW')).toBe('PingFang TC');
  expect(desktopHanFamily('macos', 'ko-KR')).toBe('Apple SD Gothic Neo');
  expect(desktopHanFamily('ios', 'zh-Hans')).toBeUndefined();
  expect(desktopHanFamily('android', 'zh-Hans')).toBeUndefined();
});

test('混合数字、中文和节点名保留原文、选中能力及字号', async () => {
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<UiText numberOfLines={1} selectable style={{fontSize: 13}}>DNS 查询 127.0.0.1 🇭🇰</UiText>);});
    const runs = tree!.root.findAllByType(Text);
    expect(StyleSheet.flatten(runs[0].props.style)).toMatchObject({fontFamily: bodyFontFamily, fontSize: 13});
    expect(runs[0].props.selectable).toBe(true);
    expect(runs[0].props.numberOfLines).toBe(1);
    if (Platform.OS === 'windows') {
      const chinese = runs.find(run => run.props.children === '查询');
      expect(StyleSheet.flatten(chinese?.props.style).fontFamily).toMatch(/Microsoft|Yu Gothic|Malgun/);
    } else {
      expect(runs).toHaveLength(1);
      expect(runs[0].props.children).toBe('DNS 查询 127.0.0.1 🇭🇰');
    }
  } finally {if (tree) await act(async () => tree?.unmount());}
});
