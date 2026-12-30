import { createReadStream } from 'fs'
import { Readable } from 'stream'
import { basename, dirname, extname } from 'path'
import { randomUUID } from 'crypto'
import { stat } from 'fs/promises'
import { PHOTO_PROTOCOL, photoMime } from '@shared/photoSource'
import { fileTypeOf } from '@shared/fileTypes'
import { runMedia } from '@/media/process'
import { cachedRaw } from './rawCache'
import { store } from '@/store'
import { regularImagePath } from '@/util/security'

// 设计稿和品牌资产通过随机短期地址流入沙箱，页面和渲染任务都拿不到磁盘路径。
const tasks = new Map<string, string>()
export async function withImageSource<T>(path: string, run: (url: string) => Promise<T>): Promise<T> {
  const id = randomUUID()
  tasks.set(id, path)
  try {
    return await run(PHOTO_PROTOCOL + '://task/' + id)
  } finally {
    tasks.delete(id)
  }
}

/** 仅接受项目内的图片 id 或主进程分配的临时任务地址。原文件流式传输。 */
export async function handlePhotoProtocol(request: Request): Promise<Response> {
  const unavailable = (): Response => new Response(null, { status: 404 })
  try {
    const url = new URL(request.url)
    const match = /^\/([A-Za-z0-9_-]{1,80})$/.exec(url.pathname)
    if (request.method !== 'GET' || url.protocol !== PHOTO_PROTOCOL + ':' ||
        !match || url.username || url.password) return unavailable()
    let path: string | null = null
    if (url.host === 'task') {
      const target = tasks.get(match[1])
      if (target) path = await regularImagePath(dirname(target), basename(target))
    } else if (url.host === 'source') {
      const file = store.data.files.find(f => f.id === match[1])
      if (!file || file.offline) return unavailable()
      const root = store.getProjectRoot(file.projectId)
      if (root) path = await regularImagePath(root, file.relativePath)
    }
    if (!path) return unavailable()
    const ext = extname(path).toLowerCase()
    const mime = photoMime(ext)
    if (!mime && url.host !== 'task') return unavailable()
    if (url.host === 'task' && (await stat(path)).size > 128 * 1024 * 1024) return unavailable()
    const headers = new Headers({
      'Content-Type': mime ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'no-store'
    })
    // 差异热图和离屏分析会把图片画入画布，限定为应用本地页面。
    const origin = request.headers.get('Origin')
    if (origin === 'null' || origin === 'file://' || origin === process.env.ELECTRON_RENDERER_URL) {
      if (origin) headers.set('Access-Control-Allow-Origin', origin)
    }
    if (fileTypeOf(ext).key === 'raw') {
      const dir = store.getThumbsDir()
      const preview = url.host === 'source'
        ? await cachedRaw(dir, match[1], path, 'preview', () => store.getThumbsDir() === dir)
        : await runMedia('rawPreview', path)
      if (!preview) return unavailable()
      return new Response(new Uint8Array(preview), { headers })
    }
    const stream = createReadStream(path, { signal: request.signal })
    return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { headers })
  } catch {
    return unavailable()
  }
}
