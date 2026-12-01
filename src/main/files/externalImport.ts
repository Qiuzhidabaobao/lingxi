// 2026-12-01 · 0.28.2 保护项目路径、定稿与历史版本。
import { handleIpc } from '@/util/ipc'
import { ipcMain } from 'electron'
import { constants } from 'fs'
import type { Stats } from 'fs'
import { promises as fsp } from 'fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'path'
import { CH } from '@shared/types'
import type {
  ExternalImportFailure,
  ExternalImportItem,
  ExternalImportResult,
  IpcResult
} from '@shared/types'
import { store } from '@/store'
import { toPosix } from '@/util/paths'
import { logError, logInfo, logWarn } from '@/util/logger'
import {
  hasReservedDeviceName,
  isDangerousRealFile,
  isPathInside,
  isRealPathInside,
  isUncPath,
  validateImportSourceLocation
} from '@/util/security'

/** 单次最多导入的文件数量。 */
const MAX_FILES = 50
/** 目标文件名长度上限（含扩展名）。 */
const MAX_NAME_LENGTH = 160
/** 同名冲突时的最大尝试次数。 */
const MAX_NAME_ATTEMPTS = 10000
/** 复制前给磁盘保留的最小剩余空间，避免把系统盘写满导致系统异常。 */
const DISK_RESERVE_BYTES = 64 * 1024 * 1024

/** 文件名中不允许出现的字符（Windows 命名规则）。 */
const ILLEGAL_NAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g

/** 单个来源文件的校验结果。 */
type SourceCheck =
  | { ok: true; abs: string; name: string; size: number; mtime: Date; atime: Date }
  | { ok: false; reason: string }

/** 复制到项目目录后的结果。 */
type PlaceResult =
  | { ok: true; item: ExternalImportItem; size: number }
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

