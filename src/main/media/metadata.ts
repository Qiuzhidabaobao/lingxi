// 2026-12-03 · 1.0.0 纯 JS 读取图片尺寸与 EXIF 摘要（JPEG APP1 / TIFF 系 RAW / PNG / HEIC）。
// 约束：零第三方依赖、所有读取都限长、任何坏偏移 / 越界 / 解析异常一律返回 null，绝不 crash。
import { closeSync, openSync, readSync, statSync } from 'fs'
import { open } from 'fs/promises'
import type { ExifData } from '@shared/types'

export interface ImageSize {
  width: number
  height: number
}

/** JPEG 头部最多解析 8MB：EXIF / SOF 都在文件最前面。 */
export const JPEG_MAX_SCAN = 8 * 1024 * 1024
/** TIFF 系 RAW 最多读取 4MB：IFD0 / ExifIFD 通常位于文件头部。 */
export const TIFF_MAX_BYTES = 4 * 1024 * 1024
/** HEIC / AVIF 的 ispe box 最多在头部 4MB 内查找。 */
const ISOBMFF_MAX_BYTES = 4 * 1024 * 1024
/** 单个 IFD 的最大条目数，防御异常文件。 */
const MAX_IFD_ENTRIES = 4096
/** 单张图片尺寸的合理上限。 */
const MAX_DIMENSION = 200_000

// TIFF 字段类型 → 单值字节数。类型 6 / 8 为旧版 SBYTE / SSHORT，也一并支持。
const TYPE_SIZE: Record<number, number> = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  6: 1, // SBYTE
  7: 1, // UNDEFINED
  8: 2, // SSHORT
  9: 4, // SLONG
  10: 8, // SRATIONAL
  11: 4, // FLOAT
  12: 8 // DOUBLE
}

/** 从 fd 的指定位置读取最多 length 字节；读不满时返回较短 Buffer。 */
function readAt(fd: number, start: number, length: number): Buffer | null {
  if (length <= 0 || start < 0) return null
  const buf = Buffer.allocUnsafe(length)
  let read = 0
  while (read < length) {
    let got = 0
    try {
      got = readSync(fd, buf, read, length - read, start + read)
    } catch {
      return null
    }
    if (got <= 0) break
    read += got
  }
  return read === length ? buf : buf.subarray(0, read)
}

function isJpeg(head: Buffer): boolean {
  return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff
}

function isPng(head: Buffer): boolean {
  return (
    head.length >= 8 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47 &&
    head[4] === 0x0d &&
    head[5] === 0x0a &&
    head[6] === 0x1a &&
    head[7] === 0x0a
  )
}

function isTiff(head: Buffer): boolean {
  if (head.length < 4) return false
  const little = head[0] === 0x49 && head[1] === 0x49
  const big = head[0] === 0x4d && head[1] === 0x4d
  if (!little && !big) return false
  const magic = little ? head.readUInt16LE(2) : head.readUInt16BE(2)
  // 42 = 标准 TIFF；0x4F52 = Olympus ORF（IIRO / MMOR）；0x55 = Panasonic RW2（IIU\0）
  return magic === 42 || magic === 0x4f52 || magic === 0x55
}

function isIsobmff(head: Buffer): boolean {
  return head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp'
}

// ---------------- TIFF / EXIF 解析 ----------------

interface TiffEntry {
  type: number
  count: number
  /** 条目里 4 字节 value/offset 字段的绝对偏移（内联值就在这里）。 */
  valueField: number
  /** 值总长 > 4 时，从 valueField 读出的真实数据偏移。 */
  dataOffset: number
}

/** 计算条目真实数据范围；越界 / 类型非法 / 数量异常都返回 null。 */
function entryRange(buf: Buffer, entry: TiffEntry): { offset: number; length: number } | null {
  const unit = TYPE_SIZE[entry.type]
  if (!unit) return null
  if (!Number.isFinite(entry.count) || entry.count < 1 || entry.count > 1_000_000) return null
  const length = unit * entry.count
  if (!Number.isFinite(length) || length > 64 * 1024 * 1024) return null
  const offset = length <= 4 ? entry.valueField : entry.dataOffset
  if (offset < 0 || offset + length > buf.length) return null
  return { offset, length }
}

/** 读取 ASCII 字段；去掉末尾 NUL 与首尾空白。 */
function readAscii(buf: Buffer, entry: TiffEntry): string | undefined {
  const range = entryRange(buf, entry)
  if (!range) return undefined
  let end = range.offset + range.length
  while (end > range.offset && buf[end - 1] === 0) end -= 1
  if (end <= range.offset) return undefined
  const text = buf.toString('latin1', range.offset, end).trim()
  return text || undefined
}

