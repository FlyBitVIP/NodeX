import React from 'react';
import {FlatList, Platform, StyleSheet} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import type {ClientState} from '@nodex/contracts';
import {LogsScreen} from '../../../packages/ui/src/screens/System';
import {ButtonGroup, Card, Empty, IconButton} from '../../../packages/ui/src/primitives';
import {colorsFor} from '../../../packages/ui/src/theme';

const entries: ClientState['logs'] = [
  {time: '2026-11-18T12:00:00Z', level: 'info', message: '第一条'},
  {time: '2026-11-18T12:00:01Z', level: 'warning', message: '第二条\n换行'},
];
let mockLogs = entries;
const mockRun = jest.fn();
const mockVisual = {desktop: true, colors: colorsFor(true, true)};
jest.mock('../../../packages/ui/src/context', () => ({
  useVisualUi: () => mockVisual,
  useUi: () => mockVisual,
  useScopedUi: () => ({...mockVisual, state: {logs: mockLogs, busy: {}}, run: mockRun}),
}));

const windowsTest = Platform.OS === 'windows' ? test : test.skip;
windowsTest('Windows 日志时间倒序，追加、筛选和清空都不向旧列表发送滚动命令', async () => {
  jest.useFakeTimers();
  const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<LogsScreen />);});
    const root = tree!.root;
    const card = root.findByType(Card);
    const list = card.findByType(FlatList);
    const filters = root.findByType(ButtonGroup);
    expect(card.findAllByType(ButtonGroup)).toHaveLength(0);
    expect(StyleSheet.flatten(card.props.style)).toMatchObject({flex: 1, minHeight: 0, overflow: 'hidden'});
    expect(StyleSheet.flatten(list.props.contentContainerStyle)).toMatchObject({justifyContent: 'flex-start'});
    expect(list.props.inverted).toBeFalsy();
    expect(list.props.data.map(({record}: {record: ClientState['logs'][number]}) => record)).toEqual([...mockLogs].reverse());
    mockLogs = [entries[1], {time: '2026-11-18T12:00:02Z', level: 'info', message: '第三条'}];
    await act(async () => {tree!.update(<LogsScreen />);});
    await act(async () => {jest.advanceTimersByTime(20);});
    expect(list.props.data[0].record).toEqual(mockLogs[1]);
    await act(async () => {filters.props.onChange('warning');});
    const filtered = root.findByType(FlatList);
    expect(filtered.props.data).toHaveLength(1);
    expect(filtered.props.data[0].record).toEqual(entries[1]);
    expect(scroll).not.toHaveBeenCalled();
    const action = (label: string) => root.findAllByType(IconButton).find(button => button.props.label === label)!;
    await act(async () => {action('刷新日志').props.onPress(); action('清空日志').props.onPress();});
    expect(mockRun.mock.calls).toEqual([['loadLogs'], ['clearLogs']]);
    mockLogs = [];
    await act(async () => {tree!.update(<LogsScreen />);});
    expect(root.findByType(Empty).props.title).toBe('暂无日志');
    expect(root.findAllByType(FlatList)).toHaveLength(0);
    expect(action('清空日志').props.disabled).toBe(true);
  } finally {
    mockLogs = entries;
    mockRun.mockClear();
    if (tree) await act(async () => {tree?.unmount();});
    scroll.mockRestore();
    jest.useRealTimers();
  }
});
