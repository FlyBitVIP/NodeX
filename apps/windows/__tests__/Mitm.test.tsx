import React from 'react';
import {Clipboard} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import type {MitmCertificate, MitmRecord, MitmStatus} from '@nodex/contracts';
import {Button, Field, IconButton, Interactive, Label, Toggle} from '../../../packages/ui/src/primitives';
import {MitmScreen} from '../../../packages/ui/src/screens/Mitm';
import {colorsFor} from '../../../packages/ui/src/theme';

const mockRead = jest.fn<Promise<MitmStatus>, []>();
const mockConfigure = jest.fn<Promise<MitmStatus>, [readonly string[]]>();
const mockToggle = jest.fn<Promise<MitmStatus>, [boolean]>();
const mockCertificate = jest.fn<Promise<MitmCertificate>, [boolean?]>();
const mockReadRecords = jest.fn<Promise<MitmRecord[]>, []>();
const mockClear = jest.fn<Promise<void>, []>();
const mockCopy = jest.fn<Promise<void>, [string]>();
const mockNotify = jest.fn();
const mockConfirm = jest.fn<void, [string, string, () => void]>();
const mockVisual = {desktop: true, colors: colorsFor(true, true)};
const mockUi = {...mockVisual, desktopPlatform: undefined as string | undefined, notify: mockNotify, confirm: mockConfirm, client: {
  readMitm: mockRead, configureMitm: mockConfigure, setMitmEnabled: mockToggle,
  readMitmCertificate: mockCertificate, readMitmRecords: mockReadRecords, clearMitmRecords: mockClear, copyText: mockCopy,
}};

jest.mock('../../../packages/ui/src/context', () => ({
  useUiActions: () => mockUi,
  useVisualUi: () => mockVisual,
}));

const stopped: MitmStatus = {supported: true, enabled: false, hosts: []};
const certificate: MitmCertificate = {
  notAfter: '2099-01-01T00:00:00Z', fingerprint: '01:23:45', pem: 'PUBLIC CERTIFICATE', path: 'C:/data/Nodex CA.crt',
};

beforeEach(() => {
  jest.resetAllMocks();
  mockUi.desktopPlatform = undefined;
  mockRead.mockResolvedValue(stopped);
});

test('仅允许精确域名，以实际开启状态呈现代理地址和认证操作', async () => {
  const copy = jest.spyOn(Clipboard, 'setString').mockImplementation(() => {});
  let tree: ReactTestRenderer | undefined;
  try {
    const configured = {...stopped, hosts: ['api.example.test:8443']};
    mockConfigure.mockResolvedValue(configured);
    mockCertificate.mockResolvedValue(certificate);
    mockToggle.mockResolvedValue({...configured, enabled: true, proxyAddress: '127.0.0.1:36843', proxyUser: 'nodex', proxyPassword: 'secret',
      certificate: {notAfter: certificate.notAfter, fingerprint: certificate.fingerprint}});
    await act(async () => {tree = create(<MitmScreen />);});
    const root = tree!.root;
    const button = (title: string) => root.findAllByType(Button).find(node => node.props.title === title)!;
    const input = () => root.findByType(Field);
    const toggle = () => root.findByType(Toggle);
    expect(toggle().props.enabled).toBe(false);

    await act(async () => {input().props.onChangeText('*.example.test');});
    await act(async () => {input().props.onSubmitEditing();});
    expect(mockConfigure).not.toHaveBeenCalled();
    await act(async () => {input().props.onChangeText(' API.Example.Test.:8443 ');});
    await act(async () => {button('添加').props.onPress();});
    expect(mockConfigure).toHaveBeenCalledWith(['api.example.test:8443']);
    expect(toggle().props.enabled).toBe(false);
    await act(async () => {button('生成证书').props.onPress();});
    expect(mockCertificate).toHaveBeenLastCalledWith(false);
    expect(toggle().props.enabled).toBe(true);
    await act(async () => {toggle().props.onChange(true);});
    expect(mockToggle).toHaveBeenCalledWith(true);
    expect(toggle().props.value).toBe(true);
    expect(input().props.editable).toBe(false);
    expect(button('更换证书').props.disabled).toBe(true);
    expect(root.findAllByType(Label).some(label => label.props.children === 'secret')).toBe(false);
    await act(async () => {button('复制代理密码').props.onPress();});
    expect(copy).toHaveBeenLastCalledWith('secret');
    await act(async () => {button('复制证书路径').props.onPress();});
    expect(copy).toHaveBeenLastCalledWith(certificate.path);
  } finally {
    if (tree) await act(async () => tree?.unmount());
    copy.mockRestore();
  }
});

test('更换证书和删除请求均要求确认，记录仅展示状态和耗时等摘要', async () => {
  const configured = {...stopped, certificate: {notAfter: certificate.notAfter, fingerprint: certificate.fingerprint}};
  mockRead.mockResolvedValue(configured);
  mockCertificate.mockResolvedValue(certificate);
  mockReadRecords.mockResolvedValueOnce([{id: 1, time: '2026-11-19T07:00:00Z', host: 'api.example.test', method: 'GET', status: 204, durationMs: 125}]);
  mockReadRecords.mockResolvedValue([]);
  mockClear.mockResolvedValue();
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<MitmScreen />);});
    const root = tree!.root;
    const controls = (name: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === name);
    const renew = root.findAllByType(Button).find(node => node.props.title === '更换证书');
    await act(async () => {renew?.props.onPress();});
    expect(mockCertificate).not.toHaveBeenCalled();
    await act(async () => {mockConfirm.mock.calls[0][2]();});
    expect(mockCertificate).toHaveBeenCalledWith(true);
    await act(async () => {controls('请求记录')?.props.onPress();});
    expect(mockReadRecords).toHaveBeenCalledTimes(1);
    expect(root.findAllByType(Label).some(label => label.props.children === 204)).toBe(true);
    const clear = root.findAllByType(IconButton).find(node => node.props.label === '清空请求记录');
    await act(async () => {clear?.props.onPress();});
    expect(mockClear).not.toHaveBeenCalled();
    await act(async () => {mockConfirm.mock.calls[1][2]();});
    expect(mockClear).toHaveBeenCalledTimes(1);
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('不支持的宿主显示真实状态而不提供假开关', async () => {
  mockRead.mockResolvedValue({...stopped, supported: false});
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<MitmScreen />);});
    expect(tree!.root.findAllByType(Toggle)).toHaveLength(0);
    expect(tree!.root.findAllByType(Label).some(label => label.props.children === '当前平台暂未提供 MitM')).toBe(true);
    expect(mockToggle).not.toHaveBeenCalled();
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('Linux 使用桌面宿主剪贴板，并展示工具内信任证书的说明', async () => {
  mockUi.desktopPlatform = 'linux';
  mockCopy.mockResolvedValue();
  mockRead.mockResolvedValue({...stopped, certificate});
  const linuxPath = '/home/test/.local/state/nodex/core/Nodex-HTTPS-Debug-CA.crt';
  mockCertificate.mockResolvedValue({...certificate, path: linuxPath});
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<MitmScreen />);});
    const button = (title: string) => tree!.root.findAllByType(Button).find(node => node.props.title === title)!;
    await act(async () => {button('复制证书路径').props.onPress();});
    expect(mockCopy).toHaveBeenCalledWith(linuxPath);
    await act(async () => {button('查看证书信任说明').props.onPress();});
    expect(tree!.root.findAllByType(Label).some(label =>
      [label.props.children].flat().filter(item => typeof item === 'string').join('').includes('自定义 CA'))).toBe(true);
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});
