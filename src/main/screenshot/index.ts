// 全局截图覆盖层（主进程）。
// 流程：按光标所在显示器截屏 → 暂存原图 → 创建铺满该显示器的无边框置顶窗口 →
// 渲染端主动拉取原图 → 用户框选 → 覆盖层回传裁剪结果 → 写剪贴板并转发给主窗口。
// 注意：必须先截屏再创建窗口，否则覆盖层自己会被截进画面。
import {
  app,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  desktopCapturer,
  dialog,
  ipcMain,
  nativeImage,
  screen
} from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import { join } from 'path'
import { CH, EVT } from '@shared/types'
import type { IpcResult, ScreenshotResult, ScreenshotSource } from '@shared/types'
import { normalizeCanvasShortcuts } from '@shared/canvasShortcuts'
import { store } from '@/store'
import { handleIpc } from '@/util/ipc'
import { getMainWindow } from '@/window/state'
import { logError, logInfo, logWarn } from '@/util/logger'

/** 截屏缩略图单边上限：8K 屏也不会生成过大位图。 */
const MAX_THUMBNAIL_EDGE = 8192
/** 裁剪结果解码后的大小上限：30MB。 */
const MAX_IMAGE_BYTES = 30 * 1024 * 1024
/** 裁剪结果单边像素上限，防止异常 payload 撑爆画布。 */
const MAX_RESULT_EDGE = 32768

/** 校验结果：要么带值，要么带中文错误。 */
type Checked<T> = { ok: true; value: T } | { ok: false; error: string }

/** 当前覆盖层窗口；同一时间最多一个。 */
let overlayWindow: BrowserWindow | null = null
/** 覆盖层正在关闭：此时再次触发截图要重新创建窗口，而不是去 focus 一个正在销毁的窗口。 */
let overlayClosing = false
/** 正在截屏 / 建窗：避免连续触发快捷键时重复建窗。 */
let opening = false
/** 正在处理完成请求：避免重复写剪贴板 / 重复转发结果。 */
let completing = false
/** 待渲染端拉取的屏幕原图；窗口关闭后清空。 */
let pendingSource: ScreenshotSource | null = null

function ok<T>(data: T): IpcResult<T> {
  return { ok: true, data }
}

function fail(error: string): IpcResult<never> {
  return { ok: false, error }
}

/** 只接受覆盖层自己的渲染进程：主窗口不能冒充覆盖层提交结果。 */
function isOverlaySender(event: IpcMainInvokeEvent): boolean {
  const overlay = overlayWindow
  if (!overlay || overlay.isDestroyed() || overlayClosing) return false
  return event.sender.id === overlay.webContents.id
}

/** 当前光标所在显示器（多屏时只截这一块）。 */
function currentDisplay(): Electron.Display {
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
}

/**
 * 捕获指定显示器：thumbnailSize 取该显示器的物理像素，单边不超过 8192。
 * 任何失败都转成中文原因，绝不抛出。
 */
async function captureDisplay(
  display: Electron.Display
): Promise<Checked<{ dataUrl: string; width: number; height: number }>> {
  const scale =
    Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1
  const physicalWidth = Math.max(1, Math.round(display.bounds.width * scale))
  const physicalHeight = Math.max(1, Math.round(display.bounds.height * scale))
  // 等比例缩小，保证宽高都不超过上限（单独夹取会拉伸画面）
  const ratio = Math.min(1, MAX_THUMBNAIL_EDGE / Math.max(physicalWidth, physicalHeight))
  const thumbnailSize = {
    width: Math.max(1, Math.round(physicalWidth * ratio)),
    height: Math.max(1, Math.round(physicalHeight * ratio))
  }

  let sources: Electron.DesktopCapturerSource[]
  try {
    sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize })
  } catch (err) {
    logError('获取屏幕源失败', err)
    return { ok: false, error: '未能捕获屏幕画面，请检查系统的屏幕录制权限' }
  }
  if (sources.length === 0) return { ok: false, error: '没有可捕获的屏幕' }

  // 按 display_id 匹配；个别平台拿不到 display_id 时，只有一块屏才回退到第一块
  const displayId = String(display.id)
  const source =
    sources.find((item) => item.display_id === displayId) ??
    (sources.length === 1 ? sources[0] : undefined)
  if (!source) return { ok: false, error: '没有找到当前显示器对应的屏幕画面' }
  if (source.thumbnail.isEmpty()) {
    return { ok: false, error: '未能捕获屏幕画面，请检查系统的屏幕录制权限' }
  }
  const size = source.thumbnail.getSize()
  if (size.width <= 0 || size.height <= 0) {
    return { ok: false, error: '屏幕画面尺寸异常，请重试' }
  }
  return {
    ok: true,
    value: { dataUrl: source.thumbnail.toDataURL(), width: size.width, height: size.height }
  }
}

