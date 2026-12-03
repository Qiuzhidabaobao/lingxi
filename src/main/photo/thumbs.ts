// 2026-12-03 · 1.0.0 摄影扫描期缩略图：生成 thumbs/<fileId>.png（宽 400、保持比例的 PNG）。
// 设计要点：
// - 只负责「文件本身」：thumbnailPath / thumbnailMtime 由调用方（photo:analyze）写回，
//   避免 ensure 与调用方两处同时改字段导致语义分叉；
// - 原子替换：先写同目录临时文件再 rename，分析中途退出也不会在缓存目录留下半张图；
// - 普通图片 / HEIC 走 nativeImage，HEIC 在 Windows 上通常解不了，再借 media/encode 的 canvas 编码；
// - RAW 先提取内嵌 JPEG（rawPreview），失败再退回 media/encode；
// - 任何失败都只记 WARN 并返回 null，绝不让一张坏图中断整批分析。
import { nativeImage, type NativeImage } from 'electron'
import { existsSync, promises as fsp, readdirSync, statSync, unlinkSync } from 'fs'
import { dirname, join } from 'path'
import { ensureDirSync, removeSync } from 'fs-extra'
import type { ProjectFile } from '@shared/types'
import { fileTypeOf } from '@shared/fileTypes'
import { store } from '@/store'
import { encodeJpeg } from '@/media/encode'
import { extractEmbeddedJpeg } from '@/media/rawPreview'
import { logWarn } from '@/util/logger'
import { isValidFileId } from '@/util/security'

/** 缩略图目标宽度（nativeImage 保持宽高比；与 files/index 的 IMAGE_THUMB_WIDTH 一致）。 */
const THUMB_WIDTH = 400
/** 走 canvas 编码时的 JPEG 质量（与 media/encode 的默认值一致）。 */
const THUMB_QUALITY = 75

/** 需要先看 nativeImage 能否解码、失败再转 canvas 的格式。 */
const HEIC_EXTENSIONS = new Set(['.heic', '.heif'])

/** ensurePhotoThumb 的返回值：缩略图绝对路径与像素尺寸。 */
export interface PhotoThumbResult {
  thumbPath: string
  width: number
  height: number
}

/** 内存里的 PNG 与尺寸（尚未落盘）。 */
interface PngResult {
  png: Buffer
  width: number
  height: number
}

/** 归一化扩展名：去空白、转小写、补前导点。 */
function normalizeExt(ext: string): string {
  const lower = (ext || '').trim().toLowerCase()
  if (!lower) return ''
  return lower.startsWith('.') ? lower : `.${lower}`
}

/** 目标缩略图路径：thumbs/<fileId>.png。 */
function thumbPathOf(fileId: string): string {
  return join(store.getThumbsDir(), `${fileId}.png`)
}

/** 缓存的缩略图是否存在且非空（0 字节通常是上次写入中断留下的）。 */
function isUsableCache(target: string): boolean {
  try {
    return existsSync(target) && statSync(target).size > 0
  } catch {
    return false
  }
}

/** 用 nativeImage 读取已落盘 PNG 的尺寸；读不出来时返回 null（触发重新生成）。 */
function readPngSize(target: string): { width: number; height: number } | null {
  try {
    const image = nativeImage.createFromPath(target)
    if (image.isEmpty()) return null
    const size = image.getSize()
    if (size.width <= 0 || size.height <= 0) return null
    return size
  } catch {
    return null
  }
}

/** nativeImage 等比缩放到宽 400 并转 PNG；失败返回 null。 */
function shrinkToPng(image: NativeImage): PngResult | null {
  try {
    if (image.isEmpty()) return null
    // resize 只给 width，Electron 自动按宽高比缩放
    const resized = image.resize({ width: THUMB_WIDTH, quality: 'good' })
    if (resized.isEmpty()) return null
    const size = resized.getSize()
    if (size.width <= 0 || size.height <= 0) return null
    const png = resized.toPNG()
    if (!png || png.length === 0) return null
    return { png, width: size.width, height: size.height }
  } catch {
    return null
  }
}

/** 从磁盘路径解码 → 缩放 → PNG；nativeImage 不支持的格式返回 null。 */
function pngFromPath(absPath: string): PngResult | null {
  try {
    const image = nativeImage.createFromPath(absPath)
    if (image.isEmpty()) return null
    return shrinkToPng(image)
  } catch {
    return null
  }
}

/** 从内存 Buffer（内嵌 JPEG / decode 结果）解码 → 缩放 → PNG。 */
function pngFromBuffer(buffer: Buffer): PngResult | null {
  if (!buffer || buffer.length === 0) return null
  try {
    const image = nativeImage.createFromBuffer(buffer)
    if (image.isEmpty()) return null
    return shrinkToPng(image)
  } catch {
    return null
  }
}

