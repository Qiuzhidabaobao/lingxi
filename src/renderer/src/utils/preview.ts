import { readPsd } from 'ag-psd'
import { renderAsync } from 'docx-preview'
import { detectAiPlaceholderPage, renderPdfFirstPage, renderThumbDataUrl } from '@/utils/thumb'

// 占位页判定与缩略图渲染同源（都在 thumb.ts 里用 pdfjs），这里转出去给缩略图管线用，
// 让文件库只依赖 @/utils/preview 这一层（与本文件顶部注释的约定一致）。
export { detectAiPlaceholderPage }

export interface RasterPreview {
  dataUrl: string
  width: number
  height: number
}

// 所有可栅格化预览的扩展名（统一小写、带前导点）。
const RASTER_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
  '.ico',
  '.svg',
  '.psd',
  '.psb',
  '.pdf',
  '.ai',
  '.eps'
])

// 通过 pdfjs（复用 thumb）渲染的矢量/文档类扩展名。
const PDF_EXTENSIONS = new Set(['.pdf', '.ai', '.eps'])

/** PDF / AI / EPS 预览的最大边：超过则等比缩小，避免大页面长时间占用内存。 */
const MAX_PDF_PREVIEW_EDGE = 1200
/** PSD 合成图预览的最大边：超过则等比缩小，避免长时间持有超大画布。 */
const MAX_PSD_PREVIEW_EDGE = 1600

// 图片扩展名 → Blob MIME。
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml'
}

/** 归一化扩展名：去掉空白、转小写、补前导点。 */
function normalizeExt(ext: string): string {
  const lower = ext.trim().toLowerCase()
  if (!lower) return ''
  return lower.startsWith('.') ? lower : `.${lower}`
}

/**
 * 构造 Blob。TS 5.9 的 DOM `BlobPart` 只接受基于 ArrayBuffer 的视图，
 * 而运行时的 Uint8Array 本身就是合法的 BlobPart，这里做一次类型层面的收窄。
 */
function bytesToBlob(bytes: Uint8Array, type?: string): Blob {
  return new Blob([bytes as unknown as BlobPart], type ? { type } : undefined)
}

/** 载入图片，失败时 reject（调用方统一 try/catch 转 null）。 */
function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      img.onload = null
      img.onerror = null
      resolve(img)
    }
    img.onerror = () => {
      img.onload = null
      img.onerror = null
      reject(new Error('图片加载失败'))
    }
    img.src = src
  })
}

/** 按图片原始尺寸绘制到 canvas，并导出 PNG dataURL。 */
function drawImageToDataUrl(img: HTMLImageElement): RasterPreview | null {
  const width = img.naturalWidth
  const height = img.naturalHeight
  if (width <= 0 || height <= 0) return null
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(img, 0, 0, width, height)
  return { dataUrl: canvas.toDataURL('image/png'), width, height }
}

/** 等比缩放到最大边 maxEdge 的目标尺寸；原始尺寸未超标时返回 null（无需缩放）。 */
function fitMaxEdge(
  width: number,
  height: number,
  maxEdge: number
): { width: number; height: number } | null {
  const longest = Math.max(width, height)
  if (longest <= maxEdge) return null
  const scale = maxEdge / longest
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale))
  }
}

/**
 * 把源图（Image / canvas）等比缩放到最大边 maxEdge 内并导出 PNG dataURL；
 * 未超标时返回 null，由调用方沿用原始结果。
 */
function scaleDownToDataUrl(
  source: CanvasImageSource,
  width: number,
  height: number,
  maxEdge: number
): RasterPreview | null {
  const size = fitMaxEdge(width, height, maxEdge)
  if (!size) return null
  const canvas = document.createElement('canvas')
  canvas.width = size.width
  canvas.height = size.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(source, 0, 0, size.width, size.height)
  return { dataUrl: canvas.toDataURL('image/png'), width: size.width, height: size.height }
}

