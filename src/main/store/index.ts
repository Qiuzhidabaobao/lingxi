// 2026-12-01 · 0.29.0 为历史库兼容新增客户对账数据及原子记账。
import { promises as fsp } from 'fs'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import { ensureDirSync } from 'fs-extra'
import { dirname, isAbsolute, join, relative, resolve } from 'path'
import type {
  Project,
  Category,
  Label,
  ProjectFile,
  FileVersion,
  Quotation,
  FileGroup,
  AppSettings,
  ProjectDirectory,
  PickRoundRecord
} from '@shared/types'
import type { AccountingData } from '@shared/accounting'
import { allLabelSeeds } from '@shared/industry'
import { getConfiguredDataDir } from '@/config'
import { logError, logPerf } from '@/util/logger'

export interface DBShape {
  projects: Project[]
  categories: Category[]
  labels: Label[]
  files: ProjectFile[]
  versions: FileVersion[]
  quotations: Quotation[]
  accounting: AccountingData
  /** 汇总文件夹（虚拟文件夹）：只记录文件 id，不移动磁盘文件。 */
  groups: FileGroup[]
  /** 应用设置（缩略图自动清理等）。 */
  settings: AppSettings
  /** 扫描时记录的项目子目录（含空文件夹），供文件库展示。 */
  directories: ProjectDirectory[]
  /** 摄影：选片批次记录（导出 / 回传 / 导入留痕，支持撤销）。 */
  pickRounds: PickRoundRecord[]
}

/** 设置默认值：缩略图自动清理默认 30 天；默认行业 brand；启动检查更新默认开启。 */
export const DEFAULT_SETTINGS: AppSettings = {
  thumbAutoCleanDays: 30,
  defaultIndustry: 'brand',
  onboardingDone: false,
  autoCheckUpdates: true,
  photoQuotaIncluded: 30,
  photoExtraPrice: 80,
  mcpEnabled: false,
  mcpPort: 38765
}

const EMPTY: DBShape = {
  projects: [],
  categories: [],
  labels: [],
  files: [],
  versions: [],
  quotations: [],
  accounting: { customers: [], orders: [] },
  groups: [],
  settings: { ...DEFAULT_SETTINGS },
  directories: [],
  pickRounds: []
}

/** 深拷贝一个空库，避免多次 init / reload 共享同一份数组。 */
function emptyDb(): DBShape {
  return JSON.parse(JSON.stringify(EMPTY)) as DBShape
}

/** 把磁盘上读到的任意结构规整为合法 DBShape，缺字段补默认值。 */
function normalizeDb(raw: unknown): DBShape {
  const base = emptyDb()
  if (!raw || typeof raw !== 'object') return base
  const obj = raw as Partial<DBShape>
  const arr = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : [])
  return {
    projects: arr<Project>(obj.projects),
    categories: arr<Category>(obj.categories),
    labels: arr<Label>(obj.labels),
    files: arr<ProjectFile>(obj.files),
    versions: arr<FileVersion>(obj.versions),
    quotations: arr<Quotation>(obj.quotations),
    accounting: {
      customers: arr(obj.accounting?.customers),
      orders: arr(obj.accounting?.orders)
    },
    groups: arr<FileGroup>(obj.groups),
    settings: { ...DEFAULT_SETTINGS, ...(obj.settings ?? {}) },
    directories: arr<ProjectDirectory>(obj.directories),
    pickRounds: arr<PickRoundRecord>(obj.pickRounds)
  }
}

/**
 * 内置标注模板：品牌九项 + 摄影七项（按名称并集，品牌九项保持原 order）。
 * 播种只按名称补齐，绝不覆盖用户已改过的颜色 / 顺序 / 描述。
 */
export const DEFAULT_LABELS: Omit<Label, 'id'>[] = allLabelSeeds()

/** 生成不与已有标注冲突的内置标注 id：label-<n>，从 1 开始取第一个空位。 */
function nextLabelId(usedIds: Set<string>): string {
  let n = 1
  while (usedIds.has(`label-${n}`)) n += 1
  const id = `label-${n}`
  usedIds.add(id)
  return id
}

/**
 * 内置「定稿」标注名（品牌版）。
 * @deprecated 1.0.0 起业务判定改走「语义角色」（src/main/industry/roles.ts），
 * 品牌 / 摄影的 final 标注名可能不同；本常量仅为兼容旧调用保留，新代码不要再用。
 */
