const {spawn} = require('node:child_process');
const {connect} = require('node:net');
const {join} = require('node:path');
const {failure, success} = require('./core.cjs');

function watchResume(window) {
  // 首次 show、光标切换、失去焦点均不检查。某些窗口管理器恢复时同时发 restore 和 show。
  let shown = false;
  let hidden = false;
  const hide = () => { hidden = shown; };
  const show = () => {
    if (!window.isVisible() || window.isMinimized()) return;
    shown = true;
    if (!hidden) return;
    hidden = false;
    window.webContents.send('nodex:resume');
  };
  window.on('hide', hide);
  window.on('minimize', hide);
  window.on('show', show);
  window.on('restore', show);
}

// 界面加载且内核返回状态后确认启动。随机抽象套接字无需文件路径。
function acknowledgeLaunch() {
  const address = process.env.NODEX_UPDATE_READY;
  delete process.env.NODEX_UPDATE_READY;
  if (!/^nodex-ready-[a-f0-9]{32}$/.test(address || '')) return;
  const socket = connect({path: '\0' + address}, () => socket.end('ready\n'));
  socket.on('error', () => socket.destroy());
}

function installerFailure() {
  return failure('UPDATE_INSTALL_FAILED', '无法自动安装。请确认使用独立、可写且未经修改的 Nodex 发行目录，并检查磁盘空间和 xz 工具。', true);
}

// 仅主进程允许调用 prepareInstall。助手从自身路径定位安装目录，独立复验更新凭据，完全不接受界面传入的路径。
async function stageUpdate(core, resources, automatic, launch = spawn) {
  if (!resources) return failure('UPDATE_INSTALL_FAILED', '开发环境不支持自动安装');
  const reply = await core.invoke('updates.prepareInstall', {});
  if (!reply.ok) return reply;
  const info = reply.data;
  if (info?.verified !== true || !/^[a-f0-9]{64}$/i.test(info.sha256) || !Number.isSafeInteger(info.build) ||
      info.packageId !== '' || !/^[A-F0-9]{40}$/.test(info.publisherIdentity) ||
      info.path !== join(core.directory, 'updates', info.sha256.toLowerCase() + '.tar.xz')) return installerFailure();
  return new Promise(resolve => {
    const child = launch(join(resources, 'nodex-updater'), [], {
      stdio: ['pipe', 'pipe', 'ignore'], detached: true,
    });
    let staged = false;
    const cancel = () => { child.stdin.destroy(); child.unref(); };
    const timer = setTimeout(() => {
      cancel();
      child.kill();
      resolve(installerFailure());
    }, 190_000);
    const fail = () => {
      clearTimeout(timer);
      cancel();
      resolve(installerFailure());
    };
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.on('close', () => { if (!staged) fail(); });
    let status = '';
    child.stdout.on('data', data => {
      status += data.toString('utf8');
      if (status.length > 128) return fail();
      if (!status.includes('\n')) return;
      clearTimeout(timer);
      if (status === 'rollback\n') {
        cancel();
        return resolve(failure('UPDATE_INSTALL_FAILED', '此版本上次启动失败，已回退。可手动重试或等待下一版。'));
      }
      if (status !== 'ready\n') return fail();
      staged = true;
      resolve(success({cancel, commit() {
        child.stdin.end('commit\n');
        child.stdout.destroy();
        child.unref();
      }}));
    });
    child.stdin.write(JSON.stringify({directory: core.directory, sha256: info.sha256, automatic}) + '\n');
  });
}

module.exports = {acknowledgeLaunch, stageUpdate, watchResume};
