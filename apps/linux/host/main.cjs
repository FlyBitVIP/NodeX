const {app, BrowserWindow, clipboard, dialog, ipcMain, protocol, safeStorage, screen, session, shell} = require('electron');
const {randomUUID} = require('node:crypto');
const {readdir, rm} = require('node:fs/promises');
const {basename, join} = require('node:path');
const {CoreBridge, MAX_FRAME, failure, success} = require('./core.cjs');
const {DesktopNetwork, prepareRuleProxy, prepareSubscriptionProxy, webUrl} = require('./network.cjs');
const {ENTRY, ORIGIN, MAX_IMAGE, backgroundName, imagePattern, rendererProtocol, imageType} = require('./protocol.cjs');
const {startupSettings} = require('./startup.cjs');
const {openLinuxUpdate} = require('./manual-update.cjs');
const {acknowledgeLaunch, stageUpdate, watchResume} = require('./update.cjs');
const {PrivateStorage, StorageCorruptError, atomicWrite, privateDirectory, readRegular} = require('./storage.cjs');
const {BACKUP_WIRE_LIMIT, configBackup} = require('./config-backup.cjs');
const {initialWindowLayout} = require('./window-layout.cjs');

const CORE_METHODS = new Set([
  'core.snapshot', 'core.desktopResume', 'core.validate', 'core.start', 'core.stop', 'core.select', 'core.mode',
  'core.systemProxy', 'core.tun', 'core.lan', 'core.delay', 'core.previewDelay',
  'core.subscriptionDownload', 'core.nodeDiagnosis', 'core.diagnosisProgress',
  'core.egress', 'core.services', 'core.connectionPage', 'core.closeConnection',
  'core.rules.get', 'core.rules.set', 'core.rules.trace', 'core.rules.script', 'core.rules.scriptSyntax',
  'settings.get', 'settings.set', 'settings.sync', 'resources.list', 'resources.update', 'resources.prepareRule', 'resources.ruleStatus', 'resources.ruleContents',
  'diagnostics.get', 'dns.query', 'dns.records', 'dns.clear', 'logs.get', 'logs.clear', 'records.get',
  'traffic.get', 'traffic.clear', 'traffic.retention',
  'mitm.get', 'mitm.configure', 'mitm.certificate', 'mitm.set', 'mitm.records', 'mitm.clear',
]);
const linkQueue = [];
let windowHandle;

function queueLinks(args) {
  for (const argument of args) {
    if (linkQueue.length >= 8) return;
    if (argument.length <= 8192 && /^(nodex|clash):\/\/install-config\?/i.test(argument) && !linkQueue.includes(argument)) linkQueue.push(argument);
  }
}

function createDesktop(windowIcon) {
  // Wayland 无法查询全局指针或指定窗口位置，由合成器安排位置，尺寸按主屏计算。
  const ozonePlatform = app.commandLine.getSwitchValue('ozone-platform');
  const wayland = ozonePlatform === 'wayland' ||
    (ozonePlatform !== 'x11' && (process.env.XDG_SESSION_TYPE === 'wayland' || !!process.env.WAYLAND_DISPLAY));
  const display = wayland ? screen.getPrimaryDisplay() : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const {x, y, maximized, ...size} = initialWindowLayout(display);
  const window = new BrowserWindow({
    ...size, ...(wayland ? {} : {x, y}),
    title: 'Nodex', icon: windowIcon, backgroundColor: '#111111',
    show: false, autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, spellcheck: false,
    },
  });
  window.setMenu(null);
  watchResume(window);
  window.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-redirect', event => event.preventDefault());
  window.once('ready-to-show', () => {
    if (maximized) window.maximize();
    window.show();
  });
  window.on('closed', () => { windowHandle = undefined; });
  window.loadURL(ENTRY).catch(() => {
    dialog.showErrorBox('Nodex', '无法加载 Linux 桌面界面，请重新构建或安装。');
    app.quit();
  });
  return window;
}

