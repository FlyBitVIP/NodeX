import assert from 'node:assert/strict';
import test from 'node:test';
import type {ConnectionRecord, NodeSortMode} from '@nodex/contracts';
import {subscriptionAge} from '../src/device-time';
import {bytes, canEditLocalPort, canQueryEgress, canReadRecords, connectionAction, connectionDestination, connectionMatchContext, coreObservationLabel, CORE_LABELS, date, dnsOverride, duration, egressLocation, filterNodes, nodeColumns, nodeGrid, nodeNameParts, nodeDelayAccess, nodeDelayDisplay, nodeDelayFailed, nodePageGroup, nodePageMembers, NODE_SORT_MODES, orderStatus, plainContent, planPeriods, profileGrid, proxyPortSubtitle, record, remaining, selectedSubscriptionGroup, sortNodes, subscriptionGroups, subscriptionUsage, ticketStatus} from '../src/model';

test('未知统计不会伪装成零或无限量', () => {
  assert.equal(bytes(undefined), '—');
  assert.equal(bytes(Number.NaN), '—');
  assert.equal(bytes(-1), '—');
  assert.equal(bytes(0), '0 B');
  assert.equal(remaining(undefined), undefined);
  assert.equal(remaining({id: 'p', name: 'p', kind: 'file', config: '', revision: '', createdAt: '', total: 100}), undefined);
});

test('订阅更新时间按整分钟、整小时和整天显示，在分界处切换单位', () => {
  const value = '2026-11-19T00:00:00.123456789Z';
  const updatedAt = Date.parse('2026-11-19T00:00:00.123Z');
  for (const [age, expected, next] of [
    [-1000, '刚刚', 60_000], [59_999, '刚刚', 60_000],
    [60_000, '更新于1分钟前', 120_000], [3_599_999, '更新于59分钟前', 3_600_000],
    [3_600_000, '更新于1小时前', 7_200_000], [86_399_999, '更新于23小时前', 86_400_000],
    [86_400_000, '更新于1天前', 172_800_000], [300_000_000, '更新于3天前', 345_600_000],
  ] as const) {
    assert.deepEqual(subscriptionAge(value, updatedAt + age), {label: expected, refreshAt: updatedAt + next});
  }
  assert.equal(subscriptionAge('1795046400', 1_795_046_460_000).label, '更新于1分钟前');
  assert.deepEqual(subscriptionAge(undefined, updatedAt), {label: '—'});
});

test('订阅用量累加上下行，超额仅封顶进度，缺失值不绘制进度', () => {
  assert.deepEqual(subscriptionUsage({upload: 1, download: 2, total: 8}), {used: 3, percent: 37.5});
  assert.deepEqual(subscriptionUsage({upload: 0, download: 0, total: 8}), {used: 0, percent: 0});
  assert.deepEqual(subscriptionUsage({upload: 5, download: 10, total: 10}), {used: 15, percent: 100});
  assert.deepEqual(subscriptionUsage({upload: 3, total: 8}), {used: undefined, percent: undefined});
  assert.deepEqual(subscriptionUsage({upload: 1, download: 2}), {used: 3, percent: undefined});
  assert.deepEqual(subscriptionUsage({upload: 1, download: 2, total: 0}), {used: 3, percent: undefined});
});

test('连接状态只按原生状态映射，不按流量或延迟推测', () => {
  assert.equal(CORE_LABELS.running, '已连接');
  assert.equal(CORE_LABELS.starting, '正在连接');
  assert.equal(CORE_LABELS.error, '连接异常');
  assert.equal(duration(undefined, Date.now()), '—');
  assert.equal(duration('invalid', Date.now()), '—');
  assert.equal(duration('2026-01-01T00:00:00Z', Date.parse('2026-01-01T01:02:03Z')), '01:02:03');
});

