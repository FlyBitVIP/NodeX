const {readFile} = require('node:fs/promises');
const {extname, join} = require('node:path');
const {readRegular} = require('./storage.cjs');

const ORIGIN = 'nodex-app://desktop';
const ENTRY = ORIGIN + '/';
const MAX_IMAGE = 12 * 1024 * 1024;
const imagePattern = /^background-[\da-f-]{36}\.(?:png|jpg|webp)$/;
const assetPattern = /^assets\/[a-z0-9_.-]+\.(?:png|jpg|svg|ttf)$/i;
const mimeTypes = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.css', 'text/css; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.webp', 'image/webp'], ['.svg', 'image/svg+xml'], ['.ttf', 'font/ttf'],
]);
const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
};

function backgroundName(uri) {
  if (typeof uri !== 'string' || !uri.startsWith(ORIGIN + '/background/')) return undefined;
  const name = uri.slice((ORIGIN + '/background/').length);
  return imagePattern.test(name) ? name : undefined;
}

/** 自定义协议仅可读取应用内置页面和已导入的背景图片。 */
function rendererProtocol(directory, images) {
  return async request => {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, {status: 405, headers: SECURITY_HEADERS});
    const url = new URL(request.url);
    if (url.protocol !== 'nodex-app:' || url.hostname !== 'desktop' || url.port || url.username || url.password) {
      return new Response(null, {status: 404, headers: SECURITY_HEADERS});
    }
    const raw = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const background = backgroundName(url.href);
    try {
      let body;
      if (background) body = await readRegular(join(images, background), MAX_IMAGE);
      else if (['index.html', 'window.css', 'renderer.js'].includes(raw) || assetPattern.test(raw)) body = await readFile(join(directory, raw));
      else return new Response(null, {status: 404, headers: SECURITY_HEADERS});
      return new Response(request.method === 'HEAD' ? null : body, {headers: {...SECURITY_HEADERS, 'content-type': mimeTypes.get(extname(raw))}});
    } catch { return new Response(null, {status: 404, headers: SECURITY_HEADERS}); }
  };
}

function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return undefined;
}

module.exports = {ENTRY, ORIGIN, MAX_IMAGE, backgroundName, imagePattern, rendererProtocol, imageType};
