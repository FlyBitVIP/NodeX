import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {execSync} from 'node:child_process';

const source = fileURLToPath(new URL('.', import.meta.url));
const require = createRequire(import.meta.url);
if (!process.argv[2]) throw new Error('需要编辑器资源输出目录');
const target = path.resolve(process.argv[2]);
// Monaco 的依赖独立于 Metro 的移动端依赖树。
const lockBytes = await fs.readFile(path.join(source, 'package-lock.json'));
const lockHash = createHash('sha256').update(lockBytes).digest('hex');
const stamp = path.join(source, 'node_modules', '.nodex-build.lock');
if (await fs.readFile(stamp, 'utf8').catch(() => '') !== lockHash) {
  execSync('npm ci --ignore-scripts --no-audit --no-fund', {cwd: source, stdio: 'inherit', windowsHide: true});
  await fs.writeFile(stamp, lockHash);
}
const {build} = await import('esbuild');
await fs.mkdir(target, {recursive: true});
// YAML 使用本地语言服务，JavaScript 由 Monaco 高亮、QuickJS 检查语法。
await build({
  absWorkingDir: source,
  entryPoints: {
    editor: 'editor.js',
    'yaml.worker': require.resolve('monaco-yaml/yaml.worker.js'),
    'editor.worker': require.resolve('monaco-editor/esm/vs/editor/editor.worker.js'),
  },
  bundle: true, minify: true, target: 'chrome100', format: 'iife',
  outdir: target, loader: {'.ttf': 'file'}, legalComments: 'eof',
});
await fs.copyFile(path.join(source, 'index.html'), path.join(target, 'index.html'));
// 编辑器从本地文件加载 Schema，禁用远程 Schema 请求。
await fs.copyFile(require.resolve('meta-json-schema/schemas/meta-json-schema.json'), path.join(target, 'meta-json-schema.json'));
const licenses = path.join(target, 'licenses');
await fs.mkdir(licenses, {recursive: true});
const fonts = path.resolve(source, '../typography/fonts');
await fs.copyFile(path.join(fonts, 'JetBrainsMono-Regular.ttf'), path.join(target, 'JetBrainsMono-Regular.ttf'));
await fs.copyFile(path.join(fonts, 'OFL.txt'), path.join(licenses, 'JetBrainsMono-OFL.txt'));
const lock = JSON.parse(lockBytes);
for (const [name, item] of Object.entries(lock.packages)) {
  if (!name || item.dev || !name.startsWith('node_modules/')) continue;
  const dir = path.join(source, name);
  const license = (await fs.readdir(dir)).find(file => /^licen[cs]e(?:\.(?:txt|md))?$/i.test(file));
  if (license) await fs.copyFile(path.join(dir, license), path.join(licenses, name.slice(13).replaceAll('/', '-') + '.txt'));
}

await fs.copyFile(require.resolve('monaco-editor/ThirdPartyNotices.txt'), path.join(licenses, 'Monaco-ThirdPartyNotices.txt'));
