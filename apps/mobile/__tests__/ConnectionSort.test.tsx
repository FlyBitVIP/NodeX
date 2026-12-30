import React from 'react';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import type {ConnectionQuery} from '@nodex/contracts';
import {Icon} from '../../../packages/ui/src/icons';
import {Interactive} from '../../../packages/ui/src/primitives';
import {ConnectionsScreen} from '../../../packages/ui/src/screens/Connections';
import {colorsFor} from '../../../packages/ui/src/theme';

const mockUi = {
  desktop: false, contentWidth: 360, colors: colorsFor(true, false),
  state: {supported: true, running: false, instance: 'core'},
  client: {readConnections: jest.fn(async ({page}: ConnectionQuery) => ({
    instanceId: 'core', sampledAt: '', page, pageSize: 25, matched: 50, active: 50, closed: 0, rows: [],
  }))},
};
jest.mock('../../../packages/ui/src/context', () => ({
  useVisualUi: () => mockUi, useScopedUi: () => mockUi,
}));

test('连接页的升降序箭头、读屏提示和发给内核的排序方向一致', async () => {
  let tree: ReactTestRenderer | undefined;
  const button = (label: string) => tree!.root.findAllByType(Interactive).find(item => item.props.accessibilityLabel === label)!;
  try {
    await act(async () => {tree = create(<ConnectionsScreen />);});
    expect(button('升序，切换为降序').findByType(Icon).props.name).toBe('sortAscending');
    await act(async () => {button('下一页').props.onPress();});
    expect(mockUi.client.readConnections).toHaveBeenLastCalledWith(expect.objectContaining({descending: false, page: 1}));
    await act(async () => {button('升序，切换为降序').props.onPress();});
    expect(button('降序，切换为升序').findByType(Icon).props.name).toBe('sortDescending');
    expect(mockUi.client.readConnections).toHaveBeenLastCalledWith(expect.objectContaining({descending: true, page: 0}));
    await act(async () => {button('降序，切换为升序').props.onPress();});
    expect(button('升序，切换为降序').findByType(Icon).props.name).toBe('sortAscending');
    expect(mockUi.client.readConnections).toHaveBeenLastCalledWith(expect.objectContaining({descending: false, page: 0}));
  } finally {
    if (tree) await act(async () => {tree!.unmount();});
  }
});
