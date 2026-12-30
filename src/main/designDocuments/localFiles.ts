import { constants } from 'node:buffer'
import { freemem } from 'node:os'
import { link, lstat, mkdir, mkdtemp, open, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export async function publishFile(path: string, data: Buffer): Promise<boolean> {
  const parent = dirname(path)
  await mkdir(parent, { recursive: true })
  const staging = await mkdtemp(join(parent, '.pending-'))
  const temporary = join(staging, 'data')
  try {
    const file = await open(temporary, 'wx')
    try {
      await file.writeFile(data)
      await file.sync()
    } finally {
      await file.close()
    }
    try {
      await link(temporary, path)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw error
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

// Only materialized buffers need RAM. Streamed archive totals do not share this limit.
export function availableBytes(): number {
  return Math.min(constants.MAX_LENGTH, process.availableMemory?.() || freemem())
}

export async function readBounded(path: string, sizeLimit = availableBytes()): Promise<Buffer> {
  const entry = await lstat(path)
  if (!entry.isFile()) throw new Error('请选择本地普通文件')
  if (entry.size > sizeLimit) throw new Error('当前可用内存或处理缓冲区不足，无法读取该文件')
  const file = await open(path, 'r')
  try {
    const { size } = await file.stat()
    if (size !== entry.size || size > sizeLimit) throw new Error('文件在读取时发生变化')
    const data = Buffer.alloc(size)
    for (let offset = 0; offset < size;) {
      const { bytesRead } = await file.read(data, offset, Math.min(size - offset, 8 * 1024 * 1024), offset)
      if (!bytesRead) throw new Error('快照文件不完整')
      offset += bytesRead
    }
    return data
  } finally {
    await file.close()
  }
}
