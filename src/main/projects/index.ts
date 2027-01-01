// 2026-12-01 · 0.28.2 保护项目路径、定稿与历史版本。
import { handleIpc } from '@/util/ipc'
import { BrowserWindow, dialog, shell, type IpcMainInvokeEvent } from 'electron'
import { join, relative, basename, extname, parse, resolve } from 'path'
import * as fs from 'fs'
import type { Dirent, Stats } from 'fs'
import { removeSync, existsSync, ensureDirSync } from 'fs-extra'
import { nanoid } from 'nanoid'
import { CH, EVT } from '@shared/types'
import { resolveIndustry, standardFoldersFor, type Industry } from '@shared/industry'
import type {
  Project,
  Category,
  ProjectDirectory,
  ProjectFile,
  ProjectStats,
  ScanProgress
} from '@shared/types'
import {projectLocation} from '../localAI'
import { getDefaultProjectBaseDir, getAppRootDir } from '@/config'
import { store } from '@/store'
import { finalLabelIds, projectIndustry } from '@/industry/roles'
import { closePropertiesWatch } from '@/properties'
import { logError, logPerf, logWarn } from '@/util/logger'
import { hasReservedDeviceName, isPathInside, isUnlinkedPath, isValidFileId, validateProjectRoot } from '@/util/security'
import { runMedia } from '@/media/process'
import {editorIndex} from '@/util/ipc'
import {isProjectRegularFile,resolveProjectFile} from '@/util/security'
import { toPosix } from '@/util/paths'
import { EXPORT_MARKER_NAME } from '@/export'
import { removeThumbCache } from '@/files/thumbnails'
import { analyzeProject } from '@/photo'
import { createClassifier, currentMode, isCategoryMode, planCategories } from './classification'
import { SKIP_DIR_NAMES, SKIP_FILE_NAMES } from './scanRules'
import { fileTypeOf } from '@shared/fileTypes'
import { chooseImport, copyExternal, parseImportArgs } from '@/files/externalImport'
import { rebuildSessions } from '@/photo/sessions'

// ---------- 结果包装 ----------
const ok = <T>(data: T): { ok: true; data: T } => ({ ok: true, data })
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error })
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

function overlappingProject(root: string, excludeId?: string): Project | undefined {
  return store.data.projects.find((project) => project.id !== excludeId && project.rootPath &&
    (isPathInside(project.rootPath, root) || isPathInside(root, project.rootPath)))
}

