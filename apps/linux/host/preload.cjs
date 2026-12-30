const {contextBridge, ipcRenderer} = require('electron');

// 只暴露固定的桥接通道。文件、剪贴板和网络须经主进程逐项验证。
contextBridge.exposeInMainWorld('nodexDesktop', {
  invoke: (method, payload) => ipcRenderer.invoke('nodex:invoke', method, payload),
  onResume: listener => { ipcRenderer.on('nodex:resume', () => listener()); },
});
