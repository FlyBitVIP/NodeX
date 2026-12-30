import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, verify} from 'node:crypto';
import {mkdtemp, mkdir, readFile, readdir, rm, rmdir, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {writeDistRelease} from './write-dist-release.mjs';

async function fixture(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'nodex-dist-release-'));
  t.after(() => rm(folder, {recursive: true, force: true}));
  const dist = path.join(folder, 'dist');
  const config = path.join(folder, 'public.json');
  const versionFile = path.join(folder, 'version.json');
  const signingKey = path.join(folder, 'signing.ed25519');
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const {d, x} = privateKey.export({format: 'jwk'});
  const serialKey = Buffer.concat([Buffer.from(d, 'base64url'), Buffer.from(x, 'base64url')]).toString('base64');
  await writeFile(signingKey, serialKey, {mode: 0o600});
  await writeFile(config, JSON.stringify({publicKeys: {'release-1': Buffer.from(x, 'base64url').toString('base64')}}));
  const version = {display: 'v2026.1123.185959', build: 217596000};
  await writeFile(versionFile, JSON.stringify(version));
  return {
    folder, dist, versionFile, version, publicKey,
    options: {dist, config, 'version-file': versionFile, 'signing-key': signingKey},
  };
}

function pe(text) {
  const image = Buffer.alloc(128);
  image.write('MZ');
  image.writeUInt32LE(64, 60);
  image.write('PE\0\0', 64);
  return Buffer.concat([image, Buffer.from(text)]);
}

async function assertManifest(project, platform, arch, name, publisher, build, packageId) {
  const output = await readFile(path.join(project.dist, 'releases', name));
  const manifestFile = path.join(project.dist, 'stable', `${platform}-${arch}.json`);
  const envelope = JSON.parse(await readFile(manifestFile, 'utf8'));
  const payload = Buffer.from(envelope.payload, 'base64');
  assert.equal(envelope.keyId, 'release-1');
  assert.ok(verify(null, payload, project.publicKey, Buffer.from(envelope.signature, 'base64')));
  const manifest = JSON.parse(payload);
  assert.equal(manifest.channel, 'stable');
  assert.equal(manifest.platform, platform);
  assert.equal(manifest.arch, arch);
  assert.equal(manifest.build, build ?? project.version.build);
  assert.equal(manifest.packageUrl, `https://updates.nodex.page/releases/${name}`);
  assert.equal(manifest.size, output.length);
  assert.equal(manifest.sha256, createHash('sha256').update(output).digest('hex'));
  assert.equal(manifest.publisherIdentity, publisher);
  assert.equal(manifest.packageId, packageId ?? (platform === 'android' ? 'com.nodex' : ''));
  return manifest;
}

test('固定路径：Windows 安装包和签名清单同时更新，旧版本与私钥不会写入 dist', async t => {
  const project = await fixture(t);
  const packageFile = path.join(project.folder, 'installer.exe');
  const publisher = 'CN=Nodex';
  const options = {...project.options, platform: 'windows', package: [`amd64=${packageFile}`], publisher};
  const packageName = 'nodex-windows-amd64-setup.exe';
  await writeFile(packageFile, pe('初版'));
  await writeDistRelease(options);
  const initial = await assertManifest(project, 'windows', 'amd64', packageName, publisher);

  await writeFile(packageFile, pe('更新'));
  const version = {display: 'v2026.1123.190000', build: project.version.build + 1};
  await writeFile(project.versionFile, JSON.stringify(version));
  await writeDistRelease(options);
  const next = await assertManifest(project, 'windows', 'amd64', packageName, publisher, version.build);
  assert.equal(next.version, version.display);
  assert.notEqual(next.sha256, initial.sha256);
  assert.deepEqual(await readdir(path.join(project.dist, 'releases')), [packageName]);
  assert.deepEqual(await readdir(path.join(project.dist, 'stable')), ['windows-amd64.json']);
  assert.deepEqual((await readdir(project.dist)).sort(), ['releases', 'stable']);

  const other = generateKeyPairSync('ed25519').privateKey.export({format: 'jwk'});
  const wrongSigningKey = path.join(project.folder, 'wrong-key');
  await writeFile(wrongSigningKey, Buffer.concat([Buffer.from(other.d, 'base64url'), Buffer.from(other.x, 'base64url')]).toString('base64'));
  await writeFile(packageFile, pe('不应覆盖现有发布'));
  await assert.rejects(writeDistRelease({...options, 'signing-key': wrongSigningKey}), /签名与内置公钥不匹配/);
  assert.deepEqual(await assertManifest(project, 'windows', 'amd64', packageName, publisher, version.build), next);

  await assert.rejects(writeDistRelease({...options, dist: project.folder}), /私钥必须放在公开 dist 目录之外/);
  const lock = project.dist + '.release.lock';
  await mkdir(lock);
  await writeFile(packageFile, pe('等待其他任务完成后发布'));
  await Promise.all([
    writeDistRelease(options),
    delay(100).then(() => rmdir(lock)),
  ]);
  const queued = await assertManifest(project, 'windows', 'amd64', packageName, publisher, version.build);
  assert.notEqual(queued.sha256, next.sha256);
});

