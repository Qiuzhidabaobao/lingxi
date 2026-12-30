// 摄影分析共用一次异步分块读取来计算摘要、定位内嵌 JPEG 和保留 TIFF 头。
// 单独取预览时仍只读前 96 MiB 和后 16 MiB，不为导出额外计算摘要。
import { createHash } from 'crypto'
import { open, type FileHandle } from 'fs/promises'
import { indexedJpeg, usableJpeg, JPEG_MAX_SCAN, parseExifHeader, TIFF_MAX_BYTES } from './metadata'
import type { ExifData } from '@shared/types'

const PREFIX_LIMIT = 96 * 1024 * 1024
const SUFFIX_LIMIT = 16 * 1024 * 1024
const CHUNK_SIZE = 1024 * 1024
const MIN_JPEG_BYTES = 10 * 1024
const SOI = Buffer.from([0xff, 0xd8, 0xff])
const EOI = Buffer.from([0xff, 0xd9])

/** 每次只保留偏移。APP1 中可能嵌套小 JPEG，不能用它的 EOI 截断外层预览。 */
class JpegScanner {
  private starts: number[] = []
  best?: { start: number; length: number }

  reset(): void {
    this.starts.length = 0
  }

  push(bytes: Buffer, base: number, overlap: number): void {
    let start = bytes.indexOf(SOI)
    let end = bytes.indexOf(EOI, Math.max(0, overlap - 1))
    while (start >= 0 || end >= 0) {
      if (start >= 0 && (end < 0 || start < end)) {
        if (this.starts.length === 8) this.starts.shift()
        this.starts.push(base + start)
        start = bytes.indexOf(SOI, start + 2)
      } else {
        const offset = this.starts.pop()
        if (offset !== undefined) {
          const length = base + end + 2 - offset
          if (length > (this.best?.length ?? MIN_JPEG_BYTES)) this.best = { start: offset, length }
        }
        end = bytes.indexOf(EOI, end + 2)
      }
    }
  }
}

async function readPreview(handle: FileHandle, candidate: JpegScanner['best']): Promise<Buffer | null> {
  if (!candidate) return null
  const { start, length } = candidate
  const jpeg = Buffer.allocUnsafe(length)
  for (let pos = 0; pos < length;) {
    const { bytesRead } = await handle.read(jpeg, pos, Math.min(CHUNK_SIZE, length - pos), start + pos)
    if (!bytesRead) throw new Error('读取内嵌预览时源文件发生变化')
    pos += bytesRead
  }
  return jpeg.subarray(0, 3).equals(SOI) && jpeg.subarray(-2).equals(EOI) ? jpeg : null
}

export interface PhotoSource {
  digest?: string
  preview: Buffer | null
  exif: ExifData | null
}

export async function inspectPhotoSource(
  filePath: string,
  options: { digest: boolean; preview: boolean; exif: boolean }
): Promise<PhotoSource> {
  const handle = await open(filePath, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('源文件不可用')
    const size = stat.size
    const hash = options.digest ? createHash('sha256') : null
    const scanner = options.preview ? new JpegScanner() : null
    const headerLimit = options.preview ? TIFF_MAX_BYTES : JPEG_MAX_SCAN
    const header = options.exif ? Buffer.allocUnsafe(Math.min(headerLimit, size)) : null
    const prefix = scanner ? Math.min(size, PREFIX_LIMIT) : header?.length ?? 0
    const suffix = scanner ? Math.max(prefix, size - SUFFIX_LIMIT) : size
    const chunk = Buffer.allocUnsafe(Math.min(size, CHUNK_SIZE) + 2)
    let overlap = 0
    for (let pos = 0; pos < size;) {
      const gap = pos >= prefix && pos < suffix
      if (gap && !hash) {
        pos = suffix
        overlap = 0
        scanner?.reset()
        continue
      }
      const limit = pos < prefix ? prefix : gap ? suffix : size
      const count = Math.min(CHUNK_SIZE, limit - pos)
      const { bytesRead } = await handle.read(chunk, overlap, count, pos)
      if (!bytesRead) throw new Error('分析时源文件发生变化')
      const data = chunk.subarray(overlap, overlap + bytesRead)
      if (!pos && scanner && !hash && !header) {
        const candidate = indexedJpeg(data, size)
        if (candidate) {
          const preview = await readPreview(handle, candidate)
          if (preview && usableJpeg(preview)) return { preview, exif: null }
        }
      }
      hash?.update(data)
      if (header && pos < header.length) data.copy(header, pos)
      if (scanner && !gap) {
        const view = chunk.subarray(0, overlap + bytesRead)
        scanner.push(view, pos - overlap, overlap)
        overlap = Math.min(view.length, 2)
        view.copy(chunk, 0, view.length - overlap)
      } else if (gap && pos === prefix) {
        overlap = 0
        scanner?.reset()
      }
      pos += bytesRead
    }
    const preview = await readPreview(handle, scanner?.best)
    const after = await handle.stat()
    if (after.size !== size || after.mtimeMs !== stat.mtimeMs) throw new Error('分析时源文件发生变化')
    return { digest: hash?.digest('hex'), preview, exif: header ? parseExifHeader(header) : null }
  } finally {
    await handle.close()
  }
}

/** 选片、导出等单独取预览的调用方沿用原有接口。 */
export async function extractEmbeddedJpeg(filePath: string): Promise<Buffer | null> {
  if (typeof filePath !== 'string' || !filePath) return null
  try {
    return (await inspectPhotoSource(filePath, { digest: false, preview: true, exif: false })).preview
  } catch {
    return null
  }
}
