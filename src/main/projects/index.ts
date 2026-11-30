import { ipcMain, BrowserWindow } from 'electron'
import { join, relative, basename, extname } from 'path'
import * as fs from 'fs'
import type { Dirent, Stats } from 'fs'
import { removeSync, existsSync } from 'fs-extra'
import { nanoid } from 'nanoid'
import { CH, EVT } from '@shared/types'
import type { Project, Category, ProjectFile, ProjectStats, ScanProgress } from '@shared/types'
import { store, FINAL_LABEL_NAME } from '@/store'
import { logError, logPerf } from '@/util/logger'
import { toPosix } from '@/util/paths'

// ---------- 结果包装 ----------
const ok = <T>(data: T): { ok: true; data: T } => ({ ok: true, data })
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error })
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

// ---------- 工具函数 ----------
function computeStats(projectId: string): ProjectStats {
  const files = store.data.files.filter((f) => f.projectId === projectId)
  return {
    fileCount: files.length,
    finalCount: files.filter((f) => f.isFinal).length,
    versionCount: files.reduce((sum, f) => sum + (f.versionCount || 0), 0),
    categoryCount: store.data.categories.filter((c) => c.projectId === projectId).length
  }
}

/** 扫描时整体跳过的目录名（小写比较）。 */
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.svn', '.designfm', '__macosx'])
/** 扫描时跳过的系统垃圾文件名（小写比较）。 */
const SKIP_FILE_NAMES = new Set(['thumbs.db', 'desktop.ini', '.ds_store'])

/** 扫描时按文件类型自动创建的系统分类分组。 */
interface TypeCategoryGroup {
  name: string
  order: number
  /** 小写扩展名（含点）；空数组表示兜底分组，不参与扩展名映射。 */
  exts: string[]
}

/** 兜底分组：未命中的扩展名统一归入「其他」。 */
const OTHER_TYPE_GROUP: TypeCategoryGroup = { name: '其他', order: 999, exts: [] }

const TYPE_CATEGORY_GROUPS: TypeCategoryGroup[] = [
  { name: 'AI 源文件', order: 10, exts: ['.ai', '.eps'] },
  { name: 'PSD 源文件', order: 20, exts: ['.psd', '.psb'] },
  { name: 'PDF 文档', order: 30, exts: ['.pdf'] },
  {
    name: '图片',
    order: 40,
    exts: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.svg', '.ico']
  },
  { name: 'Word 文档', order: 50, exts: ['.doc', '.docx'] },
  { name: '表格', order: 60, exts: ['.xls', '.xlsx', '.csv'] },
  { name: '演示文稿', order: 70, exts: ['.ppt', '.pptx'] },
  { name: '设计工程', order: 80, exts: ['.indd', '.cdr', '.sketch', '.fig', '.xd'] },
  { name: '字体', order: 90, exts: ['.ttf', '.otf', '.woff', '.woff2', '.eot'] },
  { name: '压缩包', order: 100, exts: ['.zip', '.rar', '.7z', '.tar', '.gz'] },
  { name: '视频', order: 110, exts: ['.mp4', '.mov', '.avi', '.mkv', '.webm'] },
  { name: '音频', order: 120, exts: ['.mp3', '.wav', '.flac', '.aac'] },
  { name: '文本', order: 130, exts: ['.txt', '.md', '.json', '.xml'] },
  OTHER_TYPE_GROUP
]

/** 扩展名 → 类型分组，扫描时 O(1) 命中。 */
const TYPE_GROUP_BY_EXT = new Map<string, TypeCategoryGroup>()
for (const group of TYPE_CATEGORY_GROUPS) {
  for (const ext of group.exts) TYPE_GROUP_BY_EXT.set(ext, group)
}

/** 每处理多少个文件让出一次事件循环，避免长时间阻塞主进程。 */
const SCAN_BATCH = 50
/** 进度推送的最小间隔（毫秒），避免渲染端频繁 setState 造成卡顿。 */
const SCAN_PROGRESS_PUSH_MS = 200

/** 收集某分类的全部子孙分类 id（不含自身）。 */
function collectDescendantIds(catId: string): Set<string> {
  const result = new Set<string>()
  const stack = [catId]
  while (stack.length) {
    const cur = stack.pop() as string
    for (const c of store.data.categories) {
      if (c.parentId === cur && !result.has(c.id)) {
        result.add(c.id)
        stack.push(c.id)
      }
    }
  }
  return result
}

/** 尽力删除某个文件的版本快照目录。 */
function removeVersionsDir(fileId: string): void {
  try {
    removeSync(join(store.getVersionsDir(), fileId))
  } catch {
    /* 忽略删除失败 */
  }
}

