// 2026-12-03 · 1.0.0 摄影预览图 JPEG 编码：隐藏离屏窗口 + canvas 绘制 + 水印。
// 设计要点：
// - 懒创建 offscreen BrowserWindow（必须在 app.whenReady() 之后），所有编码经并发为 1 的队列串行；
// - 源图在 Node 侧读成 base64 data URL，RAW 使用 rawPreview 提取的内嵌 JPEG；
// - canvas 重绘会天然剥离 EXIF / GPS，输出干净 JPEG；
// - 单次 60s 超时，窗口级失败重建一次；dispose 未调用也不会阻止进程退出。
import { app, BrowserWindow } from 'electron'
import { promises as fsp } from 'fs'
import { extname } from 'path'
import { fileTypeOf } from '@shared/fileTypes'
import { logWarn } from '@/util/logger'
import { createQueue } from './queue'
import { runMedia } from './process'

export interface EncodePreviewOptions {
  srcPath: string
  /** 长边像素，默认 1600；只缩不放。 */
  longEdge?: number
  /** JPEG 质量 60–80，默认 75。 */
  quality?: number
  watermark?: {
    text: string
    position: 'center' | 'tile' | 'bottom-right'
    opacity?: number // 0–1，默认 0.55
  }
}

export interface EncodedImage {
  buffer: Buffer
  width: number
  height: number
}

/** 单次编码超时（毫秒）。 */
const ENCODE_TIMEOUT_MS = 60_000
/** 默认长边。 */
const DEFAULT_LONG_EDGE = 1600
/** 长边硬上限：超过 Chromium canvas 的安全尺寸没有意义。 */
const MAX_LONG_EDGE = 16_384
/** 质量下限 / 上限 / 默认值。 */
const MIN_QUALITY = 60
const MAX_QUALITY = 80
const DEFAULT_QUALITY = 75
/** 非 RAW 源图的最大体积：超过后转 base64 会占用过多内存。 */
const MAX_SOURCE_BYTES = 256 * 1024 * 1024
/** 水印文字最大长度，防止异常调用把巨量文本塞进 canvas。 */
const MAX_WATERMARK_TEXT = 200

/** 扩展名 → data URL MIME。 */
const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff'
}

/** 浏览器无法解码、需要用户先转码的格式。 */
const TRANSCODE_EXTS = new Set(['.heic', '.heif'])

/** 编码串行队列：隐藏窗口不能并发 executeJavaScript。 */
const encodeQueue = createQueue(1)

/** 当前隐藏窗口；null 表示尚未创建或已销毁。 */
let encodeWindow: BrowserWindow | null = null

/** 页面骨架：只需要一个 canvas，脚本由 executeJavaScript 注入。 */
const PAGE_HTML =
  '<!doctype html><html><head><meta charset="utf-8"></head>' +
  '<body style="margin:0;padding:0;background:#fff"><canvas id="c"></canvas></body></html>'

/** 编码过程中的可重试 / 不可重试错误。 */
class EncodeError extends Error {
  readonly retryable: boolean

  constructor(message: string, retryable: boolean) {
    super(message)
    this.name = 'EncodeError'
    this.retryable = retryable
  }
}

interface NormalizedWatermark {
  text: string
  position: 'center' | 'tile' | 'bottom-right'
  opacity: number
}

interface SourceImage {
  dataUrl: string
  ext: string
}

/** 把并发数外的参数归一化：长边、质量、水印。 */
function normalizeLongEdge(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_LONG_EDGE
  return Math.min(MAX_LONG_EDGE, Math.max(1, Math.round(value)))
}

function normalizeQuality(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_QUALITY
  return Math.min(MAX_QUALITY, Math.max(MIN_QUALITY, Math.round(value)))
}

function normalizeWatermark(
  value: EncodePreviewOptions['watermark']
): NormalizedWatermark | null {
  if (!value || typeof value !== 'object') return null
  if (typeof value.text !== 'string') return null
  const text = value.text.trim()
  if (!text) return null
  const position =
    value.position === 'center' || value.position === 'tile' || value.position === 'bottom-right'
      ? value.position
      : 'bottom-right'
  const opacity =
    typeof value.opacity === 'number' && Number.isFinite(value.opacity)
      ? Math.min(1, Math.max(0, value.opacity))
      : 0.55
  return { text: text.slice(0, MAX_WATERMARK_TEXT), position, opacity }
}

/** 带超时的 Promise；超时后抛出普通 Error，由上层重建窗口重试。 */
function withTimeout<T>(task: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs)
    task.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    )
  })
}

/** 销毁隐藏窗口（同步、幂等）；销毁失败也不影响流程。 */
function destroyWindowSync(): void {
  const win = encodeWindow
  encodeWindow = null
  if (!win) return
  try {
    if (!win.isDestroyed()) win.destroy()
  } catch (err) {
    logWarn('销毁图片编码窗口失败', err)
  }
}

