import {createHash, createPublicKey, verify} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {copyFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, rmdir, unlink} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {readUpdatePublicConfig} from './read-update-public-config.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const defaultDist = path.join(root, 'dist');
const androidPackageID = 'com.nodex';
export const packageNames = {
  windows: {amd64: 'nodex-windows-amd64-setup.exe'},
  android: {
    amd64: 'nodex-android-amd64.apk',
    arm64: 'nodex-android-arm64.apk',
    universal: 'nodex-android-universal.apk',
  },
  linux: {amd64: 'nodex-linux-amd64.tar.xz', arm64: 'nodex-linux-arm64.tar.xz'},
  macos: {amd64: 'nodex-macos-amd64.dmg', arm64: 'nodex-macos-arm64.dmg'},
};

function parseFileMap(items, valid, label) {
  const result = new Map();
  for (const pair of items ?? []) {
    const separator = pair.indexOf('=');
    const arch = pair.slice(0, separator);
    if (separator < 0 || !valid.includes(arch) || !pair.slice(separator + 1) || result.has(arch)) {
      throw new Error(`${label}需要提供不重复的有效架构和路径`);
    }
    result.set(arch, path.resolve(pair.slice(separator + 1)));
  }
  return result;
}

async function statIfExists(file) {
  return lstat(file).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

async function ordinaryFile(file) {
  const info = await statIfExists(file);
  if (!info?.isFile()) throw new Error(`不是普通文件：${file}`);
}

async function ensureDirectory(directory) {
  await mkdir(directory, {recursive: true});
  if (!(await lstat(directory)).isDirectory() || path.relative(directory, await realpath(directory))) {
    throw new Error(`发布目录不能通过文件链接访问：${directory}`);
  }
}

function isInside(directory, file) {
  const relative = path.relative(directory, file);
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

// 暂存文件按平台校验包格式，代码签名由各平台构建脚本验证。
export async function checkPackage(file, platform) {
  const handle = await open(file, 'r');
  try {
    const {size} = await handle.stat();
    if (size < 4 || size > 2 ** 30) throw new Error('安装包大小无效');
    const head = Buffer.alloc(64);
    await handle.read(head, 0, head.length, 0);
    const magic = head.subarray(0, 4).toString('hex');
    if (platform === 'android' && magic === '504b0304') return;
    if (platform === 'linux' && head.subarray(0, 6).toString('hex') === 'fd377a585a00') return;
    if (platform === 'macos' && size > 512) {
      const footer = Buffer.alloc(12);
      await handle.read(footer, 0, footer.length, size - 512);
      if (footer.toString('ascii', 0, 4) === 'koly' && footer.readUInt32BE(4) === 4 &&
          footer.readUInt32BE(8) === 512) return;
    }
    if (platform === 'windows' && size >= head.length && magic.startsWith('4d5a')) {
      const peOffset = head.readUInt32LE(60);
      if (peOffset >= head.length && peOffset <= size - 4) {
        const signature = Buffer.alloc(4);
        await handle.read(signature, 0, signature.length, peOffset);
        if (signature.toString('hex') === '50450000') return;
      }
    }
    throw new Error('安装包格式与目标平台不一致');
  } finally {
    await handle.close();
  }
}

function publisherIdentity(platform, publisher) {
  const value = publisher?.trim() ?? '';
  if (platform === 'android') {
    const digest = value.toLowerCase().replace(/^sha256:/, '').replaceAll(':', '');
    if (!/^[\da-f]{64}$/.test(digest)) throw new Error('Android 发布需要 APK 签名证书的 SHA-256 指纹');
    return `sha256:${digest}`;
  }
  if (platform === 'windows' && !value) throw new Error('Windows 发布需要 Authenticode 签名证书发布者');
  if (platform === 'macos' && value !== 'nodex-standalone' && !/^[A-Z0-9]{10}$/.test(value)) {
    throw new Error('macOS 发布者应为 nodex-standalone 或已有的 Apple Developer Team ID');
  }
  return value;
}

function packageIdentity(platform, bundleId) {
  if (platform === 'android') return androidPackageID;
  if (platform !== 'macos') return '';
  if (typeof bundleId !== 'string' || bundleId.length > 255 || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(bundleId)) {
    throw new Error('macOS 发布需要有效的 Bundle ID');
  }
  return bundleId;
}

function selectSigningKey(publicKeys, requestedID) {
  const ids = Object.keys(publicKeys);
  const keyID = requestedID || (ids.length === 1 ? ids[0] : '');
  if (!Object.hasOwn(publicKeys, keyID)) throw new Error('请选择公开更新配置中存在的签名公钥 ID');
  const prefix = Buffer.from('302a300506032b6570032100', 'hex');
  const raw = Buffer.from(publicKeys[keyID], 'base64');
  const publicKey = createPublicKey({key: Buffer.concat([prefix, raw]), format: 'der', type: 'spki'});
  return {keyID, publicKey};
}

async function assertManifest(file, stagedPackage, expected, keyID, publicKey) {
  const envelope = JSON.parse(await readFile(file, 'utf8'));
  const payload = Buffer.from(envelope.payload, 'base64');
  const signature = Buffer.from(envelope.signature, 'base64');
  if (envelope.keyId !== keyID || !verify(null, payload, publicKey, signature)) {
    throw new Error('更新清单签名与内置公钥不匹配');
  }
  const signed = JSON.parse(payload);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(stagedPackage)) hash.update(chunk);
  expected.size = (await lstat(stagedPackage)).size;
  expected.sha256 = hash.digest('hex');
  if (Object.entries(expected).some(([name, value]) => signed[name] !== value)) {
    throw new Error('更新清单与暂存安装包不匹配');
  }
}

async function sign(options) {
  const {signingKey, keyID, publicKey, stageFile, packageURL, platform, arch, version, publisher, packageId, out} = options;
  // 仅离线签名器读取私钥，生成的清单使用客户端公钥复验。
  const {GOOS, GOARCH, ...hostEnv} = process.env;
  const result = spawnSync('go', [
    'run', './updater/cmd/manifest',
    '-key', signingKey, '-key-id', keyID,
    '-package', stageFile, '-url', packageURL, '-out', out,
    '-platform', platform, '-arch', arch,
    '-version', version.display, '-build', String(version.build),
    '-publisher', publisher, '-package-id', packageId,
  ], {cwd: path.join(root, 'native/core-adapter'), env: {...hostEnv, GOWORK: 'off'}, windowsHide: true});
  if (result.error) throw new Error(`无法启动离线签名工具：${result.error.code ?? '进程启动失败'}`);
  if (result.status !== 0) throw new Error('更新清单签名失败，请检查离线签名工具与私钥');
  await assertManifest(out, stageFile, {
    schemaVersion: 1, product: 'nodex', channel: 'stable', platform, arch,
    version: version.display, build: version.build, packageUrl: packageURL, publisherIdentity: publisher,
    packageId,
  }, keyID, publicKey);
}

// 安装包和分离签名先于更新清单写入，替换失败时通过暂存副本回滚。
async function replaceRelease(stage, dist, relativeFiles) {
  const files = [];
  for (const [index, relative] of relativeFiles.entries()) {
    const target = path.join(dist, relative);
    const before = await statIfExists(target);
    if (before && !before.isFile()) throw new Error(`发布目标不是普通文件：${relative}`);
    const backup = before && path.join(stage, `backup-${index}`);
    if (backup) await copyFile(target, backup);
    files.push({target, backup, staged: path.join(stage, relative)});
  }
  const replaced = [];
  try {
    for (const file of files) {
      await rename(file.staged, file.target);
      replaced.push(file);
    }
  } catch (error) {
    const recoveryErrors = [];
    for (const file of replaced.reverse()) {
      try {
        if (file.backup) await rename(file.backup, file.target);
        else await unlink(file.target);
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError);
      }
    }
    if (recoveryErrors.length) {
      throw new AggregateError([error, ...recoveryErrors], `发布替换与恢复失败，保留暂存目录：${stage}`);
    }
    throw error;
  }
  return files.map(file => file.target);
}

