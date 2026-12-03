// 2026-12-03 · 1.0.0 选片包预览图：对 media/encode 的 JPEG 编码做一层薄封装。
// 这里只负责「归一化参数 + 把失败翻译成带文件名的中文错误」，编码本身由 media/encode 实现。
// 导出流程捕获这里的异常后记入 skipped，绝不让一张坏图终止整包导出。
import { statSync } from 'fs'
import { encodeJpeg } from '@/media/encode'
import type { PickPackageImageOptions } from '@shared/types'

/** 协议允许的预览图长边。 */
export const PICK_LONG_EDGES = [800, 1200, 1600] as const
export type PickLongEdge = (typeof PICK_LONG_EDGES)[number]

/** 水印位置白名单。 */
export const PICK_WATERMARK_POSITIONS = ['center', 'tile', 'bottom-right'] as const

/** 预览图质量下限 / 上限：与 media/encode 的实际生效范围一致，避免 manifest 记录假参数。 */
const QUALITY_MIN = 60
const QUALITY_MAX = 80
const QUALITY_DEFAULT = 75

/** 归一化长边：非法值回落到 1600（协议默认值）。 */
export function normalizeLongEdge(value: unknown): PickLongEdge {
  return value === 800 || value === 1200 || value === 1600 ? value : 1600
}

/** 归一化质量：夹取到 60–80 的整数（与编码器一致），非法值回落 75。 */
export function normalizeQuality(value: unknown): number {
  let num: unknown = value
  if (typeof num === 'string' && num.trim() !== '') num = Number(num)
  if (typeof num !== 'number' || !Number.isFinite(num)) return QUALITY_DEFAULT
  return Math.min(QUALITY_MAX, Math.max(QUALITY_MIN, Math.round(num)))
}

/** 归一化水印位置：非法值回落到 center。 */
export function normalizeWatermarkPosition(value: unknown): PickPackageImageOptions['watermark']['position'] {
  return value === 'tile' || value === 'bottom-right' ? value : 'center'
}

export interface PickThumbRequest {
  /** 项目内原图的绝对路径（调用方已校验项目根边界）。 */
  srcPath: string
  /** 原始文件名，仅用于错误提示。 */
  name: string
  longEdge: PickLongEdge
  quality: number
  watermarkText: string
  watermarkPosition: PickPackageImageOptions['watermark']['position']
}

export interface PickThumbResult {
  buffer: Buffer
  width: number
  height: number
}

/** 生成一张带水印的 JPEG 预览图；任何失败都抛带文件名的中文错误。 */
export async function makePickThumb(request: PickThumbRequest): Promise<PickThumbResult> {
  const label = request.name.trim() || '未知文件'
  try {
    const stat = statSync(request.srcPath)
    if (!stat.isFile()) throw new Error('不是普通文件')
    if (stat.size <= 0) throw new Error('文件内容为空')
  } catch (err) {
    const reason = err instanceof Error && err.message ? err.message : '文件不可读'
    throw new Error(`无法读取「${label}」：${reason}`)
  }

  let result: Awaited<ReturnType<typeof encodeJpeg>>
  try {
    result = await encodeJpeg({
      srcPath: request.srcPath,
      longEdge: request.longEdge,
      quality: request.quality,
      watermark: { text: request.watermarkText, position: request.watermarkPosition }
    })
  } catch (err) {
    const reason = err instanceof Error && err.message ? err.message : '图片编码失败'
    throw new Error(`无法生成「${label}」的预览图：${reason}`)
  }

  if (!result || !result.buffer || result.buffer.length === 0) {
    throw new Error(`无法生成「${label}」的预览图：编码结果为空`)
  }
  const width = Number.isFinite(result.width) && result.width > 0 ? Math.round(result.width) : 0
  const height = Number.isFinite(result.height) && result.height > 0 ? Math.round(result.height) : 0
  return { buffer: result.buffer, width, height }
}
