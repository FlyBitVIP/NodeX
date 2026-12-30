import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const defaultManifestBaseUrl = 'https://updates.nodex.page';
const publicFields = new Set(['manifestBaseUrl', 'manifestUrl', 'publicKeys', 'channel']);
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);

function publicHTTPS(value) {
  if (typeof value !== 'string' || !value.startsWith('https://') || /[?#\\\s]/.test(value)) {
    throw new Error('更新地址必须使用 HTTPS，且不能含查询参数或片段');
  }
  try {
    const parsed = new URL(value);
    if (parsed.hostname && !parsed.username && !parsed.password) return parsed.href;
  } catch {
    // 错误信息不包含输入值，以免泄露地址中的凭据。
  }
  throw new Error('更新地址无效或包含凭据');
}

export async function readUpdatePublicConfig(file) {
  let input;
  try {
    input = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('无法读取公开更新配置，请使用 UTF-8 JSON 文件');
  }
  if (!isObject(input) || Object.keys(input).some(key => !publicFields.has(key))) {
    throw new Error('公开更新配置含不支持的字段，签名私钥须单独保存');
  }
  if (!isObject(input.publicKeys) || Object.keys(input.publicKeys).length === 0) {
    throw new Error('必须配置可信 Ed25519 更新公钥');
  }
  const publicKeys = Object.fromEntries(Object.entries(input.publicKeys).map(([id, encoded]) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || typeof encoded !== 'string' ||
        !/^[A-Za-z0-9+/]{43}=$/.test(encoded) || Buffer.from(encoded, 'base64').toString('base64') !== encoded) {
      throw new Error('更新公钥格式无效，需要标准 Base64 编码的 32 字节 Ed25519 公钥');
    }
    return [id, encoded];
  }));
  const channel = input.channel ?? 'stable';
  if (typeof channel !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(channel)) {
    throw new Error('更新渠道无效');
  }
  const manifestBaseUrl = publicHTTPS(input.manifestBaseUrl ?? defaultManifestBaseUrl).replace(/\/+$/, '');
  // 仅白名单字段可嵌入客户端。
  return input.manifestUrl === undefined
    ? {manifestBaseUrl, publicKeys, channel}
    : {manifestUrl: publicHTTPS(input.manifestUrl), publicKeys, channel};
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  readUpdatePublicConfig(process.argv[2])
    .then(config => console.log(Buffer.from(JSON.stringify(config), 'utf8').toString('base64')))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
