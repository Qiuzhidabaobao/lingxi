import { lstat } from 'node:fs/promises'
import { encode } from 'jpeg-js'
import { readBounded } from '../designDocuments/localFiles'
import { extractEmbeddedJpeg } from './rawPreview'
import { usableJpeg } from './metadata'

// 与独立编辑器默认显影相同。仅在串行预览子进程里初始化 LibRaw。
const fits = (w: number, h: number) =>
  w > 0 && h > 0 && Number.isSafeInteger(w * h * 8)
const srgb = Uint8Array.from({ length: 65536 }, (_, i) => {
  const v = i / 65535
  return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055))
})

async function develop(path: string): Promise<Buffer> {
  const file = await readBounded(path)
  const { LibRaw } = await import('@colorhythm/libraw-wasm')
  await LibRaw.initialize()
  const raw = new LibRaw()
  await raw.waitUntilReady()
  try {
    raw.open(file.buffer)
    if (!fits(Math.ceil(raw.getActiveWidth() / 2), Math.ceil(raw.getActiveHeight() / 2)) ||
        !fits(raw.getRawWidth(), raw.getRawHeight())) throw Error('RAW 尺寸过大')
    raw.setHalfSize(1)
    raw.setUseCameraWb(1)
    raw.setHighlight(0)
    raw.setFbddNoiserd(0)
    raw.setNoAutoBright(1)
    raw.setOutputColor(1)
    raw.setGamma(0, 1)
    raw.setGamma(1, 1)
    raw.setOutputBps(16)
    raw.unpack()
    raw.dcrawProcess()
    const image = raw.dcrawMakeMemImage()
    const { width, height, colors, data } = image
    if (image.type_ !== 'LIBRAW_IMAGE_BITMAP' || image.bits !== 16 || ![1, 3].includes(colors) ||
        !fits(width, height) || data.byteLength !== width * height * colors * 2) throw Error('RAW 像素格式不支持')
    const pixels = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2)
    const scale = Math.max(1, Math.max(width, height) / 2560)
    const w = Math.ceil(width / scale), h = Math.ceil(height / scale)
    const rgba = Buffer.allocUnsafe(w * h * 4)
    for (let y = 0, p = 0; y < h; y++) {
      const row = Math.floor(y * scale) * width
      for (let x = 0; x < w; x++) {
        const i = (row + Math.floor(x * scale)) * colors
        rgba[p++] = srgb[pixels[i]]
        rgba[p++] = srgb[pixels[i + (colors === 1 ? 0 : 1)]]
        rgba[p++] = srgb[pixels[i + colors - 1]]
        rgba[p++] = 255
      }
    }
    return encode({ width: w, height: h, data: rgba }, 90).data
  } finally {
    raw.dispose()
  }
}

// 仅短暂复用 JPEG，避免缩略图、全屏与往回翻片重复显影。进程空闲退出会释放缓存。
const cache = new Map<string, Buffer>()
const budget = 48 * 1024 * 1024
let used = 0

async function version(path: string) {
  const info = await lstat(path)
  if (!info.isFile() || !info.size) throw Error('RAW 原片不可用')
  return JSON.stringify([path, info.size, info.mtimeMs, info.ctimeMs, info.ino])
}

export async function rawPreview(path: string): Promise<Buffer> {
  const key = await version(path)
  const hit = cache.get(key)
  if (hit) {
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  const embedded = await extractEmbeddedJpeg(path)
  const preview = embedded && usableJpeg(embedded) ? embedded : await develop(path).catch(() => {
    throw Error('无法显影 RAW，请检查文件完整性、机型支持和可用内存')
  })
  if (key !== await version(path)) throw Error('生成预览时 RAW 原片已变化')
  if (preview.length <= budget) {
    for (const [old, bytes] of cache) {
      if (cache.size < 12 && used + preview.length <= budget) break
      cache.delete(old)
      used -= bytes.length
    }
    cache.set(key, preview)
    used += preview.length
  }
  return preview
}
