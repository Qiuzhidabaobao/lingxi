// 2026-12-03 · 0.32.0 项目级「链接图使用索引」与删除保护查询。
// =====================================================================
// 目的：一次算出项目里所有 .ai 引用了哪些图片 / 文件，供界面展示「链接图」，
// 并在删除被引用文件时给出使用方（避免误删正在用的素材）。
//
// 性能设计（项目里可能有 400+ 个 .ai，最大的几十 MB）：
// - 单份 .ai 的原始链接路径落盘缓存在 ProjectFile.linkedPaths / linkedPathsMtime 上，
//   mtime 不变就不重复解析；
// - 超过 MAX_AI_PARSE_BYTES 的超大 .ai 不整份读入：只读文件头 4MB 解析 XMP / DSC（实测 XMP 在 100KB 内）；
// - 整表结果按「projectId + 文件签名」缓存在主进程内存里，签名不变直接复用；
// - 解析失败 / 文件缺失不抛错，计入 skipped。
// =====================================================================
import { handleIpc } from '@/util/ipc'
import { basename, extname, resolve } from 'path'
import { existsSync } from 'fs'
import { runMedia } from '@/media/process'
import { CH } from '@shared/types'
import type {
  AiLinkUsage,
  ExternalLinkedFile,
  ProjectFile,
  ProjectLinkIndex
} from '@shared/types'
import { store } from '@/store'
import { toPosix } from '@/util/paths'
import { isUnlinkedPath, resolveProjectFile } from '@/util/security'
export { classifyLinkedPath, type ClassifiedLinkedPath } from './linkSource'

/** 项目根查询结果。 */
export type ProjectRootLookup = { root: string } | { error: string }

/** 单份 .ai 的扫描状态。 */
interface AiEntry {
  file: ProjectFile
  abs: string
  /** 磁盘 mtime（毫秒）；文件缺失时为 0。 */
  mtime: number
  size: number
  /** 解析出的原始链接路径（按原始字符串去重）。 */
  paths: string[]
  /** 超限 / 缺失 / 读取失败：不参与聚合，计入 skipped。 */
  skipped: boolean
}

/** 内存整表缓存：签名一致时才复用。 */
interface CachedIndex {
  signature: string
  result: ProjectLinkIndex
}

const indexCache = new Map<string, CachedIndex>()

/** 路径归一化：绝对路径 + 正斜杠 + Windows 下转小写，用于比较 / 聚合 key。 */
function normProjectPath(target: string): string {
  const abs = toPosix(resolve(target))
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

/** 文件扩展名（统一小写并补点）。 */
function fileExt(file: ProjectFile): string {
  const raw = (file.ext || extname(file.relativePath) || '').trim().toLowerCase()
  if (!raw) return ''
  return raw.startsWith('.') ? raw : `.${raw}`
}

/**
 * 项目根校验：项目必须已登记，根目录必须是存在的普通目录（拒绝符号链接 / 目录联接）。
 * 链接图索引与「复制项目外链接」共用同一入口，避免校验口径不一致。
 */
export function resolveRegisteredProjectRoot(projectId: string): ProjectRootLookup {
  if (typeof projectId !== 'string' || !projectId) return { error: '项目不存在' }
  const project = store.data.projects.find((p) => p.id === projectId)
  if (!project) return { error: '项目不存在' }
  const raw = (project.rootPath ?? '').trim()
  if (!raw) return { error: '项目目录不存在' }
  const root = resolve(raw)
  if (!existsSync(root)) return { error: '项目目录不存在' }
  if (!isUnlinkedPath(root, 'directory')) {
    return { error: '项目目录必须是普通目录（不支持符号链接 / 目录联接）' }
  }
  return { root }
}

async function statEntries(root: string, files: ProjectFile[]): Promise<AiEntry[]> {
  const entries: AiEntry[] = []
  for (let i = 0; i < files.length; i += 32) {
    const batch = files.slice(i, i + 32)
    const stats = await runMedia('linkStats', root, batch.map((f) => f.relativePath))
    stats.forEach((stat, j) => entries.push({ ...stat, file: batch[j], paths: [] }))
  }
  return entries
}

async function classifyPaths(root: string, entry: AiEntry, paths: string[]) {
  return paths.length ? runMedia('classifyLinks', root, entry.abs, paths) : []
}

/**
 * 索引签名：项目根 + 每份 .ai 的磁盘 mtime / size + 项目内文件记录。
 * 只要这些没变，整表结果就可以直接复用（不需要重新解析或聚合）。
 */
function computeSignature(projectId: string, root: string, entries: AiEntry[]): string {
  let hash = 0x811c9dc5
  const feed = (text: string): void => {
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i)
      hash = Math.imul(hash, 0x01000193)
    }
  }
  feed(projectId)
  feed('\u0000')
  feed(normProjectPath(root))
  feed('\u0001')
  for (const entry of entries) {
    feed(entry.file.id)
    feed('\u0002')
    feed(entry.file.relativePath)
    feed('\u0002')
    feed(String(entry.mtime))
    feed('\u0002')
    feed(String(entry.size))
    feed('\u0002')
    feed(entry.skipped ? '1' : '0')
    feed('\u0003')
  }
  // 文件记录变化会影响「被引用绝对路径 → fileId」的映射，一并纳入签名
  let projectFileCount = 0
  for (const file of store.data.files) {
    if (file.projectId !== projectId) continue
    projectFileCount += 1
    feed(file.id)
    feed('\u0002')
    feed(file.relativePath)
    feed('\u0002')
    feed(String(file.mtime))
    feed('\u0002')
    feed(String(file.size))
    feed('\u0003')
  }
  return `${(hash >>> 0).toString(36)}:${entries.length}:${projectFileCount}`
}