/** 图片：Blob → objectURL → Image → canvas → PNG dataURL，结束后释放 objectURL。 */
async function renderImagePreview(mime: string, bytes: Uint8Array): Promise<RasterPreview | null> {
  let objectUrl: string | null = null
  try {
    objectUrl = URL.createObjectURL(bytesToBlob(bytes, mime))
    const img = await loadImage(objectUrl)
    return drawImageToDataUrl(img)
  } finally {
    if (objectUrl !== null) URL.revokeObjectURL(objectUrl)
  }
}

/**
 * PSD：优先用 ag-psd 解出的内嵌缩略图（最小），否则取合成图；
 * 合成图超过 1600 先等比缩小再导出，避免长时间持有超大画布。
 */
function renderPsdPreview(bytes: Uint8Array): RasterPreview | null {
  const psd = readPsd(bytes, { skipLayerImageData: true, totalMemoryLimit: 128 * 1024 * 1024 })
  // 内嵌缩略图：内存与耗时都最小，优先使用
  const thumbnail = psd.imageResources?.thumbnail
  if (thumbnail && thumbnail.width > 0 && thumbnail.height > 0) {
    return {
      dataUrl: thumbnail.toDataURL('image/png'),
      width: thumbnail.width,
      height: thumbnail.height
    }
  }
  const canvas = psd.canvas
  if (canvas) {
    if (canvas.width <= 0 || canvas.height <= 0) return null
    const scaled = scaleDownToDataUrl(canvas, canvas.width, canvas.height, MAX_PSD_PREVIEW_EDGE)
    if (scaled) return scaled
    return {
      dataUrl: canvas.toDataURL('image/png'),
      width: canvas.width,
      height: canvas.height
    }
  }
  const imageData = psd.imageData
  if (!imageData || imageData.width <= 0 || imageData.height <= 0) return null
  const target = document.createElement('canvas')
  target.width = imageData.width
  target.height = imageData.height
  const ctx = target.getContext('2d')
  if (!ctx) return null
  const pixels = ctx.createImageData(imageData.width, imageData.height)
  pixels.data.set(imageData.data)
  ctx.putImageData(pixels, 0, 0)
  const scaled = scaleDownToDataUrl(target, imageData.width, imageData.height, MAX_PSD_PREVIEW_EDGE)
  if (scaled) return scaled
  return { dataUrl: target.toDataURL('image/png'), width: imageData.width, height: imageData.height }
}

/**
 * PDF / AI / EPS：复用 thumb 的 pdfjs 渲染结果，再补一个原始宽高；
 * 结果最大边超过 1200 时等比缩小后重新导出。
 */
async function renderPdfPreview(bytes: Uint8Array): Promise<RasterPreview | null> {
  const dataUrl = await renderThumbDataUrl(bytes)
  if (!dataUrl) return null
  const img = await loadImage(dataUrl)
  const width = img.naturalWidth
  const height = img.naturalHeight
  if (width <= 0 || height <= 0) return null
  const scaled = scaleDownToDataUrl(img, width, height, MAX_PDF_PREVIEW_EDGE)
  if (scaled) return scaled
  return { dataUrl, width, height }
}

/** 预览输入上限：防止超大文件把渲染进程内存打满（不可信来源的项目文件）。 */
const MAX_PREVIEW_BYTES = 200 * 1024 * 1024
const MAX_DOCX_PREVIEW_BYTES = 80 * 1024 * 1024

/** 该扩展名是否支持栅格化预览（图片 / PSD / PDF / AI / EPS）。 */
export function isRasterPreviewable(ext: string): boolean {
  return RASTER_EXTENSIONS.has(normalizeExt(ext))
}

/** .ai 第一页渲染结果：placeholder=true 表示这页是「未创建 PDF 兼容文件」的占位页。 */
export interface AiPreviewRender {
  preview: RasterPreview | null
  placeholder: boolean
}

/**
 * .ai 预览：pdfjs 渲染第一页，但先判定是不是 Illustrator 占位页。
 * 占位页（保存时没勾选「创建 PDF 兼容文件」）的第 1 页只是样板文字，渲染出来是假页面，
 * 这里直接返回 { preview: null, placeholder: true }，由调用方改用文件内嵌预览或文件类型图标。
 */
