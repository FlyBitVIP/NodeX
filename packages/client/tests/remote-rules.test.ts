import assert from 'node:assert/strict';
import test from 'node:test';
import {
  builtInRuleProviders, catalogRuleProvider, compiledBuiltInRuleProviders, compiledRemoteRuleProviders,
  importStashRemoteRuleProviders, normalizeRemoteRuleProvider, readStoredRemoteRuleProviders,
} from '../src/remote-rules';

const base = {name: '媒体', url: 'https://rules.example.test/payload.yaml', behavior: 'domain'};
const invalid = {code: 'INVALID_REMOTE_RULE'};

test('内置规则名称区分地区、用途与域名或网段，保留原始标签用于搜索', () => {
  const catalog = new Map(builtInRuleProviders.map(item => [item.tag, item]));
  assert.equal(catalog.get('GEOSITE:geolocation-!cn')?.title, '中国大陆以外的网站');
  assert.equal(catalog.get('GEOIP:us')?.title, '美国');
  assert.equal(catalog.get('GEOSITE:apple@ads')?.title, 'Apple · 广告与跟踪');
  assert.equal(catalog.get('GEOSITE:category-games-cn')?.title, '中国大陆游戏');
  assert.equal(catalog.get('GEOSITE:openai')?.category, '域名');
  assert.equal(catalog.get('GEOIP:openai')?.category, 'IP 网段');
  for (const item of builtInRuleProviders) {
    assert.doesNotMatch(item.title, /GEOSITE:|GEOIP:|category-|geolocation-|@ads|@!?cn/i);
  }
});

test('Bettbox 的 2161 个目录项区分同名域名与 IP，仅为引用项生成 Mihomo provider', () => {
  const sets = builtInRuleProviders.filter(item => item.name.startsWith('nodex-bett-'));
  assert.equal(sets.filter(item => item.behavior === 'domain').length, 1896);
  assert.equal(sets.filter(item => item.behavior === 'ipcidr').length, 265);
  assert.equal(new Set(sets.map(item => item.name)).size, 2161);
  const domain = 'nodex-bett-geosite-openai', ip = 'nodex-bett-geoip-openai';
  const rules = [`RULE-SET,${domain},DIRECT`, `RULE-SET,${ip},Proxy,no-resolve`];
  const compiled = compiledBuiltInRuleProviders(rules, 'p', {});
  assert.deepEqual(Object.keys(compiled), [domain, ip]);
  assert.deepEqual(compiled, compiledRemoteRuleProviders([catalogRuleProvider(domain)!, catalogRuleProvider(ip)!], 'p'));
  assert.match(catalogRuleProvider(domain)!.url, /geosite\/openai\.mrs$/);
  assert.match(catalogRuleProvider(ip)!.url, /geoip\/openai\.mrs$/);
  assert.deepEqual(Object.keys(compiledBuiltInRuleProviders(rules, 'p', {[ip]: {type: 'file'}})), [domain]);
});

test('远程规则使用 Mihomo 原生更新，保留定时关闭和多值请求头', () => {
  const rules = readStoredRemoteRuleProviders([
    {...base, interval: 0, headers: {Accept: ['application/yaml', 'text/plain'], Authorization: 'Bearer private-1'}},
    {name: '内网', url: 'http://rules.example.test/lan.mrs', behavior: 'ipcidr', format: 'mrs'},
  ]);
  const compiled = compiledRemoteRuleProviders(rules);
  assert.equal(Object.getPrototypeOf(compiled), null);
  assert.deepEqual(compiled['媒体'], {
    type: 'http', url: base.url, behavior: 'domain', format: 'yaml', interval: 0,
    'x-nodex-managed': true,
    'size-limit': 16 * 1024 * 1024,
    header: {accept: ['application/yaml', 'text/plain'], authorization: ['Bearer private-1']},
  });
  const second = compiled['内网'] as Record<string, unknown>;
  assert.equal(second.interval, 86_400);
  assert.equal(second.format, 'mrs');
});

test('拒绝非法规则格式、非 HTTP 地址、重复名称及注入 HTTP 头', () => {
  assert.deepEqual(readStoredRemoteRuleProviders(undefined), []);
  assert.throws(() => readStoredRemoteRuleProviders([base, {...base, name: ' 媒体 '}]), invalid);
  for (const candidate of [
    {...base, name: '规则,出口'}, {...base, url: 'file:///users/app'},
    {...base, url: 'https://rules.example.test\\unsafe'}, {...base, interval: -1},
    {...base, behavior: 'classical', format: 'mrs'},
    {...base, headers: {Authorization: 'Bearer abc\r\nInjected: yes'}},
    {...base, headers: {Accept: 'text/plain', accept: 'application/yaml'}},
  ]) assert.throws(() => normalizeRemoteRuleProvider(candidate), invalid);
  const magic = compiledRemoteRuleProviders(readStoredRemoteRuleProviders([{...base, name: '__proto__'}]));
  assert.ok(Object.hasOwn(magic, '__proto__'));
  assert.equal(Object.getPrototypeOf(magic), null);
});

test('导入 Stash 的 URL 规则集时兼容旧式后缀、多值请求头及无 type 声明', () => {
  const rules = importStashRemoteRuleProviders(`
rule-providers:
  streaming:
    behavior: domain-text
    url: https://reader:secret@rules.example.test/stream.list
    headers:
      Accept: [text/plain, application/yaml]
  filters:
    type: http
    behavior: classical
    interval: 1800
    url: https://rules.example.test/filters.yaml
    header:
      User-Agent: "Nodex test"
  only-inline:
    type: inline
    behavior: domain
    payload: [example.test]
  only-file:
    type: file
    path: ./local.yaml
rules:
  - RULE-SET,streaming,DIRECT
`);
  assert.equal(rules.length, 2);
  assert.equal(rules[0].format, 'text');
  assert.equal(rules[0].url, 'https://reader:secret@rules.example.test/stream.list');
  assert.deepEqual(rules[0].headers?.accept, ['text/plain', 'application/yaml']);
  assert.equal(rules[1].interval, 1800);
  assert.equal(rules[1].headers?.['user-agent'], 'Nodex test');
  assert.throws(() => importStashRemoteRuleProviders('rules: ["MATCH,DIRECT"]'), invalid);
  assert.throws(() => importStashRemoteRuleProviders('secret: [missing-bracket'), {message: '规则集 YAML 格式无效'});
});
