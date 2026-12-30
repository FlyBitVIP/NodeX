const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const {EventEmitter} = require('node:events');
const {mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {join, relative} = require('node:path');
const {PassThrough, Writable} = require('node:stream');
const test = require('node:test');
const {DesktopNetwork, prepareRuleProxy, prepareSubscriptionProxy, subscriptionProxyUrl} = require('../host/network.cjs');
const {rendererProtocol} = require('../host/protocol.cjs');
const {PrivateStorage, StorageCorruptError} = require('../host/storage.cjs');
const {desktopExec, startupSettings} = require('../host/startup.cjs');
const {openLinuxUpdate} = require('../host/manual-update.cjs');
const {configBackup} = require('../host/config-backup.cjs');
const {initialWindowLayout} = require('../host/window-layout.cjs');

async function temporary(t) {
  const base = await realpath(tmpdir());
  const path = await mkdtemp(join(base, 'nodex-linux-test-'));
  assert.match(relative(base, await realpath(path)), /^nodex-linux-test-[a-z\d]+$/i);
  t.after(() => rm(path, {recursive: true, force: true}));
  return path;
}

test('Linux 启动窗口按物理分辨率选择大小，并在工作区居中', () => {
  const bounds = {x: -1920, y: 0, width: 1920, height: 1080};
  const workArea = {...bounds, y: 32, height: 1048};
  assert.deepEqual(initialWindowLayout({bounds, workArea, scaleFactor: 2}), {
    x: -1440, y: 286, width: 960, height: 540, minWidth: 760, minHeight: 540, maximized: false,
  });
  assert.equal(initialWindowLayout({bounds, workArea, scaleFactor: 1}).maximized, true);
  const compact = {x: 0, y: 0, width: 1024, height: 768};
  assert.equal(initialWindowLayout({bounds: compact, workArea: compact, scaleFactor: 1}).maximized, true);
  const portrait = {...compact, width: 1080, height: 2560};
  assert.equal(initialWindowLayout({bounds: portrait, workArea: portrait, scaleFactor: 1}).maximized, true);

  const wide = {...bounds, width: 2560};
  const clipped = initialWindowLayout({bounds: wide, workArea: {...wide, height: 1040}, scaleFactor: 1});
  assert.deepEqual([clipped.width, clipped.height, clipped.maximized], [1920, 1040, false]);
});

test('订阅使用系统解析结果，并遵守 DIRECT 例外', () => {
  assert.equal(subscriptionProxyUrl('PROXY 127.0.0.1:7890; DIRECT'), 'http://127.0.0.1:7890');
  assert.equal(subscriptionProxyUrl('HTTPS [::1]:7890'), 'https://[::1]:7890');
  assert.equal(subscriptionProxyUrl('SOCKS5 proxy.example:1080'), 'socks5://proxy.example:1080');
  assert.equal(subscriptionProxyUrl('DIRECT; PROXY 127.0.0.1:7890'), undefined);
});

test('Linux 订阅下载按共享配置校验超时，越界值使用默认时间', () => {
  const {subscriptionTimeout} = require('../host/core.cjs');
  const {defaults, limits} = require('../shared-config');
  const max = limits.maxSubscriptionTimeoutMs;
  for (const value of [undefined, 0, -1, 1.5, '1000', max + 1]) {
    assert.equal(subscriptionTimeout(value), defaults.subscriptionTimeoutMs);
  }
  assert.equal(subscriptionTimeout(1), 1);
  assert.equal(subscriptionTimeout(max), max);
});

test('系统代理只从宿主获取，订阅下载扣除 PAC 耗时，耗尽预算时拒绝下载', async t => {
  const url = 'https://node.example/sub';
  const direct = {url, route: 'direct', systemProxy: 'http://untrusted.invalid'};
  await prepareSubscriptionProxy(direct, () => assert.fail('直连不应查询 PAC'));
  assert.equal(Object.hasOwn(direct, 'systemProxy'), false);

  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const resolveProxy = target => {
    assert.equal(target, url);
    now += 15;
    return 'PROXY localhost:8080';
  };
  const data = {url, route: 'system-proxy', timeout: 25};
  assert.equal(await prepareSubscriptionProxy(data, resolveProxy), undefined);
  assert.equal(data.systemProxy, 'http://localhost:8080');
  assert.equal(data.timeout, 10);
  const rejected = await prepareSubscriptionProxy(data, resolveProxy);
  assert.equal(rejected.error.code, 'SUBSCRIPTION_TIMEOUT');
});

test('规则 URL 的凭据和片段不传给 PAC，解析失败不阻断内核回退', async () => {
  const url = 'https://user:pass@rules.example/list?format=yaml#group';
  const data = {url, systemProxy: 'http://untrusted.invalid'};
  let observed;
  await prepareRuleProxy(data, target => { observed = target; return 'SOCKS5 localhost:1080'; });
  assert.equal(observed, 'https://rules.example/list?format=yaml');
  assert.equal(data.url, url);
  assert.equal(data.systemProxy, 'socks5://localhost:1080');
  await prepareRuleProxy(data, async () => { throw new Error('PAC unavailable'); });
  assert.equal(Object.hasOwn(data, 'systemProxy'), false);
});

test('Linux 私有存储保留状态，拒绝任意键及外部路径', async t => {
  const dir = await temporary(t);
  const encryption = {isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'basic_text'};
  const store = new PrivateStorage(dir, encryption);
  assert.equal(await store.get('nodex.settings.v1'), null);
  await store.set('nodex.settings.v1', {theme: 'dark'});
  assert.deepEqual(await store.get('nodex.settings.v1'), {theme: 'dark'});
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'nodex.settings.v1.store'), 'utf8')), {theme: 'dark'});
  if (process.platform === 'linux') assert.equal((await stat(join(dir, 'nodex.settings.v1.store'))).mode & 0o777, 0o600);
  await assert.rejects(store.get('../core/secret'));
});