export const FINAL_LABEL_NAME = '定稿'

/** 保存防抖间隔：连续标注 / 缩略图更新合并成一次落盘，降低主进程同步 I/O。 */
const SAVE_DEBOUNCE_MS = 150
const CACHE_SAVE_MS = 3000

class Store {
  data: DBShape = emptyDb()
  /** 启动时数据库损坏 / 从备份恢复的提示，由主进程弹窗告知用户。 */
  loadWarning: string | null = null
  private file = ''
  private ready = false
  private dirty = false
  private cacheOnly = false
  private saveTimer: NodeJS.Timeout | null = null
  private saving: Promise<void> | null = null

  init(): void {
    if (this.ready) return
    const dir = this.getDataDir()
    ensureDirSync(dir)
    ensureDirSync(this.getThumbsDir())
    ensureDirSync(this.getVersionsDir())
    this.file = join(dir, 'db.json')

    const loaded = this.loadFromDisk()
    if (loaded) this.data = loaded
    // 从 .bak 恢复后主文件可能已被移走：尽快把恢复结果写回正式 db.json
    if (loaded && !existsSync(this.file)) this.save()

    // 内置标注按名称补齐：首次启动写入全部默认标注；已有 db 只追加缺失的内置标注，
    // 保留用户已有标注、自定义标注以及改过的颜色 / 顺序等字段。
    if (!Array.isArray(this.data.labels)) this.data.labels = []
    const labelNames = new Set(this.data.labels.map((l) => l.name))
    const labelIds = new Set(this.data.labels.map((l) => l.id))
    let addedLabels = 0
    for (const preset of DEFAULT_LABELS) {
      if (labelNames.has(preset.name)) continue
      this.data.labels.push({ ...preset, id: nextLabelId(labelIds) })
      labelNames.add(preset.name)
      addedLabels += 1
    }
    if (addedLabels > 0) this.save()
    // 兼容旧版 db.json：settings 缺字段时补默认值
    this.data.settings = { ...DEFAULT_SETTINGS, ...(this.data.settings ?? {}) }
    // 兼容旧版 db.json：单分类 categoryId → 多分类 categoryIds（旧字段迁移后即删除）
    this.migrateFileCategories()
    // 旧版本把缩略图 / 版本快照存成绝对路径：切到相对数据目录的路径，迁移数据目录后仍能命中
    this.relativizeStoredPaths()
    this.ready = true
  }

  /**
   * 把旧版单分类字段 categoryId 迁移成 categoryIds 多分类数组。
   * - 已有 categoryIds 数组时以它为准，否则用旧 categoryId（非空字符串）组成单元素数组；
   * - 去重、只保留字符串、只保留当前 db 里真实存在的分类 id；
   * - 迁移完成后删除旧字段 categoryId，业务代码不再读取它。
   * 单条记录结构异常时只记日志跳过，绝不因一条坏数据中断启动。
   */
  private migrateFileCategories(): void {
    const validIds = new Set(this.data.categories.map((c) => c.id))
    let changed = false
    for (const f of this.data.files) {
      try {
        const raw = f as ProjectFile & { categoryId?: unknown }
        const hasOldField = 'categoryId' in raw
        const oldId = typeof raw.categoryId === 'string' ? raw.categoryId : ''
        const source: unknown[] = Array.isArray(raw.categoryIds)
          ? raw.categoryIds
          : oldId
            ? [oldId]
            : []
        const ids: string[] = []
        for (const id of source) {
          if (typeof id !== 'string' || !validIds.has(id) || ids.includes(id)) continue
          ids.push(id)
        }
        // 原数组已经合法（内容与去重清洗后完全一致）时不写库，避免每次启动都整库落盘
        const unchanged =
          Array.isArray(raw.categoryIds) &&
          raw.categoryIds.length === ids.length &&
          raw.categoryIds.every((id, i) => id === ids[i])
        if (!unchanged) {
          raw.categoryIds = ids
          changed = true
        }
        if (hasOldField) {
          delete (f as ProjectFile & { categoryId?: unknown }).categoryId
          changed = true
        }
      } catch (err) {
        logError('迁移文件分类字段失败', { fileId: f?.id, error: err })
      }
    }
    if (changed) this.save()
  }

