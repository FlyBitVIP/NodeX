import assert from 'node:assert/strict';
import test from 'node:test';
import {parse} from 'yaml';
import {DEFAULT_SUBSCRIPTION_USER_AGENT, INITIAL_CORE, type CoreSnapshot, type NativeTransport, type SubscriptionProfile} from '@nodex/contracts';
import {createClient, normalizeLegacyTLSConfig, parseSubscription} from '../src/index';
import {profilePreview} from '../src/preview';

const UUID = '00000000-0000-0000-0000-000000000001';

test('FBoard 通用链接保留 Hysteria2 默认端口、跳跃端口和 VLESS XHTTP 传输', () => {
  const input = [
    'hy2://password@host.invalid?sni=cert.invalid#Default',
    'hysteria2://password@[2001:db8::1]:1443?mport=1443-1553%2C2443&hop-interval=15s&pinSHA256=pinned#Panel',
    'hysteria2://password@host.invalid:443,10443-10445?sni=cert.invalid#Range',
    `vless://${UUID}@host.invalid:443?security=tls&type=xhttp&mode=auto&path=%2Fstream&host=cert.invalid#VLESS`,
  ];
  const result = parseSubscription(input.join('\n'));
  assert.deepEqual(result.warnings, []);
  const [defaultPort, panel, range, vless] = parse(result.config).proxies;
  assert.equal(defaultPort.port, 443);
  assert.equal(panel['hop-interval'], '15');
  assert.equal(panel.ports, '1443-1553,2443');
  assert.equal(panel.fingerprint, 'pinned');
  assert.equal(range.port, 443);
  assert.equal(range.ports, '443,10443-10445');
  assert.equal(vless.network, 'xhttp');
  assert.deepEqual(vless['xhttp-opts'], {path: '/stream', mode: 'auto', host: 'cert.invalid'});
});
const OLD_CONFIG = `proxies:
  - {name: Legacy, type: anytls, server: edge.invalid, port: 443, password: test-only, servername: certificate.invalid}
proxy-groups: [{name: Pick, type: select, proxies: [Legacy]}]
rules: ['MATCH,Pick']
`;

test('预览已核对的 VLESS 原文可直接启动，编辑或覆写遮住的旧 TLS 字段仍会按原文迁移', () => {
  const clean = `# 保留订阅注释\nproxies: [{name: V, type: vless, servername: cert.example}]\n`;
  const timestamp = '2026-01-01T00:00:00Z';
  const profile: SubscriptionProfile = {id: 'test', name: 'test', kind: 'file', revision: '1', config: clean, createdAt: timestamp, updatedAt: timestamp};
  profilePreview(profile);
  assert.deepEqual(normalizeLegacyTLSConfig(clean, profile), {config: clean, changed: false});

  profile.config = OLD_CONFIG;
  assert.equal(normalizeLegacyTLSConfig(profile.config, profile).changed, true);
  profile.customOverride = 'proxies: []';
  assert.equal(profilePreview(profile).nodes.length, 0);
  const migrated = normalizeLegacyTLSConfig(profile.config, profile);
  assert.equal(migrated.changed, true);
  assert.equal(parse(migrated.config).proxies[0].sni, 'certificate.invalid');
});

