// 2026-12-03 · 1.0.0 摄影：EXIF / pHash / 质量分分析、扫描期缩略图与 sha256、拍摄参数统计、场次 IPC。
// 分析只处理图片 / RAW；RAW 不计算 pHash 与质量分，天然标记为原片，但同样产出缩略图与摘要。
import { existsSync } from 'fs'
import { handleIpc } from '@/util/ipc'
import { CH } from '@shared/types'
import type {
  IpcResult,
  PhotoSession,
  PhotoStatBucket,
  PhotoStats,
  ProjectFile
} from '@shared/types'
import { fileTypeOf } from '@shared/fileTypes'
import { store } from '@/store'
import { readExif } from '@/media/metadata'
import { computePhotoMetrics } from '@/media/phash'
import { sha256File } from '@/util/fileDigest'
import { logError } from '@/util/logger'
import { resolveProjectFile } from '@/util/security'
import { rebuildSessions } from './sessions'
import { collapsePhotoPairs } from './pairs'
import { ensurePhotoThumb, removePhotoThumb } from './thumbs'

/** photo:analyze 结果。 */
export interface PhotoAnalyzeResult {
  analyzed: number
  skipped: number
  failed: number
}

/** 每处理多少个文件让出一次事件循环并落盘。 */
const ANALYZE_BATCH = 20

/** 焦段分桶（左闭右闭，>135 单独一桶）。 */
const FOCAL_BUCKETS = ['≤24mm', '25–35mm', '36–50mm', '51–85mm', '86–135mm', '>135mm'] as const
/** 光圈分桶。 */
const APERTURE_BUCKETS = ['≤1.8', '2.0–2.8', '3.2–4.0', '4.5–8.0', '>8'] as const

/** 统一成功 / 失败包装。 */
const ok = <T>(data: T): IpcResult<T> => ({ ok: true, data })
const fail = (error: string): IpcResult<never> => ({ ok: false, error })
const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** 让出事件循环，避免批量分析长时间阻塞主进程。 */
function yieldToLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

/** 文件是否为图片 / RAW。 */
function isPhotoFile(file: ProjectFile): boolean {
  try {
    const key = fileTypeOf(file.ext).key
    return key === 'image' || key === 'raw'
  } catch {
    return false
  }
}

/** 读取项目根目录；项目或目录不存在时抛错。 */
function requireProjectRoot(projectId: string): string {
  const project = store.data.projects.find((item) => item.id === projectId)
  if (!project) throw new Error('项目不存在')
  const root = store.getProjectRoot(projectId)
  if (!root) throw new Error('项目目录不存在')
  return root
}

/**
 * 解析项目内图片的 EXIF / pHash / 质量分，同时产出缩略图与 sha256 摘要，并把结果写回文件记录。
 * 供 IPC 与「项目扫描结束后台调用」共用：
 * - 不传 fileIds 时处理项目内全部图片 / RAW；
 * - 文件不存在 / offline 计入 skipped；单个文件失败计入 failed 并记日志，不中断；
 * - 所有步骤都按文件 mtime 失效重判：mtime 不变时复用已落盘的 EXIF / 摘要 / 缩略图；
 * - 结束后若项目有照片，调用 rebuildSessions 用 EXIF 时间刷新场次。
 */
