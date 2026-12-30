import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { runMedia } from '@/media/process'
import { renderPhoto } from '@/photo/thumbs'
import { isValidFileId } from '@/util/security'

// 大图和网格图独立校验。即使原片路径或时间戳被复用，也不接收旧版无签名的空白 PNG。
type Kind = 'preview' | 'thumb' | number
const pending = new Map<string, Promise<Buffer | null>>()
const digest = (stamp: string, data: Uint8Array) => createHash('sha256').update(stamp).update(data).digest()

async function version(path: string): Promise<string> {
  const info = await lstat(path)
  if (!info.isFile() || !info.size) throw Error('RAW 原片不可用')
  return JSON.stringify(['raw-v1', path, info.size, info.mtimeMs, info.ctimeMs, info.ino])
}

async function readRegular(path: string, limit: number): Promise<Buffer> {
  const info = await lstat(path)
  if (!info.isFile() || !info.size || info.size > limit || relative(resolve(path), await realpath(path))) {
    throw Error('预览缓存无效')
  }
  return readFile(path)
}

async function replace(path: string, bytes: Buffer) {
  const temp = path + '.' + randomUUID() + '.tmp'
  await writeFile(temp, bytes, { flag: 'wx' })
  try {
    await rename(temp, path)
  } finally {
    await unlink(temp).catch(() => undefined)
  }
}

// 调用方先验证项目范围和原片真实路径。缓存命中不进入串行的 RAW 显影队列。
// 缩略图仍使用标准 PNG 路径，供品牌资产等现有消费者复用。
export async function cachedRaw(
  dir: string, id: string, path: string, kind: Kind, current: () => boolean, onlyCached = false
): Promise<Buffer | null> {
  if (!isValidFileId(id) || !current()) return null
  const stamp = await version(path)
  const size = typeof kind === 'number' ? kind : undefined
  const target = join(dir, id + (kind === 'preview' ? '@raw.jpg' : size ? '@' + size + '.png' : '.png'))
  const signature = join(dir, id + '@' + (kind === 'preview' ? 'raw' : kind) + '.sig')
  const key = JSON.stringify([target, stamp])
  const existing = pending.get(key)
  if (existing) return existing

  async function load(): Promise<Buffer | null> {
    try {
      const expected = await readRegular(signature, 32)
      const bytes = await readRegular(target, (kind === 'preview' ? 112 : 8) * 1024 * 1024)
      if (digest(stamp, bytes).equals(expected)) return current() ? bytes : null
    } catch { /* 首次访问、清理过缓存或缓存不完整，按需重建。 */ }
    if (onlyCached || !current()) return null
    let bytes: Buffer
    if (kind === 'preview') {
      const jpeg = await runMedia('rawPreview', path)
      bytes = Buffer.from(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength)
    } else {
      const source = await cachedRaw(dir, id, path, size ? 'thumb' : 'preview', current)
      if (!source || !current()) return null
      const { png } = await renderPhoto({ source, thumbnail: true, metrics: false, width: size ?? 480, maxHeight: 720 })
      if (!png?.length) return null
      bytes = Buffer.from(png.buffer, png.byteOffset, png.byteLength)
    }
    if (stamp !== await version(path) || !current()) return null
    try {
      await mkdir(dir, { recursive: true })
      if (!relative(resolve(dir), await realpath(dir)) && current()) {
        await replace(target, bytes)
        await replace(signature, digest(stamp, bytes))
      }
    } catch { /* 写入失败时仍可显示本次解析结果。 */ }
    return current() ? bytes : null
  }
  if (onlyCached) return load()
  const task = load().finally(() => pending.delete(key))
  pending.set(key, task)
  return task
}
