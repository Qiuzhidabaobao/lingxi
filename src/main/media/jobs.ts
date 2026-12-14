import { lstat, readFile, realpath, readdir, unlink } from 'fs/promises'
import { join, relative, resolve } from 'path'
import { inspectPhotoSource } from './rawPreview'

// 只从主进程接收已解析的路径。子进程不加载用户数据库，也不向页面公开通道。
async function readCache(dir: string, candidates: string[], bytes: boolean): Promise<string | Uint8Array | null> {
  for (const path of candidates) {
    try {
      const name = relative(dir, path)
      if (!/^[a-zA-Z0-9_-]+(?:@\d+)?\.png$/i.test(name)) continue
      const stat = await lstat(path)
      if (!stat.isFile() || stat.size < 8 || stat.size > 20 * 1024 * 1024) continue
      if (relative(resolve(path), await realpath(path))) continue
      const data = await readFile(path)
      if (data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') continue
      return bytes ? data : 'data:image/png;base64,' + data.toString('base64')
    } catch { /* 缓存缺失或损坏，尝试下一个候选 */ }
  }
  return null
}

async function removeCache(dir: string, ids: string[], sizesOnly: boolean): Promise<void> {
  if (!ids.length || relative(resolve(dir), await realpath(dir))) return
  const wanted = new Set(ids)
  for (const name of await readdir(dir)) {
    const match = /^([a-zA-Z0-9_-]+)(@\d+)?\.png$/i.exec(name)
    if (match && wanted.has(match[1]) && (!sizesOnly || match[2])) {
      await unlink(join(dir, name)).catch(() => undefined)
    }
  }
}

export const jobs = {
  readCache,
  removeCache,
  inspect: inspectPhotoSource,
  async color(path: string) {
    return (await import('../ai')).detectColorMode(path)
  },
  async document(path: string, root: string) {
    return (await import('../ai')).parseAiFile(path, { originalPath: path, projectRoot: root })
  },
  async designPreview(path: string, placeholder: boolean) {
    return (await import('../ai')).designPreview(path, placeholder)
  },
  async xmp(path: string) {
    if ((await lstat(path)).size > 128 * 1024 * 1024) throw new Error('文件超过 128MB，暂不支持预览')
    return (await import('../ai')).extractXmpThumbnail(await readFile(path))
  }
}
