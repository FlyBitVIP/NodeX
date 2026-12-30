import {createHash, randomUUID} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {copyFile, mkdir, readFile, rename, rm} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {Readable, Transform, Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath} from 'node:url';
import {createGunzip, createGzip} from 'node:zlib';

const manifest = JSON.parse(await readFile(new URL('../geo-seed/source.json', import.meta.url), 'utf8'));
const cache = fileURLToPath(new URL('../geo-seed', import.meta.url));
const output = resolve(process.argv[2] ?? cache);
const roots = [
  `https://raw.githubusercontent.com/${manifest.repository}/${manifest.revision}`,
  `https://cdn.jsdelivr.net/gh/${manifest.repository}@${manifest.revision}`,
];

async function digestGzip(path) {
  const digest = createHash('sha256');
  await pipeline(createReadStream(path), createGunzip(), new Writable({
    write(chunk, _encoding, callback) {
      digest.update(chunk);
      callback();
    },
  }));
  return digest.digest('hex');
}

async function prepare(directory, {name, asset, sha256}) {
  const path = join(directory, name + '.gz');
  if (await digestGzip(path).catch(() => '') === sha256) return;
  const temporary = join(directory, `.${name}-${randomUUID()}.tmp`);
  const errors = [];
  for (const root of roots) {
    try {
      const response = await fetch(`${root}/${asset}`, {signal: AbortSignal.timeout(90000)});
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      const digest = createHash('sha256');
      let size = 0;
      const verify = new Transform({
        transform(chunk, _encoding, callback) {
          size += chunk.length;
          if (size > 128 * 1024 * 1024) {
            callback(new Error('地理资源超过 128 MiB'));
            return;
          }
          digest.update(chunk);
          callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), verify, createGzip({level: 9}), createWriteStream(temporary, {flags: 'wx'}));
      if (digest.digest('hex') !== sha256) throw new Error('SHA-256 不匹配');
      await rename(temporary, path);
      return;
    } catch (error) {
      errors.push(error.message);
    } finally {
      await rm(temporary, {force: true});
    }
  }
  throw new Error(`无法准备离线地理资源 ${name}：${errors.join('；')}`);
}

// 已校验的本地缓存可重复构建，新的数据必须与上游固定提交的摘要一致。
await Promise.all(manifest.files.map(file => prepare(cache, file)));
if (output !== resolve(cache)) {
  await mkdir(output, {recursive: true});
  // gomobile 从绑定包的 assets 目录收集 AAR 资源。先完成复制，再替换旧文件。
  for (const {name, sha256} of manifest.files) {
    // AAPT 会解压 .gz 后缀并去掉扩展名。用 .seed 保留数据与文件名给运行时解压。
    const path = join(output, name + '.seed');
    await rm(join(output, name + '.gz'), {force: true});
    if (await digestGzip(path).catch(() => '') === sha256) continue;
    const temp = join(output, `.${name}-${randomUUID()}.tmp`);
    try {
      await copyFile(join(cache, name + '.gz'), temp);
      await rename(temp, path);
    } finally {
      await rm(temp, {force: true});
    }
  }
  await copyFile(join(cache, 'source.json'), join(output, 'source.json'));
  await copyFile(fileURLToPath(new URL('../../../THIRD_PARTY_LICENSES/MetaCubeX-geodata-NOTICE.txt', import.meta.url)), join(output, 'NOTICE.txt'));
}
