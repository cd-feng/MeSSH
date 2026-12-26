// 沙箱 preload 使用 Electron 提供的受限 CommonJS 入口。
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('bench', {
  open: () => ipcRenderer.invoke('bench:open'),
  send: (data) => ipcRenderer.send('ssh:sendData', data),
  ack: (...args) => ipcRenderer.send('ssh:ackOutput', ...args),
  onData: (onData) => {
    ipcRenderer.on('ssh:data:terminal-bench', (_, payload) => onData(payload))
  },
  onClose: (onClose) => {
    ipcRenderer.once('ssh:closed:terminal-bench', () => onClose())
  },
  finish: (data) => ipcRenderer.send('bench:finish', data),
  fail: (message) => ipcRenderer.send('bench:fail', message)
})