/** 读取第一个整数值（SHORT / LONG / SLONG / BYTE）。 */
function readInteger(buf: Buffer, entry: TiffEntry, little: boolean): number | undefined {
  const range = entryRange(buf, entry)
  if (!range) return undefined
  try {
    switch (entry.type) {
      case 1:
      case 6:
      case 7:
        return buf[range.offset]
      case 3:
        return range.length >= 2
          ? little
            ? buf.readUInt16LE(range.offset)
            : buf.readUInt16BE(range.offset)
          : undefined
      case 8:
        return range.length >= 2
          ? little
            ? buf.readInt16LE(range.offset)
            : buf.readInt16BE(range.offset)
          : undefined
      case 4:
        return range.length >= 4
          ? little
            ? buf.readUInt32LE(range.offset)
            : buf.readUInt32BE(range.offset)
          : undefined
      case 9:
        return range.length >= 4
          ? little
            ? buf.readInt32LE(range.offset)
            : buf.readInt32BE(range.offset)
          : undefined
      default:
        return undefined
    }
  } catch {
    return undefined
  }
}

/** 读取有理数（RATIONAL / SRATIONAL）；分母为 0 时返回 undefined。 */
function readRational(buf: Buffer, entry: TiffEntry, little: boolean): number | undefined {
  const range = entryRange(buf, entry)
  if (!range || range.length < 8) return undefined
  try {
    const signed = entry.type === 10
    const numerator = signed
      ? little
        ? buf.readInt32LE(range.offset)
        : buf.readInt32BE(range.offset)
      : little
        ? buf.readUInt32LE(range.offset)
        : buf.readUInt32BE(range.offset)
    const denominator = signed
      ? little
        ? buf.readInt32LE(range.offset + 4)
        : buf.readInt32BE(range.offset + 4)
      : little
        ? buf.readUInt32LE(range.offset + 4)
        : buf.readUInt32BE(range.offset + 4)
    if (!denominator) return undefined
    const value = numerator / denominator
    return Number.isFinite(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** 解析一个 IFD，返回 tag → 条目。 */
function readIfd(buf: Buffer, offset: number, little: boolean): Map<number, TiffEntry> | null {
  if (!Number.isFinite(offset) || offset < 0 || offset + 2 > buf.length) return null
  let count = 0
  try {
    count = little ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset)
  } catch {
    return null
  }
  if (count > MAX_IFD_ENTRIES) return null
  const start = offset + 2
  if (start + count * 12 > buf.length) return null
  const map = new Map<number, TiffEntry>()
  for (let i = 0; i < count; i += 1) {
    const p = start + i * 12
    try {
      const tag = little ? buf.readUInt16LE(p) : buf.readUInt16BE(p)
      const type = little ? buf.readUInt16LE(p + 2) : buf.readUInt16BE(p + 2)
      const n = little ? buf.readUInt32LE(p + 4) : buf.readUInt32BE(p + 4)
      const dataOffset = little ? buf.readUInt32LE(p + 8) : buf.readUInt32BE(p + 8)
      map.set(tag, { type, count: n, valueField: p + 8, dataOffset })
    } catch {
      return null
    }
  }
  return map
}

/** EXIF 时间字符串 "YYYY:MM:DD HH:MM:SS" → 本地时区毫秒时间戳。 */
function parseExifDate(value: string | undefined): number | undefined {
  if (!value) return undefined
  const match = /^(\d{4})[:\-](\d{1,2})[:\-](\d{1,2})[ T](\d{1,2}):(\d{1,2}):(\d{1,2})/.exec(value)
  if (!match) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  if (year < 1900 || year > 3000) return undefined
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined
  if (hour > 23 || minute > 59 || second > 60) return undefined
  const date = new Date(year, month - 1, day, hour, minute, Math.min(second, 59))
  if (Number.isNaN(date.getTime())) return undefined
  // 校验溢出（如 2 月 30 日会被自动进位）
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return undefined
  }
  return date.getTime()
}

/** 快门速度 → 展示字符串（小于 1 秒用 1/x，其余用 x s）。 */
function formatShutter(seconds: number): string | undefined {
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined
  if (seconds < 1) {
    const denom = Math.round(1 / seconds)
    return denom > 1 ? `1/${denom}` : seconds.toFixed(2)
  }
  const rounded = Math.round(seconds * 10) / 10
  return `${rounded}s`
}

/** 把有理数四舍五入到 1 位小数（焦距 / 光圈展示用）。 */
function round1(value: number): number {
  return Math.round(value * 10) / 10
}

/** 解析 TIFF 结构（JPEG APP1 里的 TIFF 段、TIFF 系 RAW 文件本体都走这里）。 */
function parseTiffBuffer(buf: Buffer): ExifData | null {
  if (buf.length < 8) return null
  const little = buf[0] === 0x49 && buf[1] === 0x49
  const big = buf[0] === 0x4d && buf[1] === 0x4d
  if (!little && !big) return null
  try {
    const magic = little ? buf.readUInt16LE(2) : buf.readUInt16BE(2)
    // 兼容 TIFF 系 RAW 的变体魔数：ORF 0x4F52、RW2 0x55
    if (magic !== 42 && magic !== 0x4f52 && magic !== 0x55) return null
    const ifd0Offset = little ? buf.readUInt32LE(4) : buf.readUInt32BE(4)
    const ifd0 = readIfd(buf, ifd0Offset, little)
    if (!ifd0) return null

    // ExifIFD 指针（0x8769）优先：拍摄参数与 DateTimeOriginal 大多在里面
    const exifPointer = ifd0.get(0x8769)
    let exifIfd: Map<number, TiffEntry> | null = null
    if (exifPointer) {
      const exifOffset = readInteger(buf, exifPointer, little)
      if (exifOffset !== undefined) exifIfd = readIfd(buf, exifOffset, little)
    }

    const pick = (tag: number): TiffEntry | undefined => exifIfd?.get(tag) ?? ifd0.get(tag)
    const ascii = (tag: number): string | undefined => {
      const entry = pick(tag)
      return entry ? readAscii(buf, entry) : undefined
    }
    const integer = (tag: number): number | undefined => {
      const entry = pick(tag)
      return entry ? readInteger(buf, entry, little) : undefined
    }
    const rational = (tag: number): number | undefined => {
      const entry = pick(tag)
      return entry ? readRational(buf, entry, little) : undefined
    }

    const data: ExifData = {}

    // 拍摄时间：DateTimeOriginal 优先，缺省用 DateTime
    const takenAt = parseExifDate(ascii(0x9003) ?? ascii(0x0132))
    if (takenAt !== undefined) data.takenAt = takenAt

    const make = ascii(0x010f)
    if (make) data.cameraMake = make
    const model = ascii(0x0110)
    if (model) data.cameraModel = model
    // 镜头：LensModel 优先，缺省 LensMake
    const lens = ascii(0xa434) ?? ascii(0xa433)
    if (lens) data.lens = lens

    const focal = rational(0x920a)
    if (focal !== undefined && focal > 0 && focal < 10_000) data.focalLength = round1(focal)
    const aperture = rational(0x829d)
    if (aperture !== undefined && aperture > 0 && aperture < 1_000) data.aperture = round1(aperture)
    const exposure = rational(0x829a)
    if (exposure !== undefined) {
      const shutter = formatShutter(exposure)
      if (shutter) data.shutter = shutter
    }
    const iso = integer(0x8827)
    if (iso !== undefined && iso > 0 && iso < 10_000_000) data.iso = Math.round(iso)
    const orientation = integer(0x0112)
    if (orientation !== undefined && orientation >= 1 && orientation <= 8) {
      data.orientation = orientation
    }

    // 像素尺寸：PixelXDimension / PixelYDimension，缺省 ImageWidth / ImageLength
    let width = integer(0xa002) ?? integer(0x0100)
    let height = integer(0xa003) ?? integer(0x0101)
    if (width !== undefined && height !== undefined) {
      width = Math.round(width)
      height = Math.round(height)
      if (width > 0 && height > 0 && width <= MAX_DIMENSION && height <= MAX_DIMENSION) {
        data.width = width
        data.height = height
      }
    }

    return Object.keys(data).length > 0 ? data : null
  } catch {
    return null
  }
}

// ---------------- JPEG 段扫描 ----------------

interface JpegScanResult {
  displayable?: boolean
  width?: number
  height?: number
  /** APP1 里 "Exif\0\0" 之后的 TIFF 数据。 */
  exifBuffer: Buffer | null
}

/** 是否是 SOF（Start Of Frame）标记：C0–CF，排除 C4 / C8 / CC。 */
function isSofMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
}

