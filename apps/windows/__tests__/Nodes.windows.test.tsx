import React, {Profiler} from 'react';
import {ActivityIndicator, AppState, Clipboard, FlatList, ScrollView, View, type AppStateStatus} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {INITIAL_CORE, type ClientController, type ClientState, type NodeDiagnosis} from '@nodex/contracts';
import {UiContext, UiVisualContext, type UiContextValue} from '../../../packages/ui/src/context';
import {Icon} from '../../../packages/ui/src/icons';
import {Button, Interactive, Label} from '../../../packages/ui/src/primitives';
import {NodeDiagnosisScreen} from '../../../packages/ui/src/screens/NodeDiagnosis';
import {NodesScreen} from '../../../packages/ui/src/screens/Nodes';
import {colorsFor} from '../../../packages/ui/src/theme';
import {NodexApp} from '../../../packages/ui/src/App';
import {createClient} from '../../../packages/client/src';

test('从节点点击诊断每次发起新请求，结果页隔日恢复前台仍保留原报告', async () => {
  const changes = new Set<(next: AppStateStatus) => void>();
  const appState = jest.spyOn(AppState, 'addEventListener').mockImplementation((type, listener) => {
    if (type === 'change') changes.add(listener);
    return {remove: () => changes.delete(listener)};
  });
  const node = {name: '测试入口', type: 'AnyTLS'};
  const requests: string[] = [];
  const storage = new Map<string, unknown>();
  const client = createClient({async invoke(method, raw) {
    const payload = JSON.parse(raw);
    let data: unknown = {};
    if (method === 'core.snapshot') data = {...INITIAL_CORE, state: 'running', nodes: [node], groups: [],
      revision: 'r1', instanceId: 'test', generation: 1};
    if (method === 'settings.legacy.get') data = {present: false};
    if (method === 'settings.sync') data = {settings: payload.settings, validationLevel: 'structure', requiresReconnect: false};
    if (method === 'storage.get') data = {value: storage.get(payload.key) ?? null};
    if (method === 'storage.set') storage.set(payload.key, payload.value);
    if (method === 'links.poll') data = [];
    if (method === 'core.nodeDiagnosis') {
      requests.push(payload.requestId);
      data = {...node, requestId: payload.requestId, status: 'success', startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(), steps: [{id: 'url_test', status: 'ok', message: 'HTTP 204'}]};
    }
    return JSON.stringify({ok: true, data});
  }}, {pollIntervalMs: 0, autoUpdateIntervalMs: 0});
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {tree = create(<NodexApp client={client} />);});
    const press = (label: string) => tree!.root.findAllByType(Interactive)
      .find(control => control.props.accessibilityLabel === label)!.props.onPress();
    await act(async () => {press('节点');});
    await act(async () => {press('诊断 测试入口');});
    expect(requests).toHaveLength(1);
    const report = client.getState().nodeDiagnosis;
    expect(report?.requestId).toBe(requests[0]);
    await act(async () => {changes.forEach(listener => listener('background'));});
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 86_400_000);
    try {await act(async () => {changes.forEach(listener => listener('active'));});} finally {clock.mockRestore();}
    expect(tree!.root.findAllByType(NodeDiagnosisScreen)).toHaveLength(1);
    expect(client.getState().nodeDiagnosis).toBe(report);
    expect(requests).toHaveLength(1);
    await act(async () => {press('节点');});
    await act(async () => {press('诊断 测试入口');});
    expect(new Set(requests).size).toBe(2);
  } finally {
    await act(async () => {tree?.unmount();});
    appState.mockRestore();
    client.dispose();
  }
});