test('Linux 显式支持共享桌面网络状态，首次读取及重启读取不再报宿主错误', async t => {
  const dir = await temporary(t);
  const encryption = {isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'basic_text'};
  const key = 'nodex.desktop-network.v1';
  const initial = new PrivateStorage(dir, encryption);
  assert.equal(await initial.get(key), null);
  const saved = {version: 1, systemProxy: false, tun: true};
  await initial.set(key, saved);
  assert.deepEqual(await new PrivateStorage(dir, encryption).get(key), saved);
  const historyKey = 'nodex.client.v1.delay-history';
  const delays = {version: 2, profiles: [{id: 'a', revision: 'r', nodes: [['A', 21]]}]};
  await initial.set(historyKey, delays);
  assert.deepEqual(await new PrivateStorage(dir, encryption).get(historyKey), delays);
  await assert.rejects(initial.get(historyKey + '.other'));
  await assert.rejects(initial.get(key + '.other'));
  await assert.rejects(initial.set('../' + key, saved));
  await assert.rejects(initial.recover(key, saved));
});

test('Linux 恢复坏配置先原样备份，再替换指定配置', async t => {
  const dir = await temporary(t);
  const store = new PrivateStorage(dir, {getSelectedStorageBackend: () => 'basic_text'});
  const key = 'nodex.client.v1';
  const original = Buffer.from([0, 123, 255, 125]);
  await writeFile(join(dir, `${key}.store`), original);
  await store.set('nodex.settings.v1', {theme: 'dark'});
  await assert.rejects(store.get(key), StorageCorruptError);
  const next = {version: 1, profiles: []};
  const {backupPath} = await store.recover(key, next);
  assert.deepEqual(await readFile(backupPath), original);
  assert.deepEqual(await store.get(key), next);
  assert.deepEqual(await store.get('nodex.settings.v1'), {theme: 'dark'});
  await assert.rejects(store.recover('nodex.service-settings.v1', {}));
  const missing = new PrivateStorage(join(dir, 'missing'), {getSelectedStorageBackend: () => 'basic_text'});
  await assert.rejects(missing.recover(key, next), {code: 'ENOENT'});
  if (process.platform === 'linux') assert.equal((await stat(backupPath)).mode & 0o777, 0o600);
});

