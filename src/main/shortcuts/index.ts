// 全局快捷键：目前只有「截图」需要软件在后台时也响应，其余画布快捷键由渲染端在窗口聚焦时匹配。
// 自定义值保存在 settings.canvasShortcuts，改设置后由 settings IPC 调 applyGlobalCanvasShortcuts 重新注册。
import { globalShortcut } from 'electron'
import { DEFAULT_CANVAS_SHORTCUTS, normalizeCanvasShortcuts } from '@shared/canvasShortcuts'
import { CH } from '@shared/types'
import type { CanvasShortcutMap, IpcResult } from '@shared/types'
import { store } from '@/store'
import { handleIpc } from '@/util/ipc'
import { logInfo, logWarn } from '@/util/logger'
import { openScreenshotOverlay } from '@/screenshot'

/** 主进程当前实际注册的 accelerator（已转成 Electron 平台写法）。 */
let registered: string | null = null
/** 注册失败时的中文原因，供设置页展示。 */
let lastError: string | null = null
/** 设置页正在录制快捷键：临时注销全局截图键，否则按旧组合会直接触发截图。 */
let captureActive = false

/** Ctrl → CommandOrControl；Meta → Super；其余保持。 */
function toElectronAccelerator(accelerator: string): string {
  return accelerator
    .split('+')
    .map((part) => {
      const lower = part.trim().toLowerCase()
      if (lower === 'ctrl' || lower === 'control') return 'CommandOrControl'
      if (lower === 'meta' || lower === 'cmd' || lower === 'command') return 'Super'
      return part.trim()
    })
    .join('+')
}

function readShortcutMap(settings?: Partial<{ canvasShortcuts: Partial<CanvasShortcutMap> }>): CanvasShortcutMap {
  const raw = settings?.canvasShortcuts ?? store.data.settings?.canvasShortcuts
  const normalized = normalizeCanvasShortcuts(raw)
  return normalized.error ? { ...DEFAULT_CANVAS_SHORTCUTS } : normalized.map
}

/** 注销当前注册的截图快捷键；重复调用安全。 */
export function unregisterGlobalCanvasShortcuts(): void {
  if (!registered) return
  try {
    globalShortcut.unregister(registered)
  } catch (err) {
    logWarn('注销画布全局快捷键失败', { accelerator: registered, error: String(err) })
  }
  registered = null
}

/**
 * 应用一组快捷键配置。
 * 先尝试注册新值，失败时恢复旧值并返回中文错误；设置页据此决定是否保存。
 */
export function applyGlobalCanvasShortcuts(
  raw: Partial<CanvasShortcutMap> | CanvasShortcutMap | undefined
): { ok: true } | { ok: false; error: string } {
  const normalized = normalizeCanvasShortcuts(raw)
  if (normalized.error) return { ok: false, error: normalized.error }
  const screenshot = normalized.map.screenshot
  const accelerator = toElectronAccelerator(screenshot)
  if (registered === accelerator) {
    lastError = null
    return { ok: true }
  }

  const previous = registered
  if (previous) {
    try {
      globalShortcut.unregister(previous)
    } catch {
      /* 注销失败也继续尝试注册新值 */
    }
    registered = null
  }

  try {
    const success = globalShortcut.register(accelerator, () => {
      void openScreenshotOverlay()
    })
    if (!success) {
      lastError = `截图快捷键 ${accelerator} 已被其他程序占用`
      // 恢复旧快捷键，避免用户保存失败后连原来的截图键也不能用
      if (previous) {
        try {
          if (globalShortcut.register(previous, () => void openScreenshotOverlay())) {
            registered = previous
          }
        } catch {
          /* 恢复失败只记录，不覆盖原始错误 */
        }
      }
      return { ok: false, error: lastError }
    }
    registered = accelerator
    lastError = null
    logInfo('已注册画布截图全局快捷键', { accelerator })
    return { ok: true }
  } catch (err) {
    lastError = `注册截图快捷键失败：${err instanceof Error ? err.message : String(err)}`
    if (previous) {
      try {
        if (globalShortcut.register(previous, () => void openScreenshotOverlay())) {
          registered = previous
        }
      } catch {
        /* 忽略恢复失败 */
      }
    }
    return { ok: false, error: lastError }
  }
}

/** 启动时调用：按已落盘的设置注册全局快捷键；失败只写日志，不阻塞启动。 */
export function refreshGlobalCanvasShortcuts(): void {
  if (captureActive) return
  const result = applyGlobalCanvasShortcuts(readShortcutMap())
  if (!result.ok) {
    logWarn('画布截图全局快捷键注册失败', { error: result.error })
  }
}

/**
 * 设置页进入 / 退出录制时调用：
 * 录制中注销全局截图键，录制结束按已保存设置恢复；避免用户按旧组合时直接弹出截图。
 */
export function setShortcutCaptureActive(active: boolean): void {
  if (active === captureActive) return
  captureActive = active
  if (active) {
    unregisterGlobalCanvasShortcuts()
    return
  }
  refreshGlobalCanvasShortcuts()
}

/** 注册「录制快捷键时暂停全局键」的 IPC；只允许主窗口调用。 */
export function registerShortcutIpc(): void {
  handleIpc(CH.shortcutCapture, (_e, args: unknown): IpcResult<null> => {
    const active =
      typeof args === 'object' && args !== null && typeof (args as { active?: unknown }).active === 'boolean'
        ? (args as { active: boolean }).active
        : null
    if (active === null) return { ok: false, error: '录制状态参数无效' }
    setShortcutCaptureActive(active)
    return { ok: true, data: null }
  })
}

export function getGlobalShortcutError(): string | null {
  return lastError
}
