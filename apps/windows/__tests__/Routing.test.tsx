import React from 'react';
import {ActivityIndicator, Modal, Switch, View} from 'react-native';
import {act, create, type ReactTestInstance, type ReactTestRenderer} from 'react-test-renderer';
import {GLOBAL_ROUTING_ID, type CustomRoutingNodeGroup, type RemoteRuleProviderDraft, type Resource, type RoutingRule, type RoutingRules} from '@nodex/contracts';
import {Icon} from '../../../packages/ui/src/icons';
import {Button, ButtonGroup, Field, IconButton, Interactive, Label} from '../../../packages/ui/src/primitives';
import {RoutingScreen} from '../../../packages/ui/src/screens/Routing';
import {colorsFor} from '../../../packages/ui/src/theme';
import {WindowDialogHost} from '../../../packages/ui/src/window-dialog';

const mockConfirm = jest.fn<void, [string, string, () => void]>();
const mockRead = jest.fn<Promise<RoutingRules>, [string]>();
const mockSave = jest.fn<Promise<RoutingRules>, [string, RoutingRule[], boolean]>();
const mockRemote = jest.fn<Promise<RoutingRules>, [string, RemoteRuleProviderDraft[], boolean | {addRule: {providerName: string; target: string}}]>();
const mockSaveGroups = jest.fn<Promise<RoutingRules>, [string, readonly CustomRoutingNodeGroup[]]>();
const mockRefresh = jest.fn<Promise<Resource>, [string, string]>();
const mockRefreshAll = jest.fn<Promise<void>, [string]>();
const mockCommand = jest.fn(async () => {});
const mockEditorLeave = jest.fn((_guard: (next: () => void) => void) => () => {});
const mockOpenProfileDocument = jest.fn();
const mockNavigate = jest.fn();
let mockRunning = true;
let mockDownloads: Record<string, string[]> | undefined;
const storedProfiles = [{id: 'selected', name: '订阅 A', revision: 'live'}, {id: 'other', name: '订阅 B', revision: 'inactive'}];
let mockProfiles = storedProfiles;
const mockVisual = {desktop: true, colors: colorsFor(true, true)};
const mockUi = {...mockVisual, confirm: mockConfirm, registerEditorLeave: mockEditorLeave, openProfileDocument: mockOpenProfileDocument, navigate: mockNavigate, client: {
  readRoutingRules: mockRead, saveRoutingRules: mockSave, saveRemoteRuleProviders: mockRemote, refreshRemoteRuleProvider: mockRefresh,
  refreshAllBuiltInRuleProviders: mockRefreshAll,
  saveRoutingNodeGroups: mockSaveGroups, command: mockCommand,
}};
jest.mock('../../../packages/ui/src/context', () => ({
  useVisualUi: () => mockVisual,
  useUiActions: () => mockUi,
  useScopedUi: () => ({...mockUi, state: {activeId: 'selected', mode: 'global', running: mockRunning,
    profiles: mockProfiles, remoteRuleDownloads: mockDownloads}}),
}));

const byDomain: RoutingRule = {id: 'a', type: 'DOMAIN-SUFFIX', value: 'example.com', enabled: true, target: 'DIRECT'};
const byIP: RoutingRule = {id: 'b', type: 'IP-CIDR', value: '198.51.100.0/24', enabled: true, target: 'PROXY', noResolve: true};
const source: RoutingRules = {rules: [byDomain, byIP], targets: ['DIRECT', 'PROXY', 'REJECT', '普通节点'],
  policyTargets: ['DIRECT', 'PROXY', 'REJECT'], providers: ['apple-services'], subscriptionRules: ['MATCH,PROXY']};

async function openChoice(root: ReactTestInstance, label: string) {
  const views = root.findAllByType(View);
  await act(async () => {
    views.find(view => view.props.testID === 'dialog-menu-host')!.props.onLayout({nativeEvent: {layout: {width: 550, height: 480}}});
    views.find(view => view.props.testID === `dialog-choice-${label}`)!.props.onLayout({nativeEvent: {layout: {x: 20, y: 120, width: 510, height: 64}}});
    root.findAllByType(Interactive).find(button => button.props.accessibilityLabel === label)!.props.onPress();
  });
}