test('连接同时显示已知域名和目标 IP，任一缺失时仍保留其余地址信息', () => {
  assert.equal(connectionDestination({destination: '203.0.113.8:443', destinationHost: 'target.example', destinationAddress: '203.0.113.8:443'}), 'target.example:443 （203.0.113.8:443）');
  assert.equal(connectionDestination({destination: 'target.example:8443', destinationHost: 'target.example', destinationAddress: '[2001:db8::1]:8443'}), 'target.example:8443 （[2001:db8::1]:8443）');
  assert.equal(connectionDestination({destination: 'target.example:443', destinationHost: 'target.example'}), 'target.example:443');
  assert.equal(connectionDestination({destination: '', destinationHost: 'target.example'}), 'target.example');
  assert.equal(connectionDestination({destination: '203.0.113.8:443', destinationAddress: '203.0.113.8:443'}), '203.0.113.8:443');
});

test('按策略组筛选的纯 IP 连接显示匹配来源，策略名不进入目标地址', () => {
  const row: ConnectionRecord = {
    id: '1', source: '127.0.0.1:50000', process: 'example.exe', destination: '203.0.113.8:443', destinationAddress: '203.0.113.8:443',
    network: 'tcp', inbound: 'Socks5', rule: 'IPCIDR 203.0.113.0/24', chain: 'DemoGroup[香港 | 04]', outbound: '香港 | 04',
    upload: 0, download: 0, startedAt: '2026-11-21T00:00:00Z',
  };
  assert.deepEqual(connectionMatchContext(row, ['demogroup']), [{label: '策略链', value: 'DemoGroup[香港 | 04]'}]);
  assert.deepEqual(connectionMatchContext(row, ['ipcidr', 'example.exe']), [
    {label: '规则', value: row.rule}, {label: '进程', value: row.process},
  ]);
  assert.deepEqual(connectionMatchContext(row, []), []);
  assert.equal(connectionDestination(row), '203.0.113.8:443');
});

test('响应式节点网格有边界，手机默认双列、紧凑模式单列', () => {
  assert.equal(nodeColumns(1500, true), 5);
  assert.equal(nodeColumns(5000, true), 8);
  assert.equal(nodeColumns(100, true), 1);
  assert.equal(nodeColumns(1200, false), 2);
  assert.equal(nodeColumns(1200, false, true), 1);
  assert.equal(nodeColumns(251, false), 1);
  assert.equal(nodeColumns(252, false), 2);
});

test('本地来源丢失时，恢复的运行核心仍提供断开操作', () => {
  assert.equal(connectionAction('running', false), 'stop');
  assert.equal(connectionAction('running', true), 'stop');
  assert.equal(connectionAction('stopped', false), 'profiles');
  assert.equal(connectionAction('stopped', true), 'start');
});

test('本地已恢复但尚未观察核心时不把占位停止状态当成断开或发出启停', () => {
  assert.equal(coreObservationLabel(false, true), '正在读取连接状态');
  assert.equal(coreObservationLabel(false, false, 'RPC 超时'), '连接状态读取失败');
  assert.equal(coreObservationLabel(undefined, false), '连接状态尚未确认');
  assert.equal(coreObservationLabel(true, false), undefined);
  assert.equal(connectionAction('stopped', true, false), 'refreshSnapshot');
  assert.equal(connectionAction('running', false, false), 'refreshSnapshot');
});

test('本地端口偏好无需核心能力快照，四个平台均不假设支持重定向监听', () => {
  for (const platform of ['windows', 'android', 'ios', 'macos']) {
    for (const port of ['mixed', 'http', 'socks'] as const) assert.equal(canEditLocalPort(platform, port), true);
    for (const port of ['redir', 'tproxy'] as const) assert.equal(canEditLocalPort(platform, port), false);
  }
  assert.equal(canEditLocalPort('unknown', 'mixed'), false);
});

test('出口查询缺接口时停止自动请求，恢复能力后可检测且不推断连接状态', () => {
  assert.equal(canQueryEgress('running', 'global', 'GLOBAL'), true);
  assert.equal(canQueryEgress('running', 'direct', undefined), true);
  assert.equal(canQueryEgress('running', 'rule', undefined), true);
  assert.equal(canQueryEgress('running', 'rule', '订阅策略组'), true);
  assert.equal(canQueryEgress('stopped', 'global', 'GLOBAL'), false);
  assert.equal(canQueryEgress('running', 'global', 'GLOBAL', true), false);
  assert.equal(canQueryEgress('running', 'global', 'GLOBAL', false), true);
});