test('Linux 迁移两种旧封装后，重启与保存均不再使用密钥环', async t => {
  const dir = await temporary(t);
  const key = 'nodex.client.v1';
  const path = join(dir, key + '.store');
  const saved = {profiles: [{id: 'A', name: '原订阅'}], tun: false};
  const raw = Buffer.from(JSON.stringify(saved));
  for (const mode of [0, 1]) {
    await writeFile(path, Buffer.concat([Buffer.from([mode]), mode ? Buffer.from('legacy') : raw]));
    let calls = 0;
    const store = new PrivateStorage(dir, {async decryptStringAsync(content) {
      calls++;
      assert.equal(content.toString(), 'legacy');
      return {result: raw.toString()};
    }});
    assert.deepEqual(await store.get(key), saved);
    assert.equal(calls, mode);
    assert.deepEqual(await readFile(path), raw);
    const next = new PrivateStorage(dir, {});
    assert.deepEqual(await next.get(key), saved);
    await next.set(key, {...saved, tun: true});
    assert.equal(JSON.parse(await readFile(path, 'utf8')).tun, true);
  }
});

test('Linux 密钥环暂时不可用时，新的宿主实例也保留磁盘上的密文', async t => {
  const dir = await temporary(t);
  const key = 'nodex.settings.v1';
  const original = Buffer.from([1, 21, 22, 23]);
  const current = join(dir, `${key}.store`);
  await writeFile(current, original);
  const store = new PrivateStorage(dir, {getSelectedStorageBackend: () => 'basic_text'});
  await assert.rejects(store.set(key, {}), /系统密钥环暂不可用/);
  await assert.rejects(store.recover(key, {}), /系统密钥环暂不可用/);
  assert.deepEqual(await readFile(current), original);
});

test('网络跳转剥离认证，拒绝跨站正文、降级及非 HTTP 地址', async () => {
  const outbound = [];
  const network = new DesktopNetwork(async (url, init) => {
    outbound.push({url: url.href, method: init.method, authorization: init.headers.get('authorization'), body: init.body});
    return outbound.length === 1 ? new Response(null, {status: 302, headers: {location: 'https://other.example/'}})
      : new Response('ok', {headers: {'set-cookie': 'private=x'}});
  });
  const id = 'dd1feff4-8ba7-4324-986b-9929f4b0a035';
  const base = {id, url: 'https://first.example/', method: 'GET', headers: {authorization: 'Bearer sample', cookie: 'secret'}};
  const forwarded = await network.request(base);
  assert.equal(forwarded.ok, true);
  assert.equal(forwarded.data.headers['set-cookie'], undefined);
  assert.deepEqual(outbound.map(item => item.authorization), ['Bearer sample', null]);
  outbound.length = 0;
  assert.equal((await network.request({...base, method: 'PUT', body: 'private'})).error.code, 'INSECURE_REDIRECT');
  assert.equal(outbound.length, 1);
  assert.equal((await network.request({...base, url: 'file:///etc/passwd'})).error.code, 'URL_INVALID');
  const downgrade = new DesktopNetwork(async () => new Response(null, {status: 302, headers: {location: 'http://other.example/'}}));
  assert.equal((await downgrade.request(base)).error.code, 'INSECURE_REDIRECT');
});

test('自定义资源协议只提供内置应用和符合范围的背景图', async t => {
  const dir = await temporary(t);
  const ui = join(dir, 'ui'), images = join(dir, 'images');
  await Promise.all([mkdir(ui), mkdir(images)]);
  await writeFile(join(ui, 'index.html'), '<h1>Nodex</h1>');
  const service = rendererProtocol(ui, images);
  const entry = await service(new Request('nodex-app://desktop/'));
  assert.equal(await entry.text(), '<h1>Nodex</h1>');
  assert.match(entry.headers.get('content-security-policy'), /script-src 'self'/);
  for (const path of ['nodex-app://remote/index.html', 'nodex-app://desktop/host/main.cjs', 'nodex-app://desktop/assets/%2e%2e%2findex.html']) {
    assert.equal((await service(new Request(path))).status, 404);
  }
});

