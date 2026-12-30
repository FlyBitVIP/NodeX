import React from 'react';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import type {ProxyChain, ProxyChainView, SubscriptionProfile} from '@nodex/contracts';
import {Button, ButtonGroup, Field, Label} from '../../../packages/ui/src/primitives';
import {ProxyChainsScreen} from '../../../packages/ui/src/screens/ProxyChains';
import {colorsFor} from '../../../packages/ui/src/theme';

const mockProfile: SubscriptionProfile = {id: 'owner', name: '测试订阅', kind: 'file', config: '', revision: 'one', createdAt: ''};
const mockChain: ProxyChain = {id: 'chain-one', name: '已有链式节点', firstHop: '入口', exit: '出口', enabled: true};
const mockRead = jest.fn<Promise<ProxyChainView>, [string]>();
const mockSave = jest.fn();
const mockConfirm = jest.fn();
const mockNotify = jest.fn();
const mockNavigate = jest.fn();
const mockUi = {
  colors: colorsFor(true, true), desktop: true, page: 'proxyChainEditor', proxyChainId: mockChain.id, proxyChainOrigin: 'nodes',
  client: {readProxyChains: mockRead, saveProxyChains: mockSave}, navigate: mockNavigate,
  registerEditorLeave: () => () => {}, confirm: mockConfirm, notify: mockNotify,
};
jest.mock('../../../packages/ui/src/context', () => ({
  useUiActions: () => mockUi, useVisualUi: () => mockUi,
  useScopedUi: () => ({...mockUi, state: {profiles: [mockProfile], activeProfileId: mockProfile.id}}),
}));

test('编辑已有链式节点静默保存，失败保留表单并可直接重试', async () => {
  mockRead.mockResolvedValue({chains: [mockChain], profiles: [{id: mockProfile.id, name: mockProfile.name, nodes: ['入口', '出口']}]});
  mockSave.mockRejectedValueOnce(Object.assign(new Error('内核暂时未完成重连'), {code: 'RECONNECT_REQUIRED'})).mockResolvedValueOnce({});
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<ProxyChainsScreen />);});
    const field = () => tree!.root.findByType(Field);
    const save = () => tree!.root.findAllByType(Button).find(control => control.props.title === '保存链式节点')!;
    const changedName = '更新后的链式节点';
    await act(async () => {field().props.onChangeText(changedName);});
    await act(async () => {save().props.onPress();});
    expect(mockSave).toHaveBeenLastCalledWith(mockProfile.id, [expect.objectContaining({id: mockChain.id, name: changedName})], false, mockChain.id);
    expect(tree!.root.findAllByType(Label).some(label => label.props.children === '内核暂时未完成重连')).toBe(true);
    expect(field().props.value).toBe(changedName);
    expect(save().props.disabled).toBe(false);
    expect(mockNavigate).not.toHaveBeenCalled();
    await act(async () => {save().props.onPress();});
    expect(mockSave).toHaveBeenCalledTimes(2);
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('nodes');
  } finally {
    if (tree) await act(async () => {tree?.unmount();});
  }
});

test.each(['http', 'socks5'])('前置切换为 %s 后，使用独立表单并保留原订阅出口', async mode => {
  mockRead.mockResolvedValue({chains: [mockChain], profiles: [{id: mockProfile.id, name: mockProfile.name, nodes: ['出口']}]});
  mockSave.mockResolvedValue({});
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<ProxyChainsScreen />);});
    const modes = () => tree!.root.findAllByType(ButtonGroup);
    const field = (name: string) => tree!.root.findAllByType(Field).find(item => item.props.accessibilityLabel === name)!;
    const save = () => tree!.root.findAllByType(Button).find(control => control.props.title === '保存链式节点')!;
    expect(save().props.disabled).toBe(true);
    expect(modes()[0].props.options.map((item: {value: string}) => item.value)).toEqual(['subscription', 'http', 'socks5']);
    await act(async () => {modes()[0].props.onChange(mode);});
    expect(modes()[1].props.value).toBe('subscription');
    expect(field('前置密码').props.secureTextEntry).toBe(true);
    await act(async () => {
      field('前置服务器地址').props.onChangeText('proxy.example');
      field('前置端口').props.onChangeText('3128');
      field('前置用户名').props.onChangeText('entry-user');
    });
    expect(save().props.disabled).toBe(true);
    await act(async () => {field('前置密码').props.onChangeText('entry-pass');});
    expect(save().props.disabled).toBe(false);
    await act(async () => {save().props.onPress();});
    expect(mockSave).toHaveBeenLastCalledWith(mockProfile.id, [{...mockChain, firstHop: '',
      customFirstHop: {type: mode, server: 'proxy.example', port: 3128, username: 'entry-user', password: 'entry-pass'},
    }], false, mockChain.id);
  } finally {
    if (tree) await act(async () => {tree?.unmount();});
  }
});