/** 扫描 JPEG 头部段，取 SOF 尺寸与 APP1 EXIF。 */
function scanJpeg(source: number | Buffer, fileSize: number): JpegScanResult {
  const read = (offset: number, length: number): Buffer | null =>
    typeof source === 'number' ? readAt(source, offset, length) : source.subarray(offset, offset + length)
  const result: JpegScanResult = { exifBuffer: null }
  const limit = Math.min(fileSize, JPEG_MAX_SCAN)
  let pos = 2 // 跳过 SOI
  let segments = 0
  while (pos + 2 <= fileSize && pos < limit && segments < 512) {
    segments += 1
    const head = read(pos, 2)
    if (!head || head.length < 2) break
    if (head[0] !== 0xff) {
      // 非标记字节：JPEG 头部理论上不会出现，防御性跳过
      pos += 1
      continue
    }
    const marker = head[1]
    if (marker === 0xff) {
      // 填充字节
      pos += 1
      continue
    }
    pos += 2
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue
    }
    // SOS / EOI 之后不再有头部信息
    if (marker === 0xd9 || marker === 0xda) break
    const lengthBytes = read(pos, 2)
    if (!lengthBytes || lengthBytes.length < 2) break
    const segmentLength = lengthBytes.readUInt16BE(0)
    if (segmentLength < 2) break
    const payloadStart = pos + 2
    const payloadLength = segmentLength - 2

    if (marker === 0xe1 && !result.exifBuffer && payloadLength > 6) {
      const payload = read(payloadStart, Math.min(payloadLength, 0xffff))
      if (payload && payload.length >= 6 && payload.toString('latin1', 0, 6) === 'Exif\u0000\u0000') {
        result.exifBuffer = payload.subarray(6)
      }
    }
    if (isSofMarker(marker) && payloadLength >= 5 && result.width === undefined) {
      const sof = read(payloadStart, 5)
      if (sof && sof.length === 5) {
        const height = sof.readUInt16BE(1)
        const width = sof.readUInt16BE(3)
        if (width > 0 && height > 0) {
          result.width = width
          result.height = height
          result.displayable = sof[0] === 8 && (marker === 0xc0 || marker === 0xc1 || marker === 0xc2)
        }
      }
    }
    pos += segmentLength
  }
  return result
}

