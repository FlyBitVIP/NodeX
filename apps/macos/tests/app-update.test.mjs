import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const exec = promisify(execFile);
const source = fileURLToPath(new URL('../macos/Nodex-macOS/NodexMacUpdater.swift', import.meta.url));

test('Mac 更新只接受内核复验的包，网络清理先于替换，取消时保留原应用', async () => {
  const bridge = await readFile(new URL('../../mobile/ios/SharedApple/NodexBridge.swift', import.meta.url), 'utf8');
  const update = await readFile(source, 'utf8');
  const install = bridge.slice(bridge.indexOf('case "updates.install":'), bridge.indexOf('default: throw NodexNativeError'));
  assert.match(install, /updates\.prepareInstall[\s\S]*nodex-standalone[\s\S]*NodexMacUpdater\.install/);
  assert.doesNotMatch(install, /NSWorkspace\.shared\.open|payload\["path"\]/);
  assert.match(update, /Session\.prepare[\s\S]*shutdown\(\)[\s\S]*session\.input\.write[\s\S]*NSApp\.terminate/);
  assert.match(bridge, /vpn\.snapshot\(payload\)\s+#if os\(macOS\) && NODEX_STANDALONE_TUN[^#]+acknowledgeLaunch/);
});

test('Mac 安装管道收到 READY 即可继续，不等 EOF，网络关闭失败不会提交', {skip: process.platform !== 'darwin'}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nodex-install-test-'));
  try {
    const macos = join(root, 'Check.app/Contents/MacOS');
    await mkdir(macos, {recursive: true});
    await writeFile(join(root, 'Check.app/Contents/Info.plist'),
      '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Check</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>');
    await writeFile(join(root, 'Check.swift'), [
      'import AppKit',
      'struct NodexNativeError: Error { let code: String; let message: String }',
      '@MainActor enum NodexWindowPlacement { static weak var mainWindow: NSWindow? }',
      'struct Cancel: Error {}',
      'struct NodexVPNController { static let shared = Self(); func shutdown() async throws { throw Cancel() } }',
      '@main enum Check { @MainActor static func main() async throws {',
      '  do { try await NodexMacUpdater.install(image: URL(fileURLWithPath: "/updates/test.dmg"), digest: "", automatic: true) }',
      '  catch is Cancel { print("cancelled"); return }',
      '  exit(1)',
      '} }',
    ].join('\n'));
    // 助手保持输出管道打开并等待提交，模拟真实进程间握手。
    await writeFile(join(macos, 'nodex-updater'), [
      '#!/bin/sh', 'read -r request || exit 1', 'echo READY', 'if read -r command; then echo unexpected > outcome; else echo cancelled > outcome; fi',
    ].join('\n'), {mode: 0o700});
    const binary = join(macos, 'Check');
    await exec('xcrun', ['swiftc', '-parse-as-library', source, join(root, 'Check.swift'), '-o', binary]);
    const {stdout} = await exec(binary, [], {cwd: root, timeout: 10000});
    assert.equal(stdout.trim(), 'cancelled');
    let outcome = '';
    for (let i = 0; i < 50 && !outcome; i++) {
      await wait(40);
      outcome = await readFile(join(root, 'outcome'), 'utf8').catch(() => '');
    }
    assert.equal(outcome.trim(), 'cancelled');
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});
