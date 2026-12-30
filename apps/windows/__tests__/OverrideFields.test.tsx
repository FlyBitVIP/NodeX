import React from 'react';
import {Modal} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import type {UiContextValue} from '../../../packages/ui/src/context';
import {Icon} from '../../../packages/ui/src/icons';
import type {MenuMeasurable} from '../../../packages/ui/src/menu-position';
import {Interactive} from '../../../packages/ui/src/primitives';
import {OverrideFields} from '../../../packages/ui/src/screens/OverrideFields';
import {colorsFor} from '../../../packages/ui/src/theme';

const mockOpenMenu = jest.fn<void, Parameters<UiContextValue['openMenu']>>();
const mockVisual = {desktop: false, colors: colorsFor(true, false)};
const mockUi = {...mockVisual, openMenu: mockOpenMenu, notify: jest.fn(), showTooltip: jest.fn(), hideTooltip: jest.fn()};
jest.mock('../../../packages/ui/src/context', () => ({
  useVisualUi: () => mockVisual,
  useUiActions: () => mockUi,
}));

test('移动端长枚举使用锚定菜单，选择后保存正确的设置', async () => {
  const change = jest.fn();
  const label = '选择GeoData 加载器';
  const frame = {x: 20, y: 112, width: 280, height: 44};
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      tree = create(<OverrideFields tab="basic" form={{'geodata-loader': 'memconservative'}} change={change} />);
    });
    const trigger = tree!.root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label)!;
    expect(trigger.props.accessibilityValue.text).toBe('memconservative');
    expect(trigger.findByType(Icon).props.name).toBe('chevronDown');
    // Jest 的 Pressable 宿主不提供原生窗口坐标，为同一个锚点注入测量结果。
    const anchorRef = trigger.props.viewRef as React.RefObject<MenuMeasurable>;
    anchorRef.current = {measureInWindow: report => report(frame.x, frame.y, frame.width, frame.height)};
    await act(async () => {trigger.props.onPress();});
    expect(tree!.root.findAllByType(Modal)).toHaveLength(0);
    expect(mockOpenMenu).toHaveBeenCalledTimes(1);
    const [x, y, items, anchor] = mockOpenMenu.mock.lastCall!;
    expect([x, y, anchor]).toEqual([300, 156, frame]);
    expect(items.find(item => item.id === 'memconservative')?.selected).toBe(true);
    await act(async () => {items.find(item => item.id === 'standard')?.action();});
    expect(change).toHaveBeenCalledWith('geodata-loader', 'standard');
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});
