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
import { basename, extname, isAbsolute, resolve } from 'path'
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, statSync } from 'fs'
import { CH } from '@shared/types'
import type {
  AiLinkUsage,
  ExternalLinkedFile,
  ProjectFile,
  ProjectLinkIndex
} from '@shared/types'
import { store } from '@/store'
import { toPosix } from '@/util/paths'
import { isPathInside, isUnlinkedPath, resolveProjectFile } from '@/util/security'
import {
  MAX_AI_PARSE_BYTES,
  collectIngredients,
  dedupeStrings,
  isEmbeddedLinkForm,
  linkPathCandidates,
  resolveAsset
} from './index'

/** 单份 .ai 最多保留的链接路径数：防御畸形 XMP 里的海量条目。 */
const MAX_LINKED_PATHS_PER_AI = 10000
/** 首次建索引时每处理多少份 .ai 让出一次事件循环，避免同步解析把窗口卡死。 */
const INDEX_YIELD_EVERY = 20
/** 超大 .ai 只读文件头这么多字节：XMP / DSC 注释都在前 1MB 内（实测 xpacket 在 206 字节处、1~100KB 结束）。 */
const HEAD_SCAN_BYTES = 4 * 1024 * 1024

/** 链接路径分类结果（纯数据，便于单元测试）。 */
export interface ClassifiedLinkedPath {
  /** AI 里记录的原始路径。 */
  path: string
  fileName: string
  /** 能定位时的绝对路径（正斜杠）。 */
  resolvedPath?: string
  exists: boolean
  /** 是否在项目根目录之外。 */
  outsideProject: boolean
  /** 解析后的绝对路径是否落在项目根内（用于区分「项目内未登记」与真正的项目外文件）。 */
  insideProject: boolean
}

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