test.each([
  {title: '新增规则', choice: '匹配类型', field: '匹配内容', action: '取消'},
  {title: '编辑规则', choice: '匹配类型', field: '匹配内容', action: '关闭弹窗'},
  {title: '新增远程规则集', choice: '规则类型', field: '下载 URL', action: '取消'},
  {title: '编辑远程规则集', choice: '规则类型', field: '下载 URL', action: '关闭弹窗'},
])('$title 点击标题或底部空白收起下拉，拖动后仍能一次$action', async ({title, choice, field, action}) => {
  mockRead.mockReset().mockResolvedValue({...source, remoteProviders: [{name: 'video', url: 'https://example.com/video.yaml',
    behavior: 'domain', format: 'yaml', interval: 86400}]});
  mockSave.mockClear();
  mockRemote.mockClear();
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<WindowDialogHost><RoutingScreen /></WindowDialogHost>);});
    const root = tree!.root;
    const button = (label: string) => root.findAllByType(Interactive).find(item => item.props.accessibilityLabel === label)!;
    const dialog = () => root.findAllByType(View).find(view => view.props.testID === 'windows-rule-dialog');
    if (title.includes('远程')) await act(async () => {button('远程规则').props.onPress();});
    const open = () => button(title === '编辑规则' ? '编辑 域名后缀 example.com' : title === '编辑远程规则集' ? '编辑 video' : title).props.onPress();
    await act(async () => {open();});
    expect(dialog()).toBeDefined();
    expect(root.findAllByType(Modal)).toHaveLength(0);
    const input = dialog()!.findAllByType(Field).find(item => item.props.label === field)!;
    await act(async () => {input.props.onChangeText('fixture');});
    await openChoice(root, choice);
    expect(button('关闭下拉菜单')).toBeDefined();
    const layer = dialog()!;
    const titleBar = layer.findAllByType(View).find(view => view.props.testID === 'windows-rule-dialog-title')!;
    const card = layer.findAllByType(View).find(view => view.props.testID === 'windows-rule-dialog-card')!;
    const pointer = (clientX: number, clientY: number, button = 0, buttons = 1) => ({
      nativeEvent: {clientX, clientY, button, buttons, pointerType: 'mouse', pointerId: 1},
    });
    const position = () => {
      const {left, top, transform} = card.props.style;
      return [left + transform[0].translateX, top + transform[1].translateY];
    };
    await act(async () => {
      layer.props.onLayout({nativeEvent: {layout: {width: 1000, height: 700}}});
      card.props.onLayout({nativeEvent: {layout: {width: 560, height: 480}}});
      layer.findAllByType(Interactive).find(area => area.props.testID === 'dialog-menu-dismiss-footer')!.props.onPress();
    });
    expect(button(choice).props.accessibilityState.expanded).toBe(false);
    expect(dialog()?.findAllByType(Field).find(item => item.props.label === field)?.props.value).toBe('fixture');
    await openChoice(root, choice);
    await act(async () => {layer.props.onKeyDown({nativeEvent: {key: 'Escape'}});});
    expect(button(choice).props.accessibilityState.expanded).toBe(false);
    expect(dialog()).toBeDefined();
    await openChoice(root, choice);
    await act(async () => {
      titleBar.props.onPointerDown(pointer(300, 130, 2, 2));
      layer.props.onPointerMove(pointer(500, 400, 2, 2));
    });
    expect(position()).toEqual([0, 0]);
    expect(button(choice).props.accessibilityState.expanded).toBe(true);
    await act(async () => {
      titleBar.props.onPointerDown(pointer(300, 130));
      layer.props.onPointerUp(pointer(300, 130, 0, 0));
    });
    expect(position()).toEqual([0, 0]);
    expect(button(choice).props.accessibilityState.expanded).toBe(false);
    await openChoice(root, choice);
    await act(async () => {
      titleBar.props.onPointerDown(pointer(300, 130));
      layer.props.onPointerMove(pointer(380, 155));
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    });
    expect(position()).toEqual([80, 25]);
    expect(button(choice).props.accessibilityState.expanded).toBe(false);
    await act(async () => {
      layer.props.onPointerMove(pointer(990, 5));
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    });
    expect(position()).toEqual([212, -66]);
    await act(async () => {
      layer.props.onPointerUp(pointer(990, 5, 0, 0));
      layer.props.onPointerMove(pointer(500, 500));
    });
    expect(position()).toEqual([212, -66]);
    await openChoice(root, choice);
    expect(button(choice).props.accessibilityState.expanded).toBe(true);
    const closeButton = button(action);
    expect(closeButton).toBeDefined();
    await act(async () => {closeButton.props.onPress();});
    expect(dialog()).toBeUndefined();
    expect(root.findAllByType(View).some(view => view.props.testID === 'dialog-menu-host')).toBe(false);
    expect(mockSave).not.toHaveBeenCalled();
    expect(mockRemote).not.toHaveBeenCalled();
    await act(async () => {open();});
    expect(dialog()).toBeDefined();
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('启用和排序自动应用，不弹重连确认，并能查看最终规则', async () => {
  mockRead.mockReset().mockResolvedValue(source);
  mockSave.mockReset().mockImplementation(async (_profile, rules) => ({...source, rules, finalRules: [
    ...rules.filter(rule => rule.enabled).map(rule => ({id: rule.id, raw: [rule.type, rule.value, rule.target, rule.noResolve && 'no-resolve'].filter(Boolean).join(','),
      enabled: true, source: '本地' as const})), {id: 'match', raw: 'MATCH,PROXY', enabled: true, source: '订阅' as const},
  ]}));
  mockConfirm.mockClear();
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<RoutingScreen />);});
    const root = tree!.root;
    const control = (label: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label);
    const labels = () => root.findAllByType(Label).map(node => node.props.children);
    const findButton = (title: string) => root.findAllByType(Button).find(node => node.props.title === title);
    expect(mockRead).toHaveBeenLastCalledWith('selected');
    expect(labels()).not.toContain('切到规则模式后才会匹配路由规则。');
    await act(async () => {
      root.findAllByType(Switch).find(node => node.props.accessibilityLabel.includes('example.com'))?.props.onValueChange(false);
    });
    const disabled = {...byDomain, enabled: false};
    expect(mockSave).toHaveBeenLastCalledWith('selected', [disabled, byIP], true);
    expect(root.findAllByType(Switch).find(node => node.props.accessibilityLabel.includes('example.com'))?.props.value).toBe(false);
    expect(mockConfirm).not.toHaveBeenCalled();
    await act(async () => {
      root.findAllByType(IconButton).find(node => node.props.label.startsWith('上移 IPv4'))?.props.onPress();
    });
    expect(mockSave).toHaveBeenLastCalledWith('selected', [byIP, disabled], true);
    await act(async () => {control('最终规则')?.props.onPress();});
    const preview = labels();
    expect(preview).not.toContain('切到规则模式后才会匹配路由规则。');
    const rendered = preview.indexOf('IP-CIDR,198.51.100.0/24,PROXY,no-resolve');
    expect(rendered).toBeGreaterThanOrEqual(0);
    expect(preview.indexOf('MATCH,PROXY')).toBeGreaterThan(rendered);
    expect(preview).not.toContain('DOMAIN-SUFFIX,example.com,DIRECT');
    expect(findButton('保存规则')).toBeUndefined();
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('规则集编辑器使用订阅声明的规则集及可用出口', async () => {
  mockRead.mockReset().mockResolvedValue({...source, rules: []});
  mockSave.mockReset().mockImplementation(async (_profile, rules) => ({...source, rules}));
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<RoutingScreen />);});
    const root = tree!.root;
    const control = (label: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label);
    const findButton = (title: string) => root.findAllByType(Button).find(node => node.props.title === title);
    await act(async () => {findButton('新增规则')?.props.onPress();});
    const field = root.findAllByType(Field).find(node => node.props.label === '匹配内容');
    expect(field).toBeDefined();
    expect(control('匹配类型')?.findByType(Icon).props.name).toBe('chevronDown');
    await openChoice(root, '匹配类型');
    expect(control('匹配类型')?.findByType(Icon).props.name).toBe('chevronUp');
    const dismiss = () => control('关闭下拉菜单');
    await act(async () => {dismiss()!.props.onPress();});
    expect(control('匹配类型')?.findByType(Icon).props.name).toBe('chevronDown');
    expect(root.findAllByType(Modal)).toHaveLength(1);
    await openChoice(root, '匹配类型');
    const header = root.findAllByType(Interactive).find(area => area.props.testID === 'dialog-menu-dismiss-header')!;
    await act(async () => {header.props.onPress();});
    expect(control('匹配类型')?.props.accessibilityState.expanded).toBe(false);
    expect(root.findAllByType(Modal)).toHaveLength(1);
    await openChoice(root, '匹配类型');
    await act(async () => {control('规则集')?.props.onPress();});
    expect(control('匹配类型')?.findByType(Icon).props.name).toBe('chevronDown');
    expect(findButton('确定')?.props.disabled).toBe(true);
    await openChoice(root, '规则集名称');
    await act(async () => {control('apple-services')?.props.onPress();});
    const noResolve = root.findAllByType(Switch).find(node => node.props.accessibilityLabel === '仅匹配已知 IP');
    expect(noResolve).toBeDefined();
    await act(async () => {noResolve?.props.onValueChange(true);});
    await openChoice(root, '转发到');
    expect(control('普通节点')).toBeUndefined();
    expect(control('PROXY')).toBeDefined();
    await act(async () => {control('REJECT')?.props.onPress();});
    expect(findButton('确定')?.props.disabled).toBe(false);
    expect(mockSave).not.toHaveBeenCalled();
    await openChoice(root, '转发到');
    expect(dismiss()).toBeDefined();
    await act(async () => {findButton('确定')?.props.onPress();});
    expect(dismiss()).toBeUndefined();
    expect(mockSave).toHaveBeenLastCalledWith('selected', [expect.objectContaining({
      type: 'RULE-SET', value: 'apple-services', target: 'REJECT', enabled: true, noResolve: true,
    })], true);
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('规则保存失败保持生效状态，重试提交原改动', async () => {
  mockRead.mockReset().mockResolvedValue(source);
  mockSave.mockReset().mockRejectedValueOnce(new Error('暂时无法保存')).mockImplementation(async (_profile, rules) => ({...source, rules}));
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<RoutingScreen />);});
    const root = tree!.root;
    const switchFor = () => root.findAllByType(Switch).find(node => node.props.accessibilityLabel.includes('example.com'));
    await act(async () => {switchFor()?.props.onValueChange(false);});
    expect(switchFor()?.props.value).toBe(true);
    const retry = root.findAllByType(Button).find(node => node.props.title === '重试');
    expect(retry).toBeDefined();
    await act(async () => {retry?.props.onPress();});
    expect(mockSave).toHaveBeenCalledTimes(2);
    expect(mockSave.mock.calls[1]).toEqual(mockSave.mock.calls[0]);
    expect(switchFor()?.props.value).toBe(false);
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('粘贴远程链接自动识别，下载中可以离开和切换菜单，进度只在规则内容中显示', async () => {
  const downloaded = {id: 'rule:domains', name: 'domains', kind: 'rule' as const, vehicleType: 'HTTP', count: 4, size: 10,
    updatedAt: '2026-11-22T01:02:00Z', updating: false, canUpdate: true};
  mockRead.mockReset().mockResolvedValue(source);
  let finish: (() => void) | undefined;
  mockRemote.mockReset().mockImplementation((_profile, items) => new Promise(resolve => {
    finish = () => resolve({...source, remoteProviders: items.map(item => ({...item, behavior: 'domain', format: 'text'}))});
  }));
  mockRefresh.mockReset().mockResolvedValue(downloaded);
  mockEditorLeave.mockClear();
  mockOpenProfileDocument.mockClear();
  mockRunning = false;
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<RoutingScreen />);});
    const root = tree!.root;
    const button = (title: string) => root.findAllByType(Button).find(node => node.props.title === title);
    const tab = (label: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label);
    const field = (label: string) => root.findAllByType(Field).find(node => node.props.label === label);
    const spinner = () => button('新增远程规则集')?.findAllByType(ActivityIndicator)[0];
    const groups = root.findByType(ButtonGroup);
    expect(groups.props.options.map((item: {label: string}) => item.label)).toEqual(['配置规则', '远程规则', '节点组', '最终规则', '追踪']);
    await act(async () => {tab('远程规则')?.props.onPress();});
    await act(async () => {button('新增远程规则集')?.props.onPress();});
    expect(tab('规则类型')?.props.accessibilityValue.text).toBe('自动识别');
    expect(tab('文件格式')).toBeUndefined();
    await act(async () => {field('下载 URL')?.props.onChangeText('https://example.com/domains.list?token=fixture');});
    expect(field('规则集名称')?.props.placeholder).toBe('domains');
    await openChoice(root, '规则类型');
    expect(tab('规则类型')?.props.accessibilityState.expanded).toBe(true);
    await act(async () => {button('取消')!.props.onPress();});
    expect(root.findAllByType(Modal)).toHaveLength(0);
    expect(mockRemote).not.toHaveBeenCalled();
    await act(async () => {button('新增远程规则集')?.props.onPress();});
    await act(async () => {field('下载 URL')?.props.onChangeText('https://example.com/domains.list?token=fixture');});
    await openChoice(root, '规则类型');
    await act(async () => {button('确定')?.props.onPress();});
    expect(mockRemote).toHaveBeenCalledWith('selected', [{name: 'domains', behavior: 'classical', format: 'yaml', detect: true,
      interval: 86400, url: 'https://example.com/domains.list?token=fixture'}], true);
    expect(spinner()).toBeDefined();
    expect(groups.findAllByType(ActivityIndicator)).toHaveLength(0);
    const next = jest.fn();
    mockEditorLeave.mock.lastCall?.[0](next);
    expect(next).toHaveBeenCalled();
    await act(async () => {button('全局覆写')?.props.onPress();});
    expect(mockOpenProfileDocument).toHaveBeenCalledWith('global-override', 'globalOverride');
    await act(async () => {tab('配置规则')?.props.onPress();});
    expect(spinner()).toBeUndefined();
    await act(async () => {tab('远程规则')?.props.onPress();});
    expect(spinner()).toBeDefined();
    await act(async () => {finish?.();});
    expect(spinner()).toBeUndefined();
    const update = root.findAllByType(IconButton).find(node => node.props.label === '手动更新 domains');
    expect(update).toBeDefined();
    expect(update?.props.disabled).toBe(false);
    await act(async () => {update?.props.onPress();});
    expect(mockRefresh).toHaveBeenCalledWith('selected', 'domains');
    const labels = root.findAllByType(Label).map(node => node.props.children);
    expect(labels).toContainEqual(expect.stringContaining('4 条 · 更新于'));
    expect(labels).not.toContainEqual(expect.stringContaining('token=fixture'));
  } finally {
    mockRunning = true;
    if (tree) await act(async () => tree?.unmount());
  }
});

