import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, rmdir, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {readUpdatePublicConfig} from './read-update-public-config.mjs';

const publicKeys = {'release-1': Buffer.alloc(32, 19).toString('base64')};
const run = promisify(execFile);
const cli = fileURLToPath(new URL('./read-update-public-config.mjs', import.meta.url));

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'nodex-update-public-config-'));
  const file = path.join(directory, 'public-config.json');
  t.after(async () => {
    await unlink(file);
    await rmdir(directory);
  });
  return {
    file,
    write: (value, bom = '') => writeFile(file, bom + JSON.stringify(value), 'utf8'),
  };
}

test('构建只编码可校验的公开更新配置，兼容 UTF-8 BOM', async t => {
  const {file, write} = await fixture(t);
  await write({publicKeys}, '\uFEFF');
  const expected = {manifestBaseUrl: 'https://updates.nodex.page', publicKeys, channel: 'stable'};
  assert.deepEqual(await readUpdatePublicConfig(file), expected);
  const {stdout} = await run(process.execPath, [cli, file]);
  assert.deepEqual(JSON.parse(Buffer.from(stdout.trim(), 'base64').toString('utf8')), expected);

  await write({manifestBaseUrl: 'https://example.test/project/', publicKeys, channel: 'beta'});
  assert.deepEqual(await readUpdatePublicConfig(file), {...expected, manifestBaseUrl: 'https://example.test/project', channel: 'beta'});

  await write({manifestUrl: 'https://example.test/legacy.json', publicKeys});
  assert.deepEqual(await readUpdatePublicConfig(file), {manifestUrl: 'https://example.test/legacy.json', publicKeys, channel: 'stable'});
});

test('不把误填的私钥、带令牌的地址或未识别字段编译进客户端', async t => {
  const {file, write} = await fixture(t);
  await write({publicKeys, signingPrivateKey: 'fixture-not-a-real-secret'});
  await assert.rejects(run(process.execPath, [cli, file]), error => {
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /签名私钥须单独保存/);
    assert.doesNotMatch(error.stderr, /fixture-not-a-real-secret/);
    return true;
  });
  for (const input of [
    {manifestBaseUrl: 'http://example.test'},
    {manifestBaseUrl: 'https://user:secret@example.test'},
    {manifestUrl: 'https://example.test/manifest.json?token=secret'},
    {manifestBaseUrl: 'https://example.test/#fragment'},
    {publicKeys: {'private-key': Buffer.alloc(64, 19).toString('base64')}},
    {publicKeys: {'invalid key id': publicKeys['release-1']}},
  ]) {
    await write({publicKeys, ...input});
    await assert.rejects(readUpdatePublicConfig(file));
  }
});