test('XDG 自启动转义空格与保留字符', () => {
  if (process.platform !== 'linux') return;
  assert.equal(desktopExec('/opt/Nodex Portable/nodex'), '"/opt/Nodex Portable/nodex"');
  assert.equal(desktopExec('/opt/50%/nodex'), '"/opt/50%%/nodex"');
  assert.throws(() => desktopExec('/bad\nkey'));
});

test('手动更新只为支持的架构打开官方安装包地址，不下载或执行', async () => {
  const opened = [];
  const shell = {openExternal: async url => {opened.push(url);}};
  for (const [arch, target] of [['x64', 'amd64'], ['arm64', 'arm64']]) {
    assert.equal((await openLinuxUpdate(shell, arch)).ok, true);
    assert.deepEqual(opened.splice(0), [`https://updates.nodex.page/releases/nodex-linux-${target}.tar.xz`]);
  }
  assert.equal((await openLinuxUpdate(shell, 'ia32')).error.code, 'UNSUPPORTED_ARCH');
  assert.equal(opened.length, 0);
  const denied = {openExternal: async () => {throw new Error('no browser');}};
  assert.equal((await openLinuxUpdate(denied, 'x64')).error.code, 'OPEN_BROWSER_FAILED');
});

test('自启动检查当前安装命令、桌面禁用标记及第三方条目', async t => {
  const dir = await temporary(t);
  const original = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  t.after(() => {
    if (original === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = original;
  });
  const exe = join(dir, 'Nodex 100%', 'nodex');
  const file = join(dir, 'autostart', 'com.nodex.desktop');
  assert.equal((await startupSettings(exe)).enabled, false);
  await startupSettings(exe, true);
  const entry = await readFile(file, 'utf8');
  assert.equal((await startupSettings(exe)).enabled, true);
  assert.equal((await startupSettings(join(dir, 'other', 'nodex'))).enabled, false);
  for (const text of [entry + 'Hidden=true\n', entry.replace('enabled=true', 'enabled=false')]) {
    await writeFile(file, text.replaceAll('\n', '\r\n'));
    assert.equal((await startupSettings(exe)).enabled, false);
  }
  await startupSettings(exe, true);
  assert.equal((await startupSettings(exe)).enabled, true);
  await writeFile(file, '[Desktop Entry]\nExec=other');
  assert.deepEqual(await startupSettings(exe, true), {supported: false, enabled: false});
  assert.equal(await readFile(file, 'utf8'), '[Desktop Entry]\nExec=other');
});

test('配置备份使用系统选中的单文件，保留 UTF-8 正文与取消结果', async t => {
  const dir = await temporary(t);
  const file = join(dir, 'config.nodex');
  const selected = {};
  const dialog = {
    showSaveDialog: async (owner, options) => {
      assert.equal(owner, selected);
      assert.equal(options.defaultPath, 'config.nodex');
      return {canceled: false, filePath: file};
    },
    showOpenDialog: async () => ({canceled: false, filePaths: [file]}),
  };
  const bridge = configBackup(dialog, () => selected, dir);
  const content = JSON.stringify({name: '配置测试', value: 'two\nlines'});
  assert.deepEqual(await bridge('configBackup.exportFile', {content}), {ok: true, data: {saved: true}});
  assert.equal(await readFile(file, 'utf8'), content);
  assert.deepEqual(await bridge('configBackup.importFile', {}), {ok: true, data: {content}});
  if (process.platform === 'linux') assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await bridge('configBackup.exportFile', {content: '张'.repeat(6 * 1024 * 1024)})).error.code, 'BACKUP_SIZE');
  assert.equal(await readFile(file, 'utf8'), content);
  await writeFile(file, Buffer.from([0xc3, 0x28]));
  assert.equal((await bridge('configBackup.importFile', {})).error.code, 'BACKUP_FILE_ERROR');
  dialog.showSaveDialog = async () => ({canceled: true});
  dialog.showOpenDialog = async () => ({canceled: true});
  assert.deepEqual(await bridge('configBackup.exportFile', {content}), {ok: true, data: {cancelled: true}});
  assert.deepEqual(await bridge('configBackup.importFile', {}), {ok: true, data: {cancelled: true}});
});

