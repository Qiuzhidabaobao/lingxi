// 2026-12-03 · 1.0.0 摄影图片感知哈希（pHash）与质量体检（清晰度 / 过曝 / 欠曝）。
// 解码统一走 Electron nativeImage（jpg/png/webp 等）；不支持的格式返回 null，绝不抛异常。
import { nativeImage, type NativeImage } from 'electron'
import type { PhotoScores } from '@shared/types'

/** 感知哈希固定采样到 32×32，再取 DCT 左上 8×8 低频。 */
export const HASH_SAMPLE = 32
/** 低频矩阵边长。 */
const LOW_FREQ = 8
/** 质量体检缩放后的长边（只缩不放）。 */
export const SCORE_LONG_EDGE = 800
/** 过曝判定阈值（亮度 >= 250）。 */
const OVEREXPOSED_LEVEL = 250
/** 欠曝判定阈值（亮度 <= 5）。 */
const UNDEREXPOSED_LEVEL = 5

// DCT 余弦表：COS[u * HASH_SAMPLE + x] = cos((2x+1)uπ / 2N)，模块加载时算一次。
const COS_TABLE: Float64Array = (() => {
  const table = new Float64Array(HASH_SAMPLE * HASH_SAMPLE)
  for (let u = 0; u < HASH_SAMPLE; u += 1) {
    for (let x = 0; x < HASH_SAMPLE; x += 1) {
      table[u * HASH_SAMPLE + x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * HASH_SAMPLE))
    }
  }
  return table
})()

/** BGRA 位图 → 32×32 灰度采样。 */
function sampleGray32(bitmap: Uint8Array, width: number, height: number): Float64Array | null {
  if (!bitmap || width <= 0 || height <= 0) return null
  if (bitmap.length < width * height * 4) return null
  const gray = new Float64Array(HASH_SAMPLE * HASH_SAMPLE)
  for (let y = 0; y < HASH_SAMPLE; y += 1) {
    const sourceY = Math.min(height - 1, Math.floor(((y + 0.5) * height) / HASH_SAMPLE))
    for (let x = 0; x < HASH_SAMPLE; x += 1) {
      const sourceX = Math.min(width - 1, Math.floor(((x + 0.5) * width) / HASH_SAMPLE))
      const index = (sourceY * width + sourceX) * 4
      // nativeImage.toBitmap() 的字节序为 BGRA
      const blue = bitmap[index]
      const green = bitmap[index + 1]
      const red = bitmap[index + 2]
      gray[y * HASH_SAMPLE + x] = 0.299 * red + 0.587 * green + 0.114 * blue
    }
  }
  return gray
}

/**
 * 对 BGRA 位图计算 64 位感知哈希。
 * 流程：缩放到 32×32 → 灰度 → 二维 DCT → 左上 8×8 低频（去掉 DC）→ 与中位数比较。
 * 返回 16 位小写十六进制字符串（64 bit）；输入非法时返回 null。
 */
export function dctPhashFromBitmap(bitmap: Uint8Array, width: number, height: number): string | null {
  try {
    const gray = sampleGray32(bitmap, width, height)
    if (!gray) return null

    const low = new Float64Array(LOW_FREQ * LOW_FREQ)
    for (let u = 0; u < LOW_FREQ; u += 1) {
      for (let v = 0; v < LOW_FREQ; v += 1) {
        let sum = 0
        for (let y = 0; y < HASH_SAMPLE; y += 1) {
          const cosY = COS_TABLE[v * HASH_SAMPLE + y]
          const rowBase = y * HASH_SAMPLE
          for (let x = 0; x < HASH_SAMPLE; x += 1) {
            sum += gray[rowBase + x] * COS_TABLE[u * HASH_SAMPLE + x] * cosY
          }
        }
        low[v * LOW_FREQ + u] = sum
      }
    }

    // 去掉 DC（low[0]）后取中位数
    const ac: number[] = []
    for (let i = 1; i < low.length; i += 1) ac.push(low[i])
    if (ac.length === 0) return null
    ac.sort((a, b) => a - b)
    const median = ac[Math.floor(ac.length / 2)]

    // 64 bit：第 0 位（DC 槽位）固定为 0，其余 63 位与中位数比较
    let hex = ''
    for (let nibble = 0; nibble < 16; nibble += 1) {
      let value = 0
      for (let bit = 0; bit < 4; bit += 1) {
        const index = nibble * 4 + bit
        const one = index === 0 ? 0 : low[index] > median ? 1 : 0
        value = (value << 1) | one
      }
      hex += value.toString(16)
    }
    return hex
  } catch {
    return null
  }
}

// ---------------- 质量体检 ----------------

interface ScoreMetrics {
  sharpness: number
  overexposed: number
  underexposed: number
}

