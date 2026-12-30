import { cachedRaw } from '@/files/rawCache'
import { join } from 'node:path'
import { stat } from 'fs/promises'
import { setImmediate as yieldToLoop } from 'timers/promises'
import { fileTypeOf } from '@shared/fileTypes'
import type { PhotoProgress, ProjectFile } from '@shared/types'
import { store } from '@/store'
import { photoUrl } from '@shared/photoSource'
import { runMedia } from '@/media/process'
import { createQueue } from '@/media/queue'
import { logError, logPerf, logWarn } from '@/util/logger'
import { regularImagePath } from '@/util/security'
import { rebuildSessions } from './sessions'
import { renderPhoto, writePhotoThumb } from './thumbs'

export interface PhotoAnalyzeResult {
  analyzed: number
  skipped: number
  failed: number
}

export function isPhotoFile(file: ProjectFile): boolean {
  const key = fileTypeOf(file.ext).key
  return key === 'image' || key === 'raw'
}

// 限制同时在内存里的原片数量。重新扫描和手动分析共用队列，后一轮只补未完成的文件。
const queue = createQueue(1)
const backgroundProjects = new Set<string>()
export const isAnalyzingPhotos = (projectId: string): boolean => backgroundProjects.has(projectId)
const thumbFailures = new WeakMap<ProjectFile, { mtime: number; size: number; retryAt: number }>()
type Notify = (progress: PhotoProgress) => void

export function analyzeProject(
  projectId: string, fileIds?: string[], force = false, notify?: Notify
): Promise<PhotoAnalyzeResult> {
  return queue.run(async () => {
    try {
      return await analyzeBatch(projectId, fileIds, force, notify)
    } finally {
      backgroundProjects.delete(projectId)
    }
  })
}

async function analyzeBatch(
  projectId: string, fileIds: string[] | undefined, force: boolean, notify?: Notify
): Promise<PhotoAnalyzeResult> {
  // 扫描 IPC 先把列表返回给界面，分析在下一轮事件循环启动。
  await yieldToLoop()
  const project = store.data.projects.find((p) => p.id === projectId)
  if (!project?.rootPath) throw new Error('项目或项目目录不存在')
  const root = project.rootPath
  const isCurrent = (): boolean => store.data.projects.includes(project) && project.rootPath === root
  const ids = fileIds ? new Set(fileIds) : null
  const targets = store.data.files.filter((file) =>
    file.projectId === projectId && isPhotoFile(file) && (!ids || ids.has(file.id)))
  const result = { analyzed: 0, skipped: 0, failed: 0 }
  const timing = { sourceMs: 0, imageMs: 0, metricsMs: 0, thumbFailures: 0, maxFileMs: 0 }
  const started = Date.now()
  let lastSave = started
  let lastPush = started
  let ready: string[] = []
  const push = (done: boolean): void => {
    try {
      notify?.({ projectId, ready, done, ...result, total: targets.length })
    } catch {
      // 窗口关闭不影响分析或保存。
    }
    lastPush = Date.now()
    ready = []
  }
  if (notify) {
    backgroundProjects.add(projectId)
    push(false)
  }
  for (const [index, file] of targets.entries()) {
    if (index % 32 === 0) await yieldToLoop()
    if (!isCurrent()) break
    const begin = Date.now()
    if (notify && begin - lastPush >= 350) push(false)
    if (file.offline) {
      result.skipped++
      continue
    }
    const { mtime, size, relativePath } = file
    const raw = fileTypeOf(file.ext).key === 'raw'
    const digest = force || !file.digest || file.digestMtime !== mtime
    const exif = force || file.exifMtime !== mtime
    const failed = thumbFailures.get(file)
    const cooling = failed && failed.mtime === mtime && failed.size === size && begin < failed.retryAt
    const metrics = !raw && (exif || (!cooling && (!file.phash || !file.scores)))
    const thumbnail = force || (!cooling && (!file.thumbnailPath || file.thumbnailMtime !== mtime))
    if (!digest && !exif && !metrics && !thumbnail && (!raw || file.isRawOriginal)) {
      result.skipped++
      continue
    }

    try {
      const path = await regularImagePath(root, relativePath)
      if (!path) {
        result.skipped++
        continue
      }
      // 只在处理当前版本时写回。避免慢盘读取期间重新扫描、改名或切换数据目录导致串图。
      const unchanged = (): boolean => isCurrent() && !file.offline && file.mtime === mtime &&
        file.size === size && file.relativePath === relativePath
      const [source, rawThumb] = await Promise.all([
        digest || exif ? runMedia('inspect', path, { digest, preview: false, exif }) : null,
        raw && thumbnail ? cachedRaw(store.getThumbsDir(), file.id, path, 'thumb', unchanged).catch(() => null) : null
      ])
      const decodedAt = Date.now()
      timing.sourceMs += decodedAt - begin
      if (!unchanged()) {
        result.skipped++
        continue
      }
      const rendered = !raw && (thumbnail || metrics)
        ? await renderPhoto({ source: photoUrl(file), thumbnail, metrics })
        : null
      timing.metricsMs += rendered?.metricsMs ?? 0
      timing.imageMs += Date.now() - decodedAt - (rendered?.metricsMs ?? 0)
      const current = await stat(path)
      if (!unchanged() || current.size !== size || current.mtimeMs !== mtime) {
        result.skipped++
        continue
      }
      if (source?.digest) {
        file.digest = source.digest
        file.digestMtime = mtime
      }
      const png = rawThumb ?? rendered?.png
      if (png) {
        const thumb = rawThumb ? store.toDataRelative(join(store.getThumbsDir(), file.id + '.png'))
          : await writePhotoThumb(file.id, png, undefined, unchanged)
        if (!unchanged()) {
          result.skipped++
          continue
        }
        file.thumbnailPath = thumb
        file.thumbnailMtime = mtime
        thumbFailures.delete(file)
        ready.push(file.id)
      } else if (thumbnail) {
        timing.thumbFailures++
        logWarn('摄影缩略图生成失败', { fileId: file.id, ext: file.ext, error: rendered?.error ?? '无法解析 RAW 预览' })
        thumbFailures.set(file, { mtime, size, retryAt: Date.now() + 60_000 })
      }
      if (exif) {
        file.exif = source?.exif ?? undefined
        file.exifMtime = mtime
      }
      if (raw) file.isRawOriginal = true
      if (rendered?.phash) file.phash = rendered.phash
      if (rendered?.scores) file.scores = rendered.scores
      result.analyzed++
      // 只给可重算的分析结果限频，用户主动标注仍走原来的保存逻辑。
      if (Date.now() - lastSave >= 10_000) {
        store.save()
        lastSave = Date.now()
      }
    } catch (error) {
      result.failed++
      logError('摄影文件分析失败', { fileId: file.id, error: String(error) })
    } finally {
      timing.maxFileMs = Math.max(timing.maxFileMs, Date.now() - begin)
    }
  }
  if (isCurrent()) {
    if (result.analyzed) rebuildSessions(projectId)
    push(true)
  }
  logPerf('photo.analyze', Date.now() - started, { projectId, ...result, ...timing })
  return result
}