// RAW 还可能包含无损 JPEG 压缩的传感器样本，不能把它当成浏览器预览。
export function usableJpeg(bytes: Buffer): boolean {
  const { displayable, width, height } = scanJpeg(bytes, bytes.length)
  return !!(displayable && width && height && Number.isSafeInteger(width * height * 4))
}

/** 从 TIFF 主目录和后续目录直接定位 JPEG，避免逐字节搜索大型原片。 */
export function indexedJpeg(head: Buffer, size: number): { start: number; length: number } | undefined {
  if (head.length < 8 || !isTiff(head)) return
  const little = head[0] === 0x49
  const u32 = (at: number) => little ? head.readUInt32LE(at) : head.readUInt32BE(at)
  let best: { start: number; length: number } | undefined
  let offset = u32(4)
  for (let i = 0; i < 8 && offset && offset + 2 <= head.length; i++) {
    const ifd = readIfd(head, offset, little)
    if (!ifd) break
    const value = (tag: number) => {
      const entry = ifd.get(tag)
      return entry?.count === 1 ? readInteger(head, entry, little) : undefined
    }
    const start = value(0x201) ?? (value(0x103) === 7 ? value(0x111) : undefined)
    const length = value(0x202) ?? value(0x117)
    if (start && start > 0 && length && length > (best?.length ?? 64 * 1024) &&
        length <= 32 * 1024 * 1024 && start + length <= size) best = { start, length }
    const count = little ? head.readUInt16LE(offset) : head.readUInt16BE(offset)
    const next = offset + 2 + count * 12
    if (next + 4 > head.length) break
    offset = u32(next)
  }
  return best
}

/** 读取 JPEG 尺寸：SOF 优先，缺省回落到 EXIF 的像素尺寸。 */
function jpegSize(fd: number, fileSize: number): ImageSize | null {
  const scan = scanJpeg(fd, fileSize)
  if (scan.width !== undefined && scan.height !== undefined) {
    return { width: scan.width, height: scan.height }
  }
  if (scan.exifBuffer) {
    const exif = parseTiffBuffer(scan.exifBuffer)
    if (exif?.width !== undefined && exif.height !== undefined) {
      return { width: exif.width, height: exif.height }
    }
  }
  return null
}

// ---------------- PNG / HEIC ----------------

/** PNG：IHDR 固定位于文件头第 8 字节起的块里。 */
function pngSize(fd: number): ImageSize | null {
  const head = readAt(fd, 0, 24)
  if (!head || head.length < 24) return null
  if (head.toString('latin1', 12, 16) !== 'IHDR') return null
  try {
    const width = head.readUInt32BE(16)
    const height = head.readUInt32BE(20)
    if (width > 0 && height > 0 && width <= MAX_DIMENSION && height <= MAX_DIMENSION) {
      return { width, height }
    }
  } catch {
    return null
  }
  return null
}

