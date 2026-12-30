import React from 'react';
import {FlatList, Platform} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import type {ConnectionPage, ConnectionQuery, ConnectionRecord} from '@nodex/contracts';
import {ConnectionsScreen, connectionRates} from '../../../packages/ui/src/screens/Connections';
import {Field, IconButton, Interactive, Label} from '../../../packages/ui/src/primitives';
import {colorsFor} from '../../../packages/ui/src/theme';

const mockDesktop = Platform.OS === 'windows';
const mockVisual = {desktop: mockDesktop, colors: colorsFor(true, mockDesktop)};
const mockRead = jest.fn<Promise<ConnectionPage>, [ConnectionQuery]>();
const mockClose = jest.fn(async () => {});
const mockNotify = jest.fn();
const mockClient = {readConnections: mockRead, closeConnection: mockClose};
jest.mock('../../../packages/ui/src/context', () => ({
  useVisualUi: () => mockVisual,
  useScopedUi: () => ({...mockVisual, client: mockClient, contentWidth: mockDesktop ? 1000 : 375, notify: mockNotify,
    state: {running: true, instance: 'one', supported: true}}),
}));

const row: ConnectionRecord = {id: 'known', source: '127.0.0.1:1400', destination: 'node.example:443', network: 'tcp',
  inbound: 'Tun', chain: 'DIRECT', rule: 'MATCH', upload: 1800, download: 400, startedAt: '2026-11-19T01:02:00Z'};
const sample: ConnectionPage = {rows: [row], instanceId: 'one', sampledAt: '2026-11-19T01:02:03.113498Z', active: 2, closed: 1, matched: 1, page: 0, pageSize: 100};

test('速率只取同一内核实例同一 UUID 的相邻样本，不把重启、计数回绕或首次读取伪装成速率', () => {
  const next = {...sample, rows: [{...row, upload: 2000, download: 500}], sampledAt: '2026-11-19T01:02:05.113885Z'};
  expect(connectionRates(sample, next).get('known')).toEqual({up: 100, down: 50});
  expect(connectionRates(undefined, next).size).toBe(0);
  expect(connectionRates(sample, {...next, instanceId: 'two'}).size).toBe(0);
  expect(connectionRates(sample, sample).size).toBe(0);
  expect(connectionRates(next, {...next, rows: [row], sampledAt: '2026-11-19T01:08:00Z'}).size).toBe(0);
});

test('连接同时展示已知目标 IP 和域名，只有一种地址时保留现有显示', async () => {
  mockRead.mockResolvedValue({...sample, matched: 3, rows: [
    {...row, destinationAddress: '[2001:db8::1]:443', destinationHost: 'node.example'},
    {...row, id: 'ip', destination: '192.0.2.7:443', destinationAddress: '192.0.2.7:443'},
    {...row, id: 'host', destination: 'remote.example:443', destinationHost: 'remote.example'},
  ]});
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<ConnectionsScreen />);});
    const labels = tree!.root.findAllByType(Label).map(label => React.Children.toArray(label.props.children).join(''));
    expect(labels).toEqual(expect.arrayContaining([
      '127.0.0.1:1400 -> node.example:443 （[2001:db8::1]:443）',
      '127.0.0.1:1400 -> 192.0.2.7:443', '127.0.0.1:1400 -> remote.example:443',
    ]));
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('活动和关闭标签、筛选与排序使用同一原生接口，迟到的活动响应不能覆盖已关闭页', async () => {
  jest.useFakeTimers();
  const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});
  let tree: ReactTestRenderer | undefined, resolveStale: ((value: ConnectionPage) => void) | undefined;
  try {
    mockRead.mockImplementation(async q => ({...sample, rows: q.tab === 'active' ? [row] : [{...row, id: 'history'}]}));
    await act(async () => {tree = create(<ConnectionsScreen />);});
    const root = tree!.root;
    const list = root.findByType(FlatList);
    const action = (title: string) => root.findAllByType(IconButton).find(button => button.props.label === title);
    const tab = (title: string) => root.findAllByType(Interactive).find(button => button.props.accessibilityLabel === title)!;
    expect(mockRead).toHaveBeenLastCalledWith({tab: 'active', search: '', sort: 'time', descending: false, page: 0});
    expect(list.props.data[0].id).toBe('known');
    await act(async () => {await action('关闭连接 node.example:443')!.props.onPress();});
    expect(mockClose).toHaveBeenCalledWith('one', 'known');
    mockRead.mockImplementationOnce(() => new Promise(resolve => {resolveStale = resolve;}));
    await act(async () => {jest.advanceTimersByTime(1500);});
    await act(async () => {tab('已关闭').props.onPress();});
    expect(list.props.data[0].id).toBe('history');
    expect(action('关闭连接 node.example:443')).toBeUndefined();
    await act(async () => {resolveStale?.(sample);});
    expect(list.props.data[0].id).toBe('history');
    await act(async () => {root.findByType(Field).props.onChangeText('node');});
    await act(async () => {jest.advanceTimersByTime(200);});
    await act(async () => {action('升序，切换为降序')!.props.onPress();});
    expect(mockRead).toHaveBeenLastCalledWith({tab: 'closed', search: 'node', sort: 'time', descending: true, page: 0});
  } finally {
    if (tree) await act(async () => tree?.unmount());
    scroll.mockRestore();
    jest.useRealTimers();
  }
});