  /**
   * 读取 db.json：解析失败时先把原文件备份到 db.json.corrupt-<时间>，
   * 再尝试 db.json.bak；两者都不可用时才使用空库，并把原因记到 loadWarning 供弹窗提示。
   */
  private loadFromDisk(): DBShape | null {
    if (!this.file) return null
    const main = this.file
    const bak = `${main}.bak`
    if (existsSync(main)) {
      try {
        return normalizeDb(JSON.parse(readFileSync(main, 'utf-8')))
      } catch (err) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const corrupt = `${main}.corrupt-${stamp}`
        try {
          // 直接把损坏文件改名移走：避免后续原子写入把损坏内容覆盖到 db.json.bak，
          // 冲掉唯一的可用备份。
          renameSync(main, corrupt)
        } catch {
          try {
            copyFileSync(main, corrupt)
            unlinkSync(main)
          } catch {
            /* 损坏文件都移不走时继续尝试备份 */
          }
        }
        logError('db.json 解析失败，已备份原文件', { file: main, backup: corrupt, error: err })
        this.loadWarning = `数据文件 db.json 已损坏，原文件已备份为：${corrupt}`
        if (existsSync(bak)) {
          try {
            const recovered = normalizeDb(JSON.parse(readFileSync(bak, 'utf-8')))
            this.loadWarning += '\n已从上次自动备份 db.json.bak 恢复。'
            return recovered
          } catch (bakErr) {
            logError('db.json.bak 也无法解析', bakErr)
          }
        }
        this.loadWarning += '\n没有可用备份，已新建空数据库；历史版本快照仍保留在 versions 目录。'
        return null
      }
    }
    // 主文件不存在但备份存在：常见于上次落盘中断，优先恢复备份
    if (existsSync(bak)) {
      try {
        const recovered = normalizeDb(JSON.parse(readFileSync(bak, 'utf-8')))
        this.loadWarning = '未找到 db.json，已从自动备份 db.json.bak 恢复。'
        return recovered
      } catch (err) {
        logError('db.json.bak 解析失败', err)
      }
    }
    return null
  }

  /**
   * 保存：只标记脏数据并防抖，真正落盘由 flush() 异步完成。
   * 调用方不需要等待，退出前主进程会 await flush()。
   */
  save(kind: 'user' | 'cache' = 'user'): void {
    if (!this.file) return
    this.dirty = true
    // 可重建缓存从首次变动起计时，持续生成也会定期落盘。用户操作可提前触发。
    if (this.saveTimer) {
      if (!this.cacheOnly || kind === 'cache') return
      clearTimeout(this.saveTimer)
    }
    this.cacheOnly = kind === 'cache'
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.writePending(false).catch((err) => logError('保存数据库失败', err))
    }, this.cacheOnly ? CACHE_SAVE_MS : SAVE_DEBOUNCE_MS)
  }

  /** 退出、迁移和记账前必须写完等待期间的所有变更。 */
  async flush(): Promise<void> {
    await this.writePending(true)
  }

  private async writePending(drain: boolean): Promise<void> {
    if (!this.file) return
    while (this.saving) await this.saving
    if (!this.dirty) return
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    const start = Date.now()
    const snapshot = JSON.stringify(this.data)
    this.dirty = false
    const serializeMs = Date.now() - start
    const file = this.file
    this.saving = this.writeAtomic(file, snapshot, serializeMs)
    try {
      await this.saving
    } catch (err) {
      // 写失败时保留脏标记，下次 save()/退出时还能重试
      this.dirty = true
      logError('数据库原子写入失败', err)
      throw err
    } finally {
      this.saving = null
    }
    if (drain && this.dirty) await this.writePending(true)
  }

  /** 原子写入：临时文件 + fsync + 备份旧文件 + rename 替换。 */
  private async writeAtomic(file: string, json: string, serializeMs: number): Promise<void> {
    const startedAt = Date.now()
    await fsp.mkdir(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    let handle: Awaited<ReturnType<typeof fsp.open>> | null = null
    try {
      handle = await fsp.open(tmp, 'w')
      await handle.writeFile(json, 'utf8')
      await handle.sync()
      await handle.close()
      handle = null
      // 保留上一版作为 .bak：主文件解析失败时可自动恢复
      try {
        await fsp.copyFile(file, `${file}.bak`)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logError('备份 db.json.bak 失败', err)
      }
      await fsp.rename(tmp, file)
    } catch (err) {
      try {
        await fsp.unlink(tmp)
      } catch {
        /* 临时文件可能不存在 */
      }
      throw err
    } finally {
      if (handle) {
        try {
          await handle.close()
        } catch {
          /* 忽略 */
        }
      }
      logPerf('store.save', Date.now() - startedAt, { files: this.data.files.length, serializeMs })
    }
  }

  /** 关键记账动作返回成功前落盘。变更函数构造新状态，失败时恢复原状态。 */
  async commitAccounting<T>(
    change: (current: AccountingData) => { state: AccountingData; result: T }
  ): Promise<T> {
    await this.flush()
    while (this.saving) await this.flush()
    if (!this.file) throw new Error('数据存储尚未初始化')
    const previous = this.data.accounting
    const { state, result } = change(previous)
    if (state === previous) return result
    this.data.accounting = state
    try {
      this.writeCurrentSync()
      this.dirty = false
      return result
    } catch (err) {
      this.data.accounting = previous
      logError('客户对账保存失败', err)
      throw new Error('客户对账记录未保存，请检查数据目录后重试')
    }
  }

  private writeCurrentSync(): void {
    const tmp = `${this.file}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(this.data), 'utf8')
      const fd = openSync(tmp, 'r+')
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      if (existsSync(this.file)) copyFileSync(this.file, `${this.file}.bak`)
      renameSync(tmp, this.file)
    } catch (err) {
      try { unlinkSync(tmp) } catch { /* 临时文件可能不存在 */ }
      throw err
    }
  }

  /** 退出兜底：同步落盘，避免异步队列还没执行完进程就结束。 */
  flushSync(): void {
    if (!this.file) return
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    this.dirty = false
    const startedAt = Date.now()
    try {
      this.writeCurrentSync()
      logPerf('store.saveSync', Date.now() - startedAt, { files: this.data.files.length })
    } catch (err) {
      this.dirty = true
      logError('退出时同步保存数据库失败', err)
    }
  }

  /**
   * 把当前数据目录内缩略图 / 版本快照的绝对路径改为相对路径。
   * 迁移数据目录前调用，复制到新目录后仍能按新目录解析。
   */
  relativizeStoredPaths(): void {
    for (const f of this.data.files) {
      if (f.thumbnailPath) f.thumbnailPath = this.toDataRelative(f.thumbnailPath)
    }
    for (const v of this.data.versions) {
      if (v.snapshotPath) v.snapshotPath = this.toDataRelative(v.snapshotPath)
    }
  }

  /** 绝对路径 → 相对数据目录（正斜杠）。不在数据目录内时原样返回。 */
  toDataRelative(target: string): string {
    if (!target) return ''
    try {
      if (!isAbsolute(target)) return target.replace(/\\/g, '/')
      const rel = relative(this.getDataDir(), target)
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) return target.replace(/\\/g, '/')
      return rel.replace(/\\/g, '/')
    } catch {
      return target.replace(/\\/g, '/')
    }
  }

  /** 相对数据目录的路径 → 绝对路径；已经是绝对路径时保持原样。 */
  resolveDataPath(target: string): string {
    if (!target) return ''
    try {
      if (!isAbsolute(target)) return resolve(this.getDataDir(), target)
      // 兼容旧版切换过数据目录后遗留的绝对路径：把 versions/ 或 thumbs/ 之后的
      // 相对段映射到当前数据目录，避免历史版本 / 缩略图全部失效。
      const normalized = target.replace(/\\/g, '/')
      for (const rootName of ['versions/', 'thumbs/']) {
        const marker = `/${rootName}`
        const idx = normalized.lastIndexOf(marker)
        if (idx >= 0) return resolve(this.getDataDir(), normalized.slice(idx + 1))
      }
      return resolve(target)
    } catch {
      return target
    }
  }

  /** 切换数据目录后重新加载：丢弃内存缓存，从新目录的 db.json 重新读取。 */
  reload(): void {
    this.ready = false
    this.file = ''
    // 先清空内存数据，避免新目录没有 db.json 时旧数据被误写到新目录
    this.data = emptyDb()
    this.loadWarning = null
    this.init()
  }

  getDataDir(): string {
    return getConfiguredDataDir()
  }

  getThumbsDir(): string {
    return join(this.getDataDir(), 'thumbs')
  }

  getVersionsDir(): string {
    return join(this.getDataDir(), 'versions')
  }

  getProjectRoot(id: string): string | null {
    const p = this.data.projects.find((x) => x.id === id)
    return p ? p.rootPath : null
  }
}

export const store = new Store()

export function initStore(): void {
  store.init()
}
