// 2026-12-01 · 0.28.2 校验主窗口 IPC 并在迁移期间暂停业务请求。
import { handleIpc } from '@/util/ipc'
// 窗口控制 —— 主窗口「始终浮于最顶层」开关（无限画布右上角）。
// 只操作发起请求的 sender 自己的窗口：不接受渲染进程传入的窗口 id 或任意 window 对象。
import { BrowserWindow, ipcMain } from 'electron'
import type { WebContents } from 'electron'
import { CH } from '@shared/types'
import type { AlwaysOnTopState, IpcResult } from '@shared/types'
import { logWarn } from '@/util/logger'

/** 置顶级别：screen-saver 高于普通置顶窗口，保证浮在其它置顶窗口之上。 */
const TOP_LEVEL = 'screen-saver'

/** 统一的成功 / 失败包装，与其他主进程模块保持一致。 */
const ok = <T>(data: T): IpcResult<T> => ({ ok: true, data })
const fail = (error: string): IpcResult<never> => ({ ok: false, error })
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 取发起调用自己的窗口：取不到或已销毁一律返回 null。 */
function senderWindow(sender: WebContents): BrowserWindow | null {
  const win = BrowserWindow.fromWebContents(sender)
  if (!win || win.isDestroyed()) return null
  return win
}

/** 只接受 `{ on: boolean }`；形状不对返回 null，由调用方转成中文错误。 */
function readOn(args: unknown): boolean | null {
  if (typeof args !== 'object' || args === null) return null
  const on = (args as { on?: unknown }).on
  return typeof on === 'boolean' ? on : null
}

/** 当前置顶状态，用于回读给渲染端。 */
function readState(win: BrowserWindow): AlwaysOnTopState {
  return { alwaysOnTop: win.isAlwaysOnTop() }
}

/**
 * macOS 专属：置顶时让窗口在所有桌面空间（含全屏应用之上）可见。
 * 失败不影响置顶本身，只写日志。
 */
function applyMacAllWorkspaces(win: BrowserWindow, on: boolean): void {
  try {
    win.setVisibleOnAllWorkspaces(on, { visibleOnFullScreen: true })
  } catch (e) {
    logWarn('设置窗口在全屏空间可见失败', { error: errorMessage(e) })
  }
}

/** 注册窗口相关 IPC：读取 / 设置主窗口置顶。重复调用安全。 */
export function registerWindowIpc(): void {
  // 先移除再注册，避免重复注册报「handler already registered」
  ipcMain.removeHandler(CH.windowGetAlwaysOnTop)
  ipcMain.removeHandler(CH.windowSetAlwaysOnTop)

  // 读取当前置顶状态
  handleIpc(
    CH.windowGetAlwaysOnTop,
    (event): IpcResult<AlwaysOnTopState> => {
      try {
        const win = senderWindow(event.sender)
        if (!win) return fail('找不到当前窗口')
        return ok(readState(win))
      } catch (e) {
        return fail(`读取窗口置顶状态失败：${errorMessage(e)}`)
      }
    }
  )

  // 设置置顶：关闭时恢复普通窗口，不改尺寸 / 焦点 / 鼠标事件
  handleIpc(
    CH.windowSetAlwaysOnTop,
    (event, args: unknown): IpcResult<AlwaysOnTopState> => {
      try {
        const on = readOn(args)
        if (on === null) return fail('窗口置顶参数无效')
        const win = senderWindow(event.sender)
        if (!win) return fail('找不到当前窗口')
        win.setAlwaysOnTop(on, TOP_LEVEL)
        if (process.platform === 'darwin') applyMacAllWorkspaces(win, on)
        return ok(readState(win))
      } catch (e) {
        return fail(`设置窗口置顶失败：${errorMessage(e)}`)
      }
    }
  )
}