/** Windows 下路径大小写不敏感。 */
function normalizedKey(p: string): string {
  const abs = resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

/** 两个路径是否指向同一位置（Windows 大小写不敏感）。 */
function isSamePath(a: string, b: string): boolean {
  return normalizedKey(a) === normalizedKey(b)
}

/** 把复制失败的底层错误码翻译成中文（不暴露完整路径）。 */
function copyErrorText(code: string | undefined): string {
  switch (code) {
    case 'ENOSPC':
      return '复制失败：磁盘空间不足'
    case 'EACCES':
    case 'EPERM':
      return '复制失败：没有写入权限'
    case 'ENOENT':
      return '复制失败：源文件已被移动或删除'
    case 'EBUSY':
      return '复制失败：文件被其他程序占用'
    case 'EMFILE':
    case 'ENFILE':
      return '复制失败：系统打开的文件过多，请稍后重试'
    default:
      return '复制文件失败'
  }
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
    if (!Number.isFinite(available) || available <= 0) return null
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
function parseArgs(args: unknown): ParsedArgs | { error: string } {
  if (!args || typeof args !== 'object') return { error: '导入参数不合法' }
  const obj = args as { projectId?: unknown; filePaths?: unknown }
  const projectId = typeof obj.projectId === 'string' ? obj.projectId.trim() : ''
  if (!projectId) return { error: '项目不存在' }
  const filePaths = obj.filePaths
  if (!Array.isArray(filePaths)) return { error: '导入参数不合法' }
  if (filePaths.length === 0) return { error: '没有可导入的文件' }
  if (filePaths.length > MAX_FILES) {
    return { error: '一次最多导入 50 个文件' }
  }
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
  return out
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

  // 2）必须是存在的普通文件：链接 / 文件夹 / 设备等一律拒绝
  let st: Stats
  try {
    st = await fsp.lstat(abs)
  } catch {
    return { ok: false, reason: '文件不存在或无法访问' }
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: '不支持符号链接 / 快捷方式文件' }
  }
  if (st.isDirectory()) {
    return { ok: false, reason: '暂不支持拖入文件夹，请压缩后再导入' }
  }
  if (!st.isFile()) return { ok: false, reason: '仅支持普通文件' }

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
  if (isDangerousRealFile(abs)) {
    return { ok: false, reason: '该类型文件存在安全风险，禁止导入' }
  }

  // 5）敏感来源位置（系统 / 安装 / 数据配置 / 回收站等）
  const locationError = validateImportSourceLocation(abs)
  if (locationError) return { ok: false, reason: locationError }

  // 6）已经在当前项目目录里的文件不需要再复制一份
  if (isPathInside(root, abs) || isSamePath(root, abs)) {
    return { ok: false, reason: '文件已在当前项目目录中，无需导入' }
  }

  // 7）目标文件名：替换非法字符、去掉首尾空格 / 点、拒绝保留设备名
  const cleaned = sanitizeName(basename(abs))
  if (hasReservedDeviceName(cleaned)) {
    return { ok: false, reason: '文件名是 Windows 保留名称，禁止导入' }
  }

  return {
    ok: true,
    abs,
    name: truncateName(cleaned || '导入文件'),
    size: st.size,
    mtime: st.mtime,
    atime: st.atime
  }
}

/**
 * 把来源文件复制到项目根目录：
 * COPYFILE_EXCL 独占创建，遇到同名依次尝试 `name (n).ext`；
 * 成功后保留时间戳并校验大小，任何不一致都删除目标并记为失败。
 */
async function placeFile(
  source: { abs: string; name: string; size: number; mtime: Date; atime: Date },
  root: string,
  rootReal: string
): Promise<PlaceResult> {
  // 目标父目录就是项目根：复制前再确认它仍是校验时的真实目录，防止根目录被替换成链接
  try {
    const parent = dirname(join(root, source.name))
    const parentReal = await fsp.realpath(parent)
    if (!isRealPathInside(root, parent) || normalizedKey(parentReal) !== normalizedKey(rootReal)) {
      return { ok: false, reason: '目标目录不在项目根目录内' }
    }
  } catch {
    return { ok: false, reason: '目标目录不可访问' }
  }

  // 本地文件管理器不限制体积，但复制前必须确认目标盘放得下，避免写满磁盘。
  const spaceError = await checkDiskSpace(root, source.size)
  if (spaceError) return { ok: false, reason: spaceError }

  for (let seq = 0; seq < MAX_NAME_ATTEMPTS; seq++) {
    const name = seq === 0 ? source.name : nameWithSuffix(source.name, seq)
    const target = join(root, name)
    // 9）目标不得与来源相同
    if (isSamePath(target, source.abs)) {
      return { ok: false, reason: '目标文件与来源相同，无需导入' }
    }

    // 10）独占创建：已存在会返回 EEXIST，换下一个序号重试
    try {
      await fsp.copyFile(source.abs, target, constants.COPYFILE_EXCL)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EEXIST') continue
      await unlinkQuietly(target)
      return { ok: false, reason: copyErrorText(code) }
    }

    // 保留源文件的修改 / 访问时间；失败忽略，不影响导入结果
    try {
      await fsp.utimes(target, source.atime, source.mtime)
    } catch {
      /* 时间戳保留失败忽略 */
    }

    let copied: Stats
    try {
      copied = await fsp.stat(target)
    } catch {
      await unlinkQuietly(target)
      return { ok: false, reason: '复制校验失败：无法读取目标文件' }
    }
    if (copied.size !== source.size) {
      await unlinkQuietly(target)
      return { ok: false, reason: '复制校验失败：文件大小与源文件不一致' }
    }

    return {
      ok: true,
      item: {
        name,
        relativePath: toPosix(relative(root, target)),
        size: copied.size
      },
      size: copied.size
    }
  }

  return { ok: false, reason: '目标目录同名文件过多，无法生成新文件名' }
}

/**
 * 注册「从资源管理器拖入外部文件」的 IPC。
 * 只负责把文件复制到项目根目录；数据库索引由渲染端在成功后自行 scan。
 * 所有异常都在这里兜住，绝不向 IPC 抛未捕获异常。
 */
export function registerExternalImportIpc(): void {
  ipcMain.removeHandler(CH.fileImportExternal)
  handleIpc(
    CH.fileImportExternal,
    async (_e, args: unknown): Promise<IpcResult<ExternalImportResult>> => {
      try {
        const parsed = parseArgs(args)
        if ('error' in parsed) return { ok: false, error: parsed.error }

        const rootResult = await resolveProjectRoot(parsed.projectId)
        if ('error' in rootResult) return { ok: false, error: rootResult.error }
        const { root, rootReal } = rootResult

        const imported: ExternalImportItem[] = []
        const failed: ExternalImportFailure[] = []

        const candidates = collectCandidates(parsed.filePaths, failed)
        for (const candidate of candidates) {
          const source = await checkSource(candidate.raw, root)
          if (!source.ok) {
            failed.push({ name: candidate.fallbackName, reason: source.reason })
            logWarn('外部文件导入被拒绝', {
              name: candidate.fallbackName,
              reason: source.reason
            })
            continue
          }

          const placed = await placeFile(source, root, rootReal)
          if (!placed.ok) {
            failed.push({ name: candidate.fallbackName, reason: placed.reason })
            logWarn('外部文件导入被拒绝', {
              name: candidate.fallbackName,
              reason: placed.reason
            })
            continue
          }

          imported.push(placed.item)
        }

        logInfo('外部文件导入完成', { imported: imported.length, failed: failed.length })
        return { ok: true, data: { imported, failed } }
      } catch {
        // 日志只记通用信息，不写完整敏感路径
        logError('外部文件导入异常')
        return { ok: false, error: '导入文件失败，请稍后重试' }
      }
    }
  )
}