test('出口国家地区只使用真实响应，可翻译国家码但不根据机房代码猜城市', () => {
  assert.equal(egressLocation({countryCode: 'jp'}, code => code === 'JP' ? '日本' : undefined), '日本');
  assert.equal(egressLocation({countryCode: 'JP'}, () => {throw new Error('Intl unavailable');}), 'JP');
  assert.equal(egressLocation({country: '中国香港', region: '中国香港'}), '中国香港');
  assert.equal(egressLocation({country: '日本', region: '东京', city: '新宿'}), '日本 · 东京 · 新宿');
  assert.equal(egressLocation(Object.assign({countryCode: undefined}, {colo: 'NRT'})), '');
  assert.equal(egressLocation(undefined), '');
});

test('停止态只对当前订阅预览开放独立测速，未知和启停过渡均禁止', () => {
  const context = {observed: true, activeProfileId: 'current', previewProfileId: 'current'};
  assert.deepEqual(nodeDelayAccess({...context, state: 'stopped'}), {enabled: true, independent: true});
  assert.equal(nodeDelayAccess({...context, state: 'stopped', observed: false}).enabled, false);
  assert.equal(nodeDelayAccess({...context, state: 'stopped', previewProfileId: 'old'}).enabled, false);
  assert.equal(nodeDelayAccess({...context, state: 'stopped', error: '未读到新状态'}).enabled, false);
  assert.equal(nodeDelayAccess({...context, state: 'stopped', changing: true}).enabled, false);
  assert.equal(nodeDelayAccess({state: 'stopped', observed: true}).enabled, false);
  for (const state of ['starting', 'stopping', 'error'] as const) {
    const access = nodeDelayAccess({...context, state});
    assert.equal(access.enabled, false);
    assert.ok(access.reason);
  }
  assert.deepEqual(nodeDelayAccess({state: 'running', observed: true}), {enabled: true, independent: false});
});

test('节点筛选保留有效订阅组，缺失或失效时只回退首个真实组且不修改选择', () => {
  const groups = [
    {name: 'GLOBAL', type: 'Selector', all: ['A'], now: 'A', source: 'internal' as const},
    {name: '自动选择', type: 'URLTest', all: ['A', 'B'], now: 'A', source: 'subscription' as const},
    {name: '手动选择', type: 'Selector', all: ['A', 'B'], now: 'B', source: 'subscription' as const},
  ];
  const before = JSON.stringify(groups);
  assert.equal(selectedSubscriptionGroup(groups, '手动选择'), groups[2]);
  assert.equal(selectedSubscriptionGroup(groups, ''), groups[1]);
  assert.equal(selectedSubscriptionGroup(groups, '已删除分组'), groups[1]);
  assert.equal(selectedSubscriptionGroup(groups.slice(0, 1), 'GLOBAL'), undefined);
  assert.equal(selectedSubscriptionGroup([], '不存在'), undefined);
  assert.equal(JSON.stringify(groups), before);
});

test('全局节点页显示实际出口原组而不固定自动组，规则页保留浏览选择', () => {
  const manual = {name: '手动', type: 'Selector', now: 'A', all: ['A'], source: 'subscription' as const};
  const auto = {name: '自动', type: 'URLTest', now: 'B', all: ['A', 'B'], source: 'subscription' as const};
  const fallback = {name: '回退', type: 'Fallback', now: 'A', all: ['A', 'B'], source: 'subscription' as const};
  const global = {name: 'GLOBAL', type: 'Selector', now: '自动', all: ['手动', '自动', '回退'], source: 'internal' as const};
  const groups = [global, manual, auto, fallback];
  const before = JSON.stringify(groups);
  assert.equal(nodePageGroup(groups, '手动', true), auto);
  assert.equal(nodePageGroup(groups, '回退', false), fallback);
  assert.equal(nodePageGroup([{...global, now: '回退'}, manual, auto, fallback], '自动', true), fallback);
  assert.equal(JSON.stringify(groups), before);
});

