// 2026-12-03 · 1.0.0 从 RAW / TIFF 容器里提取内嵌的最大 JPEG 预览图（纯 JS，零依赖）。
// 只读源文件、不写盘；超大文件按「前 96MB + 后 16MB」限长扫描，避免把整块 RAW 读进内存。
import { closeSync, openSync, readSync, statSync } from 'fs'

/** 最多扫描文件头部 96MB：RAW 内嵌的预览 JPEG 几乎都在这段范围内。 */
const PREFIX_LIMIT = 96 * 1024 * 1024
/** 头部没有找到时再扫描文件尾部 16MB。 */
const SUFFIX_LIMIT = 16 * 1024 * 1024
/** 单次读取块大小：控制扫描时占用的内存。 */
const CHUNK_SIZE = 4 * 1024 * 1024
/** 可接受的嵌入 JPEG 最小体积：小于 10KB 的通常是缩略图，画质不够做预览。 */
const MIN_JPEG_BYTES = 10 * 1024

/** JPEG 起始标记 FF D8 FF（第 3 个字节是紧随其后的段标记）。 */
const SOI_MARKER = Buffer.from([0xff, 0xd8, 0xff])
/** JPEG 结束标记 FF D9。 */
const EOI_MARKER = Buffer.from([0xff, 0xd9])

interface JpegCandidate {
  /** JPEG 数据起始绝对偏移（FF D8 所在位置）。 */
  start: number
  /** JPEG 数据结束绝对偏移（FF D9 之后的位置，可直接作为 subarray 的 end）。 */
  end: number
}

/** 从 fd 的指定位置读取最多 length 字节；读不满时返回较短 Buffer。 */
function readRange(fd: number, start: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0)
  const buf = Buffer.allocUnsafe(length)
  let read = 0
  while (read < length) {
    let got = 0
    try {
      got = readSync(fd, buf, read, length - read, start + read)
    } catch {
      break
    }
    if (got <= 0) break
    read += got
  }
  return read === length ? buf : buf.subarray(0, read)
}

/**
 * 在 [from, to) 区间内流式扫描 JPEG 候选段。
 * 只扫描 SOI…EOI，不做完整解码；跨块边界用 2 字节重叠兜底。
 */
function scanCandidates(fd: number, from: number, to: number): JpegCandidate[] {
  const out: JpegCandidate[] = []
  if (to <= from) return out
  /** 已找到 SOI 但还没遇到 EOI 的绝对偏移；-1 表示当前不在 JPEG 内。 */
  let pendingStart = -1
  /** 上一块末尾最多 2 字节的回看数据，用于跨块匹配标记。 */
  let tail = Buffer.alloc(0)
  let pos = from
  while (pos < to) {
    const chunk = readRange(fd, pos, Math.min(CHUNK_SIZE, to - pos))
    if (chunk.length === 0) break
    const buf = tail.length > 0 ? Buffer.concat([tail, chunk]) : chunk
    // buf[0] 对应的绝对偏移（tail 是上一块末尾的重复内容）
    const base = pos - tail.length
    let cursor = 0
    for (;;) {
      if (pendingStart < 0) {
        const soi = buf.indexOf(SOI_MARKER, cursor)
        if (soi < 0) break
        pendingStart = base + soi
        cursor = soi + 2
        continue
      }
      const eoi = buf.indexOf(EOI_MARKER, cursor)
      if (eoi < 0) break
      const end = base + eoi + 2
      if (end > pendingStart + 2) out.push({ start: pendingStart, end })
      pendingStart = -1
      cursor = eoi + 2
    }
    tail = buf.length >= 2 ? Buffer.from(buf.subarray(buf.length - 2)) : Buffer.from(buf)
    pos += chunk.length
  }
  return out
}

/**
 * 提取 RAW / TIFF 文件内嵌的、体积最大的 JPEG 预览图。
 * 找不到、文件不可读、候选数据损坏时一律返回 null（绝不抛异常）。
 */
export async function extractEmbeddedJpeg(filePath: string): Promise<Buffer | null> {
  let fd = -1
  try {
    if (typeof filePath !== 'string' || !filePath) return null
    const stat = statSync(filePath)
    if (!stat.isFile() || stat.size <= 0) return null
    const size = stat.size
    fd = openSync(filePath, 'r')

    // 头部区间 + 尾部区间（文件很小时两者重叠，按 start 去重即可）
    const prefixEnd = Math.min(size, PREFIX_LIMIT)
    const suffixStart = Math.max(prefixEnd, size - SUFFIX_LIMIT)
    const candidates = scanCandidates(fd, 0, prefixEnd)
    if (suffixStart < size) {
      const seen = new Set(candidates.map((item) => item.start))
      for (const item of scanCandidates(fd, suffixStart, size)) {
        if (!seen.has(item.start)) {
          seen.add(item.start)
          candidates.push(item)
        }
      }
    }

    // 取体积最大且超过 10KB 的候选
    let best: JpegCandidate | null = null
    for (const item of candidates) {
      const length = item.end - item.start
      if (length <= MIN_JPEG_BYTES) continue
      if (!best || length > best.end - best.start) best = item
    }
    if (!best) return null

    const buffer = readRange(fd, best.start, best.end - best.start)
    // 最后再校验一次起止标记，防御扫描与读取之间的异常
    if (buffer.length <= MIN_JPEG_BYTES) return null
    if (buffer[0] !== 0xff || buffer[1] !== 0xd8) return null
    const last = buffer.length - 1
    if (buffer[last - 1] !== 0xff || buffer[last] !== 0xd9) return null
    return buffer
  } catch {
    return null
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd)
      } catch {
        /* 关闭失败不影响结果 */
      }
    }
  }
}
