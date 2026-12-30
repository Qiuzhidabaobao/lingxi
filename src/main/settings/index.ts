// 2026-12-01 · 0.28.2 校验主窗口 IPC 并在迁移期间暂停业务请求。
import { handleIpc } from '@/util/ipc'
import { join, resolve } from 'path'
import { readdirSync, statSync, unlinkSync } from 'fs'
import type { Dirent } from 'fs'
import { CH } from '@shared/types'
import type {
  AppSettings,
  AutoCleanResult,
  CacheCleanResult,
  CacheStats,
  IpcResult
} from '@shared/types'
import { DEFAULT_SETTINGS, store } from '@/store'
import { resolveIndustry } from '@shared/industry'
import { normalizeCanvasShortcuts } from '@shared/canvasShortcuts'
import { applyGlobalCanvasShortcuts } from '@/shortcuts'
import { syncMcpServer } from '@/mcp'
import { logInfo } from '@/util/logger'

/** 自动清理的最小间隔：24 小时；启动与手动触发都受此节流，避免频繁全盘扫描。 */
const AUTO_CLEAN_INTERVAL = 24 * 3600 * 1000
/** 一天对应的毫秒数。 */
const DAY_MS = 86400000
/** 自动清理天数上限（约 10 年），与渲染端 InputNumber 保持一致。 */
const MAX_AUTO_CLEAN_DAYS = 3650
/** 缩略图目录最多向下看的层数：当前是扁平结构，多看一层以兼容旧数据。 */
const THUMB_SCAN_DEPTH = 2
/** 缩略图统一使用 png 扩展名。 */
const THUMB_EXT = '.png'

/** 统一的成功 / 失败包装，与其他主进程模块保持一致。 */
const ok = <T>(data: T): IpcResult<T> => ({ ok: true, data })
const fail = (error: string): IpcResult<never> => ({ ok: false, error })
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 未真正执行清理时的统一返回值。 */
function idleResult(): AutoCleanResult {
  return { ran: false, projects: 0, files: 0, bytes: 0 }
}

/** 读取设置：db.json 里缺字段时补默认值，保证返回结构永远完整。 */
function readSettings(): AppSettings {
  const stored: Partial<AppSettings> = store.data.settings ?? {}
  return { ...DEFAULT_SETTINGS, ...stored }
}

// 访问令牌只随专用 MCP 状态返回，不进入通用设置缓存。
function publicSettings(): AppSettings {
  const settings = readSettings()
  delete settings.mcpToken
  return settings
}

/** 天数取整并夹到 0~3650（0 = 关闭自动清理）。 */
function clampDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_SETTINGS.thumbAutoCleanDays
  return Math.min(MAX_AUTO_CLEAN_DAYS, Math.max(0, Math.round(days)))
}

/** 路径归一化：Windows 下路径大小写不敏感，用于判断「删掉的是不是这个文件」。 */
function normalizePath(target: string): string {
  const absolute = resolve(target)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/** 文件字节数：不存在 / 读取失败一律按 0 处理。 */
function fileSize(target: string): number {
  try {
    return statSync(target).size
  } catch {
    return 0
  }
}

/**
 * 收集目录下的所有文件（不跟随符号链接）。
 * depth = 1 只看当前层，depth = 2 多看一层，缺省无限递归；
 * 目录不存在或读取失败时返回空数组，绝不抛异常。
 */
function collectFiles(
  dir: string,
  depth = Number.POSITIVE_INFINITY,
  out: string[] = []
): string[] {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (depth > 1) collectFiles(full, depth - 1, out)
      continue
    }
    if (entry.isFile()) out.push(full)
  }
  return out
}

/** 汇总一组文件的字节数。 */
function totalSize(files: string[]): number {
  return files.reduce((sum, file) => sum + fileSize(file), 0)
}

