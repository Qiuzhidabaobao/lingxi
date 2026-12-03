// 2026-12-03 · 1.0.0 拍摄场次自动归组：一级目录 + 拍摄日期（EXIF takenAt，缺省 mtime）。
// 规则：同一天同一一级目录为一个场次，目录下的子目录自动合并；
// 同一天不同一级目录（双机位 / 多卡）保持独立，不做时间范围重叠合并。
import { createHash } from 'crypto'
import type { PhotoSession, ProjectFile } from '@shared/types'
import { fileTypeOf } from '@shared/fileTypes'
import { store } from '@/store'
import { logError } from '@/util/logger'

/** 没有可用时间时的日期键。 */
const UNKNOWN_DATE = '未知日期'

interface SessionGroup {
  key: string
  folder: string
  date: string
  files: ProjectFile[]
  startAt?: number
  endAt?: number
}

/** 统一成正斜杠。 */
function toPosixPath(target: string): string {
  return (target || '').replace(/\\/g, '/')
}

/** 相对路径的一级目录；文件直接位于项目根目录时返回空字符串。 */
function firstLevelFolder(relativePath: string): string {
  const path = toPosixPath(relativePath).replace(/^\/+/, '')
  const index = path.indexOf('/')
  return index > 0 ? path.slice(0, index) : ''
}

/** 相对路径的父目录（正斜杠），用于记录场次实际来源目录。 */
function parentFolder(relativePath: string): string {
  const path = toPosixPath(relativePath).replace(/^\/+/, '')
  const index = path.lastIndexOf('/')
  return index > 0 ? path.slice(0, index) : ''
}

/** 时间戳 → 本地日期键 YYYY-MM-DD（EXIF 时间是相机本地时间，这里按本地时区归组）。 */
function localDateKey(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return UNKNOWN_DATE
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return UNKNOWN_DATE
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** 稳定场次 id：ses_ + sha1(projectId + 目录 + 日期) 前 12 位，重复 rebuild 不变。 */
function sessionIdFor(projectId: string, folder: string, date: string): string {
  const digest = createHash('sha1')
    .update(`${projectId}\u0000${folder}\u0000${date}`, 'utf8')
    .digest('hex')
  return `ses_${digest.slice(0, 12)}`
}

/** 文件是否为图片 / RAW（场次归组只处理这两类）。 */
function isPhotoFile(file: ProjectFile): boolean {
  try {
    const key = fileTypeOf(file.ext).key
    return key === 'image' || key === 'raw'
  } catch {
    return false
  }
}

/** 拍摄时间：EXIF takenAt 优先，缺省 mtime。 */
function takenAtOf(file: ProjectFile): number {
  const exifTaken = file.exif?.takenAt
  if (typeof exifTaken === 'number' && Number.isFinite(exifTaken) && exifTaken > 0) {
    return exifTaken
  }
  return typeof file.mtime === 'number' && Number.isFinite(file.mtime) ? file.mtime : 0
}

/** 默认场次名：日期 + 一级目录（根目录照片用「拍摄」）。 */
function defaultSessionName(folder: string, date: string): string {
  const where = folder || '拍摄'
  return date === UNKNOWN_DATE ? where : `${date} · ${where}`
}

/**
 * 按「一级目录 + 拍摄日期」重建某项目的场次，并把 sessionId 写回文件记录。
 * - 场次 id 稳定，重复调用不会产生新 id；
 * - 保留已有场次的手动名称（按 id 匹配），其余字段按本次归组结果刷新；
 * - 最后写入 project.sessions 并 store.save()。
 */
export function rebuildSessions(projectId: string): PhotoSession[] {
  const project = store.data.projects.find((item) => item.id === projectId)
  if (!project) return []

  try {
    const previous = new Map<string, PhotoSession>()
    for (const session of project.sessions ?? []) {
      if (session && typeof session.id === 'string') previous.set(session.id, session)
    }

    const files = store.data.files.filter(
      (file) => file.projectId === projectId && isPhotoFile(file)
    )

    const groups = new Map<string, SessionGroup>()
    for (const file of files) {
      const folder = firstLevelFolder(file.relativePath)
      const timestamp = takenAtOf(file)
      const date = localDateKey(timestamp)
      const key = `${folder}\u0000${date}`
      let group = groups.get(key)
      if (!group) {
        group = { key, folder, date, files: [] }
        groups.set(key, group)
      }
      group.files.push(file)
      if (timestamp > 0) {
        if (group.startAt === undefined || timestamp < group.startAt) group.startAt = timestamp
        if (group.endAt === undefined || timestamp > group.endAt) group.endAt = timestamp
      }
    }

    const sessions: PhotoSession[] = []
    for (const group of groups.values()) {
      const id = sessionIdFor(projectId, group.folder, group.date)
      const old = previous.get(id)
      const previousName = typeof old?.name === 'string' ? old.name.trim() : ''
      // 同一场次的子目录合并：记录实际出现过的父目录，便于展示双机位 / 多卡来源
      const sourceFolders: string[] = []
      for (const file of group.files) {
        const dir = parentFolder(file.relativePath)
        if (dir && !sourceFolders.includes(dir)) sourceFolders.push(dir)
      }
      const session: PhotoSession = {
        id,
        name: previousName || defaultSessionName(group.folder, group.date),
        createdAt: typeof old?.createdAt === 'number' ? old.createdAt : Date.now()
      }
      if (group.startAt !== undefined) session.startAt = group.startAt
      if (group.endAt !== undefined) session.endAt = group.endAt
      if (group.folder) session.folder = group.folder
      if (sourceFolders.length > 0) session.sourceFolders = sourceFolders
      sessions.push(session)

      // 把场次 id 写回组内文件
      for (const file of group.files) file.sessionId = id
    }

    // 按开始时间升序；同一时间按名称排序，保证结果稳定
    sessions.sort((a, b) => {
      const diff = (a.startAt ?? 0) - (b.startAt ?? 0)
      if (diff !== 0) return diff
      return a.name.localeCompare(b.name, 'zh-CN')
    })

    project.sessions = sessions
    store.save()
    return sessions
  } catch (err) {
    logError('重建拍摄场次失败', { projectId, error: err })
    return project.sessions ?? []
  }
}
