import React from 'react';
import {Animated, Platform, StyleSheet} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {ServiceOrderList} from '../../../packages/ui/src/screens/ServiceOrderList';
import {normalizeServiceSettings} from '../../../packages/ui/src/service-status';
import {UiVisualContext} from '../../../packages/ui/src/context';
import {colorsFor} from '../../../packages/ui/src/theme';

const windowsTest = Platform.OS === 'windows' ? test : test.skip;
windowsTest('服务行随拖动移动，相邻行实时让位，释放前不会写入排序', async () => {
  const original = normalizeServiceSettings();
  const save = jest.fn();
  const event = (pageY: number) => ({nativeEvent: {pageY, locationY: 20}});
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<UiVisualContext.Provider value={{desktop: true, colors: colorsFor(true, true)}}>
      <ServiceOrderList settings={original} onChange={save} />
    </UiVisualContext.Provider>);});
    const root = tree!.root;
    const source = root.findAllByProps({testID: 'service-drag-google'})[0];
    const move = async (y: number) => act(async () => {source.props.onResponderMove(event(y));});
    await act(async () => {source.props.onResponderGrant(event(20));});
    await move(94);
    const rows = root.findAllByType(Animated.View);
    const style = (index: number) => StyleSheet.flatten(rows[index].props.style);
    expect(style(0).transform[0].translateY.__getValue()).toBe(74);
    expect(style(1).transform[0].translateY).toBe(-style(0).height);
    expect(save).not.toHaveBeenCalled();
    await act(async () => {source.props.onResponderRelease(event(94));});
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0](original).order.slice(0, 2)).toEqual(['github', 'google']);
  } finally {if (tree) await act(async () => {tree?.unmount();});}
});
