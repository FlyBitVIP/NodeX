import {readFile, writeFile} from 'node:fs/promises';

const header = new URL('../apps/mobile/ios/SharedApple/NodexRelease.h', import.meta.url);

/** 宿主和 Packet Tunnel 的 plist 共用同一份发布版本。 */
export async function appleResources(version, checkOnly = false) {
  const match = /^v(\d{4})\.(\d{4})\.(\d{6})$/.exec(version.display);
  if (!match || match.slice(1).map(Number).join('.') !== version.storeVersion ||
      !/^[1-9]\d{0,3}\.(?:0|[1-9]\d?)\.(?:0|[1-9]\d?)$/.test(version.appleBuild)) {
    throw new Error('Apple 发布版本格式无效');
  }
  const content = '// 由 scripts/prepare-version.mjs 生成，专用于 Xcode 的 Info.plist 预处理。\n' +
    `#define NODEX_STORE_VERSION ${version.storeVersion}\n#define NODEX_APPLE_BUILD ${version.appleBuild}\n#define NODEX_DISPLAY_VERSION ${version.display}\n`;
  const current = await readFile(header, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
  if (current.replaceAll('\r\n', '\n') === content) return;
  if (checkOnly) throw new Error('Apple 版本资源与当前发布版本不一致');
  await writeFile(header, content);
}