/** HEIC / HEIF：先试 nativeImage，失败再借 media/encode 的 canvas 编码。 */
async function pngFromHeic(absPath: string): Promise<PngResult | null> {
  const direct = pngFromPath(absPath)
  if (direct) return direct
  // 注意：Windows 上的 Chromium 大概率也解不了 HEIC，encodeJpeg 会抛「该格式需要先转码」，
  // 这里按需求保留回落，失败由 ensurePhotoThumb 统一记 WARN 返回 null。
  const encoded = await encodeJpeg({ srcPath: absPath, longEdge: THUMB_WIDTH, quality: THUMB_QUALITY })
  return pngFromBuffer(encoded.buffer)
}

/** RAW：优先内嵌 JPEG（最快、画质足够），失败再退回 media/encode（内部同样先找内嵌图）。 */
async function pngFromRaw(absPath: string): Promise<PngResult | null> {
  const embedded = await extractEmbeddedJpeg(absPath)
  if (embedded && embedded.length > 0) {
    const fromEmbedded = pngFromBuffer(embedded)
    if (fromEmbedded) return fromEmbedded
  }
  const encoded = await encodeJpeg({ srcPath: absPath, longEdge: THUMB_WIDTH, quality: THUMB_QUALITY })
  return pngFromBuffer(encoded.buffer)
}

/**
 * 原子写入 PNG：临时文件 + rename 替换目标。
 * 分析过程中进程退出 / 崩溃时最多留下一个 *.tmp，不会出现「半张图」被当成有效缓存。
 */
async function writeThumbAtomic(target: string, png: Buffer): Promise<void> {
  ensureDirSync(dirname(target))
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  try {
    await fsp.writeFile(tmp, png)
    await fsp.rename(tmp, target)
  } finally {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      /* 临时文件清理失败不影响结果 */
    }
  }
}

/**
 * 生成或复用 thumbs/<fileId>.png（宽 400，保持比例），返回绝对路径与尺寸。
 * - !force 且 file.thumbnailMtime === file.mtime 且目标存在且非空：直接复用，
 *   尺寸用 nativeImage 读缓存；读不出尺寸时视为缓存损坏，重新生成；
 * - RAW / HEIC 走各自的回落链；任何失败只记 WARN 并返回 null，绝不抛出。
 * 不在内部改 file.thumbnailPath / thumbnailMtime：由调用方统一写回。
 */
export async function ensurePhotoThumb(
  file: ProjectFile,
  absPath: string,
  options?: { force?: boolean }
): Promise<PhotoThumbResult | null> {
  try {
    if (!file || !isValidFileId(file.id)) {
      logWarn('摄影缩略图：文件 id 不合法，已跳过', { fileId: file?.id })
      return null
    }
    const target = thumbPathOf(file.id)
    const force = options?.force === true

    // 命中缓存：mtime 与索引一致且文件非空，不再解码原图
    if (
      !force &&
      typeof file.thumbnailMtime === 'number' &&
      file.thumbnailMtime === file.mtime &&
      isUsableCache(target)
    ) {
      const size = readPngSize(target)
      if (size) return { thumbPath: target, width: size.width, height: size.height }
    }

    if (typeof absPath !== 'string' || !absPath || !existsSync(absPath)) {
      logWarn('摄影缩略图：源文件不存在，已跳过', { fileId: file.id, path: absPath })
      return null
    }

    const ext = normalizeExt(file.ext)
    const raw = fileTypeOf(ext).key === 'raw'
    let result: PngResult | null
    if (raw) {
      result = await pngFromRaw(absPath)
    } else if (HEIC_EXTENSIONS.has(ext)) {
      result = await pngFromHeic(absPath)
    } else {
      result = pngFromPath(absPath)
    }

    if (!result) {
      logWarn('摄影缩略图生成失败：格式无法解码，已跳过', {
        fileId: file.id,
        path: file.relativePath,
        ext
      })
      return null
    }

    await writeThumbAtomic(target, result.png)
    return { thumbPath: target, width: result.width, height: result.height }
  } catch (err) {
    // 任何异常都不能中断整批分析：记日志后当作这一张失败
    logWarn('摄影缩略图生成失败', {
      fileId: file?.id,
      path: file?.relativePath,
      error: err instanceof Error ? err.message : String(err)
    })
    return null
  }
}

/**
 * 删除某文件的缩略图缓存（主图 + 各尺寸 @<size> 小图）。
 * mtime 失效时可先删再重生成；缓存删除失败一律忽略，不影响分析主流程。
 */
export function removePhotoThumb(fileId: string): void {
  if (!isValidFileId(fileId)) return
  try {
    const dir = store.getThumbsDir()
    if (!existsSync(dir)) return
    removeSync(join(dir, `${fileId}.png`))
    for (const name of readdirSync(dir)) {
      if (name === `${fileId}.png`) continue
      if (!name.startsWith(`${fileId}@`) || !name.toLowerCase().endsWith('.png')) continue
      try {
        removeSync(join(dir, name))
      } catch {
        /* 单个小图删不掉不影响主流程 */
      }
    }
  } catch {
    /* 缩略图只是缓存：删除失败忽略 */
  }
}
