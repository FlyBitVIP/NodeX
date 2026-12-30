import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {lstat, readdir, rename, rm, writeFile} from 'node:fs/promises';
import {basename, join} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {pack} from 'tar-stream';

const executables = new Set(['nodex', 'nodex-corehost', 'nodex-updater', 'chrome-sandbox', 'chrome_crashpad_handler']);

// 签名归档同时覆盖完整目录清单。安装后增删或修改文件均停止自动替换，防止误删用户内容。
export async function writeLinuxInventory(directory, arch, build) {
  const files = Object.create(null);
  async function collect(prefix) {
    for (const name of (await readdir(join(directory, prefix))).sort()) {
      const path = prefix + name;
      const file = join(directory, path);
      const stat = await lstat(file);
      if (stat.isDirectory()) await collect(path + '/');
      else if (stat.isFile()) {
        const hash = createHash('sha256');
        for await (const bytes of createReadStream(file)) hash.update(bytes);
        files[path] = hash.digest('hex');
      } else throw new Error('发行目录包含链接或特殊文件');
    }
  }
  await collect('');
  await writeFile(join(directory, 'resources', 'nodex-inventory.json'), JSON.stringify({arch, build, files}), {flag: 'wx'});
}

/** 发行包可从 Windows 构建。主动写入 Linux 可执行位，关闭 setuid，使用可重现的归档路径。 */
export async function archiveLinux(directory, file) {
  const stream = pack();
  const temporary = file + `.tmp-${process.pid}`;
  // Windows 自带 bsdtar，可从标准输入读取已设好权限和时间戳的 TAR 再压为 XZ。
  const [command, args] = process.platform === 'win32'
    ? ['tar.exe', ['-cJf', '-', '--options', 'xz:compression-level=6,xz:threads=4', '@-']]
    : ['xz', ['-6', '-T4', '-c']];
  const compressor = spawn(command, args, {windowsHide: true, stdio: ['pipe', 'pipe', 'inherit']});
  const compressed = new Promise((resolve, reject) => {
    compressor.once('error', error => reject(new Error(`无法启动 XZ 压缩工具 ${command}`, {cause: error})));
    compressor.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Linux 安装包 XZ 压缩失败：${signal ?? code}`));
    });
  });
  const tasks = [
    pipeline(stream, compressor.stdin),
    pipeline(compressor.stdout, createWriteStream(temporary, {flags: 'wx'})),
    compressed,
  ];
  const save = Promise.all(tasks);
  void save.catch(() => {});
  async function add(physical, name) {
    const metadata = await lstat(physical);
    const header = {name, uid: 0, gid: 0, mtime: new Date(0)};
    if (metadata.isDirectory()) {
      stream.entry({...header, type: 'directory', mode: 0o755});
      const entries = await readdir(physical);
      for (const child of entries.sort()) await add(join(physical, child), name + '/' + child);
      return;
    }
    if (!metadata.isFile()) throw new Error(`发布内容类型无效：${name}`);
    const executable = executables.has(basename(name)) || /\.so(?:\.\d+)*$/.test(name);
    await pipeline(createReadStream(physical), stream.entry({
      ...header, type: 'file', size: metadata.size, mode: executable ? 0o755 : 0o644,
    }));
  }
  try {
    await add(directory, basename(directory));
    stream.finalize();
    await save;
    await rename(temporary, file);
  } catch (error) {
    stream.destroy();
    compressor.kill();
    await Promise.allSettled(tasks);
    throw error;
  } finally {
    await rm(temporary, {force: true});
  }
}
