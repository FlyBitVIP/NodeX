import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import type {ClientController, ClientState} from '@nodex/contracts';
import {NodexApp} from '@nodex/ui';
import {client} from '../../shared/client';
import {Button, Field} from '../../../packages/ui/src/primitives';

test.each([
  {draft: '保留的名称', expected: '保留的名称', cancelled: false},
  {draft: '', expected: 'selected.yaml', cancelled: false},
  {draft: '取消选择', expected: '取消选择', cancelled: true},
])('Android 系统选择器重建订阅草稿 $draft 后仍需确认', async ({draft, expected, cancelled}) => {
  let state: ClientState = {...client.getState(), ready: false, profiles: []};
  const listeners = new Set<() => void>();
  const command = jest.fn(async () => {});
  const pickProfileFile = jest.fn(async () => cancelled ? undefined : {name: 'selected.yaml', content: 'rules: []'});
  const controller: ClientController = {
    getState: () => state, subscribe(listener) {listeners.add(listener); return () => listeners.delete(listener);},
    initialize: async () => {}, command, pickProfileFile,
  };
  const publish = () => ReactTestRenderer.act(async () => {
    state = {...state, ready: true}; listeners.forEach(listener => listener());
  });
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  try {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<NodexApp client={controller} profileDraft={draft} />);
    });
    expect(pickProfileFile).not.toHaveBeenCalled();
    await publish();
    await publish();
    expect(pickProfileFile).toHaveBeenCalledTimes(1);
    expect(pickProfileFile).toHaveBeenCalledWith('resumeProfile');
    const root = tree!.root;
    const field = root.findAllByType(Field).find(item => item.props.label === '订阅名称');
    expect(field?.props.value).toBe(expected);
    expect(command).not.toHaveBeenCalledWith('addProfile', expect.anything());
    const submit = root.findAllByType(Button).find(item => item.props.title === '导入')!;
    expect(submit.props.disabled).toBe(cancelled);
    if (!cancelled) {
      await ReactTestRenderer.act(async () => {await submit.props.onPress();});
      expect(command).toHaveBeenCalledWith('addProfile', {name: expected, content: 'rules: []'});
    } else {
      const choose = root.findAllByType(Button).find(item => item.props.title === '选择文件')!;
      await ReactTestRenderer.act(async () => {await choose.props.onPress();});
      expect(pickProfileFile).toHaveBeenLastCalledWith(undefined, expected);
    }
  } finally {
    await ReactTestRenderer.act(async () => {tree?.unmount();});
  }
});