test('全局无原组保留根节点列表，自定义GLOBAL页签不构造自引用', () => {
  const root = {name: 'GLOBAL', type: 'Selector', now: 'A', all: ['A', 'B'], source: 'internal' as const};
  assert.equal(nodePageGroup([root], '', true), root);
  assert.equal(nodePageGroup([root], '', false), undefined);
  assert.equal(nodePageGroup([], '失效组', true), undefined);
  const custom = {...root, now: '自动', all: ['A', '自动'], source: 'subscription' as const};
  const auto = {name: '自动', type: 'URLTest', now: 'A', all: ['A', 'B'], source: 'subscription' as const};
  assert.equal(nodePageGroup([custom, auto], '', true), auto);
  assert.equal(nodePageGroup([custom, auto], 'GLOBAL', true), custom);
  assert.equal(custom.now, '自动');
});

test('节点搜索同时遵循指定策略组，不改变原数组', () => {
  const nodes = [{name: '日本 Tokyo', type: 'VLESS', group: 'A'}, {name: 'Tokyo 2', type: 'AnyTLS', group: 'B'}];
  assert.deepEqual(filterNodes(nodes, 'tokyo', 'A'), [nodes[0]]);
  assert.equal(filterNodes(nodes, 'ANYTLS', '').length, 1);
  assert.equal(nodes.length, 2);
  assert.equal(filterNodes([{name: '日本 Tokyo', type: 'VLESS'}], '', '自动选择', ['日本 Tokyo']).length, 1);
});

test('节点列表按父组声明顺序展示节点、子组及明确引用的内置出口', () => {
  const direct = {name: '山房', type: 'Selector', now: '临河', all: ['临河', 'REJECT-DROP', '秋千', '临河']};
  const child = {name: '临河', type: 'Fallback', now: '杏树', all: ['杏树', '竹屋']};
  const unrelated = {name: '谷仓', type: 'URLTest', now: '秋千', all: ['秋千']};
  const nodes = [{name: '秋千', type: 'ss', delay: 100}, {name: '杏树', type: 'vmess'}, {name: '竹屋', type: 'hysteria2'}];
  const groups = [direct, child, unrelated];
  assert.deepEqual(nodePageMembers(nodes, groups, direct).map(({name, kind}) => [name, kind]),
    [['临河', 'group'], ['REJECT-DROP', 'builtin'], ['秋千', 'node']]);
  assert.deepEqual(nodePageMembers(nodes, groups, child).map(item => item.name), ['杏树', '竹屋']);
});

test('节点默认遵循真实订阅组顺序，名称自然排序，失败节点始终保留', () => {
  const nodes = [{name: '线路 10', type: 'AnyTLS', failed: true}, {name: '线路 2', type: 'AnyTLS'}, {name: '线路 3', type: 'VLESS'}];
  const before = structuredClone(nodes);
  const members = ['线路 2', '线路 10', '线路 2'];
  assert.deepEqual(sortNodes(nodes, 'default', members), [nodes[1], nodes[0], nodes[2]]);
  assert.deepEqual(sortNodes(nodes, 'name').map(item => item.name), ['线路 2', '线路 3', '线路 10']);
  assert.equal(filterNodes(nodes, '', '真实组', members).some(item => item.failed), true);
  assert.deepEqual(nodes, before);
  assert.deepEqual(members, ['线路 2', '线路 10', '线路 2']);
});

test('链式节点在各排序模式中置顶，并按当前模式排列', () => {
  const nodes = [
    {name: '线路 1', type: 'AnyTLS', delay: 10},
    {name: '线路 3', type: 'VLESS', delay: 30},
    {name: '线路 2', type: 'SOCKS5', delay: 40},
    {name: '线路 4', type: 'VLESS', delay: 20},
  ];
  const names = nodes.map(node => node.name);
  const chains = new Map([['线路 2', 'chain-2'], ['线路 3', 'chain-3']]);
  assert.deepEqual(sortNodes(nodes, 'default', names, chains).map(node => node.name), ['线路 3', '线路 2', '线路 1', '线路 4']);
  assert.deepEqual(sortNodes(nodes, 'name', names, chains).map(node => node.name), ['线路 2', '线路 3', '线路 1', '线路 4']);
  assert.deepEqual(sortNodes(nodes, 'delay', names, chains).map(node => node.name), ['线路 3', '线路 2', '线路 1', '线路 4']);
  assert.deepEqual(nodes.map(node => node.name), names);
});