// 发布参数校验在获取目录锁之前完成。
async function readReleasePlan(options) {
  const {platform, config, 'version-file': versionFile, 'signing-key': keyFile} = options;
  if (!Object.hasOwn(packageNames, platform) || !config || !versionFile || !keyFile) {
    throw new Error('正式打包需要 --platform windows|android|linux|macos、--version-file、--config 和 --signing-key');
  }
  const names = packageNames[platform];
  const packages = parseFileMap(options.package, Object.keys(names), '安装包参数');
  const signatures = parseFileMap(options.signature, platform === 'linux' ? [...packages.keys()] : [], 'GPG 签名参数');
  const requiresAllArchitectures = platform === 'windows' || platform === 'android';
  if (!packages.size || (requiresAllArchitectures && packages.size !== Object.keys(names).length)) {
    throw new Error('没有为本次发布提供完整目标架构的安装包');
  }
  if (platform === 'linux' && signatures.size !== packages.size) throw new Error('每个 Linux 安装包都需要 GPG 分离签名');
  if (platform === 'macos' && [...packages.values()].some(file => /-unsigned\.dmg$/i.test(file))) {
    throw new Error('未签名的 macOS 检查包不能写入正式发布目录');
  }
  const publisher = publisherIdentity(platform, options.publisher);
  const packageId = packageIdentity(platform, options['package-id']);
  const version = JSON.parse(await readFile(versionFile, 'utf8'));
  if (!/^v\d{4}\.\d{4}\.\d{6}$/.test(version.display) || !Number.isSafeInteger(version.build) || version.build < 2) {
    throw new Error('安装包发布版本或构建号无效');
  }
  const {manifestBaseUrl, publicKeys, channel} = await readUpdatePublicConfig(config);
  if (!manifestBaseUrl || channel !== 'stable') throw new Error('正式发布需要 stable 渠道的 manifestBaseUrl 公开配置');
  const keys = selectSigningKey(publicKeys, options['key-id']);
  const dist = path.resolve(options.dist ?? defaultDist);
  const signingKey = await realpath(keyFile);
  if ([defaultDist, dist].some(directory => isInside(directory, signingKey))) {
    throw new Error('离线签名私钥必须放在公开 dist 目录之外');
  }
  const signing = {signingKey, ...keys, version, publisher, packageId};
  return {dist, platform, packages, signatures, names, manifestBaseUrl, signing};
}

