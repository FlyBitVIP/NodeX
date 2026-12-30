const {randomUUID} = require('node:crypto');
const {constants} = require('node:fs');
const {chmod, mkdir, mkdtemp, open, rename, rm} = require('node:fs/promises');
const {basename, dirname, join} = require('node:path');

// 存储权限按完整键名匹配，桌面网络开关使用独立的存储键。
const keys = new Set(['nodex.client.v1', 'nodex.settings.v1', 'nodex.service-settings.v1', 'nodex.desktop-network.v1', 'nodex.client.v1.delay-history', 'nodex.client.v1.selection']);
const diagnosisKey = /^nodex\.diagnosis\.v1\.[a-f0-9]{8}$/;
const recoverableKeys = new Set(['nodex.client.v1', 'nodex.settings.v1']);
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_ENVELOPE = MAX_BYTES + 4096;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
const UTF8 = new TextDecoder('utf-8', {fatal: true});

class StorageCorruptError extends Error {
  constructor() { super('本机配置文件无法读取'); }
}

async function privateDirectory(directory) {
  await mkdir(directory, {recursive: true, mode: 0o700});
  await chmod(directory, 0o700);
}

async function atomicWrite(path, contents) {
  const temporary = join(dirname(path), `.write-${randomUUID()}`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    try { await file.writeFile(contents); await file.sync(); } finally { await file.close(); }
    await rename(temporary, path);
  } finally {
    await rm(temporary, {force: true});
  }
}

async function readRegular(path, maxBytes) {
  const file = await open(path, READ_FLAGS);
  try {
    const status = await file.stat();
    if (!status.isFile() || status.size > maxBytes) throw new Error('不支持的文件或内容过大');
    // 文件可能由另一个程序并行修改，最多只读取声明上限加一个字节。
    const data = Buffer.allocUnsafe(Math.min(status.size + 1, maxBytes + 1));
    let length = 0;
    while (length < data.length) {
      const {bytesRead} = await file.read(data, length, data.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > status.size || length > maxBytes) throw new Error('文件内容读取期间已发生变化');
    return data.subarray(0, length);
  } finally { await file.close(); }
}

async function storedMode(path) {
  let file;
  try { file = await open(path, READ_FLAGS); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  try {
    if (!(await file.stat()).isFile()) throw new Error('不支持的本机应用存储');
    const header = Buffer.alloc(1);
    const {bytesRead} = await file.read(header, 0, 1, 0);
    return bytesRead ? header[0] : undefined;
  } finally { await file.close(); }
}

class PrivateStorage {
  #writes = Promise.resolve();

  constructor(directory, encryption) { this.directory = directory; this.encryption = encryption; }

  file(key) {
    if (typeof key !== 'string' || !keys.has(key) && !diagnosisKey.test(key)) throw new Error('应用存储键无效');
    return join(this.directory, `${key}.store`);
  }

  async get(key) {
    const path = this.file(key);
    // 旧存储的 0/1 字节是格式标识。迁移与保存共用队列，避免晚返回的密钥环覆盖新选择。
    return this.#serializeWrite(async () => {
      let envelope;
      try { envelope = await readRegular(path, MAX_ENVELOPE); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      const legacy = envelope[0] === 0 || envelope[0] === 1;
      const content = legacy ? envelope.subarray(1) : envelope;
      const clear = envelope[0] === 1 ? await this.#decrypt(content) : content;
      if (clear.length > MAX_BYTES) throw new Error('本机应用数据超过大小限制');
      let value;
      try { value = JSON.parse(UTF8.decode(clear)); }
      catch { throw new StorageCorruptError(); }
      if (legacy) {
        await privateDirectory(this.directory);
        await atomicWrite(path, clear);
      }
      return value;
    });
  }

  async #decrypt(content) {
    if (!this.encryption?.decryptStringAsync) throw new Error('系统密钥环暂不可用');
    const {result} = await this.encryption.decryptStringAsync(content);
    if (typeof result !== 'string') throw new Error('无法解密旧配置');
    return Buffer.from(result);
  }

  async #encode(value, path, original) {
    const text = JSON.stringify(value);
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) throw new Error('本机应用数据超过大小限制');
    // 首次写入前需验证已有密文，密钥环暂不可用时拒绝覆盖。
    if ((original ? original[0] : await storedMode(path)) === 1) {
      const saved = original ?? await readRegular(path, MAX_ENVELOPE);
      const clear = await this.#decrypt(saved.subarray(1));
      if (!original) JSON.parse(UTF8.decode(clear));
    }
    return Buffer.from(text);
  }

  #serializeWrite(action) {
    const write = this.#writes.then(action);
    this.#writes = write.catch(() => {});
    return write;
  }

  async set(key, value) {
    const path = this.file(key);
    return this.#serializeWrite(async () => {
      const contents = await this.#encode(value, path);
      await privateDirectory(this.directory);
      await atomicWrite(path, contents);
    });
  }

  async recover(key, value) {
    if (!recoverableKeys.has(key)) throw new Error('此状态不能通过兼容性恢复替换');
    const path = this.file(key);
    return this.#serializeWrite(async () => {
      const original = await readRegular(path, MAX_ENVELOPE);
      const contents = await this.#encode(value, path, original);
      const backups = join(this.directory, 'recovery');
      await privateDirectory(backups);
      const backupPath = join(await mkdtemp(join(backups, 'configuration-')), basename(path));
      // 保存原始封装字节，完成备份后才原子替换当前记录。
      await atomicWrite(backupPath, original);
      await atomicWrite(path, contents);
      return {backupPath};
    });
  }
}

module.exports = {PrivateStorage, StorageCorruptError, privateDirectory, atomicWrite, readRegular};