async function initialize() {
  const dataDirectory = app.getPath('userData');
  const coreDirectory = join(dataDirectory, 'core');
  const images = join(dataDirectory, 'appearance');
  await Promise.all([dataDirectory, coreDirectory, images].map(privateDirectory));
  const coreBinary = app.isPackaged ? join(process.resourcesPath, 'nodex-corehost')
    : join(__dirname, '..', 'dist', 'native', 'nodex-corehost');
  const executable = app.isPackaged ? process.execPath : undefined;
  const core = new CoreBridge(coreBinary, coreDirectory);
  const network = new DesktopNetwork();
  const storage = new PrivateStorage(join(dataDirectory, 'store'), safeStorage);
  const backup = configBackup(dialog, () => windowHandle, images);
  const renderer = join(__dirname, '..', 'dist', 'renderer');
  protocol.handle('nodex-app', rendererProtocol(renderer, images));
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);

  async function pickFile(background, script = false) {
    const result = await dialog.showOpenDialog(windowHandle, {
      title: background ? '选择背景图片' : script ? '选择分流脚本' : '选择订阅文件',
      properties: ['openFile'],
      filters: background ? [{name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp']}]
        : script ? [{name: 'JavaScript', extensions: ['js', 'txt']}]
          : [{name: '订阅文件', extensions: ['yaml', 'yml', 'txt', 'conf']}],
    });
    if (result.canceled || !result.filePaths[0]) return success({cancelled: true});
    const chosen = result.filePaths[0];
    const bytes = await readRegular(chosen, background ? MAX_IMAGE : script ? 128 * 1024 : 10 * 1024 * 1024);
    if (!background) return success({name: basename(chosen), content: bytes.toString('utf8')});
    const extension = imageType(bytes);
    if (!extension) return failure('IMAGE_INVALID', '仅支持 PNG、JPEG 或 WebP 背景图片');
    const name = `background-${randomUUID()}.${extension}`;
    await atomicWrite(join(images, name), bytes);
    return success({uri: ORIGIN + '/background/' + name, name: basename(chosen)});
  }

  let closing = false;
  let closed = false;
  let staging = false;
  let confirmingUpdate = !!process.env.NODEX_UPDATE_READY;
  const cancelLaunch = () => app.quit();
  async function installUpdate(automatic) {
    if (staging || closing || closed) return failure('UPDATE_INSTALL_FAILED', '正在安装更新或退出');
    staging = true;
    let staged;
    try {
      const reply = await stageUpdate(core, app.isPackaged ? process.resourcesPath : undefined, automatic);
      if (!reply.ok) return reply;
      staged = reply.data;
      if (closing || closed) return failure('UPDATE_INSTALL_FAILED', '正在退出');
      closing = true;
      try {
        // 预检和解压期间网络保持运行，关停失败时取消目录交换。
        const stopped = await core.close();
        if (!stopped.ok) return failure('UPDATE_INSTALL_FAILED', stopped.error?.message || '网络设置尚未恢复');
        closed = true;
        network.close();
        staged.commit();
        staged = undefined;
        setImmediate(() => app.quit());
        return success({started: true});
      } finally { closing = false; }
    } finally {
      staged?.cancel();
      staging = false;
    }
  }

  const resolveProxy = url => session.defaultSession.resolveProxy(url);
  const hostRequest = async (method, data) => {
    if (CORE_METHODS.has(method)) {
      if (method === 'core.subscriptionDownload') {
        const error = await prepareSubscriptionProxy(data, resolveProxy);
        if (error) return error;
      } else if (method === 'resources.prepareRule') {
        await prepareRuleProxy(data, resolveProxy);
      }
      const result = await core.invoke(method, data);
      // 本地界面加载且内核可读取状态即视为启动成功，订阅和节点的网络可用性不参与判断。
      if (confirmingUpdate && result.ok && (method === 'core.snapshot' || method === 'core.desktopResume')) {
        confirmingUpdate = false;
        process.removeListener('SIGTERM', cancelLaunch);
        acknowledgeLaunch();
      }
      if ((method === 'core.snapshot' || method === 'core.mode') && result.ok && result.data?.capabilities) {
        result.data.capabilities = {...result.data.capabilities, openLogsFolder: true, startup: !!executable};
      }
      return result;
    }
    switch (method) {
      case 'updates.check': return core.invoke(method, {});
      case 'updates.progress': return core.invoke(method, {id: data.id});
      case 'updates.download': {
        const result = await core.invoke(method, {id: data.id});
        if (result.ok && result.data) delete result.data.path;
        return result;
      }
      case 'updates.install': return installUpdate(data.automatic === true);
      case 'storage.get': return success({value: await storage.get(data.key)});
      case 'storage.set': await storage.set(data.key, data.value); return success({});
      case 'storage.recover': return success(await storage.recover(data.key, data.value));
      case 'settings.legacy.get': return success({present: false});
      case 'platform.fetch': return network.request(data);
      case 'platform.cancelFetch': network.cancel(data.id); return success({});
      case 'platform.openUrl': await shell.openExternal(webUrl(data.url).href); return success({});
      case 'platform.openLinuxUpdate': return openLinuxUpdate(shell);
      case 'platform.copyText':
        if (typeof data.text !== 'string' || Buffer.byteLength(data.text) > 256 * 1024) return failure('COPY_INVALID', '复制内容无效或过长');
        clipboard.writeText(data.text); return success({copied: true});
      case 'platform.openLogsFolder': {
        const logs = join(coreDirectory, 'logs');
        await privateDirectory(logs);
        return await shell.openPath(logs) ? failure('OPEN_LOGS_FAILED', '无法打开日志文件夹') : success({opened: true});
      }
      case 'files.pick': return pickFile(false, data.kind === 'script');
      case 'configBackup.exportFile': case 'configBackup.importFile':
      case 'configBackup.readBackground': case 'configBackup.writeBackground': return backup(method, data);
      case 'appearance.background.pick': return pickFile(true);
      case 'appearance.background.prune': {
        const keep = backgroundName(data.uri);
        if (data.uri !== '' && !keep) return failure('BACKGROUND_URI_INVALID', '仅能清理 Nodex 管理的背景图');
        const names = (await readdir(images)).filter(name => imagePattern.test(name) && keep !== name);
        await Promise.all(names.map(name => rm(join(images, name), {force: true})));
        return success({removed: names.length});
      }
      case 'startup.get': return success(await startupSettings(executable));
      case 'startup.set':
        if (typeof data.enabled !== 'boolean') return failure('INVALID_REQUEST', '请提供自启动状态');
        return success(await startupSettings(executable, data.enabled));
      case 'links.poll': return success(linkQueue.splice(0));
      case 'window.state': return success({maximized: windowHandle.isMaximized()});
      case 'window.minimize': windowHandle.minimize(); return success({});
      case 'window.maximize':
        if (windowHandle.isMaximized()) windowHandle.unmaximize(); else windowHandle.maximize();
        return success({maximized: windowHandle.isMaximized()});
      case 'window.close': setImmediate(() => windowHandle?.close()); return success({});
      default: return failure('UNSUPPORTED_METHOD', '此 Linux 宿主尚未支持该操作');
    }
  };

  ipcMain.handle('nodex:invoke', async (event, method, payload) => {
    const frame = event.senderFrame;
    if (!windowHandle || event.sender !== windowHandle.webContents || !frame || frame !== event.sender.mainFrame || frame.url !== ENTRY) {
      return JSON.stringify(failure('INVALID_SENDER', '拒绝非 Nodex 主界面的请求'));
    }
    const limit = method === 'configBackup.exportFile' ? BACKUP_WIRE_LIMIT : MAX_FRAME;
    if (typeof method !== 'string' || method.length > 64 || typeof payload !== 'string' || Buffer.byteLength(payload) > limit) {
      return JSON.stringify(failure('REQUEST_TOO_LARGE', '宿主请求无效或过大'));
    }
    try {
      const data = JSON.parse(payload);
      if (!data || typeof data !== 'object' || Array.isArray(data)) return JSON.stringify(failure('INVALID_REQUEST', '请求必须是对象'));
      return JSON.stringify(await hostRequest(method, data));
    } catch (error) {
      if (error instanceof StorageCorruptError) return JSON.stringify(failure('STORAGE_CORRUPT', error.message));
      // 文件路径、订阅地址与请求正文不可进入宿主错误回包。
      return JSON.stringify(failure('PLATFORM_ERROR', 'Linux 宿主操作失败，请检查应用目录和系统权限', true));
    }
  });

  const requestExit = async event => {
    if (closed) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    try {
      for (;;) {
        const reply = await core.close();
        if (reply.ok) {
          closed = true;
          network.close();
          app.quit();
          return;
        }
        const {response} = await dialog.showMessageBox({
          type: 'warning', title: 'Nodex', message: '未能安全退出 Nodex',
          detail: reply.error?.message || '请检查系统代理及网络设置后重试。',
          buttons: ['重试', '取消退出'], defaultId: 0, cancelId: 1,
        });
        if (response !== 0) return;
      }
    } catch {
      dialog.showErrorBox('Nodex', '无法确认网络设置已恢复，请再次尝试退出。');
    } finally {
      closing = false;
    }
  };
  app.on('before-quit', requestExit);
  if (confirmingUpdate) process.once('SIGTERM', cancelLaunch);
  windowHandle = createDesktop(join(__dirname, '..', 'dist', 'icon.png'));
  // 直接关闭最后一个窗口也要先收到清理确认，失败时保留窗口供用户重试。
  windowHandle.on('close', requestExit);
  windowHandle.webContents.on('render-process-gone', () => {
    // 界面失去控制时关闭 HTTPS 调试。保持独立的代理与隧道状态。
    void core.invoke('mitm.set', {enabled: false});
  });
}

protocol.registerSchemesAsPrivileged([{scheme: 'nodex-app', privileges: {standard: true, secure: true, supportFetchAPI: true}}]);
app.setName('Nodex');
app.commandLine.appendSwitch('disable-background-networking');
app.enableSandbox();
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  queueLinks(process.argv);
  app.on('second-instance', (_event, args) => {
    queueLinks(args);
    if (windowHandle?.isMinimized()) windowHandle.restore();
    windowHandle?.focus();
  });
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(initialize).catch(() => {
    dialog.showErrorBox('Nodex', 'Linux 桌面宿主未能初始化。请检查个人应用目录是否可写。');
    app.quit();
  });
}