test('远程规则集按上游标识找到后续页的中文名称，全部更新始终使用当前订阅', async () => {
  const catalog = Array.from({length: 51}, (_, i) => ({name: 'set-' + i, title: '服务 ' + i, category: '域名', count: 0}));
  const site = {name: 'nodex-bett-geosite-geolocation-!cn', title: '中国大陆以外的网站', tag: 'GEOSITE:geolocation-!cn', category: '域名', count: 0};
  mockRead.mockReset().mockResolvedValue({...source, builtInProviders: [...catalog, site]});
  mockRefreshAll.mockReset().mockResolvedValue();
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<RoutingScreen />);});
    const root = tree!.root;
    const control = (label: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label)!;
    await act(async () => {control('远程规则').props.onPress();});
    await act(async () => {control('下一页').props.onPress();});
    await act(async () => {root.findAllByType(Field).find(field => field.props.placeholder === '搜索规则集名称或标签')!.props.onChangeText(site.tag);});
    expect(root.findAllByType(Label).map(node => node.props.children)).toContain(site.title);
    expect(root.findAllByType(Label).map(node => node.props.children)).not.toContain(site.tag);
    await act(async () => {control('全部更新内置规则集').props.onPress();});
    expect(mockRefreshAll).toHaveBeenCalledWith('selected');
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('仅正在更新的规则集显示按钮转圈，其他规则、查看和新增继续可用', async () => {
  const builtIn = {name: 'nodex-bett-geosite-openai', title: 'OpenAI', category: '域名', count: 0};
  const remote = {name: '自订', url: 'https://example.com/set.yaml', behavior: 'domain', format: 'yaml', interval: 0} as const;
  mockRead.mockReset().mockResolvedValue({...source, remoteProviders: [remote], builtInProviders: [builtIn]});
  mockDownloads = {selected: [builtIn.name]};
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<RoutingScreen />);});
    const root = tree!.root;
    await act(async () => {root.findAllByType(Interactive).find(item => item.props.accessibilityLabel === '远程规则')!.props.onPress();});
    const icon = (label: string) => root.findAllByType(IconButton).find(item => item.props.label === label)!;
    expect(icon('手动更新 OpenAI').findAllByType(ActivityIndicator)).toHaveLength(1);
    expect(icon('手动更新 自订').findAllByType(ActivityIndicator)).toHaveLength(0);
    expect(root.findAllByType(Button).find(item => item.props.title === '新增远程规则集')!.props.disabled).toBe(false);
    expect(root.findAllByType(ActivityIndicator)).toHaveLength(1);
  } finally {
    mockDownloads = undefined;
    if (tree) await act(async () => tree?.unmount());
  }
});

