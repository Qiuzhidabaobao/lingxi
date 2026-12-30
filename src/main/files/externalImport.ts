// 2026-12-01 · 0.28.2 保护项目路径、定稿与历史版本。
import { normalizedKey, copyErrorText } from './copyUtils'
import { BrowserWindow, dialog, type IpcMainInvokeEvent } from 'electron'
import { constants, existsSync } from 'fs'
import type { Stats } from 'fs'
import { promises as fsp } from 'fs'
import { basename, extname, isAbsolute, join, relative, resolve } from 'path'
import type { ExternalImportFailure, IpcResult } from '@shared/types'
import { fileTypeOf } from '@shared/fileTypes'
import { SKIP_DIR_NAMES, SKIP_FILE_NAMES } from '@/projects/scanRules'
import { EXPORT_MARKER_NAME } from '@/export'
import { store } from '@/store'
import { toPosix } from '@/util/paths'
import { logInfo } from '@/util/logger'
import {
  hasReservedDeviceName,
  isDangerousFile,
  isPathInside,
  isUncPath,
  validateImportSourceLocation
} from '@/util/security'

/** 目标文件名长度上限（含扩展名）。 */
const MAX_NAME_LENGTH = 160
/** 复制前给磁盘保留的最小剩余空间，避免把系统盘写满导致系统异常。 */
const DISK_RESERVE_BYTES = 64 * 1024 * 1024

/** 文件名中不允许出现的字符（Windows 命名规则）。 */
const ILLEGAL_NAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g

/** 单个来源文件的校验结果。 */
type SourceCheck =
  | { ok: true; abs: string; name: string; stat: Stats }
  | { ok: false; reason: string }

/** 等待处理的候选路径（已去掉空白并去重）。 */
interface Candidate {
  /** 去空白后的路径（尚未做安全校验）。 */
  raw: string
  /** 失败时用于展示的文件名。 */
  fallbackName: string
}

/** IPC 参数解析结果。 */
interface ParsedArgs {
  projectId: string
  filePaths: unknown[]
}

/** 项目根的校验结果。 */
type ProjectRootResult = { root: string; rootReal: string } | { error: string }

/** 两个路径是否指向同一位置（Windows 大小写不敏感）。 */
function isSamePath(a: string, b: string): boolean {
  return normalizedKey(a) === normalizedKey(b)
}

/** 把字节数格式化成便于阅读的单位（用于磁盘空间提示）。 */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${index === 0 || value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
}

/**
 * 复制前检查项目所在磁盘的剩余空间。
 * 本地文件管理器不限制文件体积，但必须保证复制后不会把磁盘写满：
 * 需要「文件大小 + 64MB 保留空间」不超过当前可用空间。
 * 取不到磁盘信息时不阻断，真正写满时 copyFile 仍会返回 ENOSPC。
 */
async function checkDiskSpace(dir: string, needBytes: number): Promise<string | null> {
  try {
    const stat = await fsp.statfs(dir)
    const available = Number(stat.bavail) * Number(stat.bsize)
    if (!Number.isFinite(available) || available < 0) return null
    if (needBytes + DISK_RESERVE_BYTES > available) {
      return `磁盘剩余空间不足：本次需要 ${formatBytes(needBytes)}，当前可用 ${formatBytes(available)}（至少需保留 ${formatBytes(DISK_RESERVE_BYTES)}）`
    }
    return null
  } catch {
    return null
  }
}

/** 删除复制失败留下的残留文件；删除失败不影响错误上报。 */
async function unlinkQuietly(target: string): Promise<void> {
  try {
    await fsp.unlink(target)
  } catch {
    /* 残留文件可能不存在或已被清理 */
  }
}

/** 清理文件名中的非法字符，并去掉首尾空格 / 点。 */
function sanitizeName(raw: string): string {
  return (raw || '')
    .replace(ILLEGAL_NAME_CHARS, '_')
    .replace(/^[ .]+/, '')
    .replace(/[ .]+$/, '')
}