// app 退出时兜底销毁：即使调用方没有 await disposeEncodeWindow()，也不会阻塞进程退出。
app.on('will-quit', () => {
  destroyWindowSync()
})

/**
 * 懒创建隐藏离屏窗口。
 * 必须在 app.isReady() 之后创建；未就绪时先 await whenReady()，避免 Electron 抛错。
 */
async function ensureWindow(): Promise<BrowserWindow> {
  if (encodeWindow && !encodeWindow.isDestroyed() && !encodeWindow.webContents.isDestroyed()) {
    return encodeWindow
  }
  encodeWindow = null
  if (!app.isReady()) await app.whenReady()
  const win = new BrowserWindow({
    show: false,
    width: 64,
    height: 64,
    webPreferences: {
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  })
  encodeWindow = win
  // 隐藏窗口只加载本地 data URL HTML：禁止弹窗 / 导航到外部内容
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.webContents.on('render-process-gone', () => {
    if (encodeWindow === win) {
      encodeWindow = null
      try {
        if (!win.isDestroyed()) win.destroy()
      } catch {
        /* 忽略 */
      }
    }
  })
  win.on('closed', () => {
    if (encodeWindow === win) encodeWindow = null
  })
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE_HTML)}`)
  return win
}

/** 读取源图并转成 data URL；RAW 走内嵌 JPEG 提取。 */
async function loadSourceImage(srcPath: string): Promise<SourceImage> {
  const ext = extname(srcPath).toLowerCase()
  const stat = await fsp.stat(srcPath)
  if (!stat.isFile() || stat.size <= 0) throw new Error('源文件不存在或为空')

  if (fileTypeOf(ext).key === 'raw') {
    const { preview } = await runMedia('inspect', srcPath, { digest: false, preview: true, exif: false })
    const embedded = preview && Buffer.from(preview.buffer, preview.byteOffset, preview.byteLength)
    if (!embedded || embedded.length === 0) {
      throw new Error('无法从 RAW 中提取内嵌预览图')
    }
    return {
      dataUrl: `data:image/jpeg;base64,${embedded.toString('base64')}`,
      ext
    }
  }

  if (stat.size > MAX_SOURCE_BYTES) throw new Error('源图过大，无法生成预览')
  const buffer = await fsp.readFile(srcPath)
  if (buffer.length === 0) throw new Error('源文件不存在或为空')
  const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream'
  return { dataUrl: `data:${mime};base64,${buffer.toString('base64')}`, ext }
}

/** 解码失败时按格式给出更明确的提示。 */
function decodeErrorFor(ext: string): EncodeError {
  if (TRANSCODE_EXTS.has(ext)) return new EncodeError('该格式需要先转码', false)
  return new EncodeError('图片解码失败', false)
}

/**
 * 生成页面内执行脚本：加载图片 → 等比缩放到长边 → 画水印 → 导出 JPEG data URL。
 * 返回 { dataUrl, width, height } 或 { error: 'decode' | 'canvas' | 'encode' }。
 */
function buildScript(
  source: SourceImage,
  longEdge: number,
  quality: number,
  watermark: NormalizedWatermark | null
): string {
  const payload = JSON.stringify({
    src: source.dataUrl,
    longEdge,
    quality: quality / 100,
    watermark
  })
  return `(async () => {
  const opt = ${payload};
  const img = new Image();
  img.src = opt.src;
  try {
    await img.decode();
  } catch (e) {
    return { error: 'decode' };
  }
  const sw = img.naturalWidth || img.width;
  const sh = img.naturalHeight || img.height;
  if (!sw || !sh) return { error: 'decode' };
  const maxEdge = Math.max(sw, sh);
  const scale = Math.min(1, opt.longEdge / maxEdge);
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));
  const canvas = document.getElementById('c');
  if (!canvas) return { error: 'canvas' };
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return { error: 'canvas' };
  // 白色底：透明 PNG / GIF 转 JPEG 时不会变成黑底
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, w, h);

  const wm = opt.watermark;
  if (wm && wm.text) {
    const fontSize = Math.max(10, Math.round(Math.min(w, h) * 0.04));
    ctx.save();
    ctx.globalAlpha = Math.min(1, Math.max(0, wm.opacity));
    ctx.font = '600 ' + fontSize + 'px "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.35)';
    ctx.lineWidth = Math.max(1, Math.round(fontSize * 0.06));
    ctx.textBaseline = 'middle';
    if (wm.position === 'tile') {
      ctx.textAlign = 'center';
      const textWidth = Math.max(1, ctx.measureText(wm.text).width);
      const gapX = textWidth + fontSize * 3;
      const gapY = fontSize * 5;
      const diagonal = Math.sqrt(w * w + h * h);
      const cols = Math.ceil(diagonal / gapX) + 1;
      const rows = Math.ceil(diagonal / gapY) + 1;
      ctx.translate(w / 2, h / 2);
      ctx.rotate(-Math.PI / 6);
      for (let row = -rows; row <= rows; row += 1) {
        for (let col = -cols; col <= cols; col += 1) {
          ctx.fillText(wm.text, col * gapX, row * gapY);
        }
      }
    } else if (wm.position === 'bottom-right') {
      ctx.textAlign = 'right';
      const margin = Math.max(8, Math.round(Math.min(w, h) * 0.025));
      const x = w - margin;
      const y = h - margin - fontSize * 0.6;
      ctx.strokeText(wm.text, x, y);
      ctx.fillText(wm.text, x, y);
    } else {
      ctx.textAlign = 'center';
      ctx.strokeText(wm.text, w / 2, h / 2);
      ctx.fillText(wm.text, w / 2, h / 2);
    }
    ctx.restore();
  }

  let dataUrl = '';
  try {
    dataUrl = canvas.toDataURL('image/jpeg', opt.quality);
  } catch (e) {
    return { error: 'encode' };
  }
  if (!dataUrl || dataUrl.indexOf('data:image/jpeg;base64,') !== 0) return { error: 'encode' };
  return { dataUrl: dataUrl, width: w, height: h };
})()`
}

/** 校验页面返回值并转成 Buffer。 */
function parsePageResult(raw: unknown, ext: string): EncodedImage {
  if (!raw || typeof raw !== 'object') throw new EncodeError('图片编码返回结果异常', true)
  const result = raw as { dataUrl?: unknown; width?: unknown; height?: unknown; error?: unknown }
  if (typeof result.error === 'string') {
    if (result.error === 'decode') throw decodeErrorFor(ext)
    if (result.error === 'canvas') throw new EncodeError('画布初始化失败', true)
    throw new EncodeError('JPEG 编码失败', true)
  }
  if (typeof result.dataUrl !== 'string' || !result.dataUrl.startsWith('data:image/jpeg;base64,')) {
    throw new EncodeError('图片编码返回结果异常', true)
  }
  const width = typeof result.width === 'number' ? Math.round(result.width) : 0
  const height = typeof result.height === 'number' ? Math.round(result.height) : 0
  if (width <= 0 || height <= 0) throw new EncodeError('图片编码返回尺寸异常', true)
  const base64 = result.dataUrl.slice('data:image/jpeg;base64,'.length)
  if (!base64) throw new EncodeError('图片编码返回空数据', true)
  const buffer = Buffer.from(base64, 'base64')
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    throw new EncodeError('图片编码返回的数据不是 JPEG', true)
  }
  return { buffer, width, height }
}

/** 编码主流程：窗口级失败（含超时）重建一次再重试。 */
async function runEncode(
  source: SourceImage,
  longEdge: number,
  quality: number,
  watermark: NormalizedWatermark | null
): Promise<EncodedImage> {
  let lastError: unknown = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const win = await ensureWindow()
      const raw: unknown = await withTimeout(
        win.webContents.executeJavaScript(buildScript(source, longEdge, quality, watermark)),
        ENCODE_TIMEOUT_MS,
        '图片编码超时'
      )
      return parsePageResult(raw, source.ext)
    } catch (err) {
      lastError = err
      // 图片自身解码失败不应销毁正常的窗口，下一张可直接复用。
      if (err instanceof EncodeError && !err.retryable) throw err
      destroyWindowSync()
    }
  }
  throw lastError instanceof Error ? lastError : new Error('图片编码失败')
}

/**
 * 把单张图片编码为 JPEG 预览。
 * 不支持的格式（HEIC 等）抛出「该格式需要先转码」；其它失败抛出带原因的 Error。
 */
export async function encodeJpeg(options: EncodePreviewOptions): Promise<EncodedImage> {
  const srcPath = options && typeof options.srcPath === 'string' ? options.srcPath.trim() : ''
  if (!srcPath) throw new Error('缺少源图路径')
  const longEdge = normalizeLongEdge(options.longEdge)
  const quality = normalizeQuality(options.quality)
  const watermark = normalizeWatermark(options.watermark)
  // 所有编码串行：一个隐藏窗口不能并发 executeJavaScript
  return encodeQueue.run(async () => {
    const source = await loadSourceImage(srcPath)
    return runEncode(source, longEdge, quality, watermark)
  })
}

/** 预热隐藏渲染窗口（首次编码前调用可减少首张延迟）。 */
export async function warmupEncodeWindow(): Promise<void> {
  await encodeQueue.run(async () => {
    await ensureWindow()
  })
}

/** 释放隐藏渲染窗口；app 退出时调用或不调用都不影响进程退出。 */
export async function disposeEncodeWindow(): Promise<void> {
  await encodeQueue.run(async () => {
    destroyWindowSync()
  })
}
