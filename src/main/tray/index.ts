// 系统托盘：关闭主窗口时只隐藏、不退出，保证全局截图快捷键在后台继续可用。
// 托盘菜单负责重新显示主窗口、手动截图与真正退出；真正的退出统一走 app.quit()。
import { app, Menu, nativeImage, Tray } from 'electron'
import type { BrowserWindow, NativeImage } from 'electron'
import { existsSync } from 'fs-extra'
import { join } from 'path'
import { getMainWindow } from '@/window/state'
import { openScreenshotOverlay } from '@/screenshot'
import { logError, logInfo, logWarn } from '@/util/logger'

/** 当前托盘实例；null 表示托盘未启用。 */
let tray: Tray | null = null
/** setupTray 正在执行：并发调用复用同一个 Promise，避免创建两个托盘。 */
let setupInFlight: Promise<void> | null = null
/** 用户 / 系统正在退出：此时 close 事件不再拦截，窗口可以真正关闭。 */
let quitting = false
export function cancelPendingQuit(): void { quitting = false }
/** 是否已经提示过「已驻留托盘」：只在第一次隐藏时提示。 */
let balloonShown = false
/** before-quit 钩子只注册一次。 */
let quitHookBound = false
/** 当前已绑定「关闭即隐藏」的主窗口。 */
let boundWindow: BrowserWindow | null = null
/** 绑定到主窗口上的 close 监听器，销毁托盘 / 换窗口时需要精确移除。 */
let boundCloseHandler: ((event: Electron.Event) => void) | null = null

/** 托盘图标路径：打包后取 extraResources 的 icon.ico，开发模式取仓库 build/icon.ico。 */
function resolveTrayIconPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'icon.ico')
    : join(app.getAppPath(), 'build', 'icon.ico')
}

/**
 * 读取托盘图标。
 * 优先用 build/icon.ico；读取失败（不存在 / 空图 / 异常）时退回 exe 自带图标；
 * 仍然失败只记录日志并返回 null，绝不抛异常。
 */
async function loadTrayImage(): Promise<NativeImage | null> {
  const iconPath = resolveTrayIconPath()
  try {
    if (existsSync(iconPath)) {
      const image = nativeImage.createFromPath(iconPath)
      if (!image.isEmpty()) return image
      logWarn('托盘图标为空，改用可执行文件图标', { iconPath })
    } else {
      logWarn('托盘图标文件不存在，改用可执行文件图标', { iconPath })
    }
  } catch (err) {
    logWarn('读取托盘图标失败，改用可执行文件图标', { iconPath, error: String(err) })
  }

  try {
    const fallback = await app.getFileIcon(app.getPath('exe'), { size: 'small' })
    if (!fallback.isEmpty()) return fallback
    logWarn('可执行文件图标为空，托盘不启用')
  } catch (err) {
    logError('读取可执行文件图标失败，托盘不启用', err)
  }
  return null
}

/** 显示 / 恢复并聚焦主窗口；窗口不存在时只记录日志。 */
export function showMainWindow(): void {
  const win = getMainWindow()
  if (!win) {
    logWarn('托盘请求显示主窗口，但主窗口不存在')
    return
  }
  try {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  } catch (err) {
    logError('显示主窗口失败', err)
  }
}

/** 第一次隐藏到托盘时用气泡提示用户；非 Windows 或失败都静默忽略。 */
function showFirstHideBalloon(): void {
  if (balloonShown) return
  balloonShown = true
  if (!tray || process.platform !== 'win32') return
  try {
    tray.displayBalloon({
      title: '灵析管理',
      content: '已驻留托盘，全局截图快捷键继续可用。'
    })
  } catch (err) {
    logWarn('托盘气泡提示失败', err)
  }
}