export async function analyzeProject(
  projectId: string,
  fileIds?: string[],
  force?: boolean
): Promise<PhotoAnalyzeResult> {
  const root = requireProjectRoot(projectId)
  const idFilter = Array.isArray(fileIds) ? new Set(fileIds) : null
  const targets = store.data.files.filter(
    (file) =>
      file.projectId === projectId &&
      isPhotoFile(file) &&
      (idFilter === null || idFilter.has(file.id))
  )

  let analyzed = 0
  let skipped = 0
  let failed = 0
  let processed = 0

  for (const file of targets) {
    try {
      if (file.offline) {
        skipped += 1
        continue
      }
      const absPath = resolveProjectFile(root, file.relativePath)
      if (!absPath || !existsSync(absPath)) {
        skipped += 1
        continue
      }
      // 已是当前版本且字段齐全时跳过（force 时强制重算）。
      // RAW 不解析 pHash / 质量分，用「已标记原片」作为完成标记，避免每次分析都重算。
      // 缩略图 / 摘要同样按 mtime 判断：三者都新鲜才跳过；索引路径缺失（缓存被清理）时重生成。
      const raw = fileTypeOf(file.ext).key === 'raw'
      const digestFresh = Boolean(file.digest) && file.digestMtime === file.mtime
      const thumbFresh = Boolean(file.thumbnailPath) && file.thumbnailMtime === file.mtime
      const upToDate =
        file.exifMtime === file.mtime &&
        digestFresh &&
        thumbFresh &&
        (raw ? file.isRawOriginal === true : Boolean(file.phash && file.scores))
      if (force !== true && upToDate) {
        skipped += 1
        continue
      }

      // 1) sha256 摘要：mtime 不变时复用，避免每次扫描都重读整份 RAW。
      //    顺序执行（不并发打开大量文件），3000 张 RAW 会慢一些，但符合「扫描期产出」的要求。
      if (force === true || file.digestMtime !== file.mtime || !file.digest) {
        file.digest = sha256File(absPath)
        file.digestMtime = file.mtime
      }

      // 2) 缩略图：落盘 thumbs/<fileId>.png，文件库缩略图接口可直接命中。
      //    源文件 mtime 变了才清旧主图与各尺寸小图（避免报价单继续命中上一版 @size 缓存）；
      //    从未生成过缩略图的新文件不扫缓存目录（3000 张首扫时避免 O(n²) 的 readdir）。
      //    ensure 内部失败只返回 null（已记 WARN），不抛异常，本文件继续解析 EXIF / 质量分。
      const hadThumb = Boolean(file.thumbnailPath) || file.thumbnailMtime !== undefined
      if (hadThumb && !thumbFresh) removePhotoThumb(file.id)
      const thumb = await ensurePhotoThumb(file, absPath, { force: force === true })
      if (thumb) {
        file.thumbnailPath = store.toDataRelative(thumb.thumbPath)
        file.thumbnailMtime = file.mtime
      }

      // 3) EXIF / pHash / 质量分
      const exif = await readExif(absPath)
      file.exif = exif ?? undefined
      file.exifMtime = file.mtime

      if (raw) {
        // RAW 不解析 pHash / 质量分，只标记原片保护
        file.isRawOriginal = true
      } else {
        // 一次 nativeImage 解码同时得到 phash 与质量分
        const metrics = await computePhotoMetrics(absPath)
        if (metrics.phash) file.phash = metrics.phash
        if (metrics.scores) file.scores = metrics.scores
      }
      analyzed += 1
    } catch (err) {
      failed += 1
      logError('摄影文件分析失败', {
        fileId: file.id,
        path: file.relativePath,
        error: err
      })
    }

    processed += 1
    if (processed % ANALYZE_BATCH === 0) {
      await yieldToLoop()
      store.save()
    }
  }

  // 批量落盘一次，然后按最新 EXIF 时间重建场次（会把 sessionId 写回文件）
  store.save()
  const hasPhoto = store.data.files.some(
    (file) => file.projectId === projectId && isPhotoFile(file)
  )
  if (hasPhoto) rebuildSessions(projectId)

  return { analyzed, skipped, failed }
}

// ---------------- 拍摄参数统计 ----------------

/** 统计桶累加。 */
function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1)
}

/** Map → 按 count 降序（ES 稳定排序：count 相同时保持首次出现顺序）。 */
function toBuckets(map: Map<string, number>): PhotoStatBucket[] {
  return [...map.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count)
}

/** 焦距 → 焦段桶。 */
function focalBucket(value: number): string {
  if (value <= 24) return FOCAL_BUCKETS[0]
  if (value <= 35) return FOCAL_BUCKETS[1]
  if (value <= 50) return FOCAL_BUCKETS[2]
  if (value <= 85) return FOCAL_BUCKETS[3]
  if (value <= 135) return FOCAL_BUCKETS[4]
  return FOCAL_BUCKETS[5]
}

/** 光圈 → 光圈桶。 */
function apertureBucket(value: number): string {
  if (value <= 1.8) return APERTURE_BUCKETS[0]
  if (value <= 2.8) return APERTURE_BUCKETS[1]
  if (value <= 4.0) return APERTURE_BUCKETS[2]
  if (value <= 8.0) return APERTURE_BUCKETS[3]
  return APERTURE_BUCKETS[4]
}

/** 机身名：make + model 去空拼接。 */
function cameraName(make: string | undefined, model: string | undefined): string {
  return [make?.trim(), model?.trim()].filter((part): part is string => Boolean(part)).join(' ')
}

/** 计算项目拍摄参数统计；没有 EXIF 的文件计入 total，但不进任何桶。 */
export function computePhotoStats(projectId: string): PhotoStats {
  // RAW + 同名 JPG 是同一张照片，统计只算一次（与文件库 / 选片台展示一致）。
  const files = collapsePhotoPairs(
    store.data.files.filter((file) => file.projectId === projectId && isPhotoFile(file))
  )
  const byFocal = new Map<string, number>()
  const byAperture = new Map<string, number>()
  const byCamera = new Map<string, number>()
  const byLens = new Map<string, number>()
  let withExif = 0

  for (const file of files) {
    const exif = file.exif
    if (!exif) continue
    withExif += 1

    if (typeof exif.focalLength === 'number' && Number.isFinite(exif.focalLength) && exif.focalLength > 0) {
      bump(byFocal, focalBucket(exif.focalLength))
    }
    if (typeof exif.aperture === 'number' && Number.isFinite(exif.aperture) && exif.aperture > 0) {
      bump(byAperture, apertureBucket(exif.aperture))
    }
    const camera = cameraName(exif.cameraMake, exif.cameraModel).replace(/\s+/g, ' ').trim()
    if (camera) bump(byCamera, camera)
    const lens = typeof exif.lens === 'string' ? exif.lens.trim() : ''
    bump(byLens, lens || '未知')
  }

  return {
    projectId,
    total: files.length,
    withExif,
    byFocal: toBuckets(byFocal),
    byAperture: toBuckets(byAperture),
    byCamera: toBuckets(byCamera),
    byLens: toBuckets(byLens)
  }
}