/** BGRA 位图 → 灰度数组 + 过曝 / 欠曝占比。 */
function analyzeGray(
  bitmap: Uint8Array,
  width: number,
  height: number
): { gray: Float64Array; overexposed: number; underexposed: number } | null {
  const total = width * height
  if (!bitmap || total <= 0 || bitmap.length < total * 4) return null
  const gray = new Float64Array(total)
  let over = 0
  let under = 0
  for (let i = 0; i < total; i += 1) {
    const offset = i * 4
    const blue = bitmap[offset]
    const green = bitmap[offset + 1]
    const red = bitmap[offset + 2]
    const level = 0.299 * red + 0.587 * green + 0.114 * blue
    gray[i] = level
    if (level >= OVEREXPOSED_LEVEL) over += 1
    else if (level <= UNDEREXPOSED_LEVEL) under += 1
  }
  return {
    gray,
    overexposed: over / total,
    underexposed: under / total
  }
}

/** 拉普拉斯（4 邻域）方差：数值越大越清晰。 */
function laplacianVariance(gray: Float64Array, width: number, height: number): number {
  if (width < 3 || height < 3) return 0
  let sum = 0
  let sumSquares = 0
  let count = 0
  for (let y = 1; y < height - 1; y += 1) {
    const row = y * width
    const up = row - width
    const down = row + width
    for (let x = 1; x < width - 1; x += 1) {
      const lap = 4 * gray[row + x] - gray[up + x] - gray[down + x] - gray[row + x - 1] - gray[row + x + 1]
      sum += lap
      sumSquares += lap * lap
      count += 1
    }
  }
  if (count === 0) return 0
  const mean = sum / count
  const variance = sumSquares / count - mean * mean
  return variance > 0 ? variance : 0
}

/** 把 nativeImage 缩放到指定尺寸（保持宽高比，只缩不放）。 */
function resizeImage(
  image: NativeImage,
  targetWidth: number,
  targetHeight: number
): NativeImage | null {
  try {
    const resized = image.resize({ width: targetWidth, height: targetHeight, quality: 'good' })
    if (resized.isEmpty()) return null
    const size = resized.getSize()
    if (size.width <= 0 || size.height <= 0) return null
    return resized
  } catch {
    return null
  }
}

/** 把位图转成质量分；长边超过 800 时先等比缩到 800。 */
function scoresFromImage(image: NativeImage): PhotoScores | null {
  const size = image.getSize()
  if (size.width <= 0 || size.height <= 0) return null
  const longEdge = Math.max(size.width, size.height)
  let target = image
  if (longEdge > SCORE_LONG_EDGE) {
    const scale = SCORE_LONG_EDGE / longEdge
    const width = Math.max(1, Math.round(size.width * scale))
    const height = Math.max(1, Math.round(size.height * scale))
    const resized = resizeImage(image, width, height)
    if (resized) target = resized
  }
  const targetSize = target.getSize()
  let bitmap: Buffer
  try {
    bitmap = target.toBitmap()
  } catch {
    return null
  }
  return scoresFromBitmap(bitmap, targetSize.width, targetSize.height)
}

export function scoresFromBitmap(bitmap: Uint8Array, width: number, height: number): PhotoScores | null {
  const analyzed = analyzeGray(bitmap, width, height)
  if (!analyzed) return null
  const sharpness = laplacianVariance(analyzed.gray, width, height)
  return {
    sharpness: Math.round(sharpness * 100) / 100,
    overexposed: Math.round(analyzed.overexposed * 10000) / 10000,
    underexposed: Math.round(analyzed.underexposed * 10000) / 10000,
    computedAt: Date.now()
  }
}

/** 从文件读取 nativeImage；不支持的格式返回 null。 */
function loadImage(filePath: string): NativeImage | null {
  if (typeof filePath !== 'string' || !filePath) return null
  try {
    const image = nativeImage.createFromPath(filePath)
    if (image.isEmpty()) return null
    return image
  } catch {
    return null
  }
}

/** phash + 质量分一次解码结果。 */
export interface PhotoMetrics {
  phash: string | null
  scores: PhotoScores | null
}

/** 只计算感知哈希；nativeImage 不支持的格式返回 null。 */
export async function computePhash(filePath: string): Promise<string | null> {
  const image = loadImage(filePath)
  if (!image) return null
  const small = resizeImage(image, HASH_SAMPLE, HASH_SAMPLE)
  if (!small) return null
  try {
    return dctPhashFromBitmap(small.toBitmap(), HASH_SAMPLE, HASH_SAMPLE)
  } catch {
    return null
  }
}

/** 只计算质量分；nativeImage 不支持的格式返回 null。 */
export async function computePhotoScores(filePath: string): Promise<PhotoScores | null> {
  const image = loadImage(filePath)
  if (!image) return null
  return scoresFromImage(image)
}

/**
 * 一次 nativeImage 解码同时算 pHash 与质量分，供 photo:analyze 批量使用，
 * 避免同一文件被解码两次。任一子项失败时对应字段为 null。
 */
export async function computePhotoMetrics(filePath: string): Promise<PhotoMetrics> {
  const image = loadImage(filePath)
  if (!image) return { phash: null, scores: null }
  let phash: string | null = null
  const small = resizeImage(image, HASH_SAMPLE, HASH_SAMPLE)
  if (small) {
    try {
      phash = dctPhashFromBitmap(small.toBitmap(), HASH_SAMPLE, HASH_SAMPLE)
    } catch {
      phash = null
    }
  }
  return { phash, scores: scoresFromImage(image) }
}
