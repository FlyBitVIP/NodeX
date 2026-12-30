const {failure, success} = require('./core.cjs');

// 手动下载通过浏览器打开安装包地址。自动更新由主进程根据签名清单执行。
async function openLinuxUpdate(shell, arch = process.arch) {
  const target = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : undefined;
  if (!target) return failure('UNSUPPORTED_ARCH', '尚未提供当前架构的 Linux 安装包');
  try {
    await shell.openExternal(`https://updates.nodex.page/releases/nodex-linux-${target}.tar.xz`);
    return success({});
  } catch {
    return failure('OPEN_BROWSER_FAILED', '未能打开下载链接，请检查默认浏览器设置', true);
  }
}

module.exports = {openLinuxUpdate};