/** 超长文件名保留扩展名截断到上限。 */
function truncateName(name: string): string {
  if (name.length <= MAX_NAME_LENGTH) return name
  const ext = extname(name)
  const extPart =
    ext.length >= MAX_NAME_LENGTH ? ext.slice(0, MAX_NAME_LENGTH) : ext
  const stem = ext ? name.slice(0, name.length - ext.length) : name
  const room = MAX_NAME_LENGTH - extPart.length
  const cut = room > 0 ? stem.slice(0, room).replace(/[ .]+$/, '') : ''
  const result = `${cut}${extPart}`.replace(/[ .]+$/, '')
  return result || '导入文件'
}

/** 冲突时生成 `name (n).ext`，并保持总长度不超过上限。 */
function nameWithSuffix(baseName: string, seq: number): string {
  const suffix = ` (${seq})`
  const ext = extname(baseName)
  const stem = baseName.slice(0, baseName.length - ext.length)
  const room = MAX_NAME_LENGTH - suffix.length - ext.length
  if (room <= 0) return `导入文件${suffix}`
  const cut = stem.slice(0, room).replace(/[ .]+$/, '')
  return `${cut || '导入文件'}${suffix}${ext}`
}

/** 校验 IPC 参数：只接受 { projectId: string; filePaths: string[] }。 */
export function parseImportArgs(args: unknown): ParsedArgs | { error: string } {
  if (!args || typeof args !== 'object') return { error: '导入参数不合法' }
  const obj = args as { projectId?: unknown; filePaths?: unknown }
  const projectId = typeof obj.projectId === 'string' ? obj.projectId.trim() : ''
  if (!projectId) return { error: '项目不存在' }
  const filePaths = obj.filePaths
  if (!Array.isArray(filePaths)) return { error: '导入参数不合法' }
  if (filePaths.length === 0) return { error: '没有可导入的文件' }
  return { projectId, filePaths }
}

/**
 * 校验项目根：项目必须存在，根目录必须是真实目录
 *（lstat 非符号链接，realpath 与输入一致），防止把文件复制到链接指向的任意位置。
 */
async function resolveProjectRoot(projectId: string): Promise<ProjectRootResult> {
  if (!store.data.projects.some((p) => p.id === projectId)) return { error: '项目不存在' }
  const rawRoot = store.getProjectRoot(projectId)
  if (!rawRoot || !rawRoot.trim()) return { error: '项目目录不存在' }

  const root = resolve(rawRoot)
  let st: Stats
  try {
    st = await fsp.lstat(root)
  } catch {
    return { error: '项目目录不存在' }
  }
  if (st.isSymbolicLink()) return { error: '项目目录不能是符号链接 / 目录联接' }
  if (!st.isDirectory()) return { error: '项目目录不存在' }

  let rootReal = ''
  try {
    rootReal = await fsp.realpath(root)
  } catch {
    return { error: '项目目录不可访问' }
  }
  if (normalizedKey(rootReal) !== normalizedKey(root)) {
    return { error: '项目目录路径包含符号链接 / 目录联接' }
  }
  return { root, rootReal }
}

/**
 * 收集待处理路径：非字符串 / 空串逐条记为失败项；
 * 同一路径去重（Windows 下大小写不敏感），避免重复复制同一来源。
 */
function collectCandidates(filePaths: unknown[], failed: ExternalImportFailure[]): Candidate[] {
  const out: Candidate[] = []
  const seen = new Set<string>()
  for (let i = 0; i < filePaths.length; i++) {
    const raw = filePaths[i]
    if (typeof raw !== 'string') {
      failed.push({ name: `文件 ${i + 1}`, reason: '文件路径不合法' })
      continue
    }
    const trimmed = raw.trim()
    if (!trimmed) {
      failed.push({ name: `文件 ${i + 1}`, reason: '文件路径不能为空' })
      continue
    }
    const key = normalizedKey(trimmed)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ raw: trimmed, fallbackName: basename(trimmed) || `文件 ${i + 1}` })
  }
  // 优先处理父目录，混选父目录及其中的文件时保留目录结构且只复制一次。
  return out.sort((a, b) => a.raw.length - b.raw.length)
}

