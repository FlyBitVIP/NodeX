import React from 'react';
import {View} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import type {TrafficStatistics} from '@nodex/contracts';
import {StatisticsScreen, TrafficRetentionSetting} from '../../../packages/ui/src/screens/Statistics';
import {Icon} from '../../../packages/ui/src/icons';
import {Button, Field, Interactive, Label} from '../../../packages/ui/src/primitives';
import {colorsFor} from '../../../packages/ui/src/theme';

const mockConfirm = jest.fn<void, [string, string, () => void]>();
const mockNotify = jest.fn();
const mockRead = jest.fn<Promise<TrafficStatistics>, [string[], {days: number; page: number}?]>();
const mockClear = jest.fn<Promise<TrafficStatistics>, [string[]]>();
const mockSave = jest.fn<Promise<TrafficStatistics>, [number]>();
const mockVisual = {desktop: true, desktopPlatform: 'windows', colors: colorsFor(true, true)};
const mockUi = {...mockVisual, confirm: mockConfirm, notify: mockNotify, client: {
  readTrafficStatistics: mockRead, clearTrafficStatistics: mockClear, setTrafficRetention: mockSave,
}};
jest.mock('../../../packages/ui/src/context', () => ({
  useUi: () => mockUi,
  useVisualUi: () => mockVisual,
  useUiActions: () => mockUi,
  useScopedUi: () => ({...mockUi, ...mockVisual, contentWidth: mockVisual.desktop ? 1040 : 328,
    state: {running: false, profiles: [{id: 'a', name: '订阅 A'}, {id: 'b', name: '订阅 B'}]}}),
}));

const sample: TrafficStatistics = {
  retentionDays: 30,
  today: '2026-11-19',
  rows: Array.from({length: 16}, (_, index) => ({date: `2026-11-${String(19 - index).padStart(2, '0')}`,
    upload: 1024 ** 3, download: 2 * 1024 ** 3})),
};

beforeEach(() => {
  jest.clearAllMocks();
  mockVisual.desktop = true;
});

