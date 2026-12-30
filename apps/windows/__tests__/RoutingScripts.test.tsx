import React from 'react';
import {Switch} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import type {GlobalRoutingScript} from '@nodex/contracts';
import {Button, Field, IconButton, Interactive, Label} from '../../../packages/ui/src/primitives';
import {RoutingScriptsScreen} from '../../../packages/ui/src/screens/RoutingScripts';
import {RoutingScriptHelpScreen} from '../../../packages/ui/src/screens/RoutingScriptHelp';
import {colorsFor} from '../../../packages/ui/src/theme';

const mockSave = jest.fn<Promise<void>, [GlobalRoutingScript]>();
const mockDelete = jest.fn<Promise<void>, [string]>();
const mockOpen = jest.fn();
const mockNavigate = jest.fn();
const mockConfirm = jest.fn();
const mockLeave = jest.fn(() => () => {});
const mockVisual = {desktop: true, colors: colorsFor(true, true)};
const fixture: GlobalRoutingScript = {id: 'first', name: '媒体分流', enabled: false, source: 'function main(c) { return c; }', options: {video: true}};
const second = {...fixture, id: 'second', name: '游戏分流', enabled: true};
let mockScripts: GlobalRoutingScript[];
jest.mock('../../../packages/ui/src/context', () => ({
  useVisualUi: () => mockVisual,
  useScopedUi: () => ({client: {saveGlobalRoutingScript: mockSave, deleteGlobalRoutingScript: mockDelete}, state: {scripts: mockScripts},
    confirm: mockConfirm, navigate: mockNavigate, openProfileDocument: mockOpen, registerEditorLeave: mockLeave}),
}));

let tree: ReactTestRenderer | undefined;
const root = () => tree!.root;
const button = (title: string) => root().findAllByType(Button).find(node => node.props.title === title)!;
const field = (label: string) => root().findAllByType(Field).find(node => node.props.label === label)!;
const toggle = (label: string) => root().findAllByType(Switch).find(node => node.props.accessibilityLabel === label)!;

beforeEach(() => {mockScripts = [fixture, second]; mockSave.mockReset(); mockDelete.mockReset(); mockOpen.mockClear(); mockConfirm.mockClear();});
afterEach(async () => {if (tree) await act(async () => tree?.unmount()); tree = undefined;});

test('脚本列表只保留帮助入口，帮助页提供完整示例', async () => {
  await act(async () => {tree = create(<RoutingScriptsScreen />);});
  expect(root().findAllByType(Label).some(node => String(node.props.children).includes('function main'))).toBe(false);
  await act(async () => button('编写帮助').props.onPress());
  expect(mockNavigate).toHaveBeenCalledWith('routingScriptHelp');
  await act(async () => {tree!.update(<RoutingScriptHelpScreen />);});
  const samples = root().findAllByType(Label).map(node => node.props.children).filter(text => typeof text === 'string' && text.startsWith('function main'));
  expect(samples).toHaveLength(2);
  // 直接执行帮助页呈现的两段源码，防止文档与用户看到的开关名或匹配结果脱节。
  const run = (source: string, blockExample: boolean) =>
    Function('config', 'options', source + '\nreturn main(config, options)')({rules: ['MATCH,DIRECT']}, {blockExample}).rules;
  expect(run(samples[0], false)).toEqual(['DOMAIN-SUFFIX,example.com,DIRECT', 'MATCH,DIRECT']);
  expect(run(samples[1], false)).toEqual(['MATCH,DIRECT']);
  expect(run(samples[1], true)).toEqual(['DOMAIN,ads.example.com,REJECT', 'MATCH,DIRECT']);
});

test('编辑脚本时按需新增布尔参数，原有参数随设置一起保存', async () => {
  await act(async () => {tree = create(<RoutingScriptsScreen />);});
  await act(async () => root().findAllByType(IconButton).find(node => node.props.label === '媒体分流 的设置')!.props.onPress());
  expect(field('脚本中使用的参数名')).toBeUndefined();
  await act(async () => button('添加开关').props.onPress());
  await act(async () => field('脚本中使用的参数名').props.onChangeText('blockExample'));
  await act(async () => button('添加到脚本').props.onPress());
  await act(async () => toggle('启用脚本选项 blockExample').props.onValueChange(true));
  await act(async () => button('保存').props.onPress());
  expect(mockSave).toHaveBeenCalledWith({...fixture, options: {video: true, blockExample: true}});
});

test('新增脚本先保存为停用状态，再打开通用 JS 编辑器', async () => {
  mockScripts = [];
  mockSave.mockResolvedValue(undefined);
  await act(async () => {tree = create(<RoutingScriptsScreen />);});
  await act(async () => {button('新增脚本').props.onPress();});
  expect(button('创建并编辑').props.disabled).toBe(true);
  await act(async () => {field('脚本名称').props.onChangeText('  新脚本  ');});
  await act(async () => {button('创建并编辑').props.onPress();});
  const draft = mockSave.mock.lastCall?.[0];
  expect(draft).toEqual({id: expect.any(String), name: '新脚本', enabled: false, options: {}, source: 'function main(config, options) {\n  return config;\n}'});
  expect(mockOpen).toHaveBeenCalledWith(draft?.id, 'scriptOverride');
});

test('每个脚本单独启停、编辑和删除，应用失败保留原状态和源码', async () => {
  mockSave.mockRejectedValueOnce(new Error('脚本验证失败')).mockResolvedValue(undefined);
  mockDelete.mockResolvedValue(undefined);
  await act(async () => {tree = create(<RoutingScriptsScreen />);});
  await act(async () => {toggle('启用 媒体分流').props.onValueChange(true);});
  expect(mockSave).toHaveBeenLastCalledWith({...fixture, enabled: true});
  expect(toggle('启用 媒体分流').props.value).toBe(false);
  expect(toggle('启用 游戏分流').props.value).toBe(true);
  expect(root().findAllByType(Label).some(label => label.props.children === '脚本验证失败')).toBe(true);
  await act(async () => {
    root().findAllByType(Interactive).find(node => node.props.accessibilityLabel === '编辑 媒体分流')!.props.onPress();
  });
  expect(mockOpen).toHaveBeenCalledWith('first', 'scriptOverride');
  await act(async () => {
    root().findAllByType(IconButton).find(node => node.props.label === '删除 游戏分流')!.props.onPress();
  });
  expect(mockDelete).not.toHaveBeenCalled();
  await act(async () => {mockConfirm.mock.lastCall?.[2]();});
  expect(mockDelete).toHaveBeenCalledWith('second');
});
