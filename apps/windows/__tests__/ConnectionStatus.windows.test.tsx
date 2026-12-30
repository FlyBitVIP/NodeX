import React from 'react';
import {AccessibilityInfo, ActivityIndicator, Animated, Image, StyleSheet, View} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import type {ClientState, CoreState} from '@nodex/contracts';
import {ConnectionStatus} from '../../../packages/ui/src/screens/ConnectionStatus';
import {Interactive, Label} from '../../../packages/ui/src/primitives';
import {colorsFor} from '../../../packages/ui/src/theme';

const mockRun = jest.fn(), mockNavigate = jest.fn();
const mockUi = {desktop: true, colors: colorsFor(true, true), run: mockRun, navigate: mockNavigate, notify: jest.fn()};
let mockState: {core: {state: CoreState}; busy: Record<string, boolean>; coreObserved: boolean; profiles: {id: string}[]; activeProfileId: string};
jest.mock('../../../packages/ui/src/context', () => ({
  useVisualUi: () => mockUi, useUiActions: () => mockUi,
  useScopedUi: (select: (state: ClientState) => object) => ({...mockUi, state: select(mockState)}),
}));
jest.mock('../../../packages/ui/src/screens/EgressView', () => ({EgressView: ({mobileControl}: {mobileControl?: React.ReactNode}) => mobileControl || null}));

async function renderPowerButton(desktop: boolean, reduced: boolean) {
  jest.useFakeTimers();
  mockUi.desktop = desktop;
  mockRun.mockClear();
  mockState = {core: {state: 'stopped'}, busy: {}, coreObserved: true, activeProfileId: 'sub', profiles: [{id: 'sub'}]};
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(reduced);
  const timing = jest.spyOn(Animated, 'timing');
  let renderer!: ReactTestRenderer;
  await act(async () => {renderer = create(<ConnectionStatus />);});
  const button = () => renderer.root.findByType(Interactive);
  const setState = async (state: CoreState, busy: Record<string, boolean>) => {
    mockState = {...mockState, core: {state}, busy};
    await act(async () => {renderer.update(<ConnectionStatus />);});
  };
  const buttonColor = () => StyleSheet.flatten(button().props.style({pressed: false})).backgroundColor;
  return {renderer, button, buttonColor, setState, timing};
}

test.each([true, false])('启停立即反馈，运行状态只在内核确认时切换（桌面 %s）', async desktop => {
  const {renderer, button, buttonColor, setState, timing} = await renderPowerButton(desktop, false);
  try {
    expect(button().props.accessibilityLabel).toBe('点击开启');
    await act(async () => {button().props.onPress();});
    expect(mockRun).toHaveBeenLastCalledWith('start');
    await setState('stopped', {start: true});
    expect(button().props.accessibilityLabel).toBe('正在连接');
    expect(button().props.disabled).toBe(true);
    expect(buttonColor()).toBe('#DF4E4E');
    expect(renderer.root.findAllByType(ActivityIndicator)).toHaveLength(0);
    await act(async () => {jest.advanceTimersByTime(500);});
    expect(renderer.root.findAllByType(ActivityIndicator)).toHaveLength(1);
    expect(timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({toValue: 1, useNativeDriver: true}));
    await act(async () => {button().props.onPress();});
    expect(mockRun).toHaveBeenCalledTimes(1);
    await setState('error', {});
    expect(button().props.disabled).toBe(false);
    expect(renderer.root.findAllByType(ActivityIndicator)).toHaveLength(0);
    expect(timing).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({toValue: 0}));
    await setState('running', {start: true});
    expect(button().props.accessibilityLabel).toBe('点击关闭');
    expect(buttonColor()).toBe('#2C9B5C');
    await act(async () => {button().props.onPress();});
    expect(mockRun).toHaveBeenLastCalledWith('stop');
    await setState('running', {stop: true});
    expect(button().props.accessibilityLabel).toBe('正在断开');
    await setState('stopping', {stop: true});
    expect(buttonColor()).toBe('#2C9B5C');
    expect(button().props.disabled).toBe(true);
    await setState('stopped', {});
    expect(button().props.accessibilityLabel).toBe('点击开启');
  } finally {
    await act(async () => {renderer.unmount();});
    jest.restoreAllMocks();
    jest.useRealTimers();
  }
});

