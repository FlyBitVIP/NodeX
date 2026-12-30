import React from 'react';
import {FlatList} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import type {ClientState} from '@nodex/contracts';
import {Interactive} from '../../../packages/ui/src/primitives';
import {LogsScreen} from '../../../packages/ui/src/screens/System';
import {colorsFor} from '../../../packages/ui/src/theme';

const mockUi = {
  desktop: false,
  colors: colorsFor(true, false),
  state: {logs: [] as ClientState['logs'], busy: {}},
};
jest.mock('../../../packages/ui/src/context', () => ({
  useScopedUi: () => mockUi, useVisualUi: () => mockUi,
}));

const record = (index: number, level = 'info') => ({
  time: new Date(index * 1000).toISOString(), level, message: `日志 ${index}`,
});

let tree: ReactTestRenderer;
const list = () => tree.root.findByType(FlatList);
const scroll = jest.fn();

beforeEach(async () => {
  jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(scroll);
  mockUi.state.logs = [record(0), record(1, 'warning')];
  await act(async () => {tree = create(<LogsScreen />);});
});
afterEach(async () => {
  await act(async () => {tree.unmount();});
  scroll.mockClear();
  jest.restoreAllMocks();
});

test('手机首屏显示最新记录，原生列表保持正常滚动方向', () => {
  expect(list().props.inverted).toBeFalsy();
  expect(list().props.data[0].record).toEqual(record(1, 'warning'));
  expect(scroll).not.toHaveBeenCalled();
});

test.each(['info', 'warning'])('新日志 %s 加入时保持行键，不主动滚动旧列表', async level => {
  const key = list().props.data[0].key;
  mockUi.state.logs = [...mockUi.state.logs, record(2, level)];
  await act(async () => {tree.update(<LogsScreen />);});
  expect(list().props.data[0].record).toEqual(record(2, level));
  expect(list().props.data[1].key).toBe(key);
  expect(scroll).not.toHaveBeenCalled();
});

test('切换等级后显示最近的匹配记录，乱序补入旧日志不挤占首行', async () => {
  const warning = tree.root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === '警告')!;
  await act(async () => {warning.props.onPress();});
  expect(list().props.data).toHaveLength(1);
  mockUi.state.logs = [...mockUi.state.logs, record(5, 'warning'), record(3, 'warning')];
  await act(async () => {tree.update(<LogsScreen />);});
  expect(list().props.data[0].record).toEqual(record(5, 'warning'));
  expect(list().props.data[1].record).toEqual(record(3, 'warning'));
  expect(list().props.data).toHaveLength(3);
  expect(scroll).not.toHaveBeenCalled();
});