test('URI 按固定核心的协议标签写 SNI，VMess/VLESS 保留 servername，证书验证不放宽', () => {
  const vmess = 'vmess://' + Buffer.from(JSON.stringify({ps: 'V', add: 'edge.invalid', port: 443, id: UUID, tls: 'tls', sni: 'certificate.invalid'})).toString('base64');
  const cases: Array<[string, string, string]> = [
    ['anytls://test-only@edge.invalid:443?sni=certificate.invalid', 'anytls', 'sni'],
    ['trojan://test-only@edge.invalid:443?peer=certificate.invalid', 'trojan', 'sni'],
    ['hy2://test-only@edge.invalid:443?servername=certificate.invalid', 'hysteria2', 'sni'],
    ['hysteria2://test-only@edge.invalid:443?sni=certificate.invalid', 'hysteria2', 'sni'],
    [`tuic://${UUID}:test-only@edge.invalid:443?sni=certificate.invalid`, 'tuic', 'sni'],
    ['https://user:test-only@edge.invalid:443?peer=certificate.invalid', 'http', 'sni'],
    [`vless://${UUID}@edge.invalid:443?security=tls&sni=certificate.invalid`, 'vless', 'servername'],
    [vmess, 'vmess', 'servername'],
  ];
  for (const [uri, type, field] of cases) {
    const node = parse(parseSubscription(uri).config).proxies[0];
    assert.equal(node.type, type);
    assert.equal(node[field], 'certificate.invalid', type);
    assert.equal(node[field === 'sni' ? 'servername' : 'sni'], undefined, type);
    assert.equal(node['skip-cert-verify'], undefined, `${type} 不得隐式关闭证书验证`);
  }
  assert.equal(parse(parseSubscription('anytls://test-only@edge.invalid:443?sni=certificate.invalid&insecure=1').config).proxies[0]['skip-cert-verify'], true);
});

test('旧 TLS 别名只迁移对应协议，明确 sni 和 VMess/VLESS 不改，迁移幂等', () => {
  const source = `proxies:
  - {name: A, type: anytls, servername: old-a.invalid, skip-cert-verify: false}
  - {name: T, type: trojan, servername: old-t.invalid}
  - {name: H1, type: hysteria, servername: old-h1.invalid}
  - {name: H2, type: hysteria2, servername: old-h2.invalid}
  - {name: U, type: tuic, servername: old-u.invalid}
  - {name: HTTP, type: http, servername: old-http.invalid}
  - {name: Explicit, type: anytls, sni: intended.invalid, servername: ignored.invalid}
  - {name: Empty, type: trojan, sni: '', servername: fallback.invalid}
  - {name: Null, type: anytls, sni: null, servername: fallback.invalid}
  - {name: VM, type: vmess, servername: vm.invalid}
  - {name: VL, type: vless, servername: vl.invalid}
  - {name: SS, type: ss, servername: plugin.invalid}
other: {custom: unchanged}
`;
  const result = normalizeLegacyTLSConfig(source);
  assert.equal(result.changed, true);
  const parsed = parse(result.config);
  for (const node of parsed.proxies.slice(0, 6)) {
    assert.equal(typeof node.sni, 'string'); assert.equal(node.servername, undefined);
  }
  assert.equal(parsed.proxies[0]['skip-cert-verify'], false);
  assert.equal(parsed.proxies[6].sni, 'intended.invalid');
  assert.equal(parsed.proxies[6].servername, 'ignored.invalid');
  assert.equal(parsed.proxies[7].sni, ''); assert.equal(parsed.proxies[8].sni, null);
  for (const node of parsed.proxies.slice(9)) {assert.equal(typeof node.servername, 'string'); assert.equal(node.sni, undefined);}
  assert.deepEqual(parsed.other, {custom: 'unchanged'});
  assert.deepEqual(normalizeLegacyTLSConfig(result.config), {config: result.config, changed: false});
  const correct = '# 保留原文及注释\nproxies: [{type: vless, servername: intended.invalid}]\n';
  assert.deepEqual(normalizeLegacyTLSConfig(correct), {config: correct, changed: false});
});

test('新导入 YAML 和 inline provider 的旧别名也规范化，不改其他 transport 配置', () => {
  const source = OLD_CONFIG + `proxy-providers:
  inline:
    type: inline
    payload:
      - {name: Inline, type: trojan, servername: inline.invalid, network: ws, ws-opts: {path: /test}, skip-cert-verify: true}
`;
  const parsed = parse(parseSubscription(source).config);
  assert.equal(parsed.proxies[0].sni, 'certificate.invalid');
  const inline = parsed['proxy-providers'].inline.payload[0];
  assert.equal(inline.sni, 'inline.invalid'); assert.equal(inline.servername, undefined);
  assert.equal(inline['skip-cert-verify'], true); // 显式配置优先于 TLS 迁移规则。
  assert.deepEqual(inline['ws-opts'], {path: '/test'});
});

