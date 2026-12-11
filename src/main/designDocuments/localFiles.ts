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

export async function readBounded(path: string, sizeLimit: number): Promise<Buffer> {
  const entry = await lstat(path)
  if (!entry.isFile() || entry.size > sizeLimit) throw new Error('快照文件类型或大小无效')
  const file = await open(path, 'r')
  try {
    const { size } = await file.stat()
    if (size > sizeLimit) throw new Error('快照文件超过大小上限')
    const data = Buffer.alloc(size)
    for (let offset = 0; offset < size;) {
      const { bytesRead } = await file.read(data, offset, size - offset, offset)
      if (!bytesRead) throw new Error('快照文件不完整')
      offset += bytesRead
    }
    return data
  } finally {
    await file.close()
  }
}