test('手动输入远程规则地址支持按秒设置更新和重复请求头', async () => {
  mockRead.mockReset().mockResolvedValue(source);
  mockRemote.mockReset().mockImplementation(async (_profile, items) => ({...source, remoteProviders: items}));
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<RoutingScreen />);});
    const root = tree!.root;
    const button = (title: string) => root.findAllByType(Button).find(node => node.props.title === title);
    const field = (label: string) => root.findAllByType(Field).find(node => node.props.label === label);
    const tab = root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === '远程规则');
    await act(async () => {tab?.props.onPress();});
    await act(async () => {button('新增远程规则集')?.props.onPress();});
    const interval = '自动更新间隔（秒，0 为手动）';
    expect(field(interval)?.props.value).toBe('86400');
    expect(button('确定')?.props.disabled).toBe(true);
    await act(async () => {
      field('规则集名称')?.props.onChangeText('待下载配置');
      field('下载 URL')?.props.onChangeText('https://example.com/rules.yaml');
      field(interval)?.props.onChangeText('0');
      field('请求头（可选，每行一个）')?.props.onChangeText('Accept: application/yaml\nAccept: text/plain');
    });
    const control = (label: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label);
    await openChoice(root, '规则类型');
    await act(async () => {control('经典规则（classical）')?.props.onPress();});
    await openChoice(root, '文件格式');
    expect(control('MRS')).toBeUndefined();
    await act(async () => {control('TEXT')?.props.onPress();});
    expect(button('确定')?.props.disabled).toBe(false);
    await act(async () => {button('确定')?.props.onPress();});
    expect(mockRemote).toHaveBeenCalledWith('selected', [{name: '待下载配置', url: 'https://example.com/rules.yaml', behavior: 'classical',
      format: 'text', interval: 0, headers: {accept: ['application/yaml', 'text/plain']}}], true);
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('编辑旧规则时保留已保存的节点出口，但下拉仍只列策略组与系统出口', async () => {
  const original = {...byDomain, target: '普通节点'};
  mockRead.mockReset().mockResolvedValue({...source, rules: [original]});
  mockSave.mockReset().mockImplementation(async (_profile, rules) => ({...source, rules}));
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<RoutingScreen />);});
    const root = tree!.root;
    const control = (label: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label);
    const button = (title: string) => root.findAllByType(Button).find(node => node.props.title === title);
    await act(async () => {control('编辑 域名后缀 example.com')?.props.onPress();});
    expect(control('转发到')?.props.accessibilityValue.text).toBe('普通节点');
    await act(async () => {
      root.findAllByType(Field).find(node => node.props.label === '匹配内容')?.props.onChangeText('changed.example');
    });
    await openChoice(root, '转发到');
    expect(control('普通节点')).toBeUndefined();
    expect(control('PROXY')).toBeDefined();
    await act(async () => {button('确定')?.props.onPress();});
    expect(mockSave).toHaveBeenCalledWith('selected', [{...original, value: 'changed.example'}], true);
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('没有订阅时直接编辑全局规则，并保留两种覆写入口', async () => {
  mockProfiles = [];
  mockOpenProfileDocument.mockClear();
  mockNavigate.mockClear();
  mockRead.mockReset().mockResolvedValue({...source, rules: [], providers: [], targets: ['DIRECT'], policyTargets: ['DIRECT']});
  mockSave.mockReset().mockImplementation(async (_id, rules) => ({...source, rules}));
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<WindowDialogHost><RoutingScreen /></WindowDialogHost>);});
    const root = tree!.root;
    const button = (title: string) => root.findAllByType(Button).find(node => node.props.title === title);
    expect(mockRead).toHaveBeenCalledWith(GLOBAL_ROUTING_ID);
    expect(root.findAllByType(ButtonGroup)).toHaveLength(0);
    await act(async () => {button('新增规则')!.props.onPress();});
    await act(async () => {root.findAllByType(Field).find(node => node.props.label === '匹配内容')!.props.onChangeText('global.test');});
    await act(async () => {button('确定')!.props.onPress();});
    expect(mockSave).toHaveBeenLastCalledWith(GLOBAL_ROUTING_ID, [expect.objectContaining({
      type: 'DOMAIN-SUFFIX', value: 'global.test', target: 'DIRECT', enabled: true,
    })], true);
    await act(async () => {button('全局覆写')!.props.onPress();});
    await act(async () => {button('脚本覆写')!.props.onPress();});
    expect(mockOpenProfileDocument).toHaveBeenCalledWith('global-override', 'globalOverride');
    expect(mockNavigate).toHaveBeenCalledWith('routingScripts');
  } finally {
    mockProfiles = storedProfiles;
    if (tree) await act(async () => tree?.unmount());
  }
});

