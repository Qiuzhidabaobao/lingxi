// 主窗口单例的共享访问点：截图覆盖层完成 / 全局快捷键唤起时需要把结果送回主窗口。
// 不放任何窗口创建逻辑，避免 main/index 与其它模块循环依赖。
import type { BrowserWindow } from 'electron'

let mainWindow: BrowserWindow | null = null

export function setMainWindow(win: BrowserWindow | null): void {
  mainWindow = win
}

export function getMainWindow(): BrowserWindow | null {
  if (!mainWindow || mainWindow.isDestroyed()) return null
  return mainWindow
}
