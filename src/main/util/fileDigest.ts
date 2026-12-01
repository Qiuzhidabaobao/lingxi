// 2026-12-01 · 0.28.2 为定稿和迁移提供文件内容校验。
import { createHash } from 'crypto'
import { closeSync, openSync, readSync } from 'fs'

export function sha256File(path: string): string {
  const fd = openSync(path, 'r')
  try {
    const hash = createHash('sha256')
    const bytes = Buffer.allocUnsafe(1024 * 1024)
    let count: number
    while ((count = readSync(fd, bytes, 0, bytes.length, null)) > 0) {
      hash.update(bytes.subarray(0, count))
    }
    return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}