test('全局规则可排序和筛选，筛选时全选和批量修改不影响隐藏的规则', async () => {
  mockProfiles = [];
  mockRead.mockReset().mockResolvedValue(source);
  mockSave.mockReset().mockImplementation(async (_id, rules) => ({...source, rules}));
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<RoutingScreen />);});
    const root = tree!.root;
    const button = (title: string) => root.findAllByType(Button).find(node => node.props.title === title)!;
    const icon = (title: string) => root.findAllByType(IconButton).find(node => node.props.label.startsWith(title))!;
    const search = () => root.findAllByType(Field).find(node => node.props.placeholder === '搜索规则或出口')!;
    await act(async () => {icon('上移 IPv4').props.onPress();});
    expect(mockSave).toHaveBeenLastCalledWith(GLOBAL_ROUTING_ID, [byIP, byDomain], true);
    await act(async () => {search().props.onChangeText('EXAMPLE');});
    expect(icon('上移 域名后缀').props.disabled).toBe(true);
    expect(root.findAllByType(Switch)).toHaveLength(1);
    await act(async () => {button('多选').props.onPress();});
    await act(async () => {button('全选').props.onPress();});
    await act(async () => {button('停用').props.onPress();});
    expect(mockSave).toHaveBeenLastCalledWith(GLOBAL_ROUTING_ID, [byIP, {...byDomain, enabled: false}], true);
    await act(async () => {search().props.onChangeText('');});
    expect(root.findAllByType(Switch)).toHaveLength(2);
    await act(async () => {icon('移除 域名后缀').props.onPress();});
    expect(mockSave).toHaveBeenLastCalledWith(GLOBAL_ROUTING_ID, [byIP], true);
  } finally {
    mockProfiles = storedProfiles;
    if (tree) await act(async () => tree?.unmount());
  }
});