test('延迟排序有效值升序，未测和未执行随后，失败末尾，等值维持原顺序', () => {
  const nodes = [
    {name: '失败 A', type: 'AnyTLS', delay: 1, failed: true},
    {name: '较慢', type: 'AnyTLS', delay: 50},
    {name: '未测速', type: 'AnyTLS'},
    {name: '相同 A', type: 'AnyTLS', delay: 10},
    {name: '未执行', type: 'AnyTLS', delay: 2, delayStatus: 'not_executed' as const},
    {name: '相同 B', type: 'AnyTLS', delay: 10},
    {name: '失败 B', type: 'AnyTLS', delayStatus: 'failed' as const},
    {name: '坏数值', type: 'AnyTLS', delay: Number.NaN},
  ];
  assert.deepEqual(sortNodes(nodes, 'delay').map(item => item.name), ['相同 A', '相同 B', '较慢', '未测速', '未执行', '坏数值', '失败 A', '失败 B']);
  assert.equal(sortNodes(nodes, 'delay').length, nodes.length);
  assert.deepEqual(sortNodes(nodes, 'default'), nodes);
});

test('单击排序图标循环三种顺序，显示无效节点时仍可恢复完整订阅顺序', () => {
  const seen: NodeSortMode[] = [];
  let order: NodeSortMode = 'default';
  for (let i = 0; i < 3; i++) {
    seen.push(order);
    order = NODE_SORT_MODES[order].next;
  }
  assert.deepEqual(seen, ['default', 'name', 'delay']);
  assert.equal(new Set(seen.map(mode => NODE_SORT_MODES[mode].icon)).size, 3);
  assert.equal(order, 'default');
  const nodes = [
    {name: '失败', type: 'VLESS', delayStatus: 'failed' as const}, {name: '旧版失败', type: 'AnyTLS', failed: true},
    {name: '未测速', type: 'TUIC'}, {name: '未执行', type: 'TUIC', delayStatus: 'not_executed' as const, failed: true},
    {name: '已恢复', type: 'AnyTLS', delayStatus: 'success' as const, delay: 0},
  ];
  const members = nodes.map(node => node.name).reverse();
  assert.deepEqual(sortNodes(nodes.filter(node => !nodeDelayFailed(node)), order, members).map(node => node.name), ['已恢复', '未执行', '未测速']);
  assert.deepEqual(sortNodes(nodes, order, members).map(node => node.name), members);
});

test('纯文本内容不保留可执行脚本；展示对象不泄露凭据', () => {
  assert.equal(plainContent('<p>正文</p><script>alert(1)</script><style>body{}</style>'), '正文\n');
  assert.deepEqual(record('token'), {});
  assert.equal(date('invalid'), '—');
});

test('价格只使用服务器已提供且非负的周期，保留免费周期', () => {
  assert.deepEqual(planPeriods({prices: {monthly: 0, yearly: 10000, quarterly: null, onetime: -1}}), [
    {key: 'monthly', label: '月付', price: 0}, {key: 'yearly', label: '年付', price: 10000},
  ]);
  assert.deepEqual(planPeriods({}), []);
});

test('工单和订单采用不同的真实状态枚举，未知状态保持原值', () => {
  assert.equal(orderStatus(1), '开通中');
  assert.equal(orderStatus(3), '已完成');
  assert.equal(orderStatus(4), '状态 4');
  assert.equal(ticketStatus(0), '等待客服回复');
  assert.equal(ticketStatus(2), '已关闭');
});