/** 磁盘上的普通文件（拒绝目录 / 设备 / 符号链接 / 目录联接）。 */
function isRegularFileOnDisk(abs: string): boolean {
  try {
    const st = lstatSync(abs)
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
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

/**
 * 把 AI 里记录的原始路径分类成「项目内 / 项目外 / 无法定位」。
 * 项目内判定与 parseAiFile 共用 resolveAsset（候选顺序只维护一份）；
 * 项目外则额外检查绝对路径本身是否存在（复制到「链接图」功能要用）。
 */
export function classifyLinkedPath(
  rawPath: string,
  aiAbs: string,
  projectRoot: string
): ClassifiedLinkedPath {
  const raw = typeof rawPath === 'string' ? rawPath.trim() : ''
  const fallbackName = raw ? basename(raw.replace(/[\\/]+$/, '')) : raw
  const missing = (resolvedPath?: string, fileName = fallbackName): ClassifiedLinkedPath => ({
    path: rawPath,
    fileName,
    ...(resolvedPath ? { resolvedPath } : {}),
    exists: false,
    outsideProject: true,
    insideProject: false
  })

  if (!raw || raw.includes('\u0000')) return missing()
  const root = projectRoot ? resolve(projectRoot) : ''

  // 1）项目根内的真实普通文件：与 parseAiFile 完全同一套解析规则
  const inside = resolveAsset(raw, aiAbs, root || null)
  if (inside.exists) {
    return {
      path: rawPath,
      fileName: basename(inside.resolvedPath),
      resolvedPath: inside.resolvedPath,
      exists: true,
      outsideProject: false,
      insideProject: true
    }
  }

  const candidates = linkPathCandidates(raw, aiAbs, root || null)

  // 2）项目外的真实文件（绝对路径，或相对路径按 .ai 目录 / 项目根解析到项目外）
  for (const candidate of candidates) {
    if (root && isPathInside(root, candidate)) continue
    if (isRegularFileOnDisk(candidate)) {
      return {
        path: rawPath,
        fileName: basename(candidate),
        resolvedPath: toPosix(candidate),
        exists: true,
        outsideProject: true,
        insideProject: false
      }
    }
  }

  // 3）文件已不存在：仍按解析后的绝对路径判断它在项目内还是项目外，
  //    前端需要把「项目内缺失」与「项目外缺失」分开提示。
  for (const candidate of candidates) {
    if (root && isPathInside(root, candidate)) {
      return {
        path: rawPath,
        fileName: basename(candidate),
        resolvedPath: toPosix(candidate),
        exists: false,
        outsideProject: false,
        insideProject: true
      }
    }
  }

  // 4）完全无法定位（UNC / 空路径 / 非法字符）
  const first = candidates[0] ?? (isAbsolute(raw) ? resolve(raw) : '')
  return missing(first ? toPosix(first) : undefined, first ? basename(first) : fallbackName)
}

/**
 * 读取 .ai 用于解析链接：超过 MAX_AI_PARSE_BYTES 时只读文件头。
 * XMP 的 xpacket 紧跟在 %PDF 头之后（实测 206 字节处，1~100KB 内结束），DSC 注释同样在文件头，
 * 所以大文件不需要整份读进内存也能拿到全部链接路径。
 */
function readAiBytes(abs: string, size: number): Buffer {
  if (size <= MAX_AI_PARSE_BYTES) return readFileSync(abs)
  const fd = openSync(abs, 'r')
  try {
    const buf = Buffer.allocUnsafe(HEAD_SCAN_BYTES)
    const read = readSync(fd, buf, 0, HEAD_SCAN_BYTES, 0)
    return buf.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

/** 统计单份 .ai 的磁盘状态；文件缺失 / 不是普通文件时标记 skipped。 */
function statAiEntry(root: string, file: ProjectFile): AiEntry {
  const skipped = (abs = ''): AiEntry => ({
    file,
    abs,
    mtime: 0,
    size: 0,
    paths: [],
    skipped: true
  })
  const abs = resolveProjectFile(root, file.relativePath)
  if (!abs) return skipped()
  try {
    const st = statSync(abs)
    if (!st.isFile()) return skipped(abs)
    return {
      file,
      abs,
      mtime: st.mtimeMs,
      size: st.size,
      paths: [],
      // 超过上限的文件由 readAiBytes() 只读文件头，不再整份跳过
      skipped: false
    }
  } catch {
    return skipped(abs)
  }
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
function aggregate(projectId: string, root: string, entries: AiEntry[]): ProjectLinkIndex {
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
    for (const rawPath of entry.paths) {
      const classified = classifyLinkedPath(rawPath, entry.abs, root)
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
  const entries = files.map((file) => statAiEntry(root, file))
  const signature = computeSignature(projectId, root, entries)

  const cached = indexCache.get(projectId)
  if (!refresh && cached && cached.signature === signature) return cached.result

  let dirty = false
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (entry.skipped) continue
    const file = entry.file
    let parsedNow = false
    if (Array.isArray(file.linkedPaths) && file.linkedPathsMtime === entry.mtime) {
      entry.paths = file.linkedPaths.filter((p): p is string => typeof p === 'string')
    } else {
      parsedNow = true
      try {
        const ingredients = collectIngredients(readAiBytes(entry.abs, entry.size))
        const paths = dedupeStrings(
          ingredients
            .filter((ingredient) => !isEmbeddedLinkForm(ingredient.linkForm))
            .map((ingredient) => ingredient.filePath.trim())
            .filter(Boolean)
        ).slice(0, MAX_LINKED_PATHS_PER_AI)
        entry.paths = paths
        file.linkedPaths = paths
        file.linkedPathsMtime = entry.mtime
        dirty = true
      } catch {
        // 读取 / 解析失败不抛错：这份 .ai 计入 skipped，不阻塞其它文件
        entry.skipped = true
      }
    }
    // 首次索引要逐个读几十 MB 的 .ai：每解析一份就让出一次事件循环，
    // 只用缓存时则批量让出，避免窗口在索引期间完全无响应。
    if (parsedNow || (i + 1) % INDEX_YIELD_EVERY === 0) {
      await new Promise<void>((done) => setImmediate(done))
    }
  }
  if (dirty) store.save()

  const result = aggregate(projectId, root, entries)
  indexCache.set(projectId, { signature, result })
  return result
}

/** 增量查询单个文件的使用方：只解析「字节里出现目标文件名」的 .ai，不做全量重扫。 */
async function lookupUsageIncrementally(
  root: string,
  projectId: string,
  target: ProjectFile
): Promise<AiLinkUsage[]> {
  const targetAbs = resolveProjectFile(root, target.relativePath)
  if (!targetAbs) return []
  const targetKey = normProjectPath(targetAbs)
  // XMP 里记录的路径一定包含目标文件名；先做字节预筛，未命中的 .ai 连 XML 都不用解析。
  // Windows 下大小写不敏感，额外准备一份小写文件名。
  const baseName = basename(toPosix(target.relativePath))
  const variants = new Set<string>([baseName])
  const lower = baseName.toLowerCase()
  if (lower !== baseName) variants.add(lower)
  const needles = [...variants].map((name) => Buffer.from(name, 'utf8'))

  const files = store.data.files.filter(
    (f) => f.projectId === projectId && fileExt(f) === '.ai'
  )
  const result: AiLinkUsage[] = []
  let dirty = false

  for (let i = 0; i < files.length; i++) {
    const file = files[i]
    const entry = statAiEntry(root, file)
    if (entry.skipped) continue

    let paths: string[] | null = null
    if (Array.isArray(file.linkedPaths) && file.linkedPathsMtime === entry.mtime) {
      paths = file.linkedPaths.filter((p): p is string => typeof p === 'string')
    } else {
      let bytes: Buffer
      try {
        bytes = readAiBytes(entry.abs, entry.size)
      } catch {
        continue
      }
      if (!needles.some((needle) => bytes.includes(needle))) continue
      try {
        paths = dedupeStrings(
          collectIngredients(bytes)
            .filter((ingredient) => !isEmbeddedLinkForm(ingredient.linkForm))
            .map((ingredient) => ingredient.filePath.trim())
            .filter(Boolean)
        ).slice(0, MAX_LINKED_PATHS_PER_AI)
        // 顺手落盘缓存：下次删除 / 打开链接图时不必再读这份 .ai
        file.linkedPaths = paths
        file.linkedPathsMtime = entry.mtime
        dirty = true
      } catch {
        continue
      }
    }

    let count = 0
    for (const rawPath of paths) {
      const classified = classifyLinkedPath(rawPath, entry.abs, root)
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
    if ((i + 1) % INDEX_YIELD_EVERY === 0) {
      await new Promise<void>((done) => setImmediate(done))
    }
  }
  if (dirty) store.save()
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
  if (cached) {
    const files = store.data.files.filter(
      (f) => f.projectId === projectId && fileExt(f) === '.ai'
    )
    const entries = files.map((file) => statAiEntry(root, file))
    if (computeSignature(projectId, root, entries) === cached.signature) {
      return cached.result.usages[fileId] ?? []
    }
  }
  return lookupUsageIncrementally(root, projectId, target)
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