// ---------------- IPC 注册 ----------------

/** 在项目列表里按 id 找场次（场次 id 全局唯一，跨项目查找）。 */
function findSession(id: string): PhotoSession | null {
  for (const project of store.data.projects) {
    const session = (project.sessions ?? []).find((item) => item.id === id)
    if (session) return session
  }
  return null
}

/** 注册摄影图片管线相关 IPC。 */
export function registerPhotoIpc(): void {
  // 解析 EXIF / pHash / 质量分
  handleIpc(
    CH.photoAnalyze,
    async (
      _e,
      args: { projectId?: unknown; fileIds?: unknown; force?: unknown }
    ): Promise<IpcResult<PhotoAnalyzeResult>> => {
      try {
        const projectId = typeof args?.projectId === 'string' ? args.projectId : ''
        if (!projectId) return fail('缺少项目 id')
        if (!store.data.projects.some((item) => item.id === projectId)) return fail('项目不存在')
        let fileIds: string[] | undefined
        if (args?.fileIds !== undefined) {
          if (!Array.isArray(args.fileIds)) return fail('文件 id 列表不合法')
          fileIds = args.fileIds.filter((id): id is string => typeof id === 'string')
        }
        const result = await analyzeProject(projectId, fileIds, args?.force === true)
        return ok(result)
      } catch (error) {
        return fail(`图片分析失败：${errorMessage(error)}`)
      }
    }
  )

  // 拍摄参数统计
  handleIpc(
    CH.photoStats,
    async (_e, args: { projectId?: unknown }): Promise<IpcResult<PhotoStats>> => {
      try {
        const projectId = typeof args?.projectId === 'string' ? args.projectId : ''
        if (!projectId) return fail('缺少项目 id')
        if (!store.data.projects.some((item) => item.id === projectId)) return fail('项目不存在')
        return ok(computePhotoStats(projectId))
      } catch (error) {
        return fail(`统计拍摄参数失败：${errorMessage(error)}`)
      }
    }
  )

  // 场次列表：没有就自动重建
  handleIpc(
    CH.sessionList,
    async (_e, args: { projectId?: unknown }): Promise<IpcResult<PhotoSession[]>> => {
      try {
        const projectId = typeof args?.projectId === 'string' ? args.projectId : ''
        if (!projectId) return fail('缺少项目 id')
        const project = store.data.projects.find((item) => item.id === projectId)
        if (!project) return fail('项目不存在')
        if (Array.isArray(project.sessions) && project.sessions.length > 0) {
          return ok(project.sessions)
        }
        return ok(rebuildSessions(projectId))
      } catch (error) {
        return fail(`获取场次失败：${errorMessage(error)}`)
      }
    }
  )

  // 手动重建场次
  handleIpc(
    CH.sessionRebuild,
    async (_e, args: { projectId?: unknown }): Promise<IpcResult<PhotoSession[]>> => {
      try {
        const projectId = typeof args?.projectId === 'string' ? args.projectId : ''
        if (!projectId) return fail('缺少项目 id')
        if (!store.data.projects.some((item) => item.id === projectId)) return fail('项目不存在')
        return ok(rebuildSessions(projectId))
      } catch (error) {
        return fail(`重建场次失败：${errorMessage(error)}`)
      }
    }
  )

  // 修改场次名称 / 时间范围
  handleIpc(
    CH.sessionUpdate,
    async (_e, args: { id?: unknown; patch?: unknown }): Promise<IpcResult<PhotoSession>> => {
      try {
        const id = typeof args?.id === 'string' ? args.id : ''
        if (!id) return fail('缺少场次 id')
        const session = findSession(id)
        if (!session) return fail('场次不存在')
        if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch)) {
          return fail('场次修改参数不合法')
        }
        const patch = args.patch as Record<string, unknown>
        if (typeof patch.name === 'string') {
          const name = patch.name.trim()
          if (name) session.name = name.slice(0, 120)
        }
        if (typeof patch.startAt === 'number' && Number.isFinite(patch.startAt)) {
          session.startAt = Math.round(patch.startAt)
        }
        if (typeof patch.endAt === 'number' && Number.isFinite(patch.endAt)) {
          session.endAt = Math.round(patch.endAt)
        }
        store.save()
        return ok({ ...session })
      } catch (error) {
        return fail(`更新场次失败：${errorMessage(error)}`)
      }
    }
  )
}