/** 解除当前主窗口上的「关闭即隐藏」监听；重复调用安全。 */
function unbindCloseGuard(): void {
  const win = boundWindow
  const handler = boundCloseHandler
  boundWindow = null
  boundCloseHandler = null
  if (!win || win.isDestroyed() || !handler) return
  try {
    win.removeListener('close', handler)
  } catch (err) {
    logWarn('移除主窗口关闭监听失败', err)
  }
}

/**
 * 给当前主窗口绑定「关闭即隐藏」。
 * 托盘未就绪、没有主窗口或已绑定过同一窗口时直接返回（新建主窗口后由 setupTray 再调用）。
 */
function bindMainWindowClose(): void {
  if (!tray) return
  const win = getMainWindow()
  if (!win) return
  if (boundWindow === win) return
  unbindCloseGuard()

  const handler = (event: Electron.Event): void => {
    // 退出流程 / 窗口已销毁时放行，避免拦住 app.quit() 或系统关机
    if (quitting || win.isDestroyed()) return
    event.preventDefault()
    win.hide()
    showFirstHideBalloon()
  }
  boundWindow = win
  boundCloseHandler = handler
  win.on('close', handler)
  // 窗口真正销毁后清掉引用：之后再创建的主窗口会重新绑定
  win.once('closed', () => {
    if (boundWindow !== win) return
    boundWindow = null
    boundCloseHandler = null
  })
}

/** 构建托盘右键菜单：显示主窗口 / 截图 / 退出。 */
function buildTrayMenu(): Menu {
  return Menu.buildFromTemplate([
    {
      label: '显示主窗口',
      click: () => {
        showMainWindow()
      }
    },
    {
      label: '截图',
      click: () => {
        void openScreenshotOverlay()
      }
    },
    { type: 'separator' },
    {
      label: '退出灵析管理',
      click: () => {
        // 先置位再退出：close 事件放行，主窗口正常关闭
        quitting = true
        app.quit()
      }
    }
  ])
}

/** 注册 before-quit：用户点退出 / 系统关机时先解除隐藏拦截。 */
function bindQuitHook(): void {
  if (quitHookBound) return
  quitHookBound = true
  app.on('before-quit', () => {
    quitting = true
  })
}

/** 真正创建托盘；任何异常都只记录日志，不向调用方抛出。 */
async function createTray(): Promise<void> {
  try {
    const image = await loadTrayImage()
    if (!image) return
    // 等待图标期间可能已退出，或已有其它调用建好托盘
    if (quitting || tray) return

    const instance = new Tray(image)
    tray = instance
    instance.setToolTip('灵析管理')
    instance.setContextMenu(buildTrayMenu())
    // 单击 / 双击都回到主窗口
    instance.on('click', () => {
      showMainWindow()
    })
    instance.on('double-click', () => {
      showMainWindow()
    })
    bindMainWindowClose()
    logInfo('系统托盘已就绪', { iconPath: resolveTrayIconPath() })
  } catch (err) {
    logError('初始化系统托盘失败', err)
  }
}

/** 初始化托盘；幂等。托盘已存在时只确保当前主窗口绑定「关闭即隐藏」。 */
export async function setupTray(): Promise<void> {
  if (quitting) return
  // 先挂 before-quit：图标还是异步读取的，期间用户可能已经点了退出
  bindQuitHook()
  if (tray) {
    bindMainWindowClose()
    return
  }
  if (setupInFlight) return setupInFlight
  setupInFlight = createTray().finally(() => {
    setupInFlight = null
  })
  return setupInFlight
}

/** 销毁托盘；幂等。退出清理时调用，避免残留托盘图标。 */
export function destroyTray(): void {
  unbindCloseGuard()
  const instance = tray
  tray = null
  if (!instance) return
  try {
    instance.destroy()
    logInfo('系统托盘已销毁')
  } catch (err) {
    logWarn('销毁系统托盘失败', err)
  }
}

/** 托盘是否处于启用状态；window-all-closed 据此决定是否保持后台运行。 */
export function isTrayActive(): boolean {
  return tray !== null
}
