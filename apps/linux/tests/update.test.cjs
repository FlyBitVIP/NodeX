const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const {join} = require('node:path');
const {mkdtemp, mkdir, rm, readFile, writeFile} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {stageUpdate, watchResume} = require('../host/update.cjs');

test('只有实际隐藏、最小化后的恢复检查更新，首次展示及重复窗口事件不触发', () => {
  const win = new EventEmitter();
  const calls = [];
  let visible = false;
  let minimized = false;
  win.webContents = {send: method => calls.push(method)};
  win.isVisible = () => visible;
  win.isMinimized = () => minimized;
  watchResume(win);
  win.emit('hide');
  visible = true;
  win.emit('show');
  win.emit('focus');
  win.emit('restore');
  assert.deepEqual(calls, []);
  for (let i = 0; i < 100; i++) {
    minimized = true;
    win.emit('minimize');
    win.emit('show');
    visible = false;
    win.emit('hide');
    minimized = false;
    win.emit('restore');
    visible = true;
    win.emit('show');
    win.emit('restore');
  }
  assert.deepEqual(calls, Array(100).fill('nodex:resume'));
  win.emit('hide');
  win.emit('show');
  assert.equal(calls.length, 101);
});

const directory = join(tmpdir(), 'nodex-test', 'core');
const sha256 = '9'.repeat(64);
const data = {
  verified: true, path: join(directory, 'updates', sha256 + '.tar.xz'), sha256,
  packageId: '', publisherIdentity: 'A'.repeat(40), build: 42,
};
function core(info) {
  return {directory, invoke(method, payload) {
    assert.equal(method, 'updates.prepareInstall');
    assert.deepEqual(payload, {});
    return {ok: true, data: info};
  }};
}

test('未验签、外部路径、错误包身份、开发环境不启动助手', async () => {
  const launch = () => assert.fail('意外启动更新助手');
  for (const invalid of [{verified: false}, {path: '/tmp/foreign'}, {sha256: '0'}, {packageId: 'wrong'},
      {publisherIdentity: ''}, {build: null}]) {
    const reply = await stageUpdate(core({...data, ...invalid}), '/app/resources', false, launch);
    assert.equal(reply.error.code, 'UPDATE_INSTALL_FAILED');
  }
  assert.equal((await stageUpdate(core(data), undefined, true, launch)).ok, false);
});

test('更新助手预检成功后仍须独立确认提交，取消和回退均不替换', async () => {
  for (const state of ['commit', 'cancel', 'rollback', 'failed']) {
    const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), unref() {}});
    const reply = await stageUpdate(core(data), '/app/resources', true, (file, args) => {
      assert.equal(file, join('/app/resources', 'nodex-updater'));
      assert.deepEqual(args, []);
      queueMicrotask(() => {
        if (state === 'failed') return child.emit('close', 1);
        if (state === 'rollback') return child.stdout.write('rollback\n');
        child.stdout.write('rea');
        child.stdout.write('dy\n');
      });
      return child;
    });
    const request = JSON.parse(child.stdin.read().toString());
    assert.deepEqual(request, {directory, sha256, automatic: true});
    if (state === 'rollback' || state === 'failed') {
      assert.equal(reply.error.code, 'UPDATE_INSTALL_FAILED');
    } else {
      assert.equal(reply.ok, true);
      reply.data[state]();
      if (state === 'commit') assert.equal(child.stdin.read().toString(), 'commit\n');
      else assert.equal(child.stdin.destroyed, true);
    }
  }
});

test('构建清单只含包内文件并使用 Linux 相对路径，重复输出拒绝覆盖', async t => {
  const {writeLinuxInventory} = await import('../scripts/archive.mjs');
  const root = await mkdtemp(join(tmpdir(), 'nodex-linux-inventory-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  await mkdir(join(root, 'resources'));
  await writeFile(join(root, 'resources', 'nodex-updater'), 'abc');
  await writeLinuxInventory(root, 'arm64', 12);
  const list = JSON.parse(await readFile(join(root, 'resources', 'nodex-inventory.json')));
  assert.deepEqual(list, {arch: 'arm64', build: 12, files: {
    'resources/nodex-updater': 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  }});
  await assert.rejects(writeLinuxInventory(root, 'arm64', 12));
});