test.each([
  [true, 'default'], [true, 'compact'], [false, 'default'], [false, 'compact'],
] as const)('桌面端=%s，%s 布局重测时用转圈替换历史延迟和超时，按节点恢复结果', async (desktop, nodeDisplayMode) => {
  const listeners = new Set<() => void>();
  let state: ClientState = {
    ready: true, theme: 'dark', busy: {}, coreObserved: true, profiles: [], nodeDisplayMode,
    core: {...INITIAL_CORE, state: 'running', nodes: [
      {name: '甲', type: 'ss', delay: 32, delayStatus: 'success'},
      {name: '乙', type: 'ss', failed: true, delayStatus: 'failed', delayErrorCode: 'DELAY_TIMEOUT'},
    ]},
    plans: [], orders: [], announcements: [], tutorials: [], tickets: [], resources: [], dnsRecords: [], logs: [],
  };
  const client: ClientController = {
    getState: () => state, command: async () => {}, initialize: async () => {}, pickProfileFile: async () => undefined,
    subscribe: listener => {listeners.add(listener); return () => {listeners.delete(listener);};},
  };
  const noop = () => {};
  const visual = {colors: colorsFor(true, desktop), desktop, desktopPlatform: desktop ? 'windows' as const : undefined};
  const ui: UiContextValue = {
    ...visual, client, contentWidth: desktop ? 1280 : 360, page: 'nodes', nodeGroup: '', setNodeGroup: noop,
    navigate: noop, registerEditorLeave: () => noop, openProfileAccount: noop, openProfileDocument: noop, openProxyChainEditor: noop,
    run: async () => true, confirm: noop, notify: noop, showTooltip: noop, hideTooltip: noop, openMenu: noop,
  };
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      tree = create(<UiContext.Provider value={ui}><UiVisualContext.Provider value={visual}><NodesScreen /></UiVisualContext.Provider></UiContext.Provider>);
    });
    const check = (name: string, text?: string) => {
      const button = tree!.root.findAllByType(Interactive).find(item => item.props.accessibilityLabel === `重新测试 ${name} 延迟`)!;
      expect(button.findAllByType(ActivityIndicator)).toHaveLength(text ? 0 : 1);
      expect(button.findAllByType(Label).map(item => item.props.children)).toEqual(text ? [text] : []);
    };
    check('甲', '32 ms'); check('乙', '超时');
    await act(async () => {
      state = {...state, delayTesting: ['甲', '乙']};
      listeners.forEach(listener => listener());
    });
    check('甲'); check('乙');
    await act(async () => {
      state = {...state, delayTesting: ['乙'], core: {...state.core, nodes: [{...state.core.nodes[0], delay: 18}, state.core.nodes[1]]}};
      listeners.forEach(listener => listener());
    });
    check('甲', '18 ms'); check('乙');
    // 旧内核可能只回传手工链路的出口。切到匹配的配置后，两种链路应展示相同的双端协议。
    const remote = {name: '订阅链路', type: 'Socks5', dialerProxy: 'A', dialerProtocol: 'AnyTLS'};
    const manual = {name: '自建链路', type: 'Socks5'};
    await act(async () => {
      state = {...state, activeProfileId: 'p', profiles: [{id: 'p', kind: 'file', name: 'test', config: '', revision: 'r', createdAt: '',
        proxyChains: [{id: 'local', name: manual.name, firstHop: 'A', exit: 'B', enabled: true}]}],
        profilePreview: {profileId: 'p', revision: 'r', localChainNames: [manual.name], providerPending: false,
          nodes: [remote, {...manual, dialerProxy: 'A', dialerProtocol: 'anytls'}], groups: []},
        core: {...state.core, nodes: [remote, manual], revision: 'r'}};
      listeners.forEach(listener => listener());
    });
    expect(tree!.root.findAllByType(Label).filter(item => item.props.children === 'AnyTLS -> Socks5')).toHaveLength(2);
    const actions = tree!.root.findAllByType(Interactive).map(item => item.props.accessibilityLabel);
    expect(actions).not.toContain('编辑链式代理 订阅链路');
    if (nodeDisplayMode === 'default') expect(actions).toContain('编辑链式代理 自建链路');
  } finally {await act(async () => {tree?.unmount();});}
});