/** 使用方排序：文件名 → 相对路径，保证输出稳定。 */
function byUsage(a: AiLinkUsage, b: AiLinkUsage): number {
  return (
    a.fileName.localeCompare(b.fileName, 'zh-CN') ||
    a.relativePath.localeCompare(b.relativePath, 'zh-CN')
  )
}

/** 把每份 .ai 的原始路径聚合成「被引用文件 → 使用它的 .ai 列表」。 */
async function aggregate(projectId: string, root: string, entries: AiEntry[]): Promise<ProjectLinkIndex> {
  const projectFiles = store.data.files.filter((f) => f.projectId === projectId)
  const byAbs = new Map<string, ProjectFile>()
  for (const file of projectFiles) {
    byAbs.set(normProjectPath(resolve(root, file.relativePath)), file)
  }

  const usages: Record<string, AiLinkUsage[]> = {}
  const external = new Map<string, ExternalLinkedFile>()
  let skipped = 0

  for (const entry of entries) {
    if (entry.skipped) {
      skipped += 1
      continue
    }
    // 同一份 .ai 里不同写法可能解析到同一目标：先按目标聚合次数
    const insideCounts = new Map<string, number>()
    for (const classified of await classifyPaths(root, entry, entry.paths)) {
      const target =
        classified.insideProject && classified.resolvedPath
          ? byAbs.get(normProjectPath(classified.resolvedPath))
          : undefined

      if (target) {
        insideCounts.set(target.id, (insideCounts.get(target.id) ?? 0) + 1)
        continue
      }

      const rawKey =
        process.platform === 'win32' ? classified.path.toLowerCase() : classified.path
      const key = classified.resolvedPath
        ? `abs:${normProjectPath(classified.resolvedPath)}`
        : `raw:${rawKey}`
      const usage: AiLinkUsage = {
        fileId: entry.file.id,
        fileName: entry.file.name,
        relativePath: toPosix(entry.file.relativePath),
        count: 1
      }
      const existing = external.get(key)
      if (existing) {
        const own = existing.usage.find((item) => item.fileId === entry.file.id)
        if (own) own.count += 1
        else existing.usage.push(usage)
        // 同一条记录被不同 .ai 以不同形态引用时，存在性 / 项目内判定取「更乐观 + 更靠内」的结果
        if (classified.exists) existing.exists = true
        if (!classified.outsideProject) existing.outsideProject = false
        if (classified.resolvedPath) existing.resolvedPath = classified.resolvedPath
        continue
      }
      external.set(key, {
        path: classified.path,
        fileName: classified.fileName || basename(classified.path),
        ...(classified.resolvedPath ? { resolvedPath: classified.resolvedPath } : {}),
        exists: classified.exists,
        outsideProject: classified.outsideProject,
        usage: [usage]
      })
    }

    for (const [fileId, count] of insideCounts) {
      const list = usages[fileId] ?? (usages[fileId] = [])
      list.push({
        fileId: entry.file.id,
        fileName: entry.file.name,
        relativePath: toPosix(entry.file.relativePath),
        count
      })
    }
  }

  const externalList = [...external.values()].sort((a, b) =>
    a.path.localeCompare(b.path, 'zh-CN')
  )
  for (const list of Object.values(usages)) list.sort(byUsage)
  for (const item of externalList) item.usage.sort(byUsage)

  return { usages, external: externalList, scannedAt: Date.now(), skipped }
}

/**
 * 计算（或读取缓存）项目链接图索引。
 * refresh=true 时跳过整表内存缓存重新聚合；单份 .ai 仍按 mtime 判断是否重新解析
 * （mtime 没变说明文件没改，没有必要重读几十 MB）。
 */