async function acquireReleaseLock(dist) {
  // 发布锁位于上传目录之外。
  await ensureDirectory(dist);
  const lock = dist + '.release.lock';
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      await mkdir(lock);
      return lock;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) throw new Error('等待其他发布任务写入 dist 超时');
      await delay(500);
    }
  }
}

async function stageRelease(stage, plan) {
  const {platform, packages, signatures, names, manifestBaseUrl, signing} = plan;
  await mkdir(path.join(stage, 'releases'));
  await mkdir(path.join(stage, 'stable'));
  const releaseFiles = [];
  const manifestFiles = [];
  for (const [arch, input] of packages) {
    const name = names[arch];
    const relative = path.join('releases', name);
    const stageFile = path.join(stage, relative);
    await ordinaryFile(input);
    await copyFile(input, stageFile);
    await checkPackage(stageFile, platform);
    releaseFiles.push(relative);
    const detached = signatures.get(arch);
    if (detached) {
      const stagedSignature = stageFile + '.asc';
      await ordinaryFile(detached);
      await copyFile(detached, stagedSignature);
      if ((await lstat(stagedSignature)).size > 64 * 1024 ||
          !(await readFile(stagedSignature, 'utf8')).startsWith('-----BEGIN PGP SIGNATURE-----')) {
        throw new Error('Linux GPG 分离签名格式无效');
      }
      releaseFiles.push(relative + '.asc');
    }
    // 通用 APK 仅供手动下载，更新清单按设备架构生成。
    if (arch === 'universal') continue;
    const manifest = path.join('stable', `${platform}-${arch}.json`);
    const packageURL = manifestBaseUrl.replace(/\/+$/, '') + '/releases/' + name;
    await sign({...signing, stageFile, packageURL, platform, arch, out: path.join(stage, manifest)});
    manifestFiles.push(manifest);
  }
  return [...releaseFiles, ...manifestFiles];
}

async function removeReleaseStage(stage, dist) {
  // 暂存目录的实际路径及父目录必须与创建时一致。
  const parent = path.dirname(dist);
  const resolved = await realpath(stage);
  if (path.relative(stage, resolved) || path.relative(parent, path.dirname(resolved))) {
    throw new Error(`发布暂存目录路径已变化，停止清理：${stage}`);
  }
  await rm(resolved, {recursive: true, force: true});
}

export async function writeDistRelease(options) {
  const plan = await readReleasePlan(options);
  const {dist} = plan;
  const lock = await acquireReleaseLock(dist);
  let stage;
  let retainStage = false;
  try {
    await ensureDirectory(path.join(dist, 'releases'));
    await ensureDirectory(path.join(dist, 'stable'));
    stage = await mkdtemp(path.join(path.dirname(dist), '.nodex-release-'));
    const files = await stageRelease(stage, plan);
    return await replaceRelease(stage, dist, files);
  } catch (error) {
    // 回滚不完整时，暂存目录可能包含原文件的唯一副本。
    retainStage = error instanceof AggregateError;
    throw error;
  } finally {
    try {
      if (stage && !retainStage) await removeReleaseStage(stage, dist);
    } finally {
      await rmdir(lock);
    }
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const {values} = parseArgs({options: {
      platform: {type: 'string'},
      'version-file': {type: 'string'},
      config: {type: 'string'},
      'signing-key': {type: 'string'},
      'key-id': {type: 'string'},
      publisher: {type: 'string'},
      'package-id': {type: 'string'},
      package: {type: 'string', multiple: true},
      signature: {type: 'string', multiple: true},
      dist: {type: 'string'},
    }});
    for (const file of await writeDistRelease(values)) console.log(file);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