test('没有明确能力时不把实时连接冒充请求或 DNS 查询记录', () => {
  assert.equal(canReadRecords('connections', {}), true);
  assert.equal(canReadRecords('dns', {}), false);
  assert.equal(canReadRecords('requests', {connections: true}), false);
  assert.equal(canReadRecords('requests', {requestHistory: true}), true);
  assert.equal(canReadRecords('dns', {dnsRecords: true}), true);
  assert.equal(canReadRecords('dns', {dnsHistory: true}), true);
});


test('节点卡片以实际宽度填满，最大化与窄窗均无横向溢出', () => {
  assert.deepEqual(nodeGrid(507, true), {columns: 1, cardWidth: 507});
  assert.deepEqual(nodeGrid(508, true), {columns: 2, cardWidth: 248});
  assert.deepEqual(nodeGrid(1480, true), {columns: 5, cardWidth: 286});
  assert.deepEqual(nodeGrid(1796, true), {columns: 6, cardWidth: 289});
  for (const width of [1, 160, 700, 1232, 1808, 3200]) {
    const grid = nodeGrid(width, true);
    const used = grid.columns * grid.cardWidth + (grid.columns - 1) * 12;
    assert.ok(used <= width);
    assert.ok(width - used < grid.columns);
  }
  for (const width of [284, 324, 354]) {
    const grid = nodeGrid(width, false);
    assert.equal(grid.columns, 2);
    assert.equal(grid.cardWidth * 2 + 12, width);
    assert.deepEqual(nodeGrid(width, false, true), {columns: 1, cardWidth: width});
  }
  assert.equal(nodeGrid(Number.NaN, true).cardWidth, 1);
});

test('DNS 编辑保留未显示字段，留空仅取消对应覆盖，沿用订阅保持 null', () => {
  const original = {'enhanced-mode': 'fake-ip', nameserver: ['https://old.example/dns-query'], fallback: ['1.1.1.1']};
  assert.deepEqual(dnsOverride(original, {nameserver: ' 9.9.9.9\n\nhttps://new.example/dns-query\n', fallback: ''}), {
    'enhanced-mode': 'fake-ip', nameserver: ['9.9.9.9', 'https://new.example/dns-query'],
  });
  assert.deepEqual(original.fallback, ['1.1.1.1']);
  assert.equal(dnsOverride(null, {nameserver: '', fallback: ''}), null);
  assert.throws(() => dnsOverride(null, {nameserver: Array(33).fill('1.1.1.1').join('\n')}), /最多/);
});


test('真实订阅 GLOBAL 可见，虚拟 GLOBAL 不作为普通策略组', () => {
  const internal = {name: 'GLOBAL', type: 'Selector', now: 'DIRECT', all: ['DIRECT'], source: 'internal' as const};
  const real = {...internal, source: 'subscription' as const};
  const regular = {name: '线路选择', type: 'Selector', now: 'A', all: ['A'], source: 'subscription' as const};
  assert.deepEqual(subscriptionGroups([internal, real, regular]), [real, regular]);
  assert.equal(subscriptionGroups([{...internal, source: undefined}]).length, 0);
});


test('实际代理端口展示支持 mixed 关闭、HTTP 和 SOCKS 分离及全关闭', () => {
  const disabled = {mixed: 0, http: 0, socks: 0, redir: 0, tproxy: 0};
  assert.equal(proxyPortSubtitle('systemProxy', {...disabled, mixed: 7890, http: 8080}, 0), 'Mixed 7890');
  assert.equal(proxyPortSubtitle('systemProxy', {...disabled, http: 8080}, 0), 'HTTP 8080');
  assert.equal(proxyPortSubtitle('systemProxy', {...disabled, socks: 1080}, 0), '未启用 HTTP 代理端口');
  assert.equal(proxyPortSubtitle('lan', {...disabled, socks: 1080}, 0), 'SOCKS 1080');
  assert.equal(proxyPortSubtitle('lan', {...disabled, mixed: 7890, http: 8080, socks: 1080}, 0), 'Mixed 7890 · HTTP 8080 · SOCKS 1080');
  assert.equal(proxyPortSubtitle('systemProxy', disabled, 7890), '未启用 HTTP 代理端口');
  assert.equal(proxyPortSubtitle('lan', disabled, 7890), '未启用代理监听端口');
  assert.equal(proxyPortSubtitle('systemProxy', undefined, 9123), '端口 9123');
  assert.equal(proxyPortSubtitle('lan', undefined, 9123), '端口 9123');
});