test('新建规则不再提供复合匹配类型，已有复合规则保留自己的类型', async () => {
  const legacy: RoutingRule = {id: 'legacy-and', type: 'AND', value: '((DOMAIN,example.com),(DST-PORT,443))', enabled: true, target: 'PROXY'};
  mockRead.mockReset().mockResolvedValue({...source, rules: [legacy]});
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<RoutingScreen />);});
    const root = tree!.root;
    const control = (label: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label);
    await act(async () => {control('新增规则')!.props.onPress();});
    await openChoice(root, '匹配类型');
    for (const type of ['同时满足（AND）', '满足任一（OR）', '排除条件（NOT）', '子规则']) expect(control(type)).toBeUndefined();
    await act(async () => {control('取消')!.props.onPress();});
    await act(async () => {control(`编辑 同时满足（AND） ${legacy.value}`)!.props.onPress();});
    expect(control('匹配类型')?.props.accessibilityValue?.text).toBe('同时满足（AND）');
    await openChoice(root, '匹配类型');
    expect(control('同时满足（AND）')).toBeDefined();
    expect(control('满足任一（OR）')).toBeUndefined();
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test('从内置规则集创建规则时显示名称并保存规则集标识', async () => {
  const preset = {name: 'nodex-openai', title: 'OpenAI', category: 'AI', count: 3};
  const snapshot = {...source, rules: [], providers: [...source.providers, preset.name], builtInProviders: [preset]};
  mockRead.mockReset().mockResolvedValue(snapshot);
  mockSave.mockReset().mockImplementation(async (_profile, rules) => ({...snapshot, rules}));
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<RoutingScreen />);});
    const root = tree!.root;
    const control = (label: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label)!;
    await act(async () => {control('远程规则').props.onPress();});
    await act(async () => {control('添加匹配规则').props.onPress();});
    expect(control('匹配类型').props.accessibilityValue.text).toBe('规则集');
    expect(control('规则集名称').props.accessibilityValue.text).toBe('OpenAI');
    await act(async () => {control('确定').props.onPress();});
    expect(mockSave).toHaveBeenCalledWith('selected', [expect.objectContaining({type: 'RULE-SET', value: preset.name, enabled: true})], true);
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});

