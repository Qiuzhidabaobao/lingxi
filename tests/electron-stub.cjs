// 2026-12-01 · 0.29.0 升级测试环境到 0.29.0。
const { join } = require('node:path')
const { EventEmitter } = require('node:events')

const fixture = process.env.LINGXI_TEST_ROOT
const handlers = new Map()
const frame = { url: 'file:///lingxi/index.html', processId: 10, routingId: 20 }
const contents = { id: 1, mainFrame: frame, send() {} }
const window = { webContents: contents }

const choices = {
  open: null,
  save: null,
  confirm: true
}

exports.app = Object.assign(new EventEmitter(), {
  isPackaged: false,
  getAppPath: () => join(fixture, 'app'),
  getVersion: () => '0.30.0',
  getPath: (name) => name === 'exe' ? join(fixture, 'app', 'lingxi.exe') : join(fixture, name)
})
exports.ipcMain = {
  handle: (channel, handler) => handlers.set(channel, handler),
  removeHandler: (channel) => handlers.delete(channel)
}
exports.BrowserWindow = {
  fromWebContents: (sender) => sender === contents ? window : null,
  getAllWindows: () => [window]
}
exports.shell = { openPath: async () => '', trashItem: async () => {} }
exports.nativeImage = {}
exports.dialog = {
  showOpenDialog: async () => ({ canceled: !choices.open, filePaths: choices.open ? [choices.open] : [] }),
  showSaveDialog: async () => ({ canceled: !choices.save, filePath: choices.save }),
  showMessageBox: async () => ({ response: choices.confirm ? 1 : 0 })
}
exports.fixture = {
  choices,
  contents,
  invoke: (channel, ...args) => handlers.get(channel)({ sender: contents, senderFrame: frame }, ...args)
}