/**
 * 单个来源文件的顺序校验：路径形态 → 类型 / 链接 → 危险类型 →
 * 敏感位置 → 是否已在项目内 → 目标文件名。
 * 本地文件管理器不限制文件体积，磁盘空间在复制前单独检查。
 */
async function checkSource(rawPath: string, root: string): Promise<SourceCheck> {
  // 1）路径形态
  if (!rawPath || rawPath.includes('\u0000')) {
    return { ok: false, reason: '文件路径不合法' }
  }
  if (isUncPath(rawPath)) return { ok: false, reason: '不支持网络路径' }
  if (!isAbsolute(rawPath)) return { ok: false, reason: '文件路径必须是绝对路径' }

  const abs = resolve(rawPath)

  // 2）只接受普通文件和真实目录
  let st: Stats
  try {
    st = await fsp.lstat(abs)
  } catch {
    return { ok: false, reason: '文件不存在或无法访问' }
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: '不支持符号链接 / 快捷方式文件' }
  }
  if (!st.isFile() && !st.isDirectory()) return { ok: false, reason: '仅支持普通文件和文件夹' }

  // 3）路径中间任一段是链接 / 目录联接时，realpath 会与输入路径不同
  let real = ''
  try {
    real = await fsp.realpath(abs)
  } catch {
    return { ok: false, reason: '文件路径不可访问' }
  }
  if (normalizedKey(real) !== normalizedKey(abs)) {
    return { ok: false, reason: '文件路径包含符号链接 / 目录联接' }
  }

  // 4）危险可执行 / 脚本类型（同时看 realpath，防止改名绕过）
  if (st.isFile() && isDangerousFile(real)) {
    return { ok: false, reason: '该类型文件存在安全风险，禁止导入' }
  }

  // 5）敏感来源位置（系统 / 安装 / 数据配置 / 回收站等）
  const locationError = validateImportSourceLocation(abs)
  if (locationError) return { ok: false, reason: locationError }

  // 6）已经在当前项目目录里的文件不需要再复制一份
  if (isPathInside(root, abs) || isSamePath(root, abs)) {
    return { ok: false, reason: '文件已在当前项目目录中，无需导入' }
  }

  if (st.isDirectory() && (isPathInside(abs, root) || !basename(abs))) {
    return { ok: false, reason: '不能导入磁盘根目录或包含当前项目的文件夹' }
  }
  const original = basename(abs)
  const name = truncateName(sanitizeName(original) || '导入文件')
  const skipped = st.isDirectory() ? SKIP_DIR_NAMES : SKIP_FILE_NAMES
  if (original.startsWith('.') || skipped.has(name.toLowerCase())) {
    return { ok: false, reason: '已跳过隐藏项、依赖目录或系统文件' }
  }
  if (hasReservedDeviceName(name) || (st.isFile() && isDangerousFile(name))) {
    return { ok: false, reason: '目标文件名或类型不安全' }
  }
  return { ok: true, abs, name, stat: st }
}

export async function chooseImport(e: IpcMainInvokeEvent, kind: unknown): Promise<IpcResult<string[]>> {
  const win = BrowserWindow.fromWebContents(e.sender)
  if (!win || (kind !== 'files' && kind !== 'folders')) return { ok: false, error: '无法打开选择窗口' }
  const result = await dialog.showOpenDialog(win, {
    title: kind === 'folders' ? '选择要导入的文件夹' : '选择要导入的文件',
    buttonLabel: '导入',
    properties: [kind === 'folders' ? 'openDirectory' : 'openFile', 'multiSelections', 'noResolveAliases']
  })
  return { ok: true, data: result.canceled ? [] : result.filePaths }
}