test('快速启动回执直接切换至已连接，延后显示的进度环不会闪现', async () => {
  const {renderer, button, setState, timing} = await renderPowerButton(true, false);
  try {
    await setState('stopped', {start: true});
    await act(async () => {jest.advanceTimersByTime(32);});
    expect(renderer.root.findAllByType(ActivityIndicator)).toHaveLength(0);
    expect(timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({toValue: 1, duration: 450}));
    await setState('running', {start: true});
    expect(button().props.disabled).toBe(false);
    expect(button().props.accessibilityLabel).toBe('点击关闭');
    await act(async () => {jest.advanceTimersByTime(500);});
    expect(renderer.root.findAllByType(ActivityIndicator)).toHaveLength(0);
  } finally {
    await act(async () => {renderer.unmount();});
    jest.restoreAllMocks();
    jest.useRealTimers();
  }
});

test('桌面状态标记在内核确认运行后使用绿色', async () => {
  const {renderer, setState} = await renderPowerButton(true, true);
  const badge = (text: string) => renderer.root.findAllByType(Label).find(label => label.props.children === text);
  try {
    expect(badge('未运行')?.props.style.color).toBe(mockUi.colors.muted);
    await setState('starting', {start: true});
    expect(badge('已运行')).toBeUndefined();
    await setState('running', {});
    expect(badge('已运行')?.props.style.color).toBe(mockUi.colors.positive);
    await setState('stopping', {stop: true});
    expect(badge('正在断开')?.props.style.color).toBe(mockUi.colors.muted);
  } finally {
    await act(async () => {renderer.unmount();});
    jest.restoreAllMocks();
    jest.useRealTimers();
  }
});

test('桌面启停按钮、光环与波纹共用同一个布局圆心', async () => {
  const {renderer, button, buttonColor, setState} = await renderPowerButton(true, false);
  try {
    for (const [state, busy] of [['stopped', {}], ['starting', {start: true}], ['running', {}]] as const) {
      await setState(state, busy);
      const pivot = renderer.root.findAllByType(Animated.View).find(view => view.findAllByType(Image).length === 1)!;
      const frame = renderer.root.findAllByType(View).find(view => {
        const style = StyleSheet.flatten(view.props.style);
        return style?.justifyContent === 'center' && style.alignItems === 'center'
          && view.findAllByType(Interactive).includes(button()) && view.findAllByType(Animated.View).includes(pivot);
      })!;
      const {width, height} = StyleSheet.flatten(frame.props.style);
      expect(StyleSheet.flatten(pivot.props.style)).toMatchObject({left: width / 2, top: height / 2, width: 0, height: 0});
      expect(pivot.props.pointerEvents).toBe('none');
      const image = StyleSheet.flatten(pivot.findByType(Image).props.style);
      expect(image.left + image.width / 2).toBe(0);
      expect(image.top + image.height / 2).toBe(0);
      expect(image.transform).toBeUndefined();
      const halo = frame.findAllByType(View).map(view => StyleSheet.flatten(view.props.style))
        .find(style => style?.position === 'absolute' && style.backgroundColor === buttonColor())!;
      expect(halo.left + halo.width / 2).toBe(width / 2);
      expect(halo.top + halo.height / 2).toBe(height / 2);
    }
  } finally {
    await act(async () => {renderer.unmount();});
    jest.restoreAllMocks();
    jest.useRealTimers();
  }
});

test.each([true, false])('减少动态效果时保留系统进度反馈，禁用装饰旋转和缩放（桌面 %s）', async desktop => {
  const {renderer, button, setState, timing} = await renderPowerButton(desktop, true);
  try {
    await setState('stopped', {start: true});
    expect(button().props.accessibilityState).toEqual({busy: true, disabled: true});
    await act(async () => {jest.advanceTimersByTime(150);});
    expect(renderer.root.findAllByType(ActivityIndicator)).toHaveLength(1);
    const backdrop = desktop
      ? renderer.root.findAllByType(Animated.View).find(view => view.findAllByType(Image).length === 1)!
      : renderer.root.findByType(Animated.Image);
    expect(StyleSheet.flatten(backdrop.props.style).transform).toBeUndefined();
    await setState('running', {});
    expect(timing).not.toHaveBeenCalled();
  } finally {
    await act(async () => {renderer.unmount();});
    jest.restoreAllMocks();
    jest.useRealTimers();
  }
});