test.each([
  {layout: '桌面', desktop: true}, {layout: '手机', desktop: false},
])('$layout 布局下订阅节点组只读，自定义组可新增、修改和回显选择方式', async ({desktop}) => {
  mockUi.desktop = mockVisual.desktop = desktop;
  const subscriptionGroup = {source: 'subscription' as const, name: '订阅分组', nodes: ['普通节点']};
  const snapshot = {...source, nodeGroups: [subscriptionGroup], nodeGroupCandidates: ['普通节点']};
  mockRead.mockReset().mockResolvedValue(snapshot);
  mockSaveGroups.mockReset().mockImplementation(async (_profile, groups) => ({...snapshot, nodeGroups: [subscriptionGroup,
    ...groups.map(group => ({...group, source: 'custom' as const}))]}));
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<RoutingScreen />);});
    const root = tree!.root;
    const control = (label: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label)!;
    await act(async () => {control('节点组').props.onPress();});
    expect(control('编辑 订阅分组')).toBeUndefined();
    expect(control('删除 订阅分组')).toBeUndefined();
    await act(async () => {control('查看 订阅分组 的节点').props.onPress();});
    expect(root.findAllByType(Label).map(item => item.props.children)).toContain('普通节点');
    await act(async () => {control('新增节点组').props.onPress();});
    expect(control('手动选择').props.accessibilityState.selected).toBe(true);
    const name = root.findAllByType(Field).find(item => item.props.label === '节点组名称')!;
    await act(async () => {name.props.onChangeText('手动分组'); control('普通节点').props.onPress();});
    expect(control('普通节点').props.accessibilityState.checked).toBe(true);
    await act(async () => {control('确定').props.onPress();});
    expect(mockSaveGroups).toHaveBeenCalledWith('selected', [expect.objectContaining({name: '手动分组', nodes: ['普通节点'], selectionMode: 'manual'})]);
    expect(control('编辑 手动分组')).toBeDefined();
    expect(control('删除 手动分组')).toBeDefined();
    await act(async () => {control('编辑 手动分组').props.onPress();});
    await act(async () => {control('自动选择').props.onPress();});
    expect(control('普通节点').props.accessibilityState.checked).toBe(true);
    await act(async () => {control('确定').props.onPress();});
    expect(mockSaveGroups).toHaveBeenLastCalledWith('selected', [expect.objectContaining({name: '手动分组', nodes: ['普通节点'], selectionMode: 'auto'})]);
    expect(root.findAllByType(Label).map(item => item.props.children)).toContain('自定义 · 自动选择 · 1 项');
    await act(async () => {control('编辑 手动分组').props.onPress();});
    expect(control('自动选择').props.accessibilityState.selected).toBe(true);
    await act(async () => {control('确定').props.onPress();});
    expect(mockSaveGroups).toHaveBeenCalledTimes(2);
    await act(async () => {control('新增节点组').props.onPress();});
    await act(async () => {
      root.findAllByType(Field).find(item => item.props.label === '节点组名称')!.props.onChangeText('另一个组');
      control('自动选择').props.onPress();
      control('普通节点').props.onPress();
    });
    await act(async () => {control('确定').props.onPress();});
    expect(mockSaveGroups).toHaveBeenLastCalledWith('selected', [
      expect.objectContaining({name: '手动分组', selectionMode: 'auto'}),
      expect.objectContaining({name: '另一个组', selectionMode: 'auto'}),
    ]);
  } finally {
    if (tree) await act(async () => tree?.unmount());
    mockUi.desktop = mockVisual.desktop = true;
  }
});