test('Android 按运行架构生成清单，通用 APK 使用固定下载文件名', async t => {
  const project = await fixture(t);
  const packages = [];
  for (const arch of ['arm64', 'amd64', 'universal']) {
    const file = path.join(project.folder, `${arch}.apk`);
    await writeFile(file, Buffer.concat([Buffer.from('504b0304', 'hex'), Buffer.from(arch)]));
    packages.push(`${arch}=${file}`);
  }
  const publisher = '7C'.repeat(32);
  await writeDistRelease({...project.options, platform: 'android', publisher, package: packages});
  for (const arch of ['arm64', 'amd64']) {
    await assertManifest(project, 'android', arch, `nodex-android-${arch}.apk`, `sha256:${publisher.toLowerCase()}`);
  }
  assert.deepEqual((await readdir(path.join(project.dist, 'stable'))).sort(), ['android-amd64.json', 'android-arm64.json']);
  assert.deepEqual((await readdir(path.join(project.dist, 'releases'))).sort(), [
    'nodex-android-amd64.apk', 'nodex-android-arm64.apk', 'nodex-android-universal.apk',
  ]);

  await assert.rejects(writeDistRelease({...project.options, platform: 'android', publisher, package: packages.slice(0, 2)}), /完整目标架构/);
});

test('Linux 可按单架构发布，保留真实归档与 GPG 分离签名', async t => {
  const project = await fixture(t);
  const archive = path.join(project.folder, 'nodex.tar.xz');
  const signature = path.join(project.folder, 'nodex.tar.xz.asc');
  const data = Buffer.from(
    'fd377a585a000004e6d6b4460200210116000000742fe5a30100174e6f646578204c696e75782074657374207061636b616765003767b7a466cbb407000130188e1bacec1fb6f37d010000000004595a',
    'hex',
  );
  const signatureData = '-----BEGIN PGP SIGNATURE-----\n\ntest\n-----END PGP SIGNATURE-----\n';
  await writeFile(archive, data);
  await writeFile(signature, signatureData);
  const publisher = 'A1'.repeat(20);
  await writeDistRelease({
    ...project.options, platform: 'linux', publisher,
    package: [`arm64=${archive}`], signature: [`arm64=${signature}`],
  });
  await assertManifest(project, 'linux', 'arm64', 'nodex-linux-arm64.tar.xz', publisher);
  assert.deepEqual(await readFile(path.join(project.dist, 'releases/nodex-linux-arm64.tar.xz')), data);
  assert.equal(await readFile(path.join(project.dist, 'releases/nodex-linux-arm64.tar.xz.asc'), 'utf8'), signatureData);
  assert.deepEqual(await readdir(path.join(project.dist, 'stable')), ['linux-arm64.json']);
});

test('macOS 两种架构各自写入固定路径，已标记的未签名检查包不能替换发布', async t => {
  const project = await fixture(t);
  const footer = Buffer.alloc(512);
  footer.write('koly');
  footer.writeUInt32BE(4, 4);
  footer.writeUInt32BE(512, 8);
  const publisher = 'ABCDE12345';
  const bundleId = 'app.nodex.client.macos';
  const options = {...project.options, platform: 'macos', publisher, 'package-id': bundleId};
  const architectures = ['amd64', 'arm64'];
  const packages = [];
  for (const arch of architectures) {
    const file = path.join(project.folder, `${arch}.dmg`);
    await writeFile(file, Buffer.concat([Buffer.from(arch), footer]));
    packages.push(`${arch}=${file}`);
  }
  await writeDistRelease({...options, package: packages});
  assert.deepEqual((await readdir(path.join(project.dist, 'releases'))).sort(),
    architectures.map(arch => `nodex-macos-${arch}.dmg`));
  assert.deepEqual((await readdir(path.join(project.dist, 'stable'))).sort(),
    architectures.map(arch => `macos-${arch}.json`));
  for (const arch of architectures) {
    await assertManifest(project, 'macos', arch, `nodex-macos-${arch}.dmg`, publisher, undefined, bundleId);
  }

  const unsigned = path.join(project.folder, 'nodex-macos-amd64-unsigned.dmg');
  await writeFile(unsigned, Buffer.concat([Buffer.from('unsigned'), footer]));
  await assert.rejects(writeDistRelease({...options, package: [`amd64=${unsigned}`]}), /未签名/);
  await assert.rejects(writeDistRelease({...options, publisher: 'invalid', package: packages}), /Team ID/);
  await assert.rejects(writeDistRelease({...options, 'package-id': 'invalid', package: packages}), /Bundle ID/);
  const invalid = path.join(project.folder, 'invalid.dmg');
  await writeFile(invalid, Buffer.alloc(600));
  await assert.rejects(writeDistRelease({...options, package: [`amd64=${invalid}`]}), /格式与目标平台不一致/);
  await assertManifest(project, 'macos', 'amd64', 'nodex-macos-amd64.dmg', publisher, undefined, bundleId);
  await writeDistRelease({...options, publisher: 'nodex-standalone', package: packages});
  for (const arch of architectures) {
    await assertManifest(project, 'macos', arch, `nodex-macos-${arch}.dmg`, 'nodex-standalone', undefined, bundleId);
  }
});
