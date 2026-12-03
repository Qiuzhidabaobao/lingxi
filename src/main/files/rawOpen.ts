// 2026-12-03 · 1.1.0 用 PS / LR / 系统默认程序打开 RAW，并支持修改单张照片场次。
// =====================================================================
// 摄影项目里列表会把同名 RAW + JPG 折叠成一张（JPG 为代表，companionFileId 指向 RAW）。
// 因此「打开 RAW」既接受 RAW 自身，也接受 JPG：按 companionFileId 或同目录同 stem 找配对 RAW。
// 打开方式支持 ask（由渲染端弹窗）/ photoshop / lightroom / default，缺省取设置 rawOpenApp。
// 所有路径先过项目根 + resolveProjectFile + 普通文件校验，绝不打开项目外的文件。
// =====================================================================
import { spawn } from 'child_process'
import { existsSync, readdirSync, statSync, type Dirent } from 'fs'
import { delimiter, extname, join } from 'path'
import { shell } from 'electron'
import { handleIpc } from '@/util/ipc'
import { store } from '@/store'
import { fileTypeOf } from '@shared/fileTypes'
import { CH } from '@shared/types'
import type { IpcResult, ProjectFile, RawOpenResult } from '@shared/types'
import { isProjectRegularFile, resolveProjectFile } from '@/util/security'
import { logError, logInfo, logWarn } from '@/util/logger'

/** 打开方式（ask 只表示「询问」，不会真正启动程序）。 */
type RawOpenApp = 'ask' | 'photoshop' | 'lightroom' | 'default'
/** 真正启动程序的打开方式。 */
type RawOpenedWith = 'photoshop' | 'lightroom' | 'default'

/** 允许作为配对 RAW 的扩展名，与共享文件类型表的 raw 组保持一致。 */
const RAW_EXTENSIONS = [
  '.cr2',
  '.cr3',
  '.nef',
  '.arw',
  '.dng',
  '.raf',
  '.rw2',
  '.orf',
  '.srw',
  '.pef',
  '.x3f',
  '.raw'
] as const
const RAW_EXTENSION_SET = new Set<string>(RAW_EXTENSIONS)

/** 找不到配对的 RAW 时的统一提示。 */
const RAW_NOT_FOUND = '没有找到与这张 JPG 配对的 RAW 文件'
/** 找不到 Adobe 程序时的统一提示。 */
const ADOBE_NOT_FOUND = '未找到 Photoshop / Lightroom，请改用系统默认程序或安装对应软件'

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

/** 异常 → 中文错误文案（不把 Error 对象直接跨 IPC 抛给渲染端）。 */
function errorText(error: unknown, fallback = '未知错误'): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string' && error) return error
  return fallback
}

/** 运行时白名单校验：设置文件可能被手工改坏，不能直接信 AppSettings 的类型声明。 */
function isRawOpenApp(value: unknown): value is RawOpenApp {
  return (
    value === 'ask' ||
    value === 'photoshop' ||
    value === 'lightroom' ||
    value === 'default'
  )
}

/** 入参 app 优先；缺省 / null 时回落到设置；设置非法按 ask 处理。 */
function resolveOpenApp(input: unknown): RawOpenApp | null {
  if (input !== undefined && input !== null) {
    return isRawOpenApp(input) ? input : null
  }
  const setting: unknown = store.data.settings.rawOpenApp
  return isRawOpenApp(setting) ? setting : 'ask'
}

/** 文件自身是否 RAW 原片。 */
function isRawFile(file: ProjectFile): boolean {
  return fileTypeOf(file.ext || extname(file.relativePath)).key === 'raw'
}

/** 相对路径的父目录（正斜杠）；文件位于项目根目录时返回空字符串。 */
function relativeDirOf(relativePath: string): string {
  const normalized = (relativePath || '').replace(/\\/g, '/')
  const slash = normalized.lastIndexOf('/')
  return slash >= 0 ? normalized.slice(0, slash) : ''
}

/** 相对路径不含扩展名的文件名（只取最后一段）。 */
function stemOf(relativePath: string): string {
  const normalized = (relativePath || '').replace(/\\/g, '/')
  const slash = normalized.lastIndexOf('/')
  const base = slash >= 0 ? normalized.slice(slash + 1) : normalized
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(0, dot) : base
}

/** 目录项是否为目标 stem + RAW 扩展名（大小写不敏感）。 */
function isPairedRawName(stem: string, name: string): boolean {
  const ext = extname(name).toLowerCase()
  if (!RAW_EXTENSION_SET.has(ext)) return false
  return name.slice(0, name.length - ext.length).toLowerCase() === stem.toLowerCase()
}

