import { extname, join } from 'path'
import { cachedRaw } from './rawCache'
import { withImageSource } from './photoProtocol'
import { CH, type ProjectFile, type ThumbResult } from '@shared/types'
import { fileTypeOf } from '@shared/fileTypes'
import { photoUrl } from '@shared/photoSource'
import { runMedia } from '@/media/process'
import { createQueue } from '@/media/queue'
import { renderPhoto, writePhotoThumb } from '@/photo/thumbs'
import { isAnalyzingPhotos } from '@/photo/analysis'
import { store } from '@/store'
import { handleIpc } from '@/util/ipc'
import { isValidFileId, isPathInside, regularImagePath } from '@/util/security'

const raster = new Set(['.png', '.jpg', '.jpeg', '.jfif', '.gif', '.bmp', '.ico', '.webp', '.avif'])
const queue = createQueue(4)
const inflight = new Map<string, Promise<ThumbResult>>()
type Kind = 'cached' | 'grid' | number
const empty = { dataUrl: '' }

export async function removeThumbCache(ids: string[], sizesOnly = false): Promise<void> {
  if (ids.length) await runMedia('removeCache', store.getThumbsDir(), ids, sizesOnly).catch(() => undefined)
}

export function thumbnail(id: string, kind: Kind): Promise<ThumbResult> {
  if (!isValidFileId(id)) return Promise.resolve(empty)
  const file = store.data.files.find(item => item.id === id)
  if (!file) return Promise.resolve(empty)
  const dir = store.getThumbsDir()
  const { mtime, size, relativePath } = file
  const key = JSON.stringify([dir, id, mtime, size, relativePath, kind])
  const existing = inflight.get(key)
  if (existing) return existing
  const current = (): boolean => file.mtime === mtime && file.size === size && file.relativePath === relativePath &&
    store.getThumbsDir() === dir && store.data.files.includes(file)
  const task = queue.run(async () => {
    if (!current()) return empty
    const result = await load(file, dir, kind, current)
    return current() ? result : empty
  }).catch(() => empty).finally(() => inflight.delete(key))
  inflight.set(key, task)
  return task
}

async function load(file: ProjectFile, dir: string, kind: Kind, current: () => boolean): Promise<ThumbResult> {
  const id = file.id
  const ext = extname(file.relativePath).toLowerCase()
  if (fileTypeOf(ext).key === 'raw') {
    const root = store.getProjectRoot(file.projectId)
    const path = root && !file.offline && await regularImagePath(root, file.relativePath)
    if (!path) return empty
    const png = await cachedRaw(dir, id, path, typeof kind === 'number' ? kind : 'thumb', current, kind === 'cached')
    if (!png || !current()) return empty
    const thumb = store.toDataRelative(join(dir, id + '.png'))
    if (file.thumbnailPath !== thumb || file.thumbnailMtime !== file.mtime) {
      file.thumbnailPath = thumb
      file.thumbnailMtime = file.mtime
      store.save('cache')
    }
    return { dataUrl: 'data:image/png;base64,' + png.toString('base64') }
  }
  const stale = file.thumbnailMtime !== undefined && file.thumbnailMtime !== file.mtime
  const width = typeof kind === 'number' ? kind : undefined
  const paths = [join(dir, id + '.png')]
  if (file.thumbnailPath) {
    const path = store.resolveDataPath(file.thumbnailPath)
    if (isPathInside(dir, path) && path !== paths[0]) paths.unshift(path)
  }
  let source: Uint8Array | string | null = null
  if (!stale) {
    const hit = await runMedia('readCache', dir, width ? [join(dir, id + '@' + width + '.png')] : paths, false)
    if (typeof hit === 'string') return { dataUrl: hit }
    if (width) source = await runMedia('readCache', dir, paths, true)
  }
  if (kind === 'cached' || !current()) return empty
  if (!source) {
    if (file.offline || !raster.has(ext)) return { unsupported: true }
    if (width && isAnalyzingPhotos(file.projectId)) return empty
    source = photoUrl(file)
  }
  const result = await renderPhoto({ source, thumbnail: true, metrics: false, width })
  if (!result.png?.length || !current()) return empty
  try {
    if (!width && stale) await removeThumbCache([id], true)
    const path = await writePhotoThumb(id, result.png, width, current)
    if (!width && current() && (file.thumbnailPath !== path || file.thumbnailMtime !== file.mtime)) {
      file.thumbnailPath = path
      file.thumbnailMtime = file.mtime
      store.save('cache')
    }
  } catch { /* 磁盘满时依然可以显示本次解码结果 */ }
  return {
    dataUrl: 'data:image/png;base64,' + Buffer.from(result.png.buffer, result.png.byteOffset, result.png.length).toString('base64'),
    width: result.width,
    height: result.height
  }
}

export function registerThumbnailIpc(): void {
  handleIpc(CH.designThumb, async (_e, args: { id: string; checkOnly?: boolean }) => {
    try {
      const file = store.data.files.find(item => item.id === args?.id)
      if (!file || file.offline) throw new Error()
      const { mtime, size, relativePath } = file
      const root = store.getProjectRoot(file.projectId)
      const path = root && await regularImagePath(root, relativePath)
      const ext = extname(relativePath).toLowerCase()
      if (!path || !['.ai', '.pdf', '.psd', '.psb', '.eps', '.svg', '.tif', '.tiff'].includes(ext)) throw new Error()
      const result = await withImageSource(path, source => renderPhoto({
        source, thumbnail: false, metrics: false, design: { ext, checkOnly: args.checkOnly === true }
      }))
      if (!result.design || mtime !== file.mtime || size !== file.size || relativePath !== file.relativePath) throw new Error()
      return { ok: true, data: result.design }
    } catch {
      return { ok: false, error: '无法生成设计稿缩略图' }
    }
  })
  handleIpc(CH.fileThumbDataUrl, async (_e, args: { id: string }) =>
    ({ ok: true, data: await thumbnail(args?.id, 'cached') }))
  handleIpc(CH.imageThumb, async (_e, args: { id: string }) =>
    ({ ok: true, data: await thumbnail(args?.id, 'grid') }))
  handleIpc(CH.fileThumbSmall, async (_e, args: { id: string; size?: number }) => {
    const requested = args?.size
    const size = typeof requested === 'number' && Number.isFinite(requested)
      ? Math.min(400, Math.max(32, Math.round(requested))) : 120
    const result = await thumbnail(args?.id, size)
    return { ok: true, data: { dataUrl: result.dataUrl ?? '' } }
  })
}