test('配置备份背景图片只在应用背景目录内读写，外部 URI 和伪装格式被拒绝', async t => {
  const dir = await temporary(t);
  const bridge = configBackup({}, () => undefined, dir);
  const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';
  const invalid = await bridge('configBackup.writeBackground', {extension: 'webp', base64});
  assert.equal(invalid.error.code, 'BACKGROUND_INVALID');
  const restored = await bridge('configBackup.writeBackground', {extension: 'png', base64, name: '背景.png'});
  assert.equal(restored.data.name, '背景.png');
  assert.deepEqual(await bridge('configBackup.readBackground', restored.data), {ok: true, data: {extension: 'png', base64}});
  for (const uri of ['file:///etc/passwd', 'nodex-app://desktop/background/../user.store']) {
    assert.equal((await bridge('configBackup.readBackground', {uri})).error.code, 'BACKGROUND_URI_INVALID');
  }
});

test('普通测速超出旧 IPC 配额时，仍能独立读取快照', async t => {
  const requests = [];
  const child = new EventEmitter();
  child.stdin = new Writable({write(bytes, encoding, done) {
    requests.push(JSON.parse(bytes.toString()));
    done();
  }});
  child.stdout = new PassThrough();
  t.mock.method(childProcess, 'spawn', () => child);
  const {CoreBridge} = require('../host/core.cjs');
  const bridge = new CoreBridge('test-core', 'test-data');
  const reply = request => child.stdout.write(JSON.stringify({id: request.id, ok: true}) + '\n');
  try {
    const probes = Array.from({length: 40}, (_, index) => bridge.invoke(index % 2 ? 'core.previewDelay' : 'core.delay', {}));
    const snapshot = bridge.invoke('core.snapshot', {});
    assert.equal(requests.length, 41);
    assert.equal(requests[40].method, 'core.snapshot');
    reply(requests[40]);
    assert.equal((await snapshot).ok, true);
    requests.slice(0, 40).forEach(reply);
    assert.equal((await Promise.all(probes)).filter(result => result.ok).length, 40);
  } finally {
    child.emit('exit');
  }
});

test('Linux 内核管道按字节限长，处理 UTF-8 分片、粘包、乱序及超长行', async t => {
  const {CoreBridge, MAX_FRAME} = require('../host/core.cjs');
  const child = new EventEmitter();
  const requests = [];
  child.stdin = new Writable({write(bytes, _encoding, done) {
    requests.push(JSON.parse(bytes.toString()));
    done();
  }});
  child.stdout = new PassThrough();
  let killed = false;
  child.kill = () => {killed = true; child.emit('exit');};
  t.mock.method(childProcess, 'spawn', () => child);
  const bridge = new CoreBridge('test-core', 'test-data');
  try {
    const jobs = Array.from({length: 64}, () => bridge.invoke('core.delay', {}));
    assert.equal((await bridge.invoke('core.delay', {})).error.code, 'CORE_BUSY');
    const read = bridge.invoke('core.snapshot', {});
    const line = (r, text) => JSON.stringify({id: r.id, ok: true, data: text}) + '\n';
    const body = '节点🌐'.repeat(800000);
    const bytes = Buffer.from(line(requests[64], body) + requests.slice(0, 64).reverse().map(r => line(r, '请求' + r.id)).join(''));
    for (let i = 0; i < bytes.length; i += 8191) child.stdout.write(bytes.subarray(i, i + 8191));
    assert.equal((await read).data, body);
    assert.deepEqual((await Promise.all(jobs)).map(j => j.data), requests.slice(0, 64).map(r => '请求' + r.id));
    assert.equal(killed, false);
    const pending = bridge.invoke('core.delay', {});
    child.stdout.write(Buffer.alloc(MAX_FRAME, 97));
    assert.equal(killed, false);
    child.stdout.write(Buffer.from([97]));
    assert.equal(killed, true);
    assert.equal((await pending).error.code, 'CORE_UNAVAILABLE');
  } finally {child.emit('exit');}
});