test('宽屏节点页保留整页滚动，测得列表头后计算完整行位置，滚动时抑制悬停提示', async () => {
  jest.useFakeTimers();
  const longName = '🇨🇦 名称超过一行的节点，用于检查悬停提示保留完整的节点名称';
  const nodes = Array.from({length: 80}, (_, index) => ({name: index === 1 ? longName : `节点 ${index + 1}`, type: 'ss'}));
  const groups = [{name: '代理', type: 'Selector', now: nodes[0].name, all: nodes.map(node => node.name)}];
  const listeners = new Set<() => void>();
  let state: ClientState = {
    ready: true, theme: 'dark', busy: {}, coreObserved: true, profiles: [],
    core: {...INITIAL_CORE, state: 'running', nodes, groups},
    plans: [], orders: [], announcements: [], tutorials: [], tickets: [], resources: [], dnsRecords: [], logs: [],
  };
  const client: ClientController = {
    getState: () => state, command: async () => {}, initialize: async () => {}, pickProfileFile: async () => undefined,
    subscribe: listener => {listeners.add(listener); return () => {listeners.delete(listener);};},
  };
  const noop = () => {};
  const run = jest.fn(async () => true);
  const navigate = jest.fn();
  const showTooltip = jest.fn(), hideTooltip = jest.fn();
  const visual = {colors: colorsFor(true, true), desktop: true, desktopPlatform: 'windows' as const};
  const ui: UiContextValue = {
    ...visual, client, contentWidth: 1690, page: 'nodes', nodeGroup: '', setNodeGroup: noop,
    navigate, registerEditorLeave: () => noop, openProfileAccount: noop, openProfileDocument: noop,
    run, confirm: noop, notify: noop, showTooltip, hideTooltip, openMenu: noop,
  };
  const commits = jest.fn();
  let active = true;
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      tree = create(<UiContext.Provider value={ui}><UiVisualContext.Provider value={visual}>
        <Profiler id="nodes" onRender={commits}><NodesScreen scrollPadding={20} isActive={() => active} /></Profiler>
      </UiVisualContext.Provider></UiContext.Provider>);
    });
    const list = tree!.root.findByType(FlatList);
    expect(list.props.numColumns).toBe(6);
    expect(list.props.snapToStart).toBe(false);
    expect(list.props.snapToEnd).toBe(false);
    expect(list.props.contentContainerStyle).toMatchObject({paddingTop: 20, paddingLeft: 20, paddingRight: 32});
    expect(list.props.getItemLayout).toBeUndefined();
    await act(async () => list.props.ListHeaderComponent.props.onLayout({nativeEvent: {layout: {height: 140}}}));
    expect(list.props.getItemLayout(nodes, 0)).toEqual({index: 0, length: 94, offset: 160});
    expect(list.props.getItemLayout(nodes, 13)).toEqual({index: 13, length: 94, offset: 1538});
    expect(list.findAllByType(Interactive).some(control => control.props.accessibilityLabel === '代理')).toBe(true);
    const diagnose = list.findAllByType(Interactive).find(control => control.props.accessibilityLabel === '诊断 节点 1');
    expect(diagnose?.props.style({pressed: false}).height).toBe(21);
    expect(diagnose?.findByType(Icon).props.size).toBe(14);
    await act(async () => {diagnose!.props.onPress();});
    expect(run).toHaveBeenCalledWith('diagnoseNode', {name: '节点 1', profileId: undefined});
    expect(navigate).toHaveBeenCalledWith('nodeDiagnosis', '节点 1');
    expect(list.props.data).toHaveLength(80);
    expect(list.props.initialNumToRender).toBeGreaterThan(2);
    expect(list.props.initialNumToRender * list.props.numColumns).toBeLessThan(nodes.length);
    commits.mockClear();
    await act(async () => {
      state = {...state, busy: {loadLogs: true}, core: {...state.core, up: 999}};
      listeners.forEach(listener => listener());
    });
    expect(commits).not.toHaveBeenCalled();

    const hoverCard = () => tree!.root.findAllByType(View).find(view => view.props.onPointerEnter &&
      view.findAllByType(Interactive).some(control => control.props.accessibilityLabel === longName))!;
    const enter = () => {
      hoverCard().props.onPointerEnter({nativeEvent: {pageX: 40, pageY: 60}});
      act(() => jest.advanceTimersByTime(220));
      expect(showTooltip).toHaveBeenLastCalledWith(expect.any(String), longName, expect.objectContaining({measureInWindow: expect.any(Function)}));
      return showTooltip.mock.lastCall![0];
    };
    const defaultId = enter();
    hoverCard().props.onPointerLeave();
    expect(hideTooltip).toHaveBeenLastCalledWith(defaultId);
    showTooltip.mockClear();
    hoverCard().props.onPointerEnter({nativeEvent: {pageX: 40, pageY: 60}});
    act(() => jest.advanceTimersByTime(100));
    list.props.onScroll();
    act(() => jest.advanceTimersByTime(120));
    expect(showTooltip).not.toHaveBeenCalled();
    expect(hideTooltip).toHaveBeenLastCalledWith();
    hideTooltip.mockClear();
    enter();
    await act(async () => {
      state = {...state, nodeDisplayMode: 'compact'};
      listeners.forEach(listener => listener());
    });
    expect(hideTooltip.mock.calls).toEqual([[defaultId]]);
    const compact = tree!.root.findByType(FlatList);
    expect(compact.props.getItemLayout(nodes, 13)).toEqual({index: 13, length: 38, offset: 719});
    const compactId = enter();
    hoverCard().props.onPointerLeave();
    expect(hideTooltip).toHaveBeenLastCalledWith(compactId);
    showTooltip.mockClear();
    hoverCard().props.onPointerEnter({nativeEvent: {pageX: 40, pageY: 60}});
    active = false;
    act(() => jest.advanceTimersByTime(220));
    expect(showTooltip).not.toHaveBeenCalled();
  } finally {
    await act(async () => {tree?.unmount();});
    jest.useRealTimers();
  }
});