test('旧内核仍能使用总览、图表和列表，默认全选且显示近 7 天，清空仅发送所选订阅', async () => {
  mockRead.mockResolvedValue(sample);
  mockClear.mockResolvedValue({...sample, rows: []});
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<StatisticsScreen />);});
    const root = tree!.root;
    const control = (label: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label);
    const button = (title: string) => root.findAllByType(Button).find(node => node.props.title === title);
    expect(mockRead).toHaveBeenLastCalledWith(['a', 'b'], {days: 7, page: 1});
    expect(control('近7天')?.props.accessibilityState.selected).toBe(true);
    expect(control('近30天')).toBeDefined();
    expect(control('近90天')).toBeUndefined();
    expect(root.findAllByType(Label).some(label => label.props.children === '21 GB')).toBe(true);
    expect(root.findAllByType(Label).some(label => label.props.children === '域名流量排行')).toBe(false);
    expect(control('选择订阅')?.findByType(Icon).props.name).toBe('chevronDown');
    await act(async () => {control('列表')?.props.onPress();});
    expect(button('下一页')).toBeUndefined();
    await act(async () => {control('近30天')?.props.onPress();});
    const lastDay = new Date('2026-11-04T00:00:00Z').toLocaleDateString(undefined, {timeZone: 'UTC'});
    expect(root.findAllByType(Label).some(label => label.props.children === lastDay)).toBe(false);
    await act(async () => {button('下一页')?.props.onPress();});
    expect(root.findAllByType(Label).some(label => label.props.children === lastDay)).toBe(true);
    await act(async () => {
      control('选择订阅')?.props.onPress();
    });
    expect(control('选择订阅')?.findByType(Icon).props.name).toBe('chevronUp');
    const subscriptionA = root.findAllByType(Interactive).find(node => node.props.accessibilityRole === 'checkbox'
      && node.findAllByType(Label).some(label => label.props.children === '订阅 A'));
    await act(async () => {subscriptionA?.props.onPress();});
    expect(mockRead).toHaveBeenLastCalledWith(['b'], {days: 30, page: 1});
    expect(control('选择订阅')?.props.accessibilityState.expanded).toBe(true);
    await act(async () => {control('关闭订阅选择')?.props.onPress();});
    expect(control('选择订阅')?.findByType(Icon).props.name).toBe('chevronDown');
    expect(control('关闭订阅选择')).toBeUndefined();
    await act(async () => {control('选择订阅')?.props.onPress();});
    const toolbar = root.findAllByType(View).find(item => item.props.testID === 'statistics-toolbar')!;
    expect(toolbar.props.onStartShouldSetResponder()).toBe(true);
    await act(async () => {toolbar.props.onResponderRelease();});
    expect(control('选择订阅')?.props.accessibilityState.expanded).toBe(false);
    await act(async () => {control('选择订阅')?.props.onPress();});
    expect(control('订阅 A')?.props.accessibilityState.checked).toBe(false);
    await act(async () => {button('完成')?.props.onPress();});
    expect(control('选择订阅')?.findByType(Icon).props.name).toBe('chevronDown');
    await act(async () => {control('选择订阅')?.props.onPress();});
    await act(async () => {button('清空')?.props.onPress();});
    expect(control('选择订阅')?.props.accessibilityState.expanded).toBe(false);
    expect(mockClear).not.toHaveBeenCalled();
    await act(async () => {mockConfirm.mock.calls[0][2]();});
    expect(mockClear).toHaveBeenCalledWith(['b']);
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('鼠标移过相邻日期时显示对应流量，移出图表后隐藏提示', async () => {
  const gib = 1024 ** 3;
  mockRead.mockResolvedValue({...sample, rows: [
    {date: '2026-11-19', upload: 3 * gib, download: 4 * gib},
    {date: '2026-11-18', upload: gib, download: 2 * gib},
  ]});
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<StatisticsScreen />);});
    const root = tree!.root;
    const plot = () => root.findAllByType(View).find(node => node.props.accessibilityLabel === '每日上传和下载折线图')!;
    const labelIsVisible = (text: string) => root.findAllByType(Label)
      .some(node => React.Children.toArray(node.props.children).join('') === text);
    const dateIsVisible = (day: number) => labelIsVisible(new Date(Date.UTC(2026, 10, day))
      .toLocaleDateString(undefined, {timeZone: 'UTC'}));
    await act(async () => {plot().props.onLayout({nativeEvent: {layout: {width: 604}}});});
    expect(labelIsVisible('上传 1 GB')).toBe(false);
    await act(async () => {plot().props.onPointerMove({nativeEvent: {offsetX: 475}});});
    expect(dateIsVisible(18)).toBe(true);
    expect(labelIsVisible('上传 1 GB')).toBe(true);
    expect(labelIsVisible('下载 2 GB')).toBe(true);
    await act(async () => {plot().props.onPointerMove({nativeEvent: {offsetX: 565}});});
    expect(dateIsVisible(18)).toBe(false);
    expect(dateIsVisible(19)).toBe(true);
    expect(labelIsVisible('上传 3 GB')).toBe(true);
    expect(labelIsVisible('下载 4 GB')).toBe(true);
    await act(async () => {plot().props.onPointerLeave();});
    expect(dateIsVisible(19)).toBe(false);
    expect(labelIsVisible('上传 3 GB')).toBe(false);
    expect(labelIsVisible('下载 4 GB')).toBe(false);
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('域名排行按内核页码编号，切换时间和订阅时重置到第一页，单日柱状图和总览同步更新', async () => {
  mockRead.mockImplementation(async (_profiles, {days, page} = {days: 7, page: 1}) => ({
    ...sample, breakdown: {kind: 'domain', days, page, pageSize: 10, total: 11, rows: page === 1
      ? Array.from({length: 10}, (_, index) => ({name: `site${index}.example`, upload: 1024, download: 2048}))
      : [{name: '', upload: 1, download: 0}]},
  }));
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<StatisticsScreen />);});
    const root = tree!.root;
    const visible = (text: string) => root.findAllByType(Label).some(label => label.props.children === text);
    const press = (label: string) => act(async () => {
      root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label)!.props.onPress();
    });
    expect(visible('域名流量排行')).toBe(true);
    expect(visible('site0.example')).toBe(true);
    expect(visible('上传 1 KB')).toBe(true);
    expect(visible('下载 2 KB')).toBe(true);
    expect(visible('3 KB')).toBe(true);
    await press('下一页');
    expect(mockRead).toHaveBeenLastCalledWith(['a', 'b'], {days: 7, page: 2});
    expect(visible('未识别域名')).toBe(true);
    expect(root.findAllByType(Label).some(label => label.props.children === 11)).toBe(true);
    expect(visible('site0.example')).toBe(false);
    await press('今天');
    expect(mockRead).toHaveBeenLastCalledWith(['a', 'b'], {days: 1, page: 1});
    expect(visible('3 GB')).toBe(true);
    expect(visible('21 GB')).toBe(false);
    expect(root.findAllByType(View).some(node => node.props.accessibilityLabel === '今日上传和下载柱状图')).toBe(true);
    await press('下一页');
    await press('选择订阅');
    await press('订阅 B');
    expect(mockRead).toHaveBeenLastCalledWith(['a'], {days: 1, page: 1});
    await press('完成');
    await press('刷新流量统计');
    expect(mockRead).toHaveBeenLastCalledWith(['a'], {days: 1, page: 1});
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('手机端按三天保存期展示应用排行，保留包名，区分未识别和其他', async () => {
  mockVisual.desktop = false;
  mockRead.mockResolvedValue({...sample, retentionDays: 3, breakdown: {
    kind: 'app', days: 3, page: 1, pageSize: 10, total: 4, rows: [
      {name: 'com.example.chat', label: '聊天', upload: 3, download: 4},
      {name: 'com.example.reader', upload: 2, download: 3},
      {name: '', upload: 1, download: 1},
      {name: '', other: true, upload: 0, download: 1},
    ],
  }});
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<StatisticsScreen />);});
    const root = tree!.root;
    const control = (label: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label);
    expect(mockRead).toHaveBeenLastCalledWith(['a', 'b'], {days: 3, page: 1});
    expect(control('近3天')?.props.accessibilityState.selected).toBe(true);
    expect(control('近7天')).toBeUndefined();
    expect(root.findAllByType(Label).map(node => node.props.children)).toEqual(expect.arrayContaining([
      '9 GB', '应用流量排行', '聊天', 'com.example.chat', 'com.example.reader', '未识别应用', '其他',
    ]));
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('连续切换统计区间时，旧排行不展示，迟到的读取结果不能覆盖新选择', async () => {
  const result = (days: number): TrafficStatistics => ({...sample, breakdown: {
    kind: 'domain', days, page: 1, pageSize: 10, total: 1, rows: [{name: `days${days}.example`, upload: days, download: 0}],
  }});
  let finishToday!: (data: TrafficStatistics) => void;
  const today = new Promise<TrafficStatistics>(resolve => {finishToday = resolve;});
  mockRead.mockResolvedValueOnce(result(7)).mockReturnValueOnce(today).mockResolvedValueOnce(result(30));
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<StatisticsScreen />);});
    const root = tree!.root;
    const visible = (text: string) => root.findAllByType(Label).some(label => label.props.children === text);
    const press = (label: string) => act(async () => {
      root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label)!.props.onPress();
    });
    expect(visible('days7.example')).toBe(true);
    await press('今天');
    expect(visible('days7.example')).toBe(false);
    await press('近30天');
    await act(async () => {finishToday(result(1));});
    expect(visible('days30.example')).toBe(true);
    expect(visible('days1.example')).toBe(false);
    expect(visible('48 GB')).toBe(true);
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('保留天数失焦保存，越界时保留上次设置', async () => {
  mockRead.mockResolvedValue(sample);
  mockSave.mockResolvedValue({...sample, retentionDays: 15});
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<TrafficRetentionSetting />);});
    const field = () => tree!.root.findByType(Field);
    expect(field().props.value).toBe('30');
    await act(async () => {field().props.onChangeText('15');});
    expect(mockSave).not.toHaveBeenCalled();
    await act(async () => {field().props.onBlur();});
    expect(mockSave).toHaveBeenCalledWith(15);
    await act(async () => {field().props.onChangeText('181');});
    await act(async () => {field().props.onBlur();});
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(field().props.value).toBe('15');
    expect(mockNotify).toHaveBeenCalledWith(expect.stringContaining('180'), 'warning');
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('已保存的 180 天正常回显，清空后恢复 7 天，直接离开设置页仍提交有效输入', async () => {
  mockRead.mockResolvedValue({...sample, retentionDays: 180});
  mockSave.mockImplementation(async retentionDays => ({...sample, retentionDays}));
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<TrafficRetentionSetting />);});
    const field = () => tree!.root.findByType(Field);
    expect(field().props.value).toBe('180');
    expect(field().props.placeholder).toBe('7');
    await act(async () => {field().props.onChangeText('');});
    await act(async () => {field().props.onBlur();});
    expect(mockSave).toHaveBeenCalledWith(7);
    expect(field().props.value).toBe('7');
    await act(async () => {field().props.onChangeText('1');});
    await act(async () => tree?.unmount());
    tree = undefined;
    expect(mockSave).toHaveBeenLastCalledWith(1);
    expect(mockSave).toHaveBeenCalledTimes(2);
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});