export async function getProjectLinkIndex(
  projectId: string,
  refresh = false
): Promise<ProjectLinkIndex> {
  const found = resolveRegisteredProjectRoot(projectId)
  if ('error' in found) throw new Error(found.error)
  const root = found.root

  const files = store.data.files
    .filter((f) => f.projectId === projectId && fileExt(f) === '.ai')
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'zh-CN'))
  const entries = await statEntries(root, files)
  const signature = computeSignature(projectId, root, entries)

  const cached = indexCache.get(projectId)
  if (!refresh && cached && cached.signature === signature) return cached.result

  let dirty = false
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (entry.skipped) continue
    const file = entry.file
    if (Array.isArray(file.linkedPaths) && file.linkedPathsMtime === entry.mtime) {
      entry.paths = file.linkedPaths.filter((p): p is string => typeof p === 'string')
    } else {
      try {
        const paths = await runMedia('readLinks', root, file.relativePath, entry.mtime, entry.size) ?? []
        entry.paths = paths
        file.linkedPaths = paths
        file.linkedPathsMtime = entry.mtime
        dirty = true
      } catch {
        // 读取 / 解析失败不抛错：这份 .ai 计入 skipped，不阻塞其它文件
        entry.skipped = true
      }
    }
  }
  if (dirty) store.save('cache')

  const result = await aggregate(projectId, root, entries)
  // 部分结果可以展示，但不能作为删除保护的完整依据。下次查询重新尝试。
  if (result.skipped) indexCache.delete(projectId)
  else indexCache.set(projectId, { signature, result })
  return result
}

/** 增量查询单个文件的使用方：只解析「字节里出现目标文件名」的 .ai，不做全量重扫。 */
async function lookupUsageIncrementally(
  root: string,
  projectId: string,
  target: ProjectFile,
  entries: AiEntry[]
): Promise<AiLinkUsage[]> {
  const targetAbs = resolveProjectFile(root, target.relativePath)
  if (!targetAbs) return []
  const targetKey = normProjectPath(targetAbs)
  // XMP 里记录的路径一定包含目标文件名；先做字节预筛，未命中的 .ai 连 XML 都不用解析。
  const baseName = basename(toPosix(target.relativePath))

  const result: AiLinkUsage[] = []
  let dirty = false

  for (const entry of entries) {
    const file = entry.file
    if (entry.skipped) continue

    let paths: string[] | null = null
    if (Array.isArray(file.linkedPaths) && file.linkedPathsMtime === entry.mtime) {
      paths = file.linkedPaths.filter((p): p is string => typeof p === 'string')
    } else {
      // 删除前无法完成校验时由上层中止删除，不能把子进程故障当作无引用。
      paths = await runMedia('readLinks', root, file.relativePath, entry.mtime, entry.size, baseName)
      if (!paths) continue
      file.linkedPaths = paths
      file.linkedPathsMtime = entry.mtime
      dirty = true
    }

    let count = 0
    for (const classified of await classifyPaths(root, entry, paths)) {
      if (
        classified.resolvedPath &&
        normProjectPath(classified.resolvedPath) === targetKey
      ) {
        count += 1
      }
    }
    if (count > 0) {
      result.push({
        fileId: file.id,
        fileName: file.name,
        relativePath: toPosix(file.relativePath),
        count
      })
    }
  }
  if (dirty) store.save('cache')
  return result.sort(byUsage)
}

/**
 * 删除保护：查出某个文件被哪些 .ai 使用。
 * - 内存整表索引命中时只校验签名（stat），零解析；
 * - 没有整表索引时不触发全量重扫：先看单文件 linkedPaths 缓存，
 *   未缓存的 .ai 用文件名做字节预筛，只解析确实可能引用该文件的那几份。
 * 项目目录不可访问（网络盘断开 / 目录被移走）时返回空：此时删的只是索引记录，
 * 磁盘文件并没有被删除，重新扫描即可恢复。
 */
export async function lookupFileLinkUsage(
  projectId: string,
  fileId: string
): Promise<AiLinkUsage[]> {
  const found = resolveRegisteredProjectRoot(projectId)
  if ('error' in found) return []
  const root = found.root
  const target = store.data.files.find((f) => f.id === fileId && f.projectId === projectId)
  if (!target) return []

  const cached = indexCache.get(projectId)
  const files = store.data.files.filter(
    (f) => f.projectId === projectId && fileExt(f) === '.ai'
  ).sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'zh-CN'))
  const entries = await statEntries(root, files)
  if (cached && computeSignature(projectId, root, entries) === cached.signature) {
    return cached.result.usages[fileId] ?? []
  }
  return lookupUsageIncrementally(root, projectId, target, entries)
}

/** 注册 CH.aiLinkIndex：入参 { projectId, refresh? }。 */
export function registerAiLinkIpc(): void {
  handleIpc(CH.aiLinkIndex, async (_e, args: { projectId: string; refresh?: boolean }) => {
    try {
      if (!args || typeof args.projectId !== 'string' || !args.projectId) {
        return { ok: false, error: '项目不存在' }
      }
      const data = await getProjectLinkIndex(args.projectId, args.refresh === true)
      return { ok: true, data }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '读取链接图索引失败'
      }
    }
  })
}
