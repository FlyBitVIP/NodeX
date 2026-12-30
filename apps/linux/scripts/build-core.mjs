import {execFileSync} from 'node:child_process';
import {chmod, mkdir} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const adapter = resolve(project, '../../native/core-adapter');

function build(arch, output, target, updates) {
  const goArch = {x64: 'amd64', arm64: 'arm64'}[arch];
  if (!goArch) throw new Error('Linux 构建支持 x64 和 arm64');
  // 仅传入白名单重建后的公开配置，签名私钥和口令不进入二进制文件。
  const flags = ['-s', '-w'];
  if (updates) {
    flags.push('-X', 'nodex/core-adapter/updater.PublicConfigBase64=' + Buffer.from(JSON.stringify(updates.config)).toString('base64'));
    if (target !== './cmd/corehost') flags.push('-X', 'main.publisher=' + updates.publisher);
  }
  execFileSync('go', ['build', '-trimpath', '-tags', 'with_gvisor,nodex_geo_bundle', '-ldflags', flags.join(' '), '-o', output, target], {
    cwd: adapter,
    env: {...process.env, GOOS: 'linux', GOARCH: goArch, CGO_ENABLED: '0', GOWORK: 'off'},
    stdio: 'inherit',
  });
}

export async function buildLinuxCore(arch = process.arch, output = join(project, 'dist', 'native', 'nodex-corehost'), updates) {
  await mkdir(dirname(output), {recursive: true});
  execFileSync(process.execPath, [join(adapter, 'scripts', 'prepare-mihomo.mjs')], {stdio: 'inherit'});
  execFileSync(process.execPath, [join(adapter, 'scripts', 'prepare-geo.mjs')], {stdio: 'inherit'});
  build(arch, output, './cmd/corehost', updates);
  await chmod(output, 0o755);
  return output;
}

export async function buildLinuxUpdater(arch, output, updates) {
  build(arch, output, './cmd/corehost/desktop_linux_update', updates);
  await chmod(output, 0o755);
  return output;
}

if (resolve(process.argv[1] ?? '.') === fileURLToPath(import.meta.url)) {
  console.log(await buildLinuxCore(process.argv[2]));
}