test.each(['URLTest', 'Fallback'])('电脑端可选择 %s 子策略组及其节点', async type => {
  const parent = {name: '月台', type: 'Selector', now: 'all', all: ['all', '栈桥', 'PASS']};
  const child = {name: '栈桥', type, now: '洋流', all: ['洋流', '北岸']};
  const root = {name: 'GLOBAL', type: 'Selector', now: parent.name, all: [parent.name, child.name], source: 'internal' as const};
  const listeners = new Set<() => void>();
  let state: ClientState = {
    ready: true, theme: 'dark', busy: {}, coreObserved: true, profiles: [],
    core: {...INITIAL_CORE, state: 'running', mode: 'global', groups: [root, parent, child],
      nodes: [{name: '洋流', type: 'AnyTLS'}, {name: '北岸', type: 'VLESS'}, {name: 'all', type: 'VLESS'}]},
    plans: [], orders: [], announcements: [], tutorials: [], tickets: [], resources: [], dnsRecords: [], logs: [],
  };
  const noop = () => {};
  const client: ClientController = {
    getState: () => state, command: async () => {}, initialize: async () => {}, pickProfileFile: async () => undefined,
    subscribe: listener => {listeners.add(listener); return () => {listeners.delete(listener);};},
  };
  const publishSelection = (name: string, now: string) => {
    state = {...state, core: {...state.core, groups: state.core.groups.map(group => group.name === name ? {...group, now} : group)}};
    listeners.forEach(listener => listener());
  };
  const run = jest.fn(async (command: string, payload?: Record<string, unknown>) => {
    if (command === 'selectGlobalGroup') publishSelection(root.name, String(payload?.group));
    if (command === 'selectProxy') publishSelection(String(payload?.group), String(payload?.node));
    return true;
  });
  const visual = {colors: colorsFor(true, true), desktop: true, desktopPlatform: 'windows' as const};
  const ui: UiContextValue = {
    ...visual, client, contentWidth: 1280, page: 'nodes', nodeGroup: parent.name, setNodeGroup: noop, navigate: noop,
    registerEditorLeave: () => noop, openProfileAccount: noop, openProfileDocument: noop, openProxyChainEditor: noop,
    run, confirm: noop, notify: noop, showTooltip: noop, hideTooltip: noop, openMenu: noop,
  };
  let tree: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      tree = create(<UiContext.Provider value={ui}><UiVisualContext.Provider value={visual}><NodesScreen /></UiVisualContext.Provider></UiContext.Provider>);
    });
    const list = tree!.root.findByType(FlatList);
    expect(list.props.data.map((member: {name: string; kind: string}) => [member.name, member.kind]))
      .toEqual([['all', 'node'], ['栈桥', 'group'], ['PASS', 'builtin']]);
    const controls = list.findAllByType(Interactive);
    expect(controls.some(control => control.props.accessibilityLabel === `诊断 ${child.name}`)).toBe(false);
    const childChoice = controls.find(control => control.props.accessibilityLabel === child.name);
    expect(childChoice).toBeDefined();
    const title = childChoice!.parent!.findAllByType(Label).find(label => label.props.children === child.name)!;
    const icon = childChoice!.parent!.findAllByType(Icon).find(item => item.props.name === 'nodes');
    expect(icon?.parent?.props.style).toMatchObject({height: title.props.size * 1.5, justifyContent: 'center'});
    await act(async () => childChoice!.props.onPress());
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('selectProxy', {group: parent.name, node: child.name, globalGroup: true});
    await act(async () => controls.find(control => control.props.accessibilityLabel === '重新测试 all 延迟')!.props.onPress());
    expect(run).toHaveBeenLastCalledWith('testDelay', {node: 'all', all: false});

    const button = (label: string) => tree!.root.findAllByType(Interactive).find(control => control.props.accessibilityLabel === label)!;
    await act(async () => button(child.name).props.onPress());
    expect(run).toHaveBeenLastCalledWith('selectGlobalGroup', {group: child.name});
    expect(tree!.root.findByType(FlatList).props.data.map((member: {name: string}) => member.name)).toEqual(child.all);
    run.mockClear();
    await act(async () => button('北岸').props.onPress());
    expect(run.mock.calls).toEqual([['selectProxy', {group: child.name, node: '北岸', globalGroup: true}]]);
    expect(button('北岸，当前节点').props.accessibilityState.selected).toBe(true);

    // 后续内核报告自动切换时，选中样式仍反映实际出口。
    await act(async () => publishSelection(child.name, '洋流'));
    expect(button('洋流，当前节点').props.accessibilityState.selected).toBe(true);
    expect(button('北岸').props.accessibilityState.selected).toBe(false);
    expect(state.core.groups[0].now).toBe(child.name);
  } finally {
    await act(async () => {tree?.unmount();});
  }
});