/** HEIC / AVIF：在 ISO BMFF 的 ispe box 里找最大的一组宽高。 */
function isobmffSize(fd: number, fileSize: number): ImageSize | null {
  const buf = readAt(fd, 0, Math.min(fileSize, ISOBMFF_MAX_BYTES))
  if (!buf || buf.length < 16) return null
  let best: ImageSize | null = null
  let from = 0
  for (;;) {
    const index = buf.indexOf('ispe', from, 'latin1')
    if (index < 0) break
    from = index + 4
    if (index < 4 || index + 16 > buf.length) continue
    try {
      const boxSize = buf.readUInt32BE(index - 4)
      const width = buf.readUInt32BE(index + 8)
      const height = buf.readUInt32BE(index + 12)
      if (boxSize < 16) continue
      if (width <= 0 || height <= 0) continue
      if (width > MAX_DIMENSION || height > MAX_DIMENSION) continue
      if (!best || width * height > best.width * best.height) best = { width, height }
    } catch {
      continue
    }
  }
  return best
}

// ---------------- 对外接口 ----------------

/**
 * 读取图片像素尺寸。支持 JPEG / PNG / TIFF 系（含大部分 RAW）/ HEIC / AVIF；
 * 不支持或解析失败返回 null（HEIC 读不到 ispe 也返回 null，不抛异常）。
 */
export async function readImageSize(filePath: string): Promise<ImageSize | null> {
  let fd = -1
  try {
    if (typeof filePath !== 'string' || !filePath) return null
    const stat = statSync(filePath)
    if (!stat.isFile() || stat.size <= 0) return null
    fd = openSync(filePath, 'r')
    const head = readAt(fd, 0, 32)
    if (!head) return null
    if (isJpeg(head)) return jpegSize(fd, stat.size)
    if (isPng(head)) return pngSize(fd)
    if (isTiff(head)) {
      const buf = readAt(fd, 0, Math.min(stat.size, TIFF_MAX_BYTES))
      if (!buf) return null
      const exif = parseTiffBuffer(buf)
      if (exif?.width !== undefined && exif.height !== undefined) {
        return { width: exif.width, height: exif.height }
      }
      return null
    }
    if (isIsobmff(head)) return isobmffSize(fd, stat.size)
    return null
  } catch {
    return null
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd)
      } catch {
        /* 忽略关闭失败 */
      }
    }
  }
}

/**
 * 读取 EXIF 摘要：
 * - JPEG：扫描 APP1 Exif 段，按 TIFF 结构解析；
 * - TIFF / DNG / NEF / ARW / CR2 等：直接按 TIFF IFD 解析；
 * - PNG / HEIC / AVIF：暂不解析（返回 null）。
 * 任何异常 / 越界 / 坏偏移都返回 null，绝不 crash。
 */
export async function readExif(filePath: string): Promise<ExifData | null> {
  let handle
  try {
    handle = await open(filePath, 'r')
    const stat = await handle.stat()
    if (!stat.isFile() || !stat.size) return null
    const head = Buffer.alloc(32)
    await handle.read(head, 0, head.length, 0)
    const jpeg = isJpeg(head)
    if (!jpeg && !isTiff(head)) return null
    const bytes = Buffer.allocUnsafe(Math.min(stat.size, jpeg ? JPEG_MAX_SCAN : TIFF_MAX_BYTES))
    let pos = 0
    while (pos < bytes.length) {
      const { bytesRead } = await handle.read(bytes, pos, bytes.length - pos, pos)
      if (!bytesRead) break
      pos += bytesRead
    }
    return parseExifHeader(bytes.subarray(0, pos))
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/** 复用摘要计算时读取的头部。JPEG 的 EXIF 缺少尺寸时取 SOF，TIFF 保持原有 4 MiB 上限。 */
export function parseExifHeader(header: Buffer): ExifData | null {
  if (!isJpeg(header)) return parseTiffBuffer(header.subarray(0, TIFF_MAX_BYTES))
  const scan = scanJpeg(header, header.length)
  if (!scan.exifBuffer) return null
  const exif = parseTiffBuffer(scan.exifBuffer)
  if (!exif) return null
  if (exif.width === undefined && scan.width !== undefined) exif.width = scan.width
  if (exif.height === undefined && scan.height !== undefined) exif.height = scan.height
  return exif
}
