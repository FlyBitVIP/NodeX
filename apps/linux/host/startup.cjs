const {mkdir, rm} = require('node:fs/promises');
const {homedir} = require('node:os');
const {isAbsolute, join} = require('node:path');
const {atomicWrite, readRegular} = require('./storage.cjs');

const MARKER = 'X-Nodex-Managed=true';

function desktopExec(path) {
  if (!isAbsolute(path) || /[\u0000-\u001f]/.test(path)) throw new Error('无效的启动路径');
  // 桌面文件先解码字段，再解码 Exec 的引号及字段代码，因此反斜杠需双层转义。
  return '"' + path.replace(/[\\`$"]/g, '\\$&').replace(/\\/g, '\\\\').replace(/%/g, '%%') + '"';
}

function startupEntry(executable) {
  return ['[Desktop Entry]', 'Type=Application', 'Name=Nodex', `Exec=${desktopExec(executable)}`,
    'Terminal=false', 'X-GNOME-Autostart-enabled=true', MARKER, ''].join('\n');
}

async function startupSettings(executable, enabled) {
  if (!executable) return {supported: false, enabled: false};
  const base = process.env.XDG_CONFIG_HOME;
  const directory = join(base && isAbsolute(base) ? base : join(homedir(), '.config'), 'autostart');
  const file = join(directory, 'com.nodex.desktop');
  let existing;
  try { existing = (await readRegular(file, 8 * 1024)).toString('utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing && !existing.split(/\r?\n/).includes(MARKER)) return {supported: false, enabled: false};
  if (enabled === undefined) {
    // 只认当前安装目录的启动命令。搬迁后遗留的旧路径、桌面环境禁用的条目均不算已开启。
    const lines = existing?.split(/\r?\n/) ?? [];
    const active = lines.includes(`Exec=${desktopExec(executable)}`) &&
      !lines.some(line => /^(Hidden\s*=\s*true|X-GNOME-Autostart-enabled\s*=\s*false)\s*$/i.test(line));
    return {supported: true, enabled: active};
  }
  if (enabled) {
    await mkdir(directory, {recursive: true, mode: 0o700});
    await atomicWrite(file, startupEntry(executable));
  } else if (existing) {
    await rm(file);
  }
  return {supported: true, enabled};
}

module.exports = {desktopExec, startupSettings};