/** 目录逐层独占创建，绝不合并或沿用现有的同名目录（可能是联接）。 */
export async function copyExternal(
  projectId: string, filePaths: unknown[], progress: (count: number, indexing: boolean) => void
) {
  const project = await resolveProjectRoot(projectId)
  if ('error' in project) return project
  const { root, rootReal } = project
  if (existsSync(join(root, EXPORT_MARKER_NAME))) return { error: '项目目录带有导出标记，无法导入' }
  const categories = new Map<string, string>()
  const failed: ExternalImportFailure[] = []
  const candidates = collectCandidates(filePaths, failed)
  const pending = new Set(candidates.map(item => normalizedKey(item.raw)))
  const suffixes = new Map<string, number>()
  // 离线记录也占用原路径，避免新副本继承历史版本或手动标注。
  const occupied = new Set<string>()
  for (const file of store.data.files) {
    if (file.projectId !== projectId) continue
    occupied.add(normalizedKey(join(root, file.relativePath.split('/')[0])))
  }
  let directories = 0
  let lastProgress = 0

  const copy = async (raw: string, parent: string, display: string, folder?: string): Promise<void> => {
    pending.delete(normalizedKey(raw))
    const reject = (reason: string) => { failed.push({ name: display, reason }) }
    const source = await checkSource(raw, root)
    if (!source.ok) return reject(source.reason)
    const { abs, name, stat } = source
    const directory = stat.isDirectory()
    if (!directory) {
      const error = await checkDiskSpace(root, stat.size)
      if (error) return reject(error)
    }
    try {
      // 复制前重新校验源与目标父目录，拒绝途中被换成链接的路径。
      if (!isPathInside(rootReal, parent) || !isSamePath(await fsp.realpath(parent), parent) ||
          !isSamePath(await fsp.realpath(abs), abs)) return reject('路径发生变化或包含链接')
      const baseKey = normalizedKey(join(parent, name))
      for (let seq = suffixes.get(baseKey) ?? 0; ; seq++) {
        const candidate = !seq ? name : directory
          ? name.slice(0, MAX_NAME_LENGTH - String(seq).length - 3) + ' (' + seq + ')'
          : nameWithSuffix(name, seq)
        const target = join(parent, candidate)
        if (occupied.has(normalizedKey(target))) continue
        // Windows 上 file → 已有同名目录可能返回 EPERM，提前避开冲突。
        if (parent === root && existsSync(target)) continue
        if (!directory && candidate.toLowerCase().endsWith('.zip') &&
            existsSync(join(target.slice(0, -4), EXPORT_MARKER_NAME))) continue
        try {
          if (directory) await fsp.mkdir(target)
          else await fsp.copyFile(abs, target, constants.COPYFILE_EXCL)
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          if (code === 'EEXIST' || code === 'EISDIR') continue
          return reject(copyErrorText(code))
        }
        if (parent === root || seq) suffixes.set(baseKey, seq + 1)
        if (directory) {
          directories++
          const entries = await fsp.opendir(abs)
          for await (const entry of entries) {
            await copy(join(abs, entry.name), target, display + '/' + entry.name, folder ?? basename(abs))
          }
        } else {
          const copied = await fsp.lstat(target).catch(() => null)
          if (!copied?.isFile() || copied.size !== stat.size) {
            await unlinkQuietly(target)
            return reject('复制校验失败，无法读取副本或文件大小不一致')
          }
          await fsp.utimes(target, stat.atime, stat.mtime).catch(() => undefined)
          categories.set(toPosix(relative(root, target)), folder ?? fileTypeOf(extname(name)).label)
          if (Date.now() - lastProgress >= 150) {
            progress(categories.size, false)
            lastProgress = Date.now()
          }
        }
        return
      }
    } catch {
      reject('无法访问文件或文件夹，请检查权限与路径')
    }
  }

  for (const candidate of candidates) {
    if (pending.has(normalizedKey(candidate.raw))) await copy(candidate.raw, root, candidate.fallbackName)
  }
  logInfo('外部文件导入完成', { imported: categories.size, directories, failed: failed.length })
  return { categories, directories, failed }
}