test('远程规则与所选出口使用同一次提交建立引用，本地规则可批量停用', async () => {
  mockRead.mockReset().mockResolvedValue(source);
  mockRemote.mockReset().mockImplementation(async (_profile, remoteProviders) => ({...source, remoteProviders}));
  mockSave.mockReset().mockImplementation(async (_profile, rules) => ({...source, rules}));
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<RoutingScreen />);});
    const root = tree!.root;
    const button = (title: string) => root.findAllByType(Button).find(node => node.props.title === title);
    const control = (label: string) => root.findAllByType(Interactive).find(node => node.props.accessibilityLabel === label);
    await act(async () => {control('远程规则')?.props.onPress();});
    await act(async () => {button('新增远程规则集')?.props.onPress();});
    await act(async () => {root.findAllByType(Field).find(field => field.props.label === '下载 URL')?.props.onChangeText('https://example.com/video.yaml');});
    await act(async () => {root.findAllByType(Switch).find(item => item.props.accessibilityLabel === '同时添加本地匹配规则')?.props.onValueChange(true);});
    await openChoice(root, '转发到');
    await act(async () => {control('PROXY')?.props.onPress();});
    await act(async () => {button('确定')?.props.onPress();});
    expect(mockRemote).toHaveBeenCalledWith('selected', [expect.objectContaining({name: 'video'})], {addRule: {providerName: 'video', target: 'PROXY'}});
    expect(mockSave).not.toHaveBeenCalled();
    await act(async () => {control('配置规则')?.props.onPress();});
    await act(async () => {button('多选')?.props.onPress();});
    await act(async () => {button('全选')?.props.onPress();});
    await act(async () => {button('停用')?.props.onPress();});
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave).toHaveBeenLastCalledWith('selected', source.rules.map(rule => ({...rule, enabled: false})), true);
  } finally {
    if (tree) await act(async () => tree?.unmount());
  }
});
