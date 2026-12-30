import React from 'react';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {Button, IconButton, Label} from '../../../packages/ui/src/primitives';
import {EdgeBackArea} from '../../../packages/ui/src/EdgeBackArea';
import {ProfileEditorScreen} from '../../../packages/ui/src/screens/ProfileEditor';
import {colorsFor} from '../../../packages/ui/src/theme';

const mockRun = jest.fn();
const mockDoc = {kind: 'scriptOverride', profileId: 'script-one', title: '视频分流', content: 'function main(c) { return c; }'};
const mockVisual = {desktop: false, colors: colorsFor(true, true)};
const mockUi = {...mockVisual, state: {profileDocument: mockDoc}, client: {getState: () => ({profileValidation: {valid: true}})},
  run: mockRun, registerEditorLeave: () => () => {}, notify: jest.fn(), confirm: jest.fn()};
jest.mock('../../../packages/ui/src/context', () => ({useVisualUi: () => mockVisual, useScopedUi: () => mockUi}));

test('全局脚本沿用正文编辑器，将完整 JavaScript 和脚本名称提交给语法校验、保存', async () => {
  const revised = 'const test = () => ({ domain: "example.test" });\nfunction main(c) { return c; }';
  mockRun.mockResolvedValue(true);
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<ProfileEditorScreen />);});
    const root = tree!.root;
    const editor = root.find(node => node.props.language === 'javascript' && typeof node.props.change === 'function');
    expect(editor.props.showMinimap).toBe(false);
    expect(root.findAllByType(Label).some(item => item.props.children === '视频分流')).toBe(true);
    await act(async () => editor.props.change(revised));
    await act(async () => root.findAllByType(Button).find(item => item.props.title === '保存')!.props.onPress());
    const payload = {id: 'script-one', kind: 'scriptOverride', name: '视频分流', content: revised};
    expect(mockRun.mock.calls).toEqual([['validateProfileConfig', payload], ['saveProfileConfig', payload], ['closeProfileDocument']]);
  } finally {if (tree) await act(async () => tree!.unmount());}
});

test('编辑器边缘返回先收起查找，确认放弃草稿后才会关闭文档', async () => {
  mockRun.mockClear();
  mockUi.confirm.mockClear();
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<EdgeBackArea enabled><ProfileEditorScreen /></EdgeBackArea>);});
    const root = tree!.root;
    const editor = root.find(node => node.props.language === 'javascript' && typeof node.props.change === 'function');
    const swipe = () => act(async () => {
      const area = root.findAllByProps({testID: 'edge-back-area'})[0].props;
      const at = (pageX: number) => ({nativeEvent: {identifier: '1', pageX, pageY: 120, touches: [{}]}});
      area.onStartShouldSetResponderCapture(at(2));
      expect(area.onMoveShouldSetResponderCapture(at(30))).toBe(true);
      area.onResponderGrant();
      area.onResponderRelease(at(130));
    });
    await act(async () => {editor.props.change('function main(c) { return {...c}; }');});
    await act(async () => {root.findAllByType(IconButton).find(item => item.props.label === '查找配置')!.props.onPress();});
    await swipe();
    expect(mockUi.confirm).not.toHaveBeenCalled();
    expect(root.findAllByType(IconButton).some(item => item.props.label === '关闭查找')).toBe(false);
    await swipe();
    expect(mockUi.confirm).toHaveBeenCalledWith('放弃未保存的修改？', expect.any(String), expect.any(Function));
    expect(mockRun).not.toHaveBeenCalled();
    await act(async () => {mockUi.confirm.mock.calls[0][2]();});
    expect(mockRun).toHaveBeenCalledWith('closeProfileDocument');
  } finally {if (tree) await act(async () => tree!.unmount());}
});