async function confirmProjectPath(event: IpcMainInvokeEvent, title: string, path: string): Promise<boolean> {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win) return false
  const answer = await dialog.showMessageBox(win, {
    type: 'warning',
    title,
    message: title,
    detail: path,
    buttons: ['取消', '确认'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
  return answer.response === 1
}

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

/** 扫描时顺带探测色彩模式的设计稿扩展名（PSD 只读文件头，PDF 需结构化解析内容流）。 */
const COLOR_MODE_EXTS = new Set(['.ai', '.pdf', '.eps', '.ps', '.psd'])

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
  if (!isValidFileId(fileId)) return
  try {
    removeSync(join(store.getVersionsDir(), fileId))
  } catch {
    /* 忽略删除失败 */
  }
}

export function registerProjectsIpc(): void {
  // 只监听当前文件库，离开时释放 Windows 目录句柄。
  let active: { id: string; close: () => void } | undefined
  const stopWatch = (id: string): void => {
    if (active?.id === id) active.close()
  }
  handleIpc(CH.projectWatch, (event, { id, enabled }: { id: string; enabled: boolean }) => {
    if (!enabled) {
      stopWatch(id)
      return ok(null)
    }
    active?.close()
    const project = store.data.projects.find(p => p.id === id)
    if (!project?.rootPath) return fail('项目目录不可用')
    let timer: NodeJS.Timeout | undefined
    try {
      const watcher = fs.watch(project.rootPath, { recursive: true, persistent: false }, (_, name) => {
        if (active?.close !== close) return
        const parts = name?.toLowerCase().split(/[\\/]/) ?? []
        if (parts.some(part => part.startsWith('.') || SKIP_DIR_NAMES.has(part)) ||
            SKIP_FILE_NAMES.has(parts.at(-1) ?? '')) return
        clearTimeout(timer)
        timer = setTimeout(() => {
          if (!event.sender.isDestroyed()) event.sender.send(EVT.projectDirty, id)
        }, 650)
      })
      const close = (): void => {
        clearTimeout(timer)
        watcher.close()
        event.sender.removeListener('destroyed', close)
        if (active?.close === close) active = undefined
      }
      active = { id, close }
      event.sender.once('destroyed', close)
      watcher.on('error', err => {
        logWarn('项目目录监听中断', { id, error: msg(err) })
        close()
        if (!event.sender.isDestroyed()) event.sender.send(EVT.projectDirty, id, true)
      })
      return ok(null)
    } catch (err) {
      logWarn('无法监听项目目录', { id, error: msg(err) })
      return fail(msg(err))
    }
  })
  // ---------------- 项目 ----------------
  handleIpc(CH.projectVisited, (_event,id:string)=>{
    const project=store.data.projects.find(p=>p.id===id)
    if(!project)return fail('项目不存在')
    project.lastOpenedAt=Date.now()
    store.save('cache')
    return ok(null)
  })
  handleIpc(CH.projectList, async () => {
    try {
      const list = [...store.data.projects]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        // 只读解析行业：不回写 db，避免启动时整库落盘
        .map((project) => ({ ...project, industry: resolveIndustry(project.industry) }))
      return ok(list)
    } catch (e) {
      return fail(`获取项目列表失败：${msg(e)}`)
    }
  })

  handleIpc(CH.projectGet, async (_e, args: { id: string }) => {
    try {
      const p = store.data.projects.find((x) => x.id === args?.id)
      if (!p) return fail('项目不存在')
      return ok({ ...p, industry: resolveIndustry(p.industry) })
    } catch (e) {
      return fail(`获取项目失败：${msg(e)}`)
    }
  })

  handleIpc(
    CH.projectCreate,
    async (
      e,
      args: {
        name: string
        rootPath?: string
        description?: string
        createFolders?: boolean
        /** 项目所属行业；缺省取设置里的 defaultIndustry（再缺省 brand）。 */
        industry?: Industry
      }
    ) => {
      try {
        const name = (args?.name ?? '').trim()
        let rootPath = (args?.rootPath ?? '').trim()
        if (!name) return fail('项目名称不能为空')
        const industry = resolveIndustry(args?.industry ?? store.data.settings.defaultIndustry)
        const standardFolders = standardFoldersFor(industry)
        // 没填工作目录：弹窗询问创建位置，再按项目名称自动建文件夹
        const createFolders = args.createFolders ?? !rootPath
        if (rootPath) {
          const rootError = validateProjectRoot(rootPath)
          if (rootError) return fail(rootError)
          if (!await confirmProjectPath(e, '将此目录绑定到新项目？', rootPath)) return ok(null)
        } else {
          const win = BrowserWindow.fromWebContents(e.sender)
          const defaultBase = await projectLocation().catch(()=>getDefaultProjectBaseDir())
          const askOptions: Electron.MessageBoxOptions = {
            type: 'question',
            title: '选择项目创建位置',
            message: `没有填写工作目录，将按项目名称自动创建文件夹「${name}」`,
            detail: `默认位置：${defaultBase}`,
            // 各平台统一使用系统「文档」目录，不再默认写软件安装目录
            buttons: ['使用默认项目位置', '选择其他位置…', '取消'],
            defaultId: 0,
            cancelId: 2,
            noLink: true
          }
          const { response } = win
            ? await dialog.showMessageBox(win, askOptions)
            : await dialog.showMessageBox(askOptions)
          // 用户取消：不创建项目，返回 null 让渲染端提示「已取消创建」而不是报错
          if (response === 2) return ok(null)
          let base = defaultBase
          if (response === 1) {
            const pickOptions: Electron.OpenDialogOptions = {
              title: '选择项目创建位置',
              properties: ['openDirectory', 'createDirectory'],
              defaultPath: defaultBase
            }
            const picked = win
              ? await dialog.showOpenDialog(win, pickOptions)
              : await dialog.showOpenDialog(pickOptions)
            if (picked.canceled || !picked.filePaths[0]) return ok(null)
            base = picked.filePaths[0]
          }
          // 项目名里的非法文件名字符替换为下划线，避免建目录失败
          const safeName = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '') || '未命名项目'
          if (hasReservedDeviceName(safeName)) return fail('项目名称是系统保留名称')
          rootPath = join(base, safeName)
          const rootError = validateProjectRoot(rootPath, true)
          if (rootError) return fail(rootError)
          if (overlappingProject(rootPath)) return fail('项目目录已绑定或与其他项目重叠')
          try {
            fs.mkdirSync(rootPath)
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
              return fail('同名目录已存在，请手动选择该目录或修改项目名称')
            }
            return fail(`创建项目目录失败：${msg(err)}`)
          }
        }
        if (!rootPath) return fail('源文件目录不能为空')
        if (!existsSync(rootPath) || !fs.statSync(rootPath).isDirectory()) {
          return fail('源文件目录不存在或不是目录')
        }
        // 拒绝把磁盘根目录 / 系统目录 / 用户主目录 / 软件或数据目录当作项目目录
        const rootError = validateProjectRoot(rootPath)
        if (rootError) return fail(rootError)
        if (overlappingProject(rootPath)) return fail('项目目录已绑定或与其他项目重叠')
        rootPath = resolve(rootPath)
        // 不再调用 icacls 递归放开 Everyone/Users 完全控制：
        // 项目默认建在「文档」下，由当前用户创建，天然可读写；靠 ACL 提权掩盖路径错误
        // 会永久破坏目标目录原有的 NTFS 权限（指向桌面 / 共享目录时尤其危险）。
        // 接管已有目录时默认只建索引，新建项目才默认补建标准目录。
        if (createFolders) {
          try {
            for (const folder of standardFolders) {
              const subdirectory = join(rootPath, folder)
              if (fs.lstatSync(subdirectory, { throwIfNoEntry: false }) &&
                  !isUnlinkedPath(subdirectory, 'directory')) {
                return fail(`标准文件夹 ${folder} 包含目录联接或与现有文件重名`)
              }
            }
            for (const folder of standardFolders) {
              ensureDirSync(join(rootPath, folder))
            }
          } catch (e) {
            return fail(`创建标准文件夹失败：${msg(e)}`)
          }
        }
        const project: Project = {
          id: nanoid(),
          name,
          rootPath,
          description: args?.description?.trim() || undefined,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          industry
        }
        store.data.projects.push(project)
        store.save()
        return ok(project)
      } catch (e) {
        return fail(`创建项目失败：${msg(e)}`)
      }
    }
  )

  handleIpc(CH.projectUpdate, async (e, args: { id: string; patch: Partial<Project> }) => {
    try {
      const p = store.data.projects.find((x) => x.id === args?.id)
      if (!p) return fail('项目不存在')
      const patch = args?.patch ?? {}
      const name = 'name' in patch ? (patch.name ?? '').trim() : p.name
      if (!name) return fail('项目名称不能为空')
      if ('rootPath' in patch) {
        const rootPath = (patch.rootPath ?? '').trim()
        if (!rootPath) return fail('源文件目录不能为空')
        if (relative(resolve(p.rootPath), resolve(rootPath)) !== '') {
          const initialRoot = p.rootPath
          const rootError = validateProjectRoot(rootPath)
          if (rootError) return fail(rootError)
          if (overlappingProject(rootPath, p.id)) return fail('项目目录已绑定或与其他项目重叠')
          if (!await confirmProjectPath(e, '更改项目绑定目录？', rootPath)) return fail('已取消操作')
          if (!store.data.projects.includes(p) || p.rootPath !== initialRoot) {
            return fail('项目目录已改变，请刷新后重试')
          }
          const changedRootError = validateProjectRoot(rootPath)
          if (changedRootError) return fail(changedRootError)
          if (overlappingProject(rootPath, p.id)) return fail('项目目录已绑定或与其他项目重叠')
          // 目录换了：关掉旧目录的属性监听，下次读取属性时会在新目录重新建立
          if (scanning.has(p.id)) return fail('项目正在扫描，请稍后更改目录')
          closePropertiesWatch(p.id)
          stopWatch(p.id)
          p.rootPath = resolve(rootPath)
        }
      }
      p.name = name
      if ('industry' in patch) {
        // 方向转换：只改行业标记，选片 / 资产等数据原样保留（切回即恢复）；
        // 标注按角色重新解释（roleBindings 随行业走），标准文件夹不回溯。
        p.industry = resolveIndustry(patch.industry)
        // isFinal 依赖行业 final 角色：转换后立即重算本项目文件，避免导出范围错位。
        const industry = p.industry
        const ids = finalLabelIds(industry)
        for (const f of store.data.files) {
          if (f.projectId !== p.id) continue
          f.isFinal = f.labelIds.some((labelId) => ids.has(labelId))
        }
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

  handleIpc(CH.projectRemove, async (e, args: { id: string; deleteFiles?: boolean }) => {
    try {
      const id = args?.id
      const p = store.data.projects.find((x) => x.id === id)
      if (!p) return fail('项目不存在')
      // 属性文件监听（哪怕改成轮询）没有保留的意义，先关掉：
      if (scanning.has(id)) return fail('项目正在扫描，请稍后删除项目')
      // 旧版原生监听会持有项目目录句柄，Windows 下会让回收站操作直接失败。
      // 删除磁盘文件：先做安全校验并移入回收站；失败时一条记录都不删，方便用户修正后重试
      if (args?.deleteFiles === true) {
        const rawRoot = (p.rootPath ?? '').trim()
        if (!rawRoot) return fail('项目目录为空，无法删除文件')
        const target = resolve(rawRoot)
        // 目标是磁盘根目录：删掉会波及整块磁盘
        if (target === parse(target).root) return fail('不能删除磁盘根目录')
        // 目标是软件安装目录：删掉会把软件本身一起移走
        if (target === resolve(getAppRootDir())) return fail('不能删除软件安装目录')
        if (overlappingProject(target, id)) return fail('该目录与其他项目重叠，请选择保留文件')
        if (existsSync(target)) {
          // 同样的安全边界：拒绝把系统目录 / 用户主目录 / 数据目录移入回收站
          const rootError = validateProjectRoot(target)
          if (rootError) return fail(rootError)
          if (!await confirmProjectPath(e, '将整个项目目录移入回收站？', target)) return fail('已取消操作')
          if (!store.data.projects.includes(p) || resolve(p.rootPath) !== target) {
            return fail('项目目录已改变，请刷新后重试')
          }
          const confirmedRootError = validateProjectRoot(target)
          if (confirmedRootError) return fail(confirmedRootError)
          if (overlappingProject(target, id)) return fail('该目录与其他项目重叠，请选择保留文件')
          if (scanning.has(id)) return fail('项目正在扫描，请稍后删除项目')
          closePropertiesWatch(id)
          stopWatch(id)
          try {
            // 移入系统回收站而非直接删除，用户可从回收站还原
            await shell.trashItem(target)
          } catch (e) {
            // 删除失败时不再用 icacls 递归提权后重试：那会永久改写目录 ACL。
            // 明确报错，让用户检查文件夹是否被占用 / 权限是否不足。
            logError('删除项目文件失败', { target, error: e })
            return fail(
              `删除项目文件失败：${msg(e)}。请确认文件夹未被其他程序占用，或先在资源管理器中关闭它`
            )
          }
        }
      }
      if (id) closePropertiesWatch(id)
      stopWatch(id)
      const fileIds = new Set(store.data.files.filter((f) => f.projectId === id).map((f) => f.id))
      for (const fid of fileIds) removeVersionsDir(fid)
      store.data.versions = store.data.versions.filter((v) => !fileIds.has(v.fileId))
      store.data.files = store.data.files.filter((f) => f.projectId !== id)
      store.data.categories = store.data.categories.filter((c) => c.projectId !== id)
      // 项目目录索引一并清理，避免残留指向不存在项目的目录记录
      store.data.directories = store.data.directories.filter((d) => d.projectId !== id)
      // 汇总文件夹属于项目：项目删除后一并清理，避免残留虚拟文件夹指向不存在的项目
      store.data.groups = store.data.groups.filter((g) => g.projectId !== id)
      store.data.projects = store.data.projects.filter((x) => x.id !== id)
      store.save()
      return ok(null)
    } catch (e) {
      return fail(`删除项目失败：${msg(e)}`)
    }
  })

  const scanning = new Map<string, Promise<unknown>>()
  const scanProject = async (
    e: IpcMainInvokeEvent, args: { id: string; automatic?: boolean; [editorIndex]?:string[] },
    imports?: Map<string, string>
  ) => {
    const startedAt = Date.now()
    try {
      const id = args?.id
      const p = store.data.projects.find((x) => x.id === id)
      if (!p) return fail('项目不存在')
      const rootPath = p.rootPath
      if (!existsSync(rootPath)) return fail('源文件目录不存在')

      const finalIds = finalLabelIds(projectIndustry(id))

      // O(1) upsert：一次性按 relativePath 建索引，循环内绝不再做线性 find
      const byRel = new Map<string, ProjectFile>()
      for (const f of store.data.files) {
        if (f.projectId === id) byRel.set(f.relativePath, f)
      }

      // 本轮扫描到的子目录索引（扫描结束后整体替换该项目的旧索引）
      const dirs: ProjectDirectory[] = []
      // 本轮磁盘上实际存在的 relativePath，用于收尾判断离线记录
      const scannedRels = new Set<string>()
      // 本轮读取失败的目录 / 文件：只要出现一次，就绝不把未扫到的文件标记为离线
      const scanErrors: string[] = []
      // 流式扫描状态：scanned 为累计已处理文件数
      let scanned = 0
      // 距上次进度推送后累计待推送的文件（时间节流，攒够间隔再发）
      let pending: ProjectFile[] = []
      let lastPushAt = 0
      // 距上次让出事件循环后已处理的文件数
      let sinceYield = 0

      const mode = currentMode(p)
      const classify = createClassifier(id, mode, store.data.categories)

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

      const invalidated: string[] = []
      /** 处理单个文件：异步 stat 后按 relativePath 做 O(1) upsert。 */
      const handleFile = async (full: string): Promise<void> => {
        const rel = toPosix(relative(rootPath, full))
        if (scannedRels.has(rel)) return

        let st: Stats
        try {
          st = await fs.promises.stat(full)
        } catch (err) {
          // 权限 / 网络盘抖动导致 stat 失败时记录下来：本次扫描不做离线判定
          scanErrors.push(full)
          logWarn('扫描文件失败', { file: full, error: msg(err) })
          return
        }
        if (!st.isFile()) return
        scannedRels.add(rel)

        const name = basename(full)
        const ext = extname(name).toLowerCase()
        // 扫描时顺带探测 CMYK / RGB（PDF 会解析内容流），让文件列表不用打开详情就能显示标签
        const prev = byRel.get(rel)
        // 后台补扫跳过未变文件，避免重复解析整库 AI/PDF 或覆盖已有分类。
        if (args.automatic && !imports?.has(rel) && prev && !prev.offline && prev.mtime === st.mtimeMs && prev.size === st.size &&
            (ext !== '.ai' || prev.aiColorRevision === 1)) return
        const colorMode = COLOR_MODE_EXTS.has(ext) ? await runMedia('color', full).catch(() => undefined) : undefined
        let record: ProjectFile
        if (prev) {
          // 内容变化（mtime 变了）时清掉旧缩略图，避免磁盘缓存一直显示旧图
          if (prev.mtime !== st.mtimeMs || prev.size !== st.size) {
            invalidated.push(prev.id)
            prev.thumbnailPath = undefined
            prev.thumbnailMtime = undefined
            prev.digest = undefined
            prev.digestMtime = undefined
            prev.exifMtime = undefined
            prev.phash = undefined
            prev.scores = undefined
          }
          // 保留 id / labelIds / currentVersionId / versionCount / thumbnailPath
          prev.projectId = id
          prev.name = name
          prev.relativePath = rel
          prev.ext = ext
          prev.size = st.size
          prev.mtime = st.mtimeMs
          // 文件重新出现：清除离线标记
          prev.offline = false
          if (colorMode || ext === '.ai') prev.colorMode = colorMode
          prev.isFinal = prev.labelIds.some((labelId) => finalIds.has(labelId))
          record = prev
        } else {
          record = {
            id: nanoid(),
            projectId: id,
            name,
            relativePath: rel,
            ext,
            categoryIds: [],
            labelIds: [],
            currentVersionId: null,
            versionCount: 0,
            isFinal: false,
            size: st.size,
            mtime: st.mtimeMs,
            ...(colorMode && colorMode !== 'UNKNOWN' ? { colorMode } : {})
          }
          store.data.files.push(record)
          byRel.set(rel, record)
        }

        if (fileTypeOf(ext).key === 'raw') record.isRawOriginal = true
        if (ext === '.ai') record.aiColorRevision = colorMode ? 1 : undefined
        const imported = imports?.get(rel)
        if (imported) {
          record.importCategory = imported
          imports?.delete(rel)
        }
        const targets = classify(record, record.importCategory)
        if (targets) {
          record.categoryIds = targets.map(c => c.id)
          record.categoryManual = false
        } else if (mode !== 'manual') {
          record.categoryManual = true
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
       * 跳过符号链接、隐藏项、依赖/版本库目录、系统垃圾文件，
       * 以及带 .designfm-export 标记的导出目录（导出包不进入文件库索引）。
       */
      const walk = async (dir: string): Promise<void> => {
        // 一键导出的产物目录：带隐藏标记文件，整棵子树直接跳过，不再递归读取
        if (existsSync(join(dir, EXPORT_MARKER_NAME))) return
        let entries: Dirent[]
        try {
          entries = await fs.promises.readdir(dir, { withFileTypes: true })
        } catch (err) {
          // 临时权限问题、网络盘 / NAS 闪断都会走到这里：记录后跳过，
          // 本次扫描结束时不再把未扫到的文件判定为「磁盘已删除」。
          scanErrors.push(dir)
          logWarn('扫描目录失败，本次跳过离线判定', { dir, error: msg(err) })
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
            // 先记录目录索引（含空文件夹），再递归进入
            const relDir = toPosix(relative(rootPath, full))
            if (relDir) dirs.push({ projectId: id, relativePath: relDir, name: basename(full) })
            await walk(full)
          } else if (ent.isFile()) {
            if (SKIP_FILE_NAMES.has(lower)) continue
            // 一键导出的 zip 与导出文件夹同级：若同名文件夹带导出标记，
            // 这个 zip 也是导出产物，不进入文件库索引。
            if (lower.endsWith('.zip')) {
              const sibling = full.slice(0, -4)
              if (existsSync(join(sibling, EXPORT_MARKER_NAME))) continue
            }
            await handleFile(full)
          }
        }
      }

      const changed=args[editorIndex]
      if(changed){
        for(const path of changed){
          const full=resolveProjectFile(rootPath,toPosix(relative(rootPath,path)))
          if(!full||!isProjectRegularFile(rootPath,full))return fail('编辑器文件已移走或不属于此项目')
          await handleFile(full)
        }
        if(scanErrors.length)return fail('读取编辑器文件失败')
        if(scanned){
          await removeThumbCache(invalidated)
          store.save()
        }
        return ok(null)
      }
      await walk(rootPath)
      if (args.automatic && !scanned && !scanErrors.length) {
        const previous = store.data.directories.filter(d => d.projectId === id)
        if (previous.length === dirs.length && previous.every((d, i) => d.relativePath === dirs[i].relativePath) &&
            ![...byRel.values()].some(f => !f.offline && !scannedRels.has(f.relativePath))) {
          return ok(computeStats(id))
        }
      }
      // 扫描结束强制 flush 剩余的节流进度
      await removeThumbCache(invalidated)
      pushProgress(true)

      // 扫描不完整（有目录 / 文件读取失败）时，绝不能把未扫到的记录当 stale 删除：
      // 只跳过本次离线判定，保留全部文件记录、版本快照和汇总文件夹引用。
      if (scanErrors.length > 0) {
        logWarn('扫描存在读取失败，已跳过离线标记与目录索引替换', {
          projectId: id,
          failed: scanErrors.length
        })
      } else {
        // 磁盘上找不到的文件只标记「离线」，不删除记录、不删除历史版本快照。
        // 用户把文件移走 / 网络盘未挂载时，恢复后下一次扫描会自动清除 offline 标记。
        const missing = [...byRel.values()].filter((f) => !scannedRels.has(f.relativePath))
        // 旧版本已经扫描进文件库的导出 zip：若同名导出文件夹带标记，说明是导出产物，
        // 直接从索引移除（不删磁盘文件），避免升级后仍残留导出包记录。
        // 后台检查只标记离线，不自动清理历史导出记录或版本。
        const exportZipIds = new Set<string>(args.automatic ? [] :
          missing
            .filter(
              (f) =>
                f.name.toLowerCase().endsWith('.zip') &&
                existsSync(
                  join(
                    rootPath,
                    f.name.slice(0, -4),
                    EXPORT_MARKER_NAME
                  )
                )
            )
            .map((f) => f.id)
        )
        if (exportZipIds.size > 0) {
          store.data.files = store.data.files.filter((f) => !exportZipIds.has(f.id))
          store.data.versions = store.data.versions.filter((v) => !exportZipIds.has(v.fileId))
          store.data.groups = store.data.groups.map((g) =>
            g.projectId === id
              ? { ...g, fileIds: g.fileIds.filter((fid) => !exportZipIds.has(fid)) }
              : g
          )
        }
        const missingRecords = missing.filter((f) => !exportZipIds.has(f.id))
        for (const f of missingRecords) f.offline = true
        if (missingRecords.length > 0) {
          logWarn('发现磁盘上暂时不存在的文件，已标记为离线', {
            projectId: id,
            count: missingRecords.length
          })
        }

        // 整体替换该项目的目录索引：扫描不到的旧目录自然被淘汰
        store.data.directories = [
          ...store.data.directories.filter((d) => d.projectId !== id),
          ...dirs
        ]
      }

      p.updatedAt = Date.now()
      // 摄影项目：先按现有 EXIF / mtime 归组场次，再后台解析 EXIF / pHash / 清晰度，
      // 解析完成后重排一次场次。整个过程不阻塞扫描返回，失败只记日志。
      if (resolveIndustry(p.industry) === 'photo') {
        try {
          rebuildSessions(id)
          void analyzeProject(id, undefined, false, (progress) => {
            if (!e.sender.isDestroyed()) e.sender.send(EVT.photoProgress, progress)
          })
            .catch((err: unknown) => logWarn('摄影元数据后台解析失败', { projectId: id, error: msg(err) }))
        } catch (err) {
          logWarn('摄影场次归组失败', { projectId: id, error: msg(err) })
        }
      }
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
  }

  // 导入与扫描共用项目锁。先等已有扫描结束，再复制并一次性入库，避免监听器扫到半成品。
  async function exclusive<T>(id: string, task: () => Promise<T>): Promise<T> {
    const pending = Promise.resolve().then(task)
    scanning.set(id, pending)
    try {
      return await pending
    } finally {
      scanning.delete(id)
    }
  }

  handleIpc(CH.projectScan, async (e, args: { id: string; automatic?: boolean; [editorIndex]?:string[] }) => {
    if(args?.[editorIndex])while(scanning.has(args.id))await scanning.get(args.id)
    if (scanning.has(args?.id)) return fail('当前项目正在扫描，请稍后重试')
    return exclusive(args?.id, () => scanProject(e, args))
  })
  handleIpc(CH.fileChooseImport, chooseImport)
  handleIpc(CH.fileImportExternal, async (e, args: unknown) => {
    const parsed = parseImportArgs(args)
    if ('error' in parsed) return fail(parsed.error)
    const { projectId: id, filePaths } = parsed
    while (scanning.has(id)) await scanning.get(id)
    return exclusive(id, async () => {
      try {
        const progress = (copied: number, indexing: boolean) => {
          if (!e.sender.isDestroyed()) e.sender.send(EVT.importProgress, id, copied, indexing)
        }
        const result = await copyExternal(id, filePaths, progress)
        if ('error' in result) return fail(result.error)
        const { categories, directories, failed } = result
        const imported = categories.size
        let scanError: string | undefined
        if (imported || directories) {
          progress(imported, true)
          const scan = await scanProject(e, { id, automatic: true }, categories)
          if (!scan.ok) scanError = scan.error
          else if (categories.size) scanError = '部分文件未能加入索引'
        }
        return ok({ imported, directories, failed, scanError })
      } catch (error) {
        logError('导入项目文件失败', { projectId: id, error: msg(error) })
        return fail('导入中断，请扫描文件变化以查看已复制的文件')
      }
    })
  })

  handleIpc(CH.projectStats, async (_e, args: { id: string }) => {
    try {
      if (!store.data.projects.some((x) => x.id === args?.id)) return fail('项目不存在')
      return ok(computeStats(args.id))
    } catch (e) {
      return fail(`获取项目统计失败：${msg(e)}`)
    }
  })

  // ---------------- 分类 ----------------
  handleIpc(CH.categoryPlan, async (_e, args: { projectId: string; mode?: unknown; apply?: boolean }) => {
    const project = store.data.projects.find(p => p.id === args?.projectId)
    if (!project) return fail('项目不存在')
    if (scanning.has(project.id)) return fail('项目正在扫描，请在扫描结束后设置分类')
    const apply = args.apply === true
    const mode = !apply && args.mode === undefined ? currentMode(project) : args.mode
    if (!isCategoryMode(mode)) return fail('分类方案无效')
    const plan = planCategories(project, store.data.categories, store.data.files, mode, apply)
    if (apply) store.save()
    return ok(plan)
  })

  handleIpc(CH.categoryList, async (_e, args: { projectId: string }) => {
    try {
      const list = store.data.categories
        .filter((c) => c.projectId === args?.projectId)
        .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'zh'))
      return ok(list)
    } catch (e) {
      return fail(`获取分类列表失败：${msg(e)}`)
    }
  })

  handleIpc(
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
        const cat: Category = {
          id: nanoid(),
          projectId,
          name,
          parentId,
          order,
          // 用户手动创建的分类：扫描时不会被文件夹自动分类覆盖
          kind: 'custom'
        }
        store.data.categories.push(cat)
        store.save()
        return ok(cat)
      } catch (e) {
        return fail(`创建分类失败：${msg(e)}`)
      }
    }
  )

  handleIpc(CH.categoryUpdate, async (_e, args: { id: string; patch: Partial<Category> }) => {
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

  handleIpc(CH.categoryRemove, async (_e, args: { id: string }) => {
    try {
      const c = store.data.categories.find((x) => x.id === args?.id)
      if (!c) return fail('分类不存在')
      const toDelete = new Set<string>([c.id])
      for (const d of collectDescendantIds(c.id)) toDelete.add(d)
      store.data.categories = store.data.categories.filter((x) => !toDelete.has(x.id))
      for (const f of store.data.files) {
        if (f.projectId !== c.projectId) continue
        const currentIds = Array.isArray(f.categoryIds) ? f.categoryIds : []
        const keptIds = currentIds.filter((cid) => !toDelete.has(cid))
        if (keptIds.length === currentIds.length) continue
        f.categoryIds = keptIds
        // 移除后没有其它分类：清掉手动标记，下一次扫描可以重新按文件夹自动分类
        if (keptIds.length === 0) f.categoryManual = false
      }
      store.save()
      return ok(null)
    } catch (e) {
      return fail(`删除分类失败：${msg(e)}`)
    }
  })
}