/** 创建铺满 display.bounds 的覆盖层窗口（调用前必须已经截图完成）。 */
function createOverlayWindow(display: Electron.Display): void {
  const bounds = display.bounds
  const overlay = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    show: false,
    frame: false,
    transparent: false,
    backgroundColor: '#000000',
    hasShadow: false,
    resizable: true,
    movable: false,
    minimizable: false,
    maximizable: true,
    fullscreen: false,
    fullscreenable: true,
    skipTaskbar: true,
    autoHideMenuBar: true,
    alwaysOnTop: true,
    title: '灵析管理 · 截图',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // 与主窗口保持一致：渲染进程只能通过 preload 的 IPC 桥访问主进程
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false
    }
  })
  overlayWindow = overlay
  overlayClosing = false

  // screen-saver 级别：macOS 全屏应用之上也能盖住
  overlay.setAlwaysOnTop(true, 'screen-saver')
  overlay.setMenuBarVisibility(false)
  if (process.platform === 'darwin') {
    overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  }

  overlay.once('ready-to-show', () => {
    if (overlay.isDestroyed()) return
    // 先按显示器 bounds 摆放，再进入全屏：部分 Windows 缩放组合下普通窗口会被
    // 限制在工作区内，全屏后才能盖住任务栏。
    try {
      overlay.setBounds(display.bounds)
    } catch {
      /* 个别平台不允许设置超出工作区，保持构造尺寸即可 */
    }
    overlay.show()
    overlay.focus()
    overlay.moveTop()
    try {
      overlay.setFullScreen(true)
    } catch {
      /* 全屏失败时仍保留覆盖工作区的窗口 */
    }
  })

  overlay.on('closed', () => {
    // 只有当前窗口自己的 closed 才能清状态：避免旧窗口关闭时误清掉新窗口的引用
    if (overlayWindow !== overlay) return
    overlayWindow = null
    overlayClosing = false
    pendingSource = null
  })

  // 主进程只对默认的 Escape 做兜底关闭；用户改成其它组合时交给覆盖层渲染端匹配，
  // 否则自定义了取消键也会被这里强行用 Esc 关掉。
  overlay.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    if ((pendingSource?.shortcuts.cancel ?? 'Escape') !== 'Escape') return
    if (input.key !== 'Escape') return
    event.preventDefault()
    closeOverlay()
  })

  // 拿到 preload 能力的窗口不能被导航走或弹出新窗口
  overlay.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  overlay.webContents.on('will-navigate', (event) => event.preventDefault())

  const devUrl = !app.isPackaged ? process.env['ELECTRON_RENDERER_URL'] : undefined
  if (devUrl) {
    let url: string
    try {
      const parsed = new URL(devUrl)
      parsed.searchParams.set('screenshot', '1')
      url = parsed.toString()
    } catch {
      url = `${devUrl}${devUrl.includes('?') ? '&' : '?'}screenshot=1`
    }
    void overlay.loadURL(url).catch((err: unknown) => handleOverlayLoadError(overlay, err))
  } else {
    void overlay
      .loadFile(join(__dirname, '../renderer/index.html'), { query: { screenshot: '1' } })
      .catch((err: unknown) => handleOverlayLoadError(overlay, err))
  }
}