export function registerProjectsIpc(): void {
  // ---------------- 项目 ----------------
  ipcMain.handle(CH.projectList, async () => {
    try {
      const list = [...store.data.projects].sort((a, b) => b.updatedAt - a.updatedAt)
      return ok(list)
    } catch (e) {
      return fail(`获取项目列表失败：${msg(e)}`)
    }
  })

  ipcMain.handle(CH.projectGet, async (_e, args: { id: string }) => {
    try {
      const p = store.data.projects.find((x) => x.id === args?.id)
      if (!p) return fail('项目不存在')
      return ok(p)
    } catch (e) {
      return fail(`获取项目失败：${msg(e)}`)
    }
  })

  ipcMain.handle(
    CH.projectCreate,
    async (_e, args: { name: string; rootPath: string; description?: string }) => {
      try {
        const name = (args?.name ?? '').trim()
        const rootPath = (args?.rootPath ?? '').trim()
        if (!name) return fail('项目名称不能为空')
        if (!rootPath) return fail('源文件目录不能为空')
        if (!existsSync(rootPath) || !fs.statSync(rootPath).isDirectory()) {
          return fail('源文件目录不存在或不是目录')
        }
        const project: Project = {
          id: nanoid(),
          name,
          rootPath,
          description: args?.description?.trim() || undefined,
          createdAt: Date.now(),
          updatedAt: Date.now()
        }
        store.data.projects.push(project)
        store.save()
        return ok(project)
      } catch (e) {
        return fail(`创建项目失败：${msg(e)}`)
      }
    }
  )

  ipcMain.handle(CH.projectUpdate, async (_e, args: { id: string; patch: Partial<Project> }) => {
    try {
      const p = store.data.projects.find((x) => x.id === args?.id)
      if (!p) return fail('项目不存在')
      const patch = args?.patch ?? {}
      if ('name' in patch) {
        const name = (patch.name ?? '').trim()
        if (!name) return fail('项目名称不能为空')
        p.name = name
      }
      if ('rootPath' in patch) {
        const rootPath = (patch.rootPath ?? '').trim()
        if (!rootPath) return fail('源文件目录不能为空')
        p.rootPath = rootPath
      }
      if ('description' in patch) {
        p.description = patch.description?.trim() || undefined
      }
      p.updatedAt = Date.now()
      store.save()
      return ok(p)
    } catch (e) {
      return fail(`更新项目失败：${msg(e)}`)
    }
  })

  ipcMain.handle(CH.projectRemove, async (_e, args: { id: string }) => {
    try {
      const id = args?.id
      const p = store.data.projects.find((x) => x.id === id)
      if (!p) return fail('项目不存在')
      const fileIds = new Set(store.data.files.filter((f) => f.projectId === id).map((f) => f.id))
      for (const fid of fileIds) removeVersionsDir(fid)
      store.data.versions = store.data.versions.filter((v) => !fileIds.has(v.fileId))
      store.data.files = store.data.files.filter((f) => f.projectId !== id)
      store.data.categories = store.data.categories.filter((c) => c.projectId !== id)
      store.data.projects = store.data.projects.filter((x) => x.id !== id)
      store.save()
      return ok(null)
    } catch (e) {
      return fail(`删除项目失败：${msg(e)}`)
    }
  })

  ipcMain.handle(CH.projectScan, async (e, args: { id: string }) => {
    const startedAt = Date.now()
    try {
      const id = args?.id
      const p = store.data.projects.find((x) => x.id === id)
      if (!p) return fail('项目不存在')
      const rootPath = p.rootPath
      if (!existsSync(rootPath)) return fail('源文件目录不存在')

      const finalLabel = store.data.labels.find((l) => l.name === FINAL_LABEL_NAME)
      const finalLabelId = finalLabel?.id ?? null

      // O(1) upsert：一次性按 relativePath 建索引，循环内绝不再做线性 find
      const byRel = new Map<string, ProjectFile>()
      for (const f of store.data.files) {
        if (f.projectId === id) byRel.set(f.relativePath, f)
      }

      // 本轮磁盘上实际存在的 relativePath，用于收尾删除失效记录
      const scannedRels = new Set<string>()
      // 流式扫描状态：scanned 为累计已处理文件数
      let scanned = 0
      // 距上次进度推送后累计待推送的文件（时间节流，攒够间隔再发）
      let pending: ProjectFile[] = []
      let lastPushAt = 0
      // 距上次让出事件循环后已处理的文件数
      let sinceYield = 0

      // 惰性分类缓存：分类名 → 分类 id（预填已存在的根级分类，避免重名重复创建）
      const typeCategoryIds = new Map<string, string>()
      for (const c of store.data.categories) {
        if (c.projectId === id && c.parentId === null) typeCategoryIds.set(c.name, c.id)
      }

      /** 取某类型分组的根级分类 id；不存在则创建并缓存（每个类型只创建一次）。 */
      const ensureTypeCategory = (group: TypeCategoryGroup): string => {
        const cached = typeCategoryIds.get(group.name)
        if (cached) return cached
        const cat: Category = {
          id: nanoid(),
          projectId: id,
          name: group.name,
          parentId: null,
          order: group.order,
          kind: 'system'
        }
        store.data.categories.push(cat)
        typeCategoryIds.set(group.name, cat.id)
        return cat.id
      }

      /** 扩展名 → 自动分类 id（未命中扩展名的文件归入「其他」）。 */
      const categoryIdForExt = (ext: string): string =>
        ensureTypeCategory(TYPE_GROUP_BY_EXT.get(ext) ?? OTHER_TYPE_GROUP)

      /**
       * 按时间节流推送进度：距上次推送不足 SCAN_PROGRESS_PUSH_MS 且非强制时跳过，
       * 文件留在 pending 中等下一次推送（扫描结束时强制 flush）。
       * 窗口关闭导致推送失败时忽略，扫描继续。
       */
      const pushProgress = (force: boolean): void => {
        if (pending.length === 0) return
        const now = Date.now()
        if (!force && now - lastPushAt < SCAN_PROGRESS_PUSH_MS) return
        try {
          BrowserWindow.fromWebContents(e.sender)?.webContents.send(
            EVT.scanProgress,
            { projectId: id, scanned, files: pending } as ScanProgress
          )
        } catch {
          /* 窗口可能已关闭，推送失败不影响扫描 */
        }
        pending = []
        lastPushAt = now
      }

      /** 处理单个文件：异步 stat 后按 relativePath 做 O(1) upsert。 */
      const handleFile = async (full: string): Promise<void> => {
        const rel = toPosix(relative(rootPath, full))
        if (scannedRels.has(rel)) return

        let st: Stats
        try {
          st = await fs.promises.stat(full)
        } catch {
          // 遍历与读取之间文件可能已被删除/移动，跳过即可，不中断整体扫描
          return
        }
        if (!st.isFile()) return
        scannedRels.add(rel)

        const name = basename(full)
        const ext = extname(name).toLowerCase()
        const prev = byRel.get(rel)
        let record: ProjectFile
        if (prev) {
          // 内容变化（mtime 变了）时清掉旧缩略图，避免磁盘缓存一直显示旧图
          if (prev.mtime !== st.mtimeMs) {
            try {
              removeSync(join(store.getThumbsDir(), prev.id + '.png'))
            } catch {
              /* 忽略删除失败 */
            }
            prev.thumbnailPath = undefined
          }
          // 保留 id / labelIds / currentVersionId / versionCount / thumbnailPath
          prev.projectId = id
          prev.name = name
          prev.relativePath = rel
          prev.ext = ext
          prev.size = st.size
          prev.mtime = st.mtimeMs
          prev.isFinal = finalLabelId ? prev.labelIds.includes(finalLabelId) : false
          // categoryId 仅在原本为空时补自动分类；用户手动归类过的绝不覆盖
          if (prev.categoryId === null || prev.categoryId === undefined) {
            prev.categoryId = categoryIdForExt(ext)
          }
          record = prev
        } else {
          record = {
            id: nanoid(),
            projectId: id,
            name,
            relativePath: rel,
            ext,
            categoryId: categoryIdForExt(ext),
            labelIds: [],
            currentVersionId: null,
            versionCount: 0,
            isFinal: false,
            size: st.size,
            mtime: st.mtimeMs
          }
          store.data.files.push(record)
          byRel.set(rel, record)
        }

        pending.push(record)
        scanned += 1
        sinceYield += 1
        // 时间节流推送：多数调用在这里直接返回，不会频繁 send / setState
        pushProgress(false)
        if (sinceYield >= SCAN_BATCH) {
          sinceYield = 0
          // 每处理 SCAN_BATCH 个文件让出一次事件循环
          await new Promise<void>((r) => setImmediate(r))
        }
      }

      /**
       * 异步逐目录遍历：readdir 后立即处理文件，不预先收集全部路径。
       * 跳过符号链接、隐藏项、依赖/版本库目录与系统垃圾文件。
       */
      const walk = async (dir: string): Promise<void> => {
        let entries: Dirent[]
        try {
          entries = await fs.promises.readdir(dir, { withFileTypes: true })
        } catch {
          return
        }
        for (const ent of entries) {
          if (ent.isSymbolicLink()) continue
          const name = ent.name
          if (name.startsWith('.')) continue
          const lower = name.toLowerCase()
          const full = join(dir, name)
          if (ent.isDirectory()) {
            if (SKIP_DIR_NAMES.has(lower)) continue
            await walk(full)
          } else if (ent.isFile()) {
            if (SKIP_FILE_NAMES.has(lower)) continue
            await handleFile(full)
          }
        }
      }

      await walk(rootPath)
      // 扫描结束强制 flush 剩余的节流进度
      pushProgress(true)

      // 删除磁盘上已不存在的文件记录（级联删除版本记录与快照目录）
      const stale = [...byRel.values()].filter((f) => !scannedRels.has(f.relativePath))
      const staleIds = new Set(stale.map((f) => f.id))
      for (const fid of staleIds) removeVersionsDir(fid)
      if (staleIds.size > 0) {
        store.data.versions = store.data.versions.filter((v) => !staleIds.has(v.fileId))
        store.data.files = store.data.files.filter((f) => !staleIds.has(f.id))
      }

      p.updatedAt = Date.now()
      // 扫描过程只更新内存，全部结束后统一落盘一次
      store.save()
      logPerf('projectScan', Date.now() - startedAt, {
        projectId: id,
        scanned,
        rss: process.memoryUsage().rss
      })
      return ok(computeStats(id))
    } catch (err) {
      logError('扫描项目失败', { projectId: args?.id, error: msg(err) })
      return fail(`扫描项目失败：${msg(err)}`)
    }
  })

  ipcMain.handle(CH.projectStats, async (_e, args: { id: string }) => {
    try {
      if (!store.data.projects.some((x) => x.id === args?.id)) return fail('项目不存在')
      return ok(computeStats(args.id))
    } catch (e) {
      return fail(`获取项目统计失败：${msg(e)}`)
    }
  })

  // ---------------- 分类 ----------------
  ipcMain.handle(CH.categoryList, async (_e, args: { projectId: string }) => {
    try {
      const list = store.data.categories
        .filter((c) => c.projectId === args?.projectId)
        .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'zh'))
      return ok(list)
    } catch (e) {
      return fail(`获取分类列表失败：${msg(e)}`)
    }
  })

  ipcMain.handle(
    CH.categoryCreate,
    async (_e, args: { projectId: string; name: string; parentId: string | null }) => {
      try {
        const projectId = args?.projectId
        const name = (args?.name ?? '').trim()
        if (!projectId) return fail('缺少项目 ID')
        if (!store.data.projects.some((x) => x.id === projectId)) return fail('项目不存在')
        if (!name) return fail('分类名称不能为空')
        const parentId = args?.parentId ?? null
        if (parentId) {
          const parent = store.data.categories.find(
            (c) => c.id === parentId && c.projectId === projectId
          )
          if (!parent) return fail('父级分类不存在')
        }
        const siblings = store.data.categories.filter(
          (c) => c.projectId === projectId && c.parentId === parentId
        )
        const order = siblings.reduce((max, c) => Math.max(max, c.order), -1) + 1
        const cat: Category = { id: nanoid(), projectId, name, parentId, order }
        store.data.categories.push(cat)
        store.save()
        return ok(cat)
      } catch (e) {
        return fail(`创建分类失败：${msg(e)}`)
      }
    }
  )

  ipcMain.handle(CH.categoryUpdate, async (_e, args: { id: string; patch: Partial<Category> }) => {
    try {
      const c = store.data.categories.find((x) => x.id === args?.id)
      if (!c) return fail('分类不存在')
      const patch = args?.patch ?? {}
      if ('name' in patch) {
        const name = (patch.name ?? '').trim()
        if (!name) return fail('分类名称不能为空')
        c.name = name
      }
      if ('order' in patch && typeof patch.order === 'number') {
        c.order = patch.order
      }
      if ('parentId' in patch) {
        const parentId = patch.parentId ?? null
        if (parentId) {
          if (parentId === c.id) return fail('不能将分类设为自己的子分类')
          const parent = store.data.categories.find((x) => x.id === parentId)
          if (!parent || parent.projectId !== c.projectId) return fail('父级分类不存在')
          if (collectDescendantIds(c.id).has(parentId)) {
            return fail('不能将分类移动到其子分类下')
          }
        }
        c.parentId = parentId
      }
      store.save()
      return ok(c)
    } catch (e) {
      return fail(`更新分类失败：${msg(e)}`)
    }
  })

  ipcMain.handle(CH.categoryRemove, async (_e, args: { id: string }) => {
    try {
      const c = store.data.categories.find((x) => x.id === args?.id)
      if (!c) return fail('分类不存在')
      const toDelete = new Set<string>([c.id])
      for (const d of collectDescendantIds(c.id)) toDelete.add(d)
      store.data.categories = store.data.categories.filter((x) => !toDelete.has(x.id))
      for (const f of store.data.files) {
        if (f.projectId === c.projectId && f.categoryId && toDelete.has(f.categoryId)) {
          f.categoryId = null
        }
      }
      store.save()
      return ok(null)
    } catch (e) {
      return fail(`删除分类失败：${msg(e)}`)
    }
  })
}