test('节点诊断先展示整组 DNS 应答，连接结果与独立 DNS 核对不会混入数量', async () => {
  const startedAt = '2026-11-24T01:05:29Z';
  const report: NodeDiagnosis = {name: 'AnyTLS 测试节点', type: 'AnyTLS', status: 'running', startedAt, steps: []};
  const addresses = ['192.0.2.10', '192.0.2.11', '192.0.2.12', '2001:db8::1', '2001:db8::2'];
  const dns: NodeDiagnosis['steps'][number] = {
    id: 'entry_dns', status: 'ok', message: '入口 DNS 已完成', addresses,
    resolution: {source: 'resolver', addresses, domain: 'entry.example', resolvers: [
      {upstream: 'dns-a', answers: [{address: '192.0.2.10', ttl: 10}, {address: '192.0.2.11', ttl: 12}]},
      {upstream: 'dns-b', answers: [{address: '192.0.2.10', ttl: 55}, {address: '2001:db8::1'}]},
    ]},
    reference: {checkedAt: startedAt, addresses: ['203.0.113.55'], upstreams: {'203.0.113.55': 'https://dns.example/dns-query'}},
  };
  const connect: NodeDiagnosis['steps'][number] = {
    id: 'entry_connect', status: 'ok', message: '拨号完成', actualAddress: '192.0.2.11:443', observedAddress: '192.0.2.11:443',
    connectionAttempts: [
      {address: '192.0.2.10:443', network: 'tcp', status: 'failed', waitUs: 31222},
      {address: '192.0.2.11:443', network: 'tcp', status: 'selected', firstResponse: true, delayUs: 8121},
    ],
  };
  const listeners = new Set<() => void>();
  let state: ClientState = {
    ready: true, theme: 'dark', busy: {}, profiles: [], core: INITIAL_CORE,
    plans: [], orders: [], announcements: [], tutorials: [], tickets: [], resources: [], dnsRecords: [], logs: [],
    nodeDiagnosisTarget: report.name, nodeDiagnosisLoading: true, nodeDiagnosis: {...report, steps: [{...dns, status: 'running',
      message: '正在查询', addresses: undefined, resolution: undefined, reference: undefined}]},
  };
  const client: ClientController = {
    getState: () => state, command: async () => {}, initialize: async () => {}, pickProfileFile: async () => undefined,
    subscribe: listener => {listeners.add(listener); return () => {listeners.delete(listener);};},
  };
  const noop = () => {};
  const visual = {colors: colorsFor(true, true), desktop: true, desktopPlatform: 'windows' as const};
  const ui: UiContextValue = {
    ...visual, client, contentWidth: 1000, page: 'nodeDiagnosis', nodeGroup: '', setNodeGroup: noop,
    navigate: noop, registerEditorLeave: () => noop, openProfileAccount: noop, openProfileDocument: noop, openProxyChainEditor: noop,
    run: async () => true, confirm: noop, notify: noop, showTooltip: noop, hideTooltip: noop, openMenu: noop,
  };
  const clipboard = jest.spyOn(Clipboard, 'setString').mockImplementation(noop);
  let tree: ReactTestRenderer | undefined;
  const labels = () => tree!.root.findAllByType(Label).map(label => [label.props.children].flat().join(''));
  const publish = (next: NodeDiagnosis) => act(async () => {
    state = {...state, nodeDiagnosis: next, nodeDiagnosisLoading: next.status === 'running'};
    listeners.forEach(listener => listener());
  });
  try {
    await act(async () => {
      tree = create(<UiContext.Provider value={ui}><UiVisualContext.Provider value={visual}>
        <NodeDiagnosisScreen />
      </UiVisualContext.Provider></UiContext.Provider>);
    });
    expect(labels()).toContain('1. 入口 DNS');
    expect(labels()).not.toContain('2. 入口连接');
    await publish({...report, steps: [dns]});
    expect(labels()).toContain('去重后的解析地址 · 5 个');
    expect(labels()).toContain('入口域名：entry.example');
    const resolverCards = tree!.root.findAllByType(View).filter(view => view.props.testID === 'entry-dns-resolver');
    const resolverLabels = resolverCards.map(card => card.findAllByType(Label).map(label => label.props.children));
    expect(resolverLabels).toEqual([
      ['dns-a', '192.0.2.10', 'TTL 10 s', '192.0.2.11', 'TTL 12 s'],
      ['dns-b', '192.0.2.10', 'TTL 55 s', '2001:db8::1', 'TTL 未提供'],
      ['https://dns.example/dns-query', '203.0.113.55'],
    ]);
    expect(labels()).toContain(addresses.join('\n'));
    expect(labels()).toContain('独立 DNS 核对 · 1 个');
    expect(labels()).not.toContain('2. 入口连接');
    expect(labels()).not.toContain('本次拨号的 DNS 应答');
    const tls: NodeDiagnosis['steps'][number] = {id: 'node_tls', status: 'ok', message: '完成握手', handshakeAddress: '192.0.2.11:443'};
    await publish({...report, steps: [dns, connect, tls], status: 'success', finishedAt: startedAt});
    expect(labels()).toContain('2. 入口连接');
    expect(labels()).toContain('实际连接 192.0.2.11:443');
    expect(labels()).toContain('握手对端 IP：192.0.2.11:443');
    expect(labels()).toContain('最先响应');
    expect(labels()).toContain('连接失败');
    expect(labels()).toContain('TCP 建连耗时 8.121 ms');
    expect(labels()).toContain('未收到响应，超时前等待 31.222 ms');
    const details = tree!.root.findByType(ScrollView);
    expect(details.findAllByType(Label).some(label => label.props.children === report.name)).toBe(false);
    expect(details.findAllByType(Button).some(button => button.props.title === '重新诊断')).toBe(false);
    const copy = tree!.root.findAllByType(Button).find(button => button.props.title === '复制诊断结果');
    expect(copy).toBeDefined();
    await act(async () => copy!.props.onPress());
    expect(clipboard).toHaveBeenCalledWith(expect.stringContaining(`去重后的解析地址 · 5 个：${addresses.join('、')}`));
    expect(clipboard).toHaveBeenCalledWith(expect.stringContaining('入口核对地址：203.0.113.55（https://dns.example/dns-query）'));
    expect(clipboard).toHaveBeenCalledWith(expect.stringContaining('连接地址：192.0.2.11:443'));
    expect(clipboard).toHaveBeenCalledWith(expect.stringContaining('握手对端 IP：192.0.2.11:443'));
  } finally {
    await act(async () => {tree?.unmount();});
    clipboard.mockRestore();
  }
});