function coreFixture(t) {
  const {CoreBridge} = require('../host/core.cjs');
  const children = [];
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.requests = [];
    child.stdin = new Writable({write(bytes, _encoding, done) {
      child.requests.push(JSON.parse(bytes.toString()));
      done();
    }});
    child.stdout = new PassThrough();
    child.kill = () => assert.fail('确认清理前不应终止内核');
    child.send = packet => child.stdout.write(JSON.stringify(packet) + '\n');
    children.push(child);
    return child;
  });
  t.after(() => { for (const child of children) child.emit('exit', 0); });
  return {bridge: new CoreBridge('test-core', 'test-data'), children};
}

test('超大响应只拒绝对应请求，保留乱序和下一帧，分片与粘包均不杀进程', async t => {
  const {MAX_FRAME} = require('../host/core.cjs');
  const {bridge, children} = coreFixture(t);
  for (const fragmented of [false, true]) {
    const large = bridge.invoke('core.subscriptionDownload', {});
    const read = bridge.invoke('core.snapshot', {});
    const child = children[0];
    const [download, snapshot] = child.requests.slice(-2);
    const bytes = Buffer.from('{"id":' + download.id + ',"ok":true,"data":"' + 'x'.repeat(MAX_FRAME + 1024) + '"}\n' +
      JSON.stringify({id: snapshot.id, ok: true, data: '下一帧'}) + '\n');
    if (fragmented) {
      child.stdout.write(bytes.subarray(0, 3));
      child.stdout.write(bytes.subarray(3, MAX_FRAME + 1));
      child.stdout.write(bytes.subarray(MAX_FRAME + 1));
    } else child.stdout.write(bytes);
    assert.equal((await large).error.code, 'RESPONSE_TOO_LARGE');
    assert.equal((await read).data, '下一帧');
  }
  assert.equal(children.length, 1);
});

test('安全退出等待内核确认，失败保留管道，允许重试并阻止并发轮询复活', async t => {
  const {bridge, children} = coreFixture(t);
  const pending = bridge.invoke('core.snapshot', {});
  const child = children[0];
  child.send({id: 1, ok: true});
  await pending;
  const closing = bridge.close();
  assert.equal(bridge.close(), closing);
  assert.equal(child.requests[1].method, 'core.desktopExit');
  assert.equal((await bridge.invoke('core.snapshot', {})).error.code, 'CORE_CLOSING');
  assert.equal(child.stdin.writableEnded, false);
  child.send({id: 2, ok: false, error: {code: 'DESKTOP_EXIT_FAILED', message: 'GNOME 拒绝恢复'}});
  assert.equal((await closing).error.code, 'DESKTOP_EXIT_FAILED');
  assert.equal(child.stdin.writableEnded, false);
  const read = bridge.invoke('core.snapshot', {});
  child.send({id: 3, ok: true});
  assert.equal((await read).ok, true);
  const missing = bridge.close();
  child.send({id: 4, ok: true, data: {}});
  assert.equal((await missing).ok, false);
  assert.equal(child.stdin.writableEnded, false);
  const retry = bridge.close();
  child.stdin.once('finish', () => child.emit('exit', 0));
  child.send({id: 5, ok: true, data: {stopped: true}});
  assert.equal((await retry).ok, true);
  assert.equal(child.stdin.writableEnded, true);
  assert.equal((await bridge.invoke('core.snapshot', {})).error.code, 'CORE_CLOSING');
  assert.equal(children.length, 1);
});

test('异常退出不能冒充清理成功，下次退出重新拉起内核恢复', async t => {
  const {bridge, children} = coreFixture(t);
  const snapshot = bridge.invoke('core.snapshot', {});
  const child = children[0];
  child.send({id: 1, ok: true});
  await snapshot;
  const first = bridge.close();
  child.stdin.once('finish', () => child.emit('exit', 1));
  child.send({id: 2, ok: true, data: {stopped: true}});
  assert.equal((await first).error.code, 'DESKTOP_EXIT_FAILED');
  const retry = bridge.close();
  const recovery = children[1];
  assert.equal(recovery.requests[0].method, 'core.desktopExit');
  recovery.stdin.once('finish', () => recovery.emit('exit', 0));
  recovery.send({id: 3, ok: true, data: {stopped: true}});
  assert.equal((await retry).ok, true);
});
