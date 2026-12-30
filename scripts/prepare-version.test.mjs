import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {releaseAt} from './prepare-version.mjs';

test('显示版本补齐月日时分秒，各平台数字版本单调增长且符合字段范围', () => {
  const early = releaseAt(new Date(2026, 0, 5, 9, 5, 8), 9999);
  const noon = releaseAt(new Date(2026, 0, 5, 12), 10000);
  const late = releaseAt(new Date(2026, 0, 5, 23, 59, 59), 10001);
  const tomorrow = releaseAt(new Date(2026, 0, 6), 10002);
  assert.equal(early.display, 'v2026.0105.090508');
  assert.equal(early.storeVersion, '2026.105.90508');
  assert.equal(early.windowsVersion, '2026.105.905.8');
  assert.equal(early.appleBuild, '1.99.99');
  assert.equal(noon.appleBuild, '2.0.0');
  assert.equal(tomorrow.build, late.build + 1);
  assert.ok(early.build < noon.build && noon.build < late.build);
  for (const value of [early, noon, late, tomorrow]) {
    assert.ok(value.windowsVersion.split('.').every(part => Number(part) <= 65535));
    assert.ok(value.build > 0 && value.build <= 2100000000);
  }
});

test('独立发布刷新版本，联发复用同一记录，拒绝错误版本', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'nodex-release-test-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  for (const sub of ['scripts', 'apps/windows/windows/Windows', 'apps/windows/windows/Windows.Package', 'apps/mobile/ios/SharedApple']) {
    await mkdir(path.join(directory, sub), {recursive: true});
  }
  for (const file of ['prepare-version.mjs', 'apple-version.mjs']) {
    await copyFile(new URL(file, import.meta.url), path.join(directory, 'scripts', file));
  }
  await writeFile(path.join(directory, 'apps/windows/windows/Windows.Package/Package.appxmanifest'), '<Identity Version="1.0.0.0" />');
  const run = (...args) => execFileSync(process.execPath, ['scripts/prepare-version.mjs', ...args], {cwd: directory, encoding: 'utf8', stdio: 'pipe'}).trim();
  const read = async () => JSON.parse(await readFile(path.join(directory, 'native/core-adapter/release/version.json'), 'utf8'));
  const first = run();
  const previous = await read();
  assert.equal(run('--reuse', first), first);
  assert.equal(run('--check'), first);
  assert.deepEqual(await read(), previous);
  assert.throws(() => run('--reuse', 'v2000.0101.000000'));
  assert.notEqual(run(), first);
  assert.ok((await read()).build > previous.build);
});