test('旗帜显示分段保留原始名称与其他 emoji，不改为英文文本', () => {
  const name = '🇯🇵 東京 🚀 / 🇺🇸 US';
  const parts = nodeNameParts(name);
  assert.deepEqual(parts, [{text: '🇯🇵', code: 'JP'}, {text: ' 東京 🚀 / '}, {text: '🇺🇸', code: 'US'}, {text: ' US'}]);
  assert.equal(parts.map(part => part.text).join(''), name);
  assert.deepEqual(nodeNameParts('🚀 普通节点'), [{text: '🚀 普通节点'}]);
});

test('订阅卡片按容器铺满，最多六列，手机单列', () => {
  assert.deepEqual(profileGrid(612, true), {columns: 2, cardWidth: 300});
  assert.deepEqual(profileGrid(1800, true), {columns: 5, cardWidth: 350});
  for (const width of [220, 520, 1040, 1800, 2800]) {
    const {columns, cardWidth} = profileGrid(width, true);
    assert.ok(columns >= 1 && columns <= 6);
    const used = columns * cardWidth + (columns - 1) * 12;
    assert.ok(used <= width && width - used < columns);
  }
  assert.equal(profileGrid(2800, true).columns, 6);
  assert.equal(profileGrid(1200, false).columns, 1);
});


test('节点测速按错误码区分错误与超时；基础设施故障仍可重测且不算作节点不可用', () => {
  const base = {name: '🇨🇦 超时重试专线', type: 'VLESS'};
  assert.deepEqual(nodeDelayDisplay(base), {text: '未测速', tone: 'muted'});
  assert.equal(nodeDelayDisplay({...base, delay: 0}).text, '0 ms');
  assert.deepEqual(nodeDelayDisplay({...base, delay: 299, delayStatus: 'success'}), {text: '299 ms', tone: 'positive'});
  assert.deepEqual(nodeDelayDisplay({...base, delay: 300, delayStatus: 'success'}), {text: '300 ms', tone: 'warning'});
  assert.equal(nodeDelayDisplay({...base, delay: 850}).tone, 'warning');
  assert.equal(nodeDelayDisplay({...base, delayStatus: 'failed', delayErrorCode: 'DELAY_TIMEOUT', error: '等待结束'}).text, '超时');
  assert.equal(nodeDelayDisplay({...base, delayStatus: 'failed', delayErrorCode: 'DELAY_FAILED', error: '节点 超时重试专线 的 TLS 证书错误'}).text, '错误');
  assert.equal(nodeDelayDisplay({...base, failed: true, error: 'context deadline exceeded'}).text, '超时');
  const busy = {...base, delayStatus: 'not_executed' as const, delayErrorCode: 'PREVIEW_BUSY', error: '宿主繁忙'};
  assert.equal(nodeDelayDisplay(busy).text, '错误');
  assert.equal(nodeDelayFailed(busy), false);
  assert.equal(nodeDelayDisplay({...busy, delayErrorCode: 'PREVIEW_RESPONSE_TIMEOUT'}).text, '超时');
});

test('节点列表只为本次测速发生变化的节点创建新卡片对象', () => {
  const nodes = Array.from({length: 1000}, (_, i) => ({name: '节点' + i, type: 'ss', delay: 42}));
  const group = {name: '出口', type: 'Selector', all: nodes.map(node => node.name), now: '节点0'};
  const first = nodePageMembers(nodes, [group], group);
  const second = nodePageMembers(nodes.map((item, i) => i === 5 ? {...item, delay: 17} : item), [group], group);
  assert.equal(first.filter((item, i) => item === second[i]).length, 999);
  assert.equal(second[5].kind === 'node' && second[5].delay, 17);
});