/** 找到的配对 RAW 候选（路径仍需由调用方做最终安全校验）。 */
interface RawCandidate {
  relativePath: string
  name: string
}

/**
 * 在同一目录里按「同 stem + RAW 扩展名」查找配对原片。
 * 只读一层目录，不递归；跳过符号链接 / 目录，最后仍走项目内普通文件校验。
 */
function findPairedRawOnDisk(root: string, file: ProjectFile): RawCandidate | null {
  const stem = stemOf(file.relativePath)
  if (!stem) return null

  let dirAbs = root
  const relativeDir = relativeDirOf(file.relativePath)
  if (relativeDir) {
    const resolved = resolveProjectFile(root, relativeDir)
    if (!resolved) return null
    dirAbs = resolved
  }

  let entries: Dirent[]
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true })
  } catch {
    return null
  }

  const candidates = entries
    .filter((entry) => entry.isFile() && isPairedRawName(stem, entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'zh-CN'))

  for (const name of candidates) {
    const abs = join(dirAbs, name)
    if (!existsSync(abs)) continue
    if (!isProjectRegularFile(root, abs)) continue
    return { relativePath: relativeDir ? `${relativeDir}/${name}` : name, name }
  }
  return null
}

/**
 * 定位要打开的 RAW：
 * 1) 文件自身是 RAW；
 * 2) companionFileId 指向同一项目内存在的 RAW 记录；
 * 3) 同目录同 stem 的 RAW 文件。
 * 这里只负责「找」；路径是否在项目内 / 是否存在由调用方统一校验并给出精确错误。
 */
function findRawFile(root: string, file: ProjectFile): RawCandidate | null {
  if (isRawFile(file)) {
    return { relativePath: file.relativePath, name: file.name || file.relativePath }
  }

  const companionId = file.companionFileId
  if (typeof companionId === 'string' && companionId) {
    const companion = store.data.files.find((item) => item.id === companionId)
    // 配对记录必须属于同一项目且确实是 RAW：避免被篡改的索引把项目外文件带进来。
    if (companion && companion.projectId === file.projectId && isRawFile(companion)) {
      const abs = resolveProjectFile(root, companion.relativePath)
      if (abs && existsSync(abs) && isProjectRegularFile(root, abs)) {
        return {
          relativePath: companion.relativePath,
          name: companion.name || companion.relativePath
        }
      }
    }
  }

  return findPairedRawOnDisk(root, file)
}

/** 是否为存在的普通文件（用于外部 Adobe 可执行文件，不套项目边界）。 */
function isRegularFile(target: string): boolean {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

/** 环境变量目录去空、去重；顺序保持不变。 */
function envDirs(names: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const name of names) {
    const value = process.env[name]
    if (typeof value !== 'string') continue
    const trimmed = value.trim().replace(/^"|"$/g, '')
    if (!trimmed) continue
    const key = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

/** 在 PATH 的各个目录里找可执行文件；不调用 where，避免额外进程与等待。 */
function findOnPath(exeNames: readonly string[]): string | null {
  const pathValue = process.env.PATH ?? process.env.Path ?? ''
  const seen = new Set<string>()
  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '')
    if (!dir) continue
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir
    if (seen.has(key)) continue
    seen.add(key)
    for (const exe of exeNames) {
      const candidate = join(dir, exe)
      if (isRegularFile(candidate)) return candidate
    }
  }
  return null
}

/**
 * 在 %ProgramFiles% / %ProgramFiles(x86)% 的 Adobe 目录下查找对应程序。
 * - 目录名包含 Photoshop → 目录内的 Photoshop.exe；
 * - 目录名包含 Lightroom → 目录内的 Lightroom.exe / LightroomClassic.exe。
 * 多个版本同时存在时按目录名倒序，优先尝试较新的版本。
 */
function findAdobeExecutable(app: 'photoshop' | 'lightroom'): string | null {
  const token = app === 'photoshop' ? 'photoshop' : 'lightroom'
  const exeNames =
    app === 'photoshop' ? ['Photoshop.exe'] : ['Lightroom.exe', 'LightroomClassic.exe']

  for (const base of envDirs(['ProgramFiles', 'ProgramFiles(x86)'])) {
    const adobeDir = join(base, 'Adobe')
    let entries: Dirent[]
    try {
      entries = readdirSync(adobeDir, { withFileTypes: true })
    } catch {
      continue
    }

    const matches = entries
      .filter((entry) => entry.isDirectory() && entry.name.toLowerCase().includes(token))
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, 'zh-CN'))

    for (const dirName of matches) {
      for (const exe of exeNames) {
        const candidate = join(adobeDir, dirName, exe)
        if (isRegularFile(candidate)) return candidate
      }
    }
  }

  return findOnPath(exeNames)
}