function fixture(running: boolean, pending = false) {
  const original: SubscriptionProfile = {id: 'legacy-profile', name: '旧配置', config: OLD_CONFIG, revision: 'legacy-revision', kind: 'file', createdAt: '2026-01-01T00:00:00Z'};
  const candidate = {...original, config: OLD_CONFIG.replace('edge.invalid', 'pending.invalid'), revision: 'pending-revision'};
  let stored: Record<string, unknown> = {version: 1, profiles: [original], activeProfileId: original.id, theme: 'system', pendingCandidates: pending ? {[original.id]: candidate} : {}};
  let core: CoreSnapshot = {...structuredClone(INITIAL_CORE), state: running ? 'running' : 'stopped', revision: running ? original.revision : undefined, generation: running ? 5 : 0};
  const calls: Array<{method: string; payload: Record<string, unknown>}> = [];
  let failStart = false;
  let settingsRequireReconnect = false;
  let preferences: unknown = null;
  const transport: NativeTransport = {async invoke(method, raw) {
    const payload = JSON.parse(raw); calls.push({method, payload}); let data: unknown = {};
    if (method === 'storage.get') data = {value: payload.key === 'nodex.settings.v1' ? preferences : stored};
    else if (method === 'storage.set') {if (payload.key === 'nodex.settings.v1') preferences = structuredClone(payload.value); else stored = structuredClone(payload.value);}
    else if (method === 'settings.legacy.get') data = {present: false};
    else if (method === 'settings.sync') data = {settings: payload.settings, requiresReconnect: settingsRequireReconnect, validationLevel: 'structure'};
    else if (method === 'core.snapshot') data = core;
    else if (method === 'core.validate') data = {valid: true};
    else if (method === 'core.start') {
      if (failStart) {
        failStart = false;
        return JSON.stringify({ok: false, error: {code: 'RELOAD_FAILED', message: '测试候选启动失败，保留旧服务'}});
      }
      settingsRequireReconnect = false;
      core = {...core, state: 'running', revision: String(payload.revision), generation: core.generation + 1}; data = core;
    } else if (method === 'settings.get') data = {testUrl: 'https://example.com', testTimeout: 5000, logLevel: 'warning', ipv6: null, tcpConcurrent: null, unifiedDelay: null, findProcessMode: null, dns: null, ports: {mixed: 7890, http: 0, socks: 0, redir: 0, tproxy: 0}, portsConfigured: false, subscriptionUserAgent: DEFAULT_SUBSCRIPTION_USER_AGENT, requiresReconnect: false};
    return JSON.stringify({ok: true, data});
  }};
  return {original, candidate, calls, transport, stored: () => stored,
    failNextStart: () => {failStart = true;}, requireSettingsReconnect: () => {settingsRequireReconnect = true;}};
}

test('旧配置冷启动前修复并校验，只有成功后落盘，不要求删除重导', async () => {
  const native = fixture(false);
  const client = createClient(native.transport, {pollIntervalMs: 0}); await client.initialize();
  assert.equal(client.getState().profiles[0].config, OLD_CONFIG);
  assert.equal(native.calls.some(call => call.method === 'core.start' || call.method === 'storage.set' && call.payload.key === 'nodex.client.v1'), false);
  await client.command('start');
  const validated = native.calls.find(call => call.method === 'core.validate')!;
  const started = native.calls.find(call => call.method === 'core.start')!;
  assert.equal(parse(String(validated.payload.config)).proxies[0].sni, 'certificate.invalid');
  assert.equal(started.payload.config, validated.payload.config);
  assert.notEqual(started.payload.revision, native.original.revision);
  assert.equal(client.getState().profiles[0].config, started.payload.config);
  assert.equal((native.stored().profiles as SubscriptionProfile[])[0].config, started.payload.config);
  assert.equal(native.calls.some(call => call.method === 'core.stop'), false);
  client.dispose();
});

