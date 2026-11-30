import { app, shell, BrowserWindow } from 'electron'
import { join } from 'path'
import { initStore } from './store'
import { registerCommonIpc } from './common'
import { registerAllFeatures } from './features'
import { initLogger, logError, logInfo } from '@/util/logger'

let mainWindow: BrowserWindow | null = null

// 日志尽早初始化，保证启动阶段（含 app ready 之前）的异常也能落盘
initLogger()

process.on('uncaughtException', (err) => {
  logError('主进程未捕获异常', err)
})

process.on('unhandledRejection', (reason) => {
  logError('主进程未处理的 Promise 拒绝', reason)
})

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 1080,
    minHeight: 660,
    show: false,
    autoHideMenuBar: true,
    title: '设计文件管理系统',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  logInfo('应用启动', {
    version: app.getVersion(),
    electron: process.versions.electron,
    platform: process.platform,
    arch: process.arch,
    userData: app.getPath('userData')
  })
  initStore()
  registerCommonIpc()
  registerAllFeatures()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