/** 缓存占用统计：缩略图 / 日志 / 版本快照；忽略不存在的目录与读取异常。 */
function computeCacheStats(): CacheStats {
  const thumbs = collectFiles(store.getThumbsDir(), THUMB_SCAN_DEPTH)
  const logs = collectFiles(join(store.getDataDir(), 'logs'))
  const versions = collectFiles(store.getVersionsDir())
  const thumbsBytes = totalSize(thumbs)
  const logsBytes = totalSize(logs)
  const versionsBytes = totalSize(versions)
  return {
    thumbsCount: thumbs.length,
    thumbsBytes,
    logsBytes,
    versionsBytes,
    totalBytes: thumbsBytes + logsBytes + versionsBytes
  }
}

/**
 * 按 fileId 归组缩略图文件名：`<fileId>.png` 与 `<fileId>@<size>.png`。
 * 只 readdir 一次供所有文件复用，避免每个文件都扫一遍目录。
 */
function groupThumbNames(dir: string): Map<string, string[]> {
  const grouped = new Map<string, string[]>()
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return grouped
  }
  for (const name of names) {
    if (!name.toLowerCase().endsWith(THUMB_EXT) && !/@(?:raw\.jpg|(?:raw|thumb|\d+)\.sig)$/i.test(name)) continue
    const at = name.indexOf('@')
    const fileId = at >= 0 ? name.slice(0, at) : name.slice(0, name.length - THUMB_EXT.length)
    if (!fileId) continue
    const list = grouped.get(fileId)
    if (list) list.push(name)
    else grouped.set(fileId, [name])
  }
  return grouped
}

interface ThumbCleanOutcome {
  removedThumbs: number
  removedBytes: number
  /** 实际删除掉的文件绝对路径（归一化后），供同步缩略图索引使用。 */
  removedPaths: Set<string>
}

/** 删除缩略图目录下所有文件（保留目录本身）；单个文件失败只跳过，不影响其余文件。 */
function cleanThumbFiles(): ThumbCleanOutcome {
  const dir = store.getThumbsDir()
  const removedPaths = new Set<string>()
  let removedThumbs = 0
  let removedBytes = 0
  for (const full of collectFiles(dir, THUMB_SCAN_DEPTH)) {
    const size = fileSize(full)
    try {
      unlinkSync(full)
    } catch {
      continue
    }
    removedThumbs += 1
    removedBytes += size
    removedPaths.add(normalizePath(full))
  }
  return { removedThumbs, removedBytes, removedPaths }
}

/** 删除日志目录下所有日志文件（保留目录），返回是否真的清理过。 */
function cleanLogFiles(): boolean {
  let cleaned = false
  for (const full of collectFiles(join(store.getDataDir(), 'logs'))) {
    try {
      unlinkSync(full)
      cleaned = true
    } catch {
      // 当前日志文件被占用等情况下跳过，logger 之后会继续写新文件
    }
  }
  return cleaned
}

/**
 * 内部实现：清理「超过 N 天无操作」项目的缩略图。
 * IPC（手动执行）与启动时都走这里；任何异常都兜住，绝不向外抛出。
 */
function runAutoClean(): AutoCleanResult {
  try {
    const settings = readSettings()
    const days = Math.round(settings.thumbAutoCleanDays)
    // 0 / 非法值表示关闭自动清理：不执行，也不记录执行时间
    if (!Number.isFinite(days) || days <= 0) return idleResult()

    const now = Date.now()
    const last = settings.lastAutoCleanAt
    // 24 小时内执行过就跳过（启动与手动都算），避免反复全盘扫描
    if (typeof last === 'number' && Number.isFinite(last) && now - last < AUTO_CLEAN_INTERVAL) {
      return idleResult()
    }

    const cutoff = now - days * DAY_MS
    const staleProjectIds = new Set<string>()
    for (const project of store.data.projects) {
      const updatedAt = Number(project.updatedAt)
      if (Number.isFinite(updatedAt) && updatedAt < cutoff) staleProjectIds.add(project.id)
    }

    const thumbsDir = store.getThumbsDir()
    const namesByFileId =
      staleProjectIds.size > 0 ? groupThumbNames(thumbsDir) : new Map<string, string[]>()

    let files = 0
    let bytes = 0
    const cleanedProjectIds = new Set<string>()

    for (const file of store.data.files) {
      if (!staleProjectIds.has(file.projectId)) continue
      const names = namesByFileId.get(file.id)
      if (!names || names.length === 0) continue
      let removed = 0
      for (const name of names) {
        const full = join(thumbsDir, name)
        const size = fileSize(full)
        try {
          unlinkSync(full)
        } catch {
          continue
        }
        removed += 1
        bytes += size
      }
      if (removed === 0) continue
      files += 1
      cleanedProjectIds.add(file.projectId)
      // 缩略图已删除，索引里的路径一并置空；需要时会重新生成
      file.thumbnailPath = undefined
    }

    // 即使没有可清理的文件也记录时间，避免每次启动重复扫描；ran=false 时不改
    settings.lastAutoCleanAt = now
    store.data.settings = settings
    store.save()
    return { ran: true, projects: cleanedProjectIds.size, files, bytes }
  } catch {
    return idleResult()
  }
}