/** 覆盖层页面加载失败：关闭窗口并提示，不把异常抛给调用方。 */
function handleOverlayLoadError(overlay: BrowserWindow, err: unknown): void {
  logError('截图覆盖层加载失败', err)
  if (!overlay.isDestroyed()) {
    overlayClosing = true
    try {
      overlay.close()
    } catch (closeErr) {
      logError('关闭加载失败的截图覆盖层失败', closeErr)
    }
  }
  dialog.showErrorBox('截图失败', '截图界面加载失败，请重启软件后重试')
}

/** 关闭覆盖层；重复调用安全。 */
function closeOverlay(): void {
  const overlay = overlayWindow
  if (!overlay || overlay.isDestroyed()) {
    overlayWindow = null
    overlayClosing = false
    pendingSource = null
    return
  }
  overlayClosing = true
  try {
    overlay.close()
  } catch (err) {
    logError('关闭截图覆盖层失败', err)
    try {
      overlay.destroy()
    } catch {
      /* 窗口可能已经销毁 */
    }
  }
}

/**
 * 打开截图覆盖层。
 * - 已存在时只负责显示 / 聚焦；
 * - 截屏失败只弹中文错误框，绝不往外抛异常（全局快捷键回调里没有 catch）。
 */
export async function openScreenshotOverlay(): Promise<void> {
  const existing = overlayWindow
  if (existing && !existing.isDestroyed() && !overlayClosing) {
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    existing.moveTop()
    return
  }
  if (opening) return
  opening = true
  try {
    const display = currentDisplay()
    const captured = await captureDisplay(display)
    if (!captured.ok) {
      dialog.showErrorBox('截图失败', captured.error)
      return
    }
    // 先截图后建窗：覆盖层自己不会出现在画面里
    pendingSource = {
      dataUrl: captured.value.dataUrl,
      width: captured.value.width,
      height: captured.value.height,
      viewportWidth: display.bounds.width,
      viewportHeight: display.bounds.height,
      // 覆盖层是独立窗口，不能走主窗口的快捷键设置读取逻辑；打开时把当前键位快照带过去。
      shortcuts: normalizeCanvasShortcuts(store.data.settings?.canvasShortcuts).map
    }
    createOverlayWindow(display)
    logInfo('已打开截图覆盖层', {
      displayId: display.id,
      width: captured.value.width,
      height: captured.value.height
    })
  } catch (err) {
    pendingSource = null
    logError('打开截图覆盖层失败', err)
    dialog.showErrorBox('截图失败', '打开截图覆盖层失败，请稍后重试')
  } finally {
    opening = false
  }
}

/** 校验 data URL：只接受 PNG / JPEG / WebP，base64 解码后不超过 30MB。 */
function validateImageDataUrl(dataUrl: string): string | null {
  const match = /^data:image\/(png|jpeg|webp);base64,([\s\S]*)$/i.exec(dataUrl.trim())
  if (!match) return '只支持 PNG / JPEG / WebP 图片数据'
  const payload = (match[2] ?? '').replace(/\s+/g, '')
  if (!payload) return '截图数据不能为空'
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return '截图数据格式不正确'
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  const decodedBytes = Math.floor((payload.length * 3) / 4) - padding
  if (decodedBytes <= 0) return '截图数据不能为空'
  if (decodedBytes > MAX_IMAGE_BYTES) return '截图超过 30MB，已拒绝'
  return null
}

/** 尺寸字段：正整数且不超过上限，否则返回 null。 */
function pixelSize(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const size = Math.trunc(value)
  if (size <= 0 || size > MAX_RESULT_EDGE) return null
  return size
}

/** 校验覆盖层提交的裁剪结果。 */
function readScreenshotResult(value: unknown): Checked<ScreenshotResult> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: '截图数据格式不正确' }
  }
  const input = value as Record<string, unknown>
  const dataUrl = typeof input.dataUrl === 'string' ? input.dataUrl.trim() : ''
  if (!dataUrl) return { ok: false, error: '截图数据不能为空' }
  const dataUrlError = validateImageDataUrl(dataUrl)
  if (dataUrlError) return { ok: false, error: dataUrlError }
  const width = pixelSize(input.width)
  const height = pixelSize(input.height)
  if (!width || !height) return { ok: false, error: '截图尺寸不合法' }
  return { ok: true, value: { dataUrl, width, height } }
}