export async function renderAiPreview(bytes: Uint8Array): Promise<AiPreviewRender> {
  if (bytes.length > MAX_PREVIEW_BYTES) return { preview: null, placeholder: false }
  const page = await renderPdfFirstPage(bytes, { checkAiPlaceholder: true })
  if (page.placeholder) return { preview: null, placeholder: true }
  if (!page.dataUrl) return { preview: null, placeholder: false }
  try {
    const img = await loadImage(page.dataUrl)
    const width = img.naturalWidth
    const height = img.naturalHeight
    if (width <= 0 || height <= 0) return { preview: null, placeholder: false }
    const scaled = scaleDownToDataUrl(img, width, height, MAX_PDF_PREVIEW_EDGE)
    return { preview: scaled ?? { dataUrl: page.dataUrl, width, height }, placeholder: false }
  } catch {
    return { preview: null, placeholder: false }
  }
}

/** 仅 .docx 支持预览；.doc 旧格式不支持。 */
export function isDocx(ext: string): boolean {
  return normalizeExt(ext) === '.docx'
}

/** 将可预览文件渲染为 PNG dataURL 与原始尺寸；不支持或失败返回 null。 */
export async function renderRasterPreview(
  ext: string,
  bytes: Uint8Array
): Promise<RasterPreview | null> {
  const normalized = normalizeExt(ext)
  if (!RASTER_EXTENSIONS.has(normalized)) return null
  if (bytes.length > MAX_PREVIEW_BYTES) return null
  try {
    if (normalized === '.psd' || normalized === '.psb') return renderPsdPreview(bytes)
    if (PDF_EXTENSIONS.has(normalized)) return await renderPdfPreview(bytes)
    const mime = IMAGE_MIME_BY_EXT[normalized]
    if (!mime) return null
    return await renderImagePreview(mime, bytes)
  } catch {
    return null
  }
}

/**
 * docx 渲染结果的安全清洗：
 * - 移除 script / iframe / object / embed（docx-preview 的 altChunk 会生成无 sandbox 的 iframe）；
 * - 链接只保留 http/https，其余协议（javascript: / file: / ms-*）移除 href；
 * - 兜底移除所有 on* 内联事件属性。
 */
function sanitizeDocxContainer(container: HTMLElement): void {
  for (const el of Array.from(container.querySelectorAll('script, iframe, object, embed'))) {
    el.remove()
  }
  for (const anchor of Array.from(container.querySelectorAll('a'))) {
    const href = anchor.getAttribute('href') ?? ''
    if (!href) continue
    let allowed = false
    try {
      const url = new URL(href, 'https://placeholder.invalid/')
      allowed = url.protocol === 'http:' || url.protocol === 'https:'
    } catch {
      allowed = false
    }
    if (allowed) {
      anchor.setAttribute('target', '_blank')
      anchor.setAttribute('rel', 'noopener noreferrer')
    } else {
      anchor.removeAttribute('href')
    }
  }
  for (const el of Array.from(container.querySelectorAll('*'))) {
    for (const attr of Array.from(el.attributes)) {
      if (/^on/i.test(attr.name)) el.removeAttribute(attr.name)
    }
  }
}

/** 把 docx 渲染进容器；先清空，成功返回 true，失败返回 false。 */
export async function renderDocxPreview(
  bytes: Uint8Array,
  container: HTMLElement
): Promise<boolean> {
  if (bytes.length > MAX_DOCX_PREVIEW_BYTES) return false
  try {
    container.replaceChildren()
    await renderAsync(bytesToBlob(bytes), container, undefined, {
      // 不渲染文档里的 HTML 片段（altChunk），避免无 sandbox 的 iframe 执行脚本
      renderAltChunks: false,
      useBase64URL: true
    })
    sanitizeDocxContainer(container)
    return true
  } catch {
    return false
  }
}