/**
 * 以独立进程启动 Adobe 程序：不经过 shell、不拼接命令行，RAW 绝对路径作为单个参数传入。
 * 同步 spawn 异常由调用方转成中文错误；异步 error 事件只记日志，避免主进程未捕获崩溃。
 */
function launchDetached(exe: string, rawAbs: string): void {
  const child = spawn(exe, [rawAbs], { detached: true, stdio: 'ignore' })
  child.on('error', (error) => {
    logWarn('Adobe 进程启动 / 运行出错', { error })
  })
  child.unref()
}

export function registerRawOpenIpc(): void {
  // 用 PS / LR / 系统默认程序打开 RAW（传入 JPG 时自动找同名 RAW）。
  handleIpc(
    CH.fileOpenRaw,
    async (
      _e,
      args: { id?: unknown; app?: unknown }
    ): Promise<IpcResult<RawOpenResult>> => {
      try {
        const fileId = typeof args?.id === 'string' ? args.id : ''
        if (!fileId) return fail('文件不存在')
        const file = store.data.files.find((item) => item.id === fileId)
        if (!file) return fail('文件不存在')

        const app = resolveOpenApp(args?.app)
        if (!app) return fail('打开方式无效')

        const root = store.getProjectRoot(file.projectId)
        if (!root) return fail('项目目录不存在')

        const raw = findRawFile(root, file)
        if (!raw) return fail(RAW_NOT_FOUND)

        // 所有候选路径都要重新校验：项目外、目录联接、已被替换成其它类型都不允许打开。
        const rawAbs = resolveProjectFile(root, raw.relativePath)
        if (!rawAbs) return fail('RAW 文件路径不在项目目录内')
        if (!existsSync(rawAbs)) return fail('RAW 文件不存在，可能已被移动或删除')
        if (!isProjectRegularFile(root, rawAbs)) return fail('RAW 文件不是项目内的普通文件')

        const rawName = raw.name
        if (app === 'ask') {
          return {
            ok: true,
            data: { opened: false, needsChoice: true, path: rawAbs, rawName }
          }
        }

        if (app === 'default') {
          let openError = ''
          try {
            openError = await shell.openPath(rawAbs)
          } catch (error) {
            return fail(`打开 RAW 失败：${errorText(error)}`)
          }
          if (openError) return fail(`打开 RAW 失败：${openError}`)
          logInfo('用系统默认程序打开 RAW', { fileId: file.id, rawName })
          const data: RawOpenResult = {
            opened: true,
            openedWith: 'default',
            path: rawAbs,
            rawName
          }
          return { ok: true, data }
        }

        const exe = findAdobeExecutable(app)
        if (!exe) return fail(ADOBE_NOT_FOUND)
        try {
          launchDetached(exe, rawAbs)
        } catch (error) {
          return fail(`启动 ${app === 'photoshop' ? 'Photoshop' : 'Lightroom'} 失败：${errorText(error)}`)
        }
        logInfo(app === 'photoshop' ? '用 Photoshop 打开 RAW' : '用 Lightroom 打开 RAW', {
          fileId: file.id,
          rawName
        })
        const openedWith: RawOpenedWith = app
        const data: RawOpenResult = { opened: true, openedWith, path: rawAbs, rawName }
        return { ok: true, data }
      } catch (error) {
        logError('打开 RAW 失败', { error })
        return fail(`打开 RAW 失败：${errorText(error, '未知错误')}`)
      }
    }
  )

  // 修改单张照片的拍摄场次；sessionId=null 表示取消归组（不清空项目已有场次）。
  handleIpc(
    CH.fileSetSession,
    async (
      _e,
      args: { id?: unknown; sessionId?: unknown }
    ): Promise<IpcResult<ProjectFile>> => {
      try {
        const fileId = typeof args?.id === 'string' ? args.id : ''
        if (!fileId) return fail('文件不存在')
        const file = store.data.files.find((item) => item.id === fileId)
        if (!file) return fail('文件不存在')

        const project = store.data.projects.find((item) => item.id === file.projectId)
        if (!project) return fail('项目不存在')

        const input = args?.sessionId
        if (input !== null && typeof input !== 'string') return fail('场次参数无效')
        const sessionId = input

        if (sessionId !== null) {
          const exists = (project.sessions ?? []).some((session) => session.id === sessionId)
          if (!exists) return fail('场次不存在')
        }

        // null 写入 undefined：与扫描 / 重建时「未归组」的存储形态保持一致。
        file.sessionId = sessionId ?? undefined
        store.save()
        return { ok: true, data: file }
      } catch (error) {
        logError('修改照片场次失败', { error })
        return fail(`修改场次失败：${errorText(error, '未知错误')}`)
      }
    }
  )
}
