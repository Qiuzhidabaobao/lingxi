// 独立沙箱窗口，只处理主进程传来的项目图片地址或相机内嵌的 JPEG 字节。
import { ipcRenderer, contextBridge } from 'electron'
import type { DesignRender, PhotoRenderJob, PhotoRenderResult } from '@shared/types'
import { dctPhashFromBitmap, scoresFromBitmap, HASH_SAMPLE, SCORE_LONG_EDGE } from '../main/media/phash'

function resize(image: HTMLImageElement | ImageBitmap, width: number, height: number): OffscreenCanvas {
  const canvas = new OffscreenCanvas(width, height)
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('无法创建离屏画布')
  context.imageSmoothingQuality = 'high'
  context.drawImage(image, 0, 0, width, height)
  return canvas
}

// 原有评分公式接收 BGRA。按 alpha 预乘以匹配 nativeImage.toBitmap()。
function pixels(canvas: OffscreenCanvas): Uint8Array {
  const { width, height } = canvas
  const data = canvas.getContext('2d')!.getImageData(0, 0, width, height).data
  for (let i = 0; i < data.length; i += 4) {
    const red = data[i]
    const alpha = data[i + 3] / 255
    data[i] = data[i + 2] * alpha
    data[i + 1] *= alpha
    data[i + 2] = red * alpha
  }
  return new Uint8Array(data.buffer)
}

let renderDesign: DesignRender | undefined
contextBridge.exposeInMainWorld('registerDesignRenderer', (callback: DesignRender) => {
  renderDesign = callback
})

async function render(job: PhotoRenderJob): Promise<PhotoRenderResult> {
  if (job.design) {
    if (!renderDesign || typeof job.source !== 'string') throw new Error('设计稿渲染器不可用')
    const design = await renderDesign(job.source, job.design.ext, job.design.checkOnly)
    if (!design.dataUrl || design.placeholder) return { design, metricsMs: 0 }
    const result = await render({ source: design.dataUrl, thumbnail: true, metrics: false })
    if (job.thumbnail) return result
    if (!result.png) throw new Error('无法生成设计稿缩略图')
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(new Blob([result.png as Uint8Array<ArrayBuffer>], { type: 'image/png' }))
    })
    return { design: { placeholder: false, dataUrl }, metricsMs: 0 }
  }
  // 直接从相机 JPEG 解码，避免大尺寸图片经隐藏窗口的显示表面缩放后得到透明图。
  if (typeof job.source !== 'string' && job.source[0] === 0xff && job.source[1] === 0xd8 &&
      job.thumbnail && !job.metrics && !job.sampleColors) {
    const blob = new Blob([job.source as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' })
    const bitmap = await createImageBitmap(blob)
    try {
      const scale = Math.min((job.width ?? 400) / bitmap.width, (job.maxHeight ?? 1600) / bitmap.height, 1)
      const canvas = resize(bitmap, Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)))
      const { width, height } = canvas
      // JPEG 没有透明通道。绘制失败时交由文件库直接显示大图，不能缓存空白帧。
      if (!canvas.getContext('2d')!.getImageData(width >> 1, height >> 1, 1, 1).data[3]) throw Error('RAW 缩略图绘制失败')
      const png = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())
      return { width, height, png, metricsMs: 0 }
    } finally {
      bitmap.close()
    }
  }
  const image = new Image()
  const url = typeof job.source === 'string' ? job.source
    : URL.createObjectURL(new Blob([job.source as Uint8Array<ArrayBuffer>]))
  try {
    image.crossOrigin = 'anonymous'
    image.src = url
    await image.decode()
    const { naturalWidth: w, naturalHeight: h } = image
    if (!w || !h) throw new Error('无效图片尺寸')
    const result: PhotoRenderResult = { metricsMs: 0 }
    if (job.sampleColors) {
      const scale = Math.min(128 / Math.max(w, h), 1)
      result.bitmap = pixels(resize(image, Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))))
    }
    if (job.thumbnail) {
      const scale = Math.min((job.width ?? 400) / w, (job.maxHeight ?? 1600) / h, 1)
      const canvas = resize(image, Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)))
      result.width = canvas.width
      result.height = canvas.height
      result.png = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())
    }
    if (job.metrics) {
      const start = Date.now()
      const hash = resize(image, HASH_SAMPLE, HASH_SAMPLE)
      result.phash = dctPhashFromBitmap(pixels(hash), hash.width, hash.height) ?? undefined
      const scale = Math.min(SCORE_LONG_EDGE / Math.max(w, h), 1)
      const sample = resize(image, Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)))
      result.scores = scoresFromBitmap(pixels(sample), sample.width, sample.height) ?? undefined
      result.metricsMs = Date.now() - start
    }
    return result
  } finally {
    if (typeof job.source !== 'string') URL.revokeObjectURL(url)
  }
}

ipcRenderer.on('photo:render', async (_event, job: PhotoRenderJob) => {
  try {
    ipcRenderer.send('photo:rendered', await render(job))
  } catch {
    ipcRenderer.send('photo:rendered', { error: '图片解码失败', metricsMs: 0 })
  }
})
