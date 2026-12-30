import {packager} from '@electron/packager';
import {execFileSync} from 'node:child_process';
import {copyFile, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {archiveLinux, writeLinuxInventory} from './archive.mjs';
import {buildLinuxCore, buildLinuxUpdater} from './build-core.mjs';
import {readUpdatePublicConfig} from '../../../scripts/read-update-public-config.mjs';
import sharedConfig from '../shared-config.js';

const project = fileURLToPath(new URL('../', import.meta.url));
const root = resolve(project, '../..');
const [arch = process.arch, ...versionArgs] = process.argv.slice(2);
if (!['x64', 'arm64'].includes(arch)) throw new Error('请为 Linux 选择 x64 或 arm64');
if (versionArgs.length && (versionArgs.length !== 2 || versionArgs[0] !== '--reuse')) throw new Error('请使用 --reuse vYYYY.MMDD.HHMMSS 指定联发版本');
const releaseArch = arch === 'x64' ? 'amd64' : arch;
const signingKey = process.env.NODEX_LINUX_SIGNING_KEY;
const updateConfig = process.env.NODEX_UPDATE_CONFIG_FILE;
const manifestKey = process.env.NODEX_UPDATE_SIGNING_KEY_FILE;
const passphrase = process.env.NODEX_LINUX_GPG_PASSPHRASE;
delete process.env.NODEX_LINUX_GPG_PASSPHRASE;
const publish = Boolean(signingKey || updateConfig || manifestKey);
const gpg = process.env.NODEX_LINUX_GPG ?? 'gpg';
const gpgHome = process.env.NODEX_LINUX_GPG_HOME;
const gpgArgs = [...(gpgHome ? ['--homedir', gpgHome] : []), '--batch'];
let updates;
if (publish) {
  if (!/^[a-f\d]{40}$/i.test(signingKey ?? '') || !updateConfig || !manifestKey) {
    throw new Error('发布 Linux 安装包需要同时指定 OpenPGP 签名指纹、更新公钥配置和清单签名密钥');
  }
  updates = {config: await readUpdatePublicConfig(updateConfig), publisher: signingKey.toUpperCase()};
  execFileSync(gpg, [...gpgArgs, '--list-secret-keys', signingKey], {stdio: ['ignore', 'ignore', 'inherit']});
}

const display = execFileSync(process.execPath, [join(root, 'scripts', 'prepare-version.mjs'), ...versionArgs], {
  cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
}).trim();
if (!/^v\d{4}\.\d{4}\.\d{6}$/.test(display)) throw new Error('Linux 发布版本无效');
const versionFile = join(root, 'native/core-adapter/release/version.json');
const release = JSON.parse(await readFile(versionFile, 'utf8'));
const {devDependencies} = JSON.parse(await readFile(join(project, 'package.json'), 'utf8'));
const stagingRoot = join(root, '.cache', 'linux-packages');
await mkdir(stagingRoot, {recursive: true});
const checkedRoot = await realpath(stagingRoot);
if (checkedRoot !== stagingRoot) throw new Error('Linux 构建输出目录不能通过链接访问');
const stage = await mkdtemp(join(stagingRoot, '.package-'));
const apiRoot = join(stage, 'app');

try {
  await import('./build-renderer.mjs');
  await mkdir(join(apiRoot, 'dist'), {recursive: true});
  await cp(join(project, 'host'), join(apiRoot, 'host'), {recursive: true});
  await writeFile(join(apiRoot, 'shared-config.json'), JSON.stringify(sharedConfig));
  await cp(join(project, 'dist', 'renderer'), join(apiRoot, 'dist', 'renderer'), {recursive: true});
  await copyFile(join(project, 'dist', 'icon.png'), join(apiRoot, 'dist', 'icon.png'));
  await copyFile(join(root, 'LICENSE'), join(apiRoot, 'LICENSE'));
  await copyFile(join(root, 'THIRD_PARTY_NOTICES.md'), join(apiRoot, 'THIRD_PARTY_NOTICES.md'));
  await cp(join(root, 'THIRD_PARTY_LICENSES'), join(apiRoot, 'THIRD_PARTY_LICENSES'), {recursive: true});
  await writeFile(join(apiRoot, 'package.json'), JSON.stringify({
    name: 'nodex', productName: 'Nodex', version: release.storeVersion, main: 'host/main.cjs', license: 'GPL-3.0-only',
  }));
  const binary = await buildLinuxCore(arch, join(stage, 'nodex-corehost'), updates);
  const updater = await buildLinuxUpdater(arch, join(stage, 'nodex-updater'), updates);
  const [bundle] = await packager({
    dir: apiRoot, name: 'Nodex', executableName: 'nodex', platform: 'linux', arch,
    electronVersion: devDependencies.electron, asar: true, prune: false,
    extraResource: [binary, updater], out: stage,
  });
  if (!bundle) throw new Error('Linux 应用编译失败');
  const currentVersion = JSON.parse(await readFile(versionFile, 'utf8'));
  if (currentVersion.display !== display || currentVersion.build !== release.build) {
    throw new Error('构建期间工作区发布版本发生变化，请重新构建');
  }
  const archiveName = `nodex-linux-${releaseArch}.tar.xz`;
  const archive = join(stage, archiveName);
  await writeLinuxInventory(bundle, releaseArch, release.build);
  await archiveLinux(bundle, archive);
  if (publish) {
    const signatureName = archiveName + '.asc';
    const secretArgs = passphrase ? ['--pinentry-mode', 'loopback', '--passphrase-fd', '0'] : [];
    execFileSync(gpg, [...gpgArgs, ...secretArgs, '--local-user', signingKey, '--armor', '--output', signatureName,
      '--detach-sign', archiveName], {cwd: stage, input: passphrase ? passphrase + '\n' : undefined});
    const status = execFileSync(gpg, [...gpgArgs, '--status-fd', '1', '--verify', signatureName, archiveName], {
      cwd: stage, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
    });
    if (!status.split(/\r?\n/).some(line => line.startsWith(`[GNUPG:] VALIDSIG ${signingKey.toUpperCase()} `))) {
      throw new Error('Linux 发布签名与指定指纹不一致');
    }
    const keyID = process.env.NODEX_UPDATE_KEY_ID;
    execFileSync(process.execPath, [join(root, 'scripts', 'write-dist-release.mjs'),
      '--platform', 'linux', '--version-file', versionFile, '--config', updateConfig, '--signing-key', manifestKey,
      ...(keyID ? ['--key-id', keyID] : []), '--publisher', signingKey.toUpperCase(), '--package',
      `${releaseArch}=${archive}`, '--signature', `${releaseArch}=${join(stage, signatureName)}`,
    ], {cwd: root, stdio: 'inherit'});
  } else {
    const local = join(stagingRoot, archiveName);
    await rename(archive, local);
    console.log(`本地开发包：${local}`);
  }
} finally {
  const checkedStage = await realpath(stage);
  if (checkedStage !== stage || dirname(checkedStage) !== checkedRoot || !basename(stage).startsWith('.package-')) {
    throw new Error('Linux 构建暂存目录超出预期范围');
  }
  await rm(checkedStage, {recursive: true, force: true});
}