test('活动旧配置初始化不重建，主动应用时自动重连，失败保留原存储及运行版本', async () => {
  const native = fixture(true);
  const client = createClient(native.transport, {pollIntervalMs: 0}); await client.initialize();
  assert.equal(client.getState().core.generation, 5);
  assert.equal(native.calls.some(call => ['core.start', 'core.stop', 'core.validate'].includes(call.method) || call.method === 'storage.set' && call.payload.key === 'nodex.client.v1'), false);
  native.failNextStart();
  await client.command('activateProfile', {id: native.original.id});
  const starts = native.calls.filter(call => call.method === 'core.start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].payload.confirmReconnect, true);
  assert.equal(parse(String(starts[0].payload.config)).proxies[0].sni, 'certificate.invalid');
  assert.equal(client.getState().pendingActivation, undefined);
  assert.match(client.getState().error!, /测试候选启动失败/);
  assert.equal(client.getState().core.revision, native.original.revision);
  assert.equal(client.getState().profiles[0].config, OLD_CONFIG);
  assert.equal((native.stored().profiles as SubscriptionProfile[])[0].config, OLD_CONFIG);
  assert.equal(native.calls.some(call => call.method === 'core.stop'), false);
  client.dispose();
});

test('运行中初始化会校验并自动应用以前保存的待应用配置', async () => {
  const native = fixture(true, true);
  const client = createClient(native.transport, {pollIntervalMs: 0}); await client.initialize();
  const prepared = native.calls.find(call => call.method === 'core.validate')!;
  const starts = native.calls.filter(call => call.method === 'core.start');
  assert.equal(starts.length, 1);
  const started = starts[0];
  assert.equal(started.payload.config, prepared.payload.config);
  assert.equal(started.payload.confirmReconnect, true);
  const node = parse(String(started.payload.config)).proxies[0];
  assert.equal(node.server, 'pending.invalid');
  assert.equal(node.sni, 'certificate.invalid');
  assert.equal(client.getState().profiles[0].revision, started.payload.revision);
  assert.deepEqual(native.stored().pendingCandidates, {});
  assert.equal(client.getState().pendingActivation, undefined);
  assert.equal(native.calls.some(call => call.method === 'core.stop'), false);
  client.dispose();
});

test('自动应用设置沿用当前运行的配置，失败的待应用订阅保持未提交', async () => {
  const native = fixture(true, true);
  native.failNextStart();
  const client = createClient(native.transport, {pollIntervalMs: 0}); await client.initialize();
  assert.equal(client.getState().core.revision, native.original.revision);
  native.requireSettingsReconnect();
  await client.command('applySettings');
  const starts = native.calls.filter(call => call.method === 'core.start');
  assert.equal(starts.length, 2);
  const started = starts[1];
  assert.equal(started.payload.confirmReconnect, true);
  assert.equal(started.payload.refreshRevision, native.original.revision);
  const node = parse(String(started.payload.config)).proxies[0];
  assert.equal(node.server, 'edge.invalid'); assert.equal(node.sni, 'certificate.invalid');
  assert.equal(client.getState().profiles[0].revision, started.payload.revision);
  assert.equal((native.stored().pendingCandidates as Record<string, SubscriptionProfile>)[native.original.id].revision, native.candidate.revision);
  assert.equal(client.getState().pendingActivation, undefined);
  client.dispose();
});

test('自动重连应用校验通过的修复版本，成功才替换旧配置', async () => {
  const native = fixture(true);
  const client = createClient(native.transport, {pollIntervalMs: 0}); await client.initialize();
  await client.command('activateProfile', {id: native.original.id});
  const prepared = native.calls.find(call => call.method === 'core.validate')!;
  const started = native.calls.find(call => call.method === 'core.start')!;
  assert.equal(started.payload.confirmReconnect, true);
  assert.equal(started.payload.revision, prepared.payload.revision);
  assert.equal(started.payload.config, prepared.payload.config);
  assert.notEqual(started.payload.revision, native.original.revision);
  assert.equal(client.getState().profiles[0].revision, started.payload.revision);
  assert.equal((native.stored().profiles as SubscriptionProfile[])[0].revision, started.payload.revision);
  assert.equal(client.getState().pendingActivation, undefined);
  assert.deepEqual(native.stored().pendingCandidates, {});
  assert.equal(native.calls.some(call => call.method === 'core.stop'), false);
  client.dispose();
});