/**
 * 把图片写入系统剪贴板。
 * Electron 45 已移除同步的 writeImage，这里用 ClipboardItem + Blob 的异步接口；
 * 写剪贴板失败只记录日志，不影响截图结果回传。
 */
async function writeImageToClipboard(image: Electron.NativeImage): Promise<void> {
  try {
    // BlobPart 不接受 Buffer<ArrayBufferLike>：复制到独立 ArrayBuffer 再构造 Blob
    const png = image.toPNG()
    const copy = new Uint8Array(png.byteLength)
    copy.set(png)
    const blob = new Blob([copy.buffer], { type: 'image/png' })
    await clipboard.write([new ClipboardItem({ 'image/png': blob })])
  } catch (err) {
    logWarn('截图写入剪贴板失败', err)
  }
}

/** 关闭覆盖层，把裁剪结果交给主窗口（主窗口隐藏 / 最小化时先恢复到前台）。 */
function deliverResult(result: ScreenshotResult): void {
  closeOverlay()
  const main = getMainWindow()
  if (!main) return
  try {
    if (main.isMinimized()) main.restore()
    main.show()
    main.focus()
    main.webContents.send(EVT.screenshotResult, result)
  } catch (err) {
    logError('截图结果转发主窗口失败', err)
  }
}

/**
 * 注册截图相关 IPC。应用启动时调用一次；覆盖层通道先 removeHandler 保证幂等。
 * take 走 handleIpc（只允许主窗口），其余三个只允许覆盖层自己的 webContents。
 */
export function registerScreenshotIpc(): void {
  ipcMain.removeHandler(CH.screenshotTake)
  handleIpc(CH.screenshotTake, async (): Promise<IpcResult<null>> => {
    try {
      await openScreenshotOverlay()
      return ok(null)
    } catch (err) {
      logError('截图入口失败', err)
      return fail('截图失败，请稍后重试')
    }
  })

  const overlayChannels = [CH.screenshotReady, CH.screenshotComplete, CH.screenshotCancel]
  for (const channel of overlayChannels) ipcMain.removeHandler(channel)

  // 覆盖层加载后主动拉取原图：避免主进程事件早于 React 订阅
  ipcMain.handle(CH.screenshotReady, async (event): Promise<IpcResult<ScreenshotSource>> => {
    if (!isOverlaySender(event)) return fail('请求来源不可用')
    if (!pendingSource) return fail('截图原图不可用，请重新截图')
    return ok(pendingSource)
  })

  ipcMain.handle(CH.screenshotComplete, async (event, payload: unknown): Promise<IpcResult<null>> => {
    if (!isOverlaySender(event)) return fail('请求来源不可用')
    if (completing) return fail('截图正在处理中，请稍候')
    completing = true
    let result: ScreenshotResult
    try {
      const checked = readScreenshotResult(payload)
      if (!checked.ok) {
        completing = false
        return fail(checked.error)
      }
      result = checked.value
      // nativeImage 再确认一次：避免把损坏的 data URL 写进剪贴板 / 主窗口
      let image: Electron.NativeImage
      try {
        image = nativeImage.createFromDataURL(result.dataUrl)
      } catch (err) {
        logError('截图数据解码失败', err)
        completing = false
        return fail('截图数据无效，请重新截图')
      }
      if (image.isEmpty()) {
        completing = false
        return fail('截图数据无效，请重新截图')
      }
      await writeImageToClipboard(image)
    } catch (err) {
      logError('处理截图结果失败', err)
      completing = false
      return fail('截图处理失败，请重新截图')
    }

    // 等本次 IPC 回复送达后再关窗并转发：避免销毁仍在回复中的发送方
    setImmediate(() => {
      completing = false
      deliverResult(result)
    })
    return ok(null)
  })

  ipcMain.handle(CH.screenshotCancel, async (event): Promise<IpcResult<null>> => {
    if (!isOverlaySender(event)) return fail('请求来源不可用')
    closeOverlay()
    return ok(null)
  })
}