/** 注册设置与缓存相关的 5 个 IPC 通道。 */
export function registerSettingsIpc(): void {
  // 读取设置（缺字段时补默认值）
  handleIpc(CH.settingsGet, async (): Promise<IpcResult<AppSettings>> => {
    try {
      return ok(publicSettings())
    } catch (e) {
      return fail(`读取设置失败：${errorMessage(e)}`)
    }
  })

  // 保存设置：thumbAutoCleanDays 取整并夹到 0~3650（0 = 关闭）
  handleIpc(
    CH.settingsSave,
    async (_e, args: { patch?: Partial<AppSettings> }): Promise<IpcResult<AppSettings>> => {
      try {
        const patch: Partial<AppSettings> = args?.patch ?? {}
        const next = readSettings()

        if (patch.thumbAutoCleanDays !== undefined) {
          const days = Number(patch.thumbAutoCleanDays)
          if (!Number.isFinite(days)) return fail('自动清理天数无效')
          next.thumbAutoCleanDays = clampDays(days)
        }
        if (patch.lastAutoCleanAt !== undefined) {
          const at = Number(patch.lastAutoCleanAt)
          if (Number.isFinite(at)) next.lastAutoCleanAt = at
        }
        if (patch.canvasShortcuts !== undefined) {
          const base = normalizeCanvasShortcuts(next.canvasShortcuts)
          const normalized = normalizeCanvasShortcuts(
            patch.canvasShortcuts,
            base.error ? undefined : base.map
          )
          if (normalized.error) return fail(normalized.error)
          // 先尝试注册系统级截图快捷键：失败就不保存，避免设置与实际不一致
          const applied = applyGlobalCanvasShortcuts(normalized.map)
          if (!applied.ok) return fail(applied.error)
          next.canvasShortcuts = normalized.map
        }
        // 1.0.0：默认方向 / 首启向导 / 自动更新 / 摄影默认值
        if (patch.defaultIndustry !== undefined) {
          next.defaultIndustry = resolveIndustry(patch.defaultIndustry)
        }
        if (patch.onboardingDone !== undefined) {
          next.onboardingDone = patch.onboardingDone === true
        }
        if (patch.autoCheckUpdates !== undefined) {
          next.autoCheckUpdates = patch.autoCheckUpdates !== false
        }
        if (patch.skippedUpdateVersion !== undefined) {
          const version = String(patch.skippedUpdateVersion ?? '').trim()
          next.skippedUpdateVersion = version || undefined
        }
        if (patch.photoWatermarkText !== undefined) {
          next.photoWatermarkText = String(patch.photoWatermarkText ?? '').slice(0, 80) || undefined
        }
        if (patch.photoStudioName !== undefined) {
          next.photoStudioName = String(patch.photoStudioName ?? '').slice(0, 80) || undefined
        }
        if (patch.photoContact !== undefined) {
          next.photoContact = String(patch.photoContact ?? '').slice(0, 120) || undefined
        }
        if (patch.photoQuotaIncluded !== undefined) {
          const value = Number(patch.photoQuotaIncluded)
          if (!Number.isFinite(value)) return fail('套餐精修张数无效')
          next.photoQuotaIncluded = Math.min(100000, Math.max(0, Math.round(value)))
        }
        if (patch.photoExtraPrice !== undefined) {
          const value = Number(patch.photoExtraPrice)
          if (!Number.isFinite(value)) return fail('加片单价无效')
          next.photoExtraPrice = Math.min(100000, Math.max(0, value))
        }
        if (patch.rawOpenApp !== undefined) {
          const allowed = ['ask', 'photoshop', 'lightroom', 'default'] as const
          if (!allowed.includes(patch.rawOpenApp as (typeof allowed)[number])) {
            return fail('RAW 打开方式无效')
          }
          next.rawOpenApp = patch.rawOpenApp
        }
        if (patch.mcpEnabled !== undefined) {
          next.mcpEnabled = patch.mcpEnabled === true
        }
        if (patch.mcpPort !== undefined) {
          const port = Number(patch.mcpPort)
          if (!Number.isInteger(port) || port < 1024 || port > 65535) {
            return fail('MCP 端口必须是 1024~65535 之间的整数')
          }
          next.mcpPort = port
        }

        store.data.settings = next
        store.save()
        if (patch.mcpEnabled !== undefined || patch.mcpPort !== undefined) {
          await syncMcpServer()
        }
        // 回读一遍，保证返回的就是已落盘的最新设置
        return ok(publicSettings())
      } catch (e) {
        return fail(`保存设置失败：${errorMessage(e)}`)
      }
    }
  )

  // 缓存占用统计
  handleIpc(CH.cacheStats, async (): Promise<IpcResult<CacheStats>> => {
    try {
      return ok(computeCacheStats())
    } catch (e) {
      return fail(`统计缓存占用失败：${errorMessage(e)}`)
    }
  })

  // 手动清理缓存：默认缩略图与日志都清（不动数据库与版本快照）
  handleIpc(
    CH.cacheClean,
    async (
      _e,
      args: { thumbs?: boolean; logs?: boolean }
    ): Promise<IpcResult<CacheCleanResult>> => {
      try {
        const cleanThumbs = args?.thumbs !== false
        const cleanLogs = args?.logs !== false
        let removedThumbs = 0
        let removedBytes = 0
        let cleanedLogs = false

        if (cleanThumbs) {
          const outcome = cleanThumbFiles()
          removedThumbs = outcome.removedThumbs
          removedBytes = outcome.removedBytes
          const thumbsDir = store.getThumbsDir()
          for (const file of store.data.files) {
            // 约定命名 `<fileId>.png`；索引里的路径本身被删掉时也要置空
            const primary = normalizePath(join(thumbsDir, `${file.id}${THUMB_EXT}`))
            // thumbnailPath 存的是相对数据目录的路径：先解析成绝对路径再归一化比较
            const current = file.thumbnailPath
              ? normalizePath(store.resolveDataPath(file.thumbnailPath))
              : ''
            const removed =
              outcome.removedPaths.has(primary) ||
              (current !== '' && outcome.removedPaths.has(current))
            if (!removed) continue
            file.thumbnailPath = undefined
          }
          // 缩略图已清空：同步落盘，避免索引继续指向已删除的文件
          store.save()
        }

        if (cleanLogs) cleanedLogs = cleanLogFiles()

        return ok({ removedThumbs, removedBytes, cleanedLogs })
      } catch (e) {
        return fail(`清理缓存失败：${errorMessage(e)}`)
      }
    }
  )

  // 手动立即执行一次自动清理：与启动共用内部函数，节流规则一致
  handleIpc(CH.cacheAutoClean, async (): Promise<IpcResult<AutoCleanResult>> => {
    try {
      return ok(runAutoClean())
    } catch (e) {
      return fail(`执行自动清理失败：${errorMessage(e)}`)
    }
  })
}

/**
 * 启动时调用：静默执行一次自动清理，只写日志，不打扰用户。
 * 是否真正执行由天数设置与 24 小时节流决定。
 */
export function runAutoCleanIfDue(): void {
  try {
    const result = runAutoClean()
    logInfo('缩略图自动清理完成', result)
  } catch (e) {
    logInfo('缩略图自动清理异常', { error: errorMessage(e) })
  }
}
