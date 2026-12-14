// 2026-12-01 · 0.28.2 保护项目路径、定稿与历史版本。
import { handleIpc } from '@/util/ipc'
import { BrowserWindow, dialog, shell } from 'electron'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'path'
import { constants, copyFileSync } from 'fs'
import { registerThumbnailIpc, removeThumbCache } from './thumbnails'
import { nanoid } from 'nanoid'
import {
  copySync,
  ensureDirSync,
  existsSync,
  removeSync,
  renameSync,
  statSync
} from 'fs-extra'
import { CH } from '@shared/types'
import { ADOBE_DESIGN_EXTENSIONS } from '@shared/designDocuments'
import type {
  FileCopyMode,
  FileDeleteBlocked,
  FileVersion,
  IpcResult,
  ProjectFile
} from '@shared/types'
import { store } from '@/store'
import { hasRoleLabel, projectIndustry, roleLabelId } from '@/industry/roles'
import { toPosix } from '@/util/paths'
import {
  hasReservedDeviceName,
  isDangerousRealFile,
  regularImagePath,
  isProjectRegularFile,
  isRealPathInside,
  isUnlinkedPath,
  isValidFileId,
  resolveProjectFile,
  validateOutputDir
} from '@/util/security'
import { sha256File } from '@/util/fileDigest'
import { photoMime, photoUrl } from '@shared/photoSource'
import { lookupFileLinkUsage, registerAiLinkIpc } from '@/ai/links'
import { collapsePhotoPairs } from '@/photo/pairs'
import { approvedSnapshot, hasFinalLabel, versionSnapshotPath } from './approvedVersion'
import { registerCopyExternalIpc } from './copyExternal'

/** 内置「分支稿」标注的名称：branch 模式复制时自动打上该标注。 */
const BRANCH_LABEL_NAME = '分支稿'
/** 生成不重名文件名的最大尝试次数，防御异常情况下死循环。 */
const COPY_NAME_MAX_ATTEMPTS = 10000

/** 归一化扩展名：去空白、转小写、补前导点。 */
function normalizeExt(ext: string): string {
  const lower = (ext || '').trim().toLowerCase()
  if (!lower) return ''
  return lower.startsWith('.') ? lower : `.${lower}`
}

/** 根据 labelIds 重算 isFinal（是否含当前项目行业 final 角色的标注）。 */
function setFileLabels(file: ProjectFile, labels: string[], confirmFinal = false): void {
  const industry = projectIndustry(file.projectId)
  const isFinal = hasRoleLabel({ labelIds: labels, projectId: file.projectId }, 'final', industry)
  if (isFinal && (!hasFinalLabel(file) || confirmFinal)) {
    const root = rootOf(file)
    if (!root) throw new Error('项目目录不存在')
    const source = absOf(root, file)
    if (!isProjectRegularFile(root, source)) throw new Error('定稿必须是项目内的普通文件')
    const before = statSync(source)
    let digest = ''
    const version = createSnapshotVersion(file, source, '确认定稿', labels, (snapshot) => {
      digest = sha256File(snapshot)
      const after = statSync(source)
      if (before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
          before.size !== after.size || sha256File(source) !== digest) {
        throw new Error('工作文件在确认期间发生变化，请保存完成后再确认')
      }
    })
    file.approvedVersion = {
      versionId: version.id,
      sha256: digest,
      size: before.size,
      sourceMtime: before.mtimeMs,
      confirmedAt: Date.now()
    }
    file.size = before.size
    file.mtime = before.mtimeMs
    file.offline = false
  }
  file.labelIds = labels
  file.isFinal = isFinal
}

/**
 * 只保留真实存在的标注 id：渲染进程可以传任意字符串，写库前先与现有标注取交集，
 * 避免不存在 / 已删除的 id 污染索引，也让「按标注导出」的范围始终有意义。
 */
function sanitizeLabelIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const valid = new Set(store.data.labels.map((l) => l.id))
  const out: string[] = []
  for (const id of value) {
    if (typeof id !== 'string' || !valid.has(id) || out.includes(id)) continue
    out.push(id)
  }
  return out
}

/**
 * 校验并归一化分类 id 数组：只接受当前文件所属项目下真实存在的分类，逐个校验并去重。
 * 任何一个分类不存在 / 不属于该项目时返回 null（调用方统一回「分类不存在」）。
 */
function sanitizeCategoryIds(projectId: string, value: string[]): string[] | null {
  const out: string[] = []
  for (const id of value) {
    if (typeof id !== 'string') return null
    const cat = store.data.categories.find((c) => c.id === id)
    if (!cat || cat.projectId !== projectId) return null
    if (!out.includes(id)) out.push(id)
  }
  return out
}

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

function catchError(e: unknown, fallback: string): { ok: false; error: string } {
  return fail(e instanceof Error ? e.message : fallback)
}

// ---------------------------------------------------------------------
// 文件重命名 / 移动 / 删除 用到的工具函数
// ---------------------------------------------------------------------

/** 文件名中不允许出现的字符（Windows 命名规则）。 */
const ILLEGAL_NAME_PATTERN = /[<>:"/\\|?*\u0000-\u001f]/
/** 文件名长度上限（含扩展名），避免超出文件系统限制。 */
const MAX_FILE_NAME_LENGTH = 200

/** 文件所属项目根目录；项目不存在时返回 null。 */
function rootOf(file: ProjectFile): string | null {
  return store.getProjectRoot(file.projectId)
}

/** 文件在磁盘上的绝对路径；越界（含相对路径带 .. / 链接跳出项目根）时直接抛错。 */
function absOf(root: string, file: ProjectFile): string {
  const abs = resolveProjectFile(root, file.relativePath)
  if (!abs) throw new Error('文件路径不在项目目录内')
  return abs
}

/** 两个路径是否指向同一个文件（Windows 下大小写不敏感）。 */
function sameFile(a: string, b: string): boolean {
  try {
    const left = resolve(a)
    const right = resolve(b)
    return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
  } catch {
    return a === b
  }
}

/** 目标是否位于项目根目录内（含根目录自身）。 */
function isInsideRoot(root: string, target: string): boolean {
  try {
    const rel = relative(resolve(root), resolve(target))
    return !rel.startsWith('..') && !isAbsolute(rel)
  } catch {
    return false
  }
}

/** 项目内是否已有其它文件占用同一 relativePath（改名 / 移动时的唯一性校验）。 */
function hasPathConflict(projectId: string, relPath: string, excludeId: string): boolean {
  const target = toPosix(relPath)
  return store.data.files.some(
    (f) => f.id !== excludeId && f.projectId === projectId && toPosix(f.relativePath) === target
  )
}

/** 删除某文件的版本快照目录。 */
function removeVersionSnapshots(fileId: string): void {
  try {
    removeSync(join(store.getVersionsDir(), fileId))
  } catch {
    /* 快照目录删除失败忽略 */
  }
}

/**
 * 把当前工作文件复制成一份版本快照（versions/<fileId>/v<n><ext>），并更新索引计数。
 * snapshotPath 以「相对数据目录」的路径入库：迁移数据目录 / 重启后仍能按新目录解析。
 */
function createSnapshotVersion(
  file: ProjectFile,
  absPath: string,
  note?: string,
  labels = file.labelIds,
  validate?: (snapshot: string) => void
): FileVersion {
  if (!isValidFileId(file.id) || !isUnlinkedPath(store.getVersionsDir(), 'directory')) {
    throw new Error('版本快照目录无效')
  }
  const versions = store.data.versions.filter((v) => v.fileId === file.id)
  let versionNo = versions.reduce((m, v) => Math.max(m, v.versionNo), 0) + 1

  const snapDir = join(store.getVersionsDir(), file.id)
  ensureDirSync(snapDir)
  if (!isUnlinkedPath(snapDir, 'directory')) throw new Error('版本快照目录包含目录联接')
  const ext = extname(absPath)
  let snapshotAbs = join(snapDir, `v${versionNo}${ext}`)
  while (existsSync(snapshotAbs)) snapshotAbs = join(snapDir, `v${++versionNo}${ext}`)
  copyFileSync(absPath, snapshotAbs, constants.COPYFILE_EXCL)
  let size: number
  try {
    validate?.(snapshotAbs)
    size = statSync(snapshotAbs).size
  } catch (err) {
    removeSync(snapshotAbs)
    throw err
  }

  const version: FileVersion = {
    id: nanoid(),
    fileId: file.id,
    versionNo,
    snapshotPath: store.toDataRelative(snapshotAbs),
    labelIds: [...labels],
    note,
    size,
    createdAt: Date.now()
  }
  store.data.versions.push(version)
  file.versionCount = store.data.versions.filter((v) => v.fileId === file.id).length
  file.currentVersionId = version.id
  return version
}

export function registerFilesIpc(): void {
  // 链接图索引与「项目外链接 → 链接图」两个新通道一并从这里注册：
  // 删除保护也在本模块里查同一份索引，避免两处各建一套缓存。
  registerAiLinkIpc()
  registerCopyExternalIpc()

  handleIpc(
    CH.fileList,
    async (
      _e,
      args: { projectId: string; categoryId?: string | null; labelId?: string | null; search?: string }
    ) => {
      try {
        const { projectId, categoryId, labelId, search } = args
        let list = store.data.files.filter((f) => f.projectId === projectId)
        if (categoryId) list = list.filter((f) => f.categoryIds.includes(categoryId))
        if (labelId) list = list.filter((f) => f.labelIds.includes(labelId))
        if (search) {
          const q = search.toLowerCase()
          list = list.filter((f) => f.name.toLowerCase().includes(q))
        }
        // 摄影项目：同目录同名 RAW + JPG 只显示一次（以 JPG 作代表，附带 RAW id）。
        // 先做分类 / 标注 / 搜索过滤，避免把带标注的 RAW 也一起隐藏掉。
        if (projectIndustry(projectId) === 'photo') list = collapsePhotoPairs(list)
        list.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
        return { ok: true, data: list }
      } catch (e) {
        return catchError(e, '读取文件列表失败')
      }
    }
  )

  handleIpc(CH.fileGet, async (_e, args: { id: string }) => {
    try {
      const file = store.data.files.find((f) => f.id === args.id)
      if (!file) return fail('文件不存在')
      return { ok: true, data: file }
    } catch (e) {
      return catchError(e, '读取文件失败')
    }
  })

  handleIpc(
    CH.fileUpdate,
    async (_e, args: { id: string; patch: Partial<ProjectFile> }) => {
      try {
        const file = store.data.files.find((f) => f.id === args.id)
        if (!file) return fail('文件不存在')
        const { labelIds, categoryIds, categoryId, owners } = args.patch ?? {}
        // 新字段 categoryIds 优先；旧字段 categoryId 兼容为单元素数组（null = 不分类）
        let nextCategoryIds: string[] | undefined
        if (categoryIds !== undefined) {
          if (!Array.isArray(categoryIds)) return fail('分类参数无效')
          const ids = sanitizeCategoryIds(file.projectId, categoryIds)
          if (!ids) return fail('分类不存在')
          nextCategoryIds = ids
        } else if (categoryId !== undefined) {
          const ids = sanitizeCategoryIds(
            file.projectId,
            categoryId === null ? [] : [categoryId]
          )
          if (!ids) return fail('分类不存在')
          nextCategoryIds = ids
        }
        if (labelIds !== undefined) setFileLabels(file, sanitizeLabelIds(labelIds))
        if (nextCategoryIds !== undefined) {
          file.categoryIds = nextCategoryIds
          // 手动设置分类（含主动清空）：重新扫描时不再自动补回
          file.categoryManual = true
        }
        if (Array.isArray(owners)) file.owners = owners
        store.save()
        return { ok: true, data: file }
      } catch (e) {
        return catchError(e, '更新文件失败')
      }
    }
  )

  handleIpc(
    CH.fileSetLabels,
    async (_e, args: { id: string; labelIds: string[]; confirmFinal?: boolean }) => {
      try {
        const file = store.data.files.find((f) => f.id === args.id)
        if (!file) return fail('文件不存在')
        setFileLabels(file, sanitizeLabelIds(args.labelIds), args.confirmFinal === true)
        store.save()
        return { ok: true, data: file }
      } catch (e) {
        return catchError(e, '设置标注失败')
      }
    }
  )

  // 一次设置多个分类：空数组表示用户主动「不分类」，同样视为手动设置。
  handleIpc(
    CH.fileSetCategories,
    async (_e, args: { id: string; categoryIds: string[] }) => {
      try {
        const file = store.data.files.find((f) => f.id === args?.id)
        if (!file) return fail('文件不存在')
        if (!Array.isArray(args?.categoryIds)) return fail('分类参数无效')
        const ids = sanitizeCategoryIds(file.projectId, args.categoryIds)
        if (!ids) return fail('分类不存在')
        file.categoryIds = ids
        // 手动设置分类（含主动清空）：重新扫描时不再自动补回
        file.categoryManual = true
        store.save()
        return { ok: true, data: file }
      } catch (e) {
        return catchError(e, '设置分类失败')
      }
    }
  )

  // 旧版单分类通道：保留兼容，内部按「单元素数组 / 空数组」走与多分类相同的校验与写入。
  handleIpc(
    CH.fileSetCategory,
    async (_e, args: { id: string; categoryId: string | null }) => {
      try {
        const file = store.data.files.find((f) => f.id === args?.id)
        if (!file) return fail('文件不存在')
        const categoryId = args?.categoryId ?? null
        const ids = sanitizeCategoryIds(file.projectId, categoryId === null ? [] : [categoryId])
        if (!ids) return fail('分类不存在')
        file.categoryIds = ids
        // 手动设置分类（含主动清空）：重新扫描时不再自动补回
        file.categoryManual = true
        store.save()
        return { ok: true, data: file }
      } catch (e) {
        return catchError(e, '设置分类失败')
      }
    }
  )

  handleIpc(
    CH.fileCreateVersion,
    async (_e, args: { id: string; note?: string }) => {
      try {
        const file = store.data.files.find((f) => f.id === args.id)
        if (!file) return fail('文件不存在')
        const root = store.getProjectRoot(file.projectId)
        if (!root) return fail('项目目录不存在')
        const abs = absOf(root, file)
        if (!existsSync(abs)) return fail('源文件不存在')

        const version = createSnapshotVersion(file, abs, args.note)
        store.save()
        return { ok: true, data: version }
      } catch (e) {
        return catchError(e, '创建版本失败')
      }
    }
  )

  handleIpc(CH.fileListVersions, async (_e, args: { id: string }) => {
    try {
      const versions = store.data.versions
        .filter((v) => v.fileId === args.id)
        .sort((a, b) => b.versionNo - a.versionNo)
      return { ok: true, data: versions }
    } catch (e) {
      return catchError(e, '读取版本列表失败')
    }
  })

  handleIpc(
    CH.fileRestoreVersion,
    async (_e, args: { fileId: string; versionId: string }) => {
      try {
        const file = store.data.files.find((f) => f.id === args.fileId)
        if (!file) return fail('文件不存在')
        const version = store.data.versions.find(
          (v) => v.id === args.versionId && v.fileId === args.fileId
        )
        if (!version) return fail('版本不存在')
        const root = store.getProjectRoot(file.projectId)
        if (!root) return fail('项目目录不存在')
        const abs = absOf(root, file)

        // 快照路径存的是相对数据目录的路径：先解析成绝对路径，再校验确实落在 versions 目录内
        const snapshotAbs = file.approvedVersion?.versionId === version.id
          ? approvedSnapshot(file)
          : versionSnapshotPath(file, version)
        if (!snapshotAbs) return fail('版本快照文件缺失、路径无效或已被修改')

        // 覆盖工作文件前先留一份自动备份：还原后仍可再撤回这次操作
        if (existsSync(abs)) {
          try {
            createSnapshotVersion(file, abs, '还原前自动备份')
          } catch (e) {
            return fail(
              `还原前自动备份失败，已取消还原：${e instanceof Error ? e.message : String(e)}`
            )
          }
        }

        const temporary = join(dirname(abs), `.${nanoid()}.restore`)
        try {
          copyFileSync(snapshotAbs, temporary, constants.COPYFILE_EXCL)
          if (file.approvedVersion?.versionId === version.id &&
              sha256File(temporary) !== file.approvedVersion.sha256) {
            throw new Error('定稿快照在还原期间变化')
          }
          renameSync(temporary, abs)
        } finally {
          removeSync(temporary)
        }
        const st = statSync(abs)
        file.mtime = st.mtimeMs
        file.size = st.size
        if (file.approvedVersion?.versionId === version.id) file.approvedVersion.sourceMtime = st.mtimeMs
        await removeThumbCache([file.id])
        file.thumbnailPath = undefined
        file.currentVersionId = version.id
        file.offline = false
        store.save()
        return { ok: true, data: file }
      } catch (e) {
        return catchError(e, '还原版本失败')
      }
    }
  )

  handleIpc(CH.fileReveal, async (_e, args: { id: string }) => {
    try {
      const file = store.data.files.find((f) => f.id === args.id)
      if (!file) return fail('文件不存在')
      const root = store.getProjectRoot(file.projectId)
      if (!root) return fail('项目目录不存在')
      shell.showItemInFolder(absOf(root, file))
      return { ok: true, data: null }
    } catch (e) {
      return catchError(e, '定位文件失败')
    }
  })

  // 用系统默认程序打开文件（.ai 交给 Illustrator、.jpg 交给看图软件等）。
  // shell.openPath 的返回值为空字符串表示成功，非空则是系统给出的失败说明。
  handleIpc(CH.fileOpen, async (_e, args: { id: string }) => {
    try {
      const file = store.data.files.find((f) => f.id === args.id)
      if (!file) return fail('文件不存在')
      const root = store.getProjectRoot(file.projectId)
      if (!root) return fail('项目目录不存在')
      const absPath = absOf(root, file)
      // 先自行判断磁盘上是否存在：shell.openPath 对缺失文件只回一个系统英文错误，
      // 这里直接给出可读的中文提示。
      if (!existsSync(absPath)) return fail('文件不存在')
      // 项目目录里可能有客户发来的 .exe/.lnk/.bat，双击不应用系统程序执行；
      // 同时检查 realpath，防止「.txt 符号链接 → .exe」绕过扩展名判断。
      if (isDangerousRealFile(absPath)) {
        return fail('该类型文件不能直接用系统程序打开，请使用「打开文件位置」')
      }
      const err = await shell.openPath(absPath)
      if (err) return fail(err)
      return { ok: true, data: null }
    } catch (e) {
      return catchError(e, '打开文件失败')
    }
  })

  handleIpc(CH.fileImportAdobe, async (event, args: { id: string }): Promise<IpcResult<string | null>> => {
    try {
      const file = store.data.files.find(item => item.id === args?.id)
      const root = file && store.getProjectRoot(file.projectId)
      if (!file || !root) return fail('项目文件不存在')
      const source = absOf(root, file)
      const extension = extname(source).toLowerCase()
      if (!ADOBE_DESIGN_EXTENSIONS.includes(extension) || !isProjectRegularFile(root, source)) {
        return fail('请选择项目内的 AI、PSD 或 PSB 普通文件')
      }
      const outputExtension = extension === '.ai' ? 'lxvt' : 'lxpx'
      const parent = BrowserWindow.fromWebContents(event.sender)
      const options = {
        title: '导入可编辑源稿',
        defaultPath: join(dirname(source), basename(source, extname(source)) + '.' + outputExtension),
        filters: [{ name: '灵析源稿', extensions: [outputExtension] }]
      }
      const selection = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options)
      if (selection.canceled || !selection.filePath) return { ok: true, data: null }
      if (!isProjectRegularFile(root, source)) return fail('源稿已移动或不再属于项目')
      const destination = extname(selection.filePath) ? selection.filePath : selection.filePath + '.' + outputExtension
      if (extname(destination).toLowerCase() !== '.' + outputExtension) return fail('请选择有效的灵析源稿后缀')
      const directoryError = validateOutputDir(dirname(destination))
      if (directoryError) return fail(directoryError)
      if (extension === '.ai') {
        const { importIllustratorEditable } = await import('../designDocuments/illustratorImport')
        await importIllustratorEditable(source, destination)
      } else {
        const { importPhotoshopEditable } = await import('../designDocuments/photoshopImport')
        await importPhotoshopEditable(source, destination)
      }
      return { ok: true, data: destination }
    } catch (error) {
      return catchError(error, '导入 Adobe 源稿失败')
    }
  })

  // 原位置复制一份并加上版本号 / 分支后缀。
  // version: <base>_v<n><ext>（n 从 2 起）；branch: <base>_分支<n><ext>（n 从 1 起）。
  // 新文件落在源文件同目录，磁盘已存在或 db 里已有同 relativePath 都视为冲突，序号递增。
  handleIpc(
    CH.fileCopy,
    async (_e, args: { id: string; mode: FileCopyMode }) => {
      try {
        const file = store.data.files.find((f) => f.id === args.id)
        if (!file) return fail('文件不存在')
        const root = store.getProjectRoot(file.projectId)
        if (!root) return fail('项目目录不存在')
        const srcAbs = absOf(root, file)
        if (!existsSync(srcAbs)) return fail('源文件不存在')

        const mode: FileCopyMode = args.mode === 'branch' ? 'branch' : 'version'
        // relativePath 以正斜杠存储，path 的 dirname/basename 对正斜杠同样有效
        const relDir = dirname(file.relativePath)
        const diskExt = extname(file.relativePath)
        const ext = file.ext || diskExt
        const base = basename(file.relativePath, diskExt)

        let newName = ''
        let newRel = ''
        let newAbs = ''
        let seq = mode === 'branch' ? 1 : 2
        let settled = false
        for (let attempt = 0; attempt < COPY_NAME_MAX_ATTEMPTS; attempt++, seq++) {
          const suffix = mode === 'branch' ? `_分支${seq}` : `_v${seq}`
          newName = `${base}${suffix}${ext}`
          newAbs = join(root, relDir === '.' ? newName : join(relDir, newName))
          newRel = toPosix(relative(root, newAbs))
          const inDb = store.data.files.some(
            (f) => f.projectId === file.projectId && toPosix(f.relativePath) === newRel
          )
          if (!inDb && !existsSync(newAbs)) {
            settled = true
            break
          }
        }
        if (!settled) return fail('生成新文件名失败：同名文件过多')
        // 目标路径同样要走安全解析：父子目录联接 / 畸形 relativePath 都不能跳出项目根
        if (!resolveProjectFile(root, newRel)) return fail('新文件路径不在项目目录内')

        copySync(srcAbs, newAbs)
        const st = statSync(newAbs)

        // 复制体视为「工作副本」：剔除当前行业 final 标注后再继承其余标注；
        // branch 模式额外补上内置「分支稿」标注（去重）。
        const finalLabelId = roleLabelId('final', projectIndustry(file.projectId))
        const labelIds = file.labelIds.filter((id) => id !== finalLabelId)
        if (mode === 'branch') {
          const branchLabel = store.data.labels.find((l) => l.name === BRANCH_LABEL_NAME)
          if (branchLabel && !labelIds.includes(branchLabel.id)) labelIds.push(branchLabel.id)
        }

        const copy: ProjectFile = {
          id: nanoid(),
          projectId: file.projectId,
          name: newName,
          relativePath: newRel,
          ext,
          // 一个文件可属于多个分类：复制体完整继承源文件的分类数组
          categoryIds: [...file.categoryIds],
          // 手动分类随复制体保留；自动分类的新副本仍可被扫描按规则重算
          categoryManual: file.categoryManual,
          labelIds,
          owners: file.owners ? [...file.owners] : undefined,
          versionCount: 0,
          currentVersionId: null,
          isFinal: false,
          size: st.size,
          mtime: st.mtimeMs,
          // 记录母本与关系：文件库详情据此展示版本副本 / 分支家族（无需额外 IPC）。
          originFileId: file.id,
          relationKind: mode
        }

        // 缩略图是可选缓存：存在就顺手复制，失败不影响复制结果
        try {
          const thumbsDir = store.getThumbsDir()
          const srcThumb = join(thumbsDir, `${file.id}.png`)
          if (existsSync(srcThumb)) copySync(srcThumb, join(thumbsDir, `${copy.id}.png`))
        } catch {
          // 忽略缩略图复制失败
        }

        store.data.files.push(copy)
        store.save()
        return { ok: true, data: copy }
      } catch (e) {
        return catchError(e, '复制文件失败')
      }
    }
  )

  // 重命名：只改文件名、留在原目录；新名称不带扩展名时自动沿用原扩展名。
  // 项目内唯一性同时校验磁盘与 db，避免出现两条同 relativePath 的记录。
  handleIpc(CH.fileRename, async (_e, args: { id: string; name: string }) => {
    try {
      const file = store.data.files.find((f) => f.id === args?.id)
      if (!file) return fail('文件不存在')
      const root = rootOf(file)
      if (!root) return fail('项目目录不存在')

      const raw = typeof args?.name === 'string' ? args.name.trim() : ''
      if (!raw) return fail('文件名不能为空')
      if (ILLEGAL_NAME_PATTERN.test(raw)) return fail('文件名不能包含 \\ / : * ? " < > | 等字符')
      if (hasReservedDeviceName(raw)) {
        return fail('文件名不能使用 Windows 保留名称（CON / PRN / AUX / NUL / COM1-9 / LPT1-9）')
      }
      if (/[. ]$/.test(raw)) return fail('文件名不能以空格或点结尾')
      if (raw.length > MAX_FILE_NAME_LENGTH) {
        return fail(`文件名不能超过 ${MAX_FILE_NAME_LENGTH} 个字符`)
      }

      const oldAbs = absOf(root, file)
      if (!existsSync(oldAbs)) return fail('源文件不存在，可能已在磁盘上被移动或删除')

      const oldExt = file.ext || extname(file.relativePath)
      const newName = extname(raw) ? raw : `${raw}${oldExt}`
      const relDir = dirname(file.relativePath)
      const targetAbs = join(root, relDir === '.' ? newName : join(relDir, newName))
      const newRel = toPosix(relative(root, targetAbs))
      if (!resolveProjectFile(root, newRel)) return fail('文件名不合法')

      if (newRel === toPosix(file.relativePath)) return { ok: true, data: file }
      if (hasPathConflict(file.projectId, newRel, file.id)) {
        return fail('项目里已存在同路径的文件')
      }
      if (existsSync(targetAbs) && !sameFile(oldAbs, targetAbs)) {
        return fail('该目录下已存在同名文件')
      }

      if (sameFile(oldAbs, targetAbs)) {
        // 仅大小写不同：Windows 上直接 rename 会失败，先改成临时名再改成目标名
        const tmp = `${oldAbs}.dfm-renaming-${Date.now()}`
        renameSync(oldAbs, tmp)
        renameSync(tmp, targetAbs)
      } else {
        renameSync(oldAbs, targetAbs)
      }

      file.name = newName
      file.relativePath = newRel
      file.ext = normalizeExt(extname(newName)) || file.ext
      store.save()
      return { ok: true, data: file }
    } catch (e) {
      return catchError(e, '重命名文件失败')
    }
  })

  // 移动：把文件移动到项目目录内的另一个文件夹。
  // targetDir 缺省时弹出目录选择；返回 null 表示用户取消。
  handleIpc(CH.fileMove, async (e, args: { id: string; targetDir?: string }) => {
    try {
      const file = store.data.files.find((f) => f.id === args?.id)
      if (!file) return fail('文件不存在')
      const root = rootOf(file)
      if (!root) return fail('项目目录不存在')

      const oldAbs = absOf(root, file)
      if (!existsSync(oldAbs)) return fail('源文件不存在，可能已在磁盘上被移动或删除')

      let targetDir = typeof args?.targetDir === 'string' ? args.targetDir.trim() : ''
      if (!targetDir) {
        const win = BrowserWindow.fromWebContents(e.sender)
        const options: Electron.OpenDialogOptions = {
          title: '移动文件到…',
          defaultPath: dirname(oldAbs),
          properties: ['openDirectory', 'createDirectory']
        }
        const r = win
          ? await dialog.showOpenDialog(win, options)
          : await dialog.showOpenDialog(options)
        if (r.canceled || !r.filePaths[0]) return { ok: true, data: null }
        targetDir = r.filePaths[0]
      }

      if (!isInsideRoot(root, targetDir)) return fail('只能移动到项目目录内')
      let isDirectory = false
      try {
        isDirectory = statSync(targetDir).isDirectory()
      } catch {
        isDirectory = false
      }
      if (!isDirectory) return fail('目标文件夹不存在')
      // 目标目录必须是项目根内的真实目录：项目里的目录联接（junction）会指向项目外
      if (!isRealPathInside(root, targetDir)) return fail('目标文件夹不在项目目录内（不支持链接目录）')

      const targetAbs = join(targetDir, file.name)
      const newRel = toPosix(relative(root, targetAbs))
      if (!resolveProjectFile(root, newRel)) return fail('移动目标路径不合法')
      if (newRel === toPosix(file.relativePath)) return { ok: true, data: file }
      if (hasPathConflict(file.projectId, newRel, file.id)) {
        return fail('项目里已存在同路径的文件')
      }
      if (existsSync(targetAbs)) return fail('目标文件夹里已存在同名文件')

      try {
        renameSync(oldAbs, targetAbs)
      } catch (err) {
        // 跨盘 / 挂载点（EXDEV）：rename 不能跨卷，退化为复制 + 删除源文件；
        // 其它错误（权限、目标被占用等）照常抛出，交给外层给出中文提示。
        if ((err as NodeJS.ErrnoException)?.code === 'EXDEV') {
          copySync(oldAbs, targetAbs)
          removeSync(oldAbs)
        } else {
          throw err
        }
      }
      file.relativePath = newRel
      store.save()
      return { ok: true, data: file }
    } catch (e) {
      return catchError(e, '移动文件失败')
    }
  })

  // 删除：磁盘文件移入系统回收站（可从回收站还原），同时清理索引、版本快照、
  // 缩略图缓存和汇总文件夹里的引用。
  // 删除保护：被任何 .ai 链接引用时默认拒绝，只返回使用方；force=true 才真正删除。
  // .ai 自身不是「被引用方」，不做链接检查（避免 .ai 之间互相引用时无法清理）。
  handleIpc(
    CH.fileDelete,
    async (
      _e,
      args: { id: string; force?: boolean }
    ): Promise<IpcResult<FileDeleteBlocked | null>> => {
      try {
        const file = store.data.files.find((f) => f.id === args?.id)
        if (!file) return fail('文件不存在')
        const force = args?.force === true
        // 原片保护：RAW 或手工标记的原片删除需二次确认（渲染端收到 rawOriginal 后重试 force）
        if (!force && file.isRawOriginal) {
          return {
            ok: false,
            error: '这是原片（RAW / 已标记原片），删除后无法从软件恢复，请再次确认',
            data: { usages: [], rawOriginal: true }
          }
        }
        const ext = normalizeExt(file.ext || extname(file.relativePath))
        if (!force && ext !== '.ai') {
          let usages: FileDeleteBlocked['usages']
          try {
            // 复用链接索引：命中内存 / 单文件缓存时只做 stat，不会重新解析全部 .ai
            usages = await lookupFileLinkUsage(file.projectId, file.id)
          } catch (e) {
            // 校验失败时宁可不删：避免把仍被引用的素材移入回收站
            return fail(
              `无法校验 AI 链接引用，已取消删除：${e instanceof Error ? e.message : String(e)}`
            )
          }
          if (usages.length > 0) {
            return {
              ok: false,
              error: `该文件仍被 ${usages.length} 个 AI 文件使用`,
              data: { usages }
            }
          }
        }

        const root = rootOf(file)
        const abs = root ? absOf(root, file) : ''
        if (abs && existsSync(abs)) {
          try {
            await shell.trashItem(abs)
          } catch (e) {
            return fail(`移入回收站失败：${e instanceof Error ? e.message : String(e)}`)
          }
        }

        removeVersionSnapshots(file.id)
        await removeThumbCache([file.id])
        store.data.files = store.data.files.filter((f) => f.id !== file.id)
        store.data.versions = store.data.versions.filter((v) => v.fileId !== file.id)
        store.data.groups = store.data.groups.map((g) =>
          g.fileIds.includes(file.id)
            ? { ...g, fileIds: g.fileIds.filter((id) => id !== file.id) }
            : g
        )
        store.save()
        return { ok: true, data: null }
      } catch (e) {
        return catchError(e, '删除文件失败')
      }
    }
  )

  registerThumbnailIpc()

  // 选片台按 id 取得本机原图地址，仅在实际显示时读取。
  handleIpc(CH.filePreview, async (_e, args: { id?: string }) => {
    try {
      const fileId = typeof args?.id === 'string' ? args.id : ''
      if (!isValidFileId(fileId)) return fail('文件 id 无效')
      const file = store.data.files.find((f) => f.id === fileId)
      if (!file) return fail('文件不存在或已被删除')
      if (file.offline) return fail('文件当前离线，无法预览')
      const root = rootOf(file)
      if (!root) return fail('项目目录不存在')
      const abs = await regularImagePath(root, file.relativePath)
      if (!abs) return fail('源文件不存在或不在项目目录内')
      if (!photoMime(extname(abs))) return fail('不支持的图片格式')
      return { ok: true as const, data: { url: photoUrl(file) } }
    } catch (e) {
      return catchError(e, '生成预览图失败')
    }
  })

  // 读取项目的目录索引（扫描时记录了含空文件夹在内的全部子目录）。
  handleIpc(CH.fileDirs, async (_e, args: { projectId: string }) => {
    try {
      const projectId = args?.projectId
      if (!store.data.projects.some((p) => p.id === projectId)) return fail('项目不存在')
      const list = store.data.directories
        .filter((d) => d.projectId === projectId)
        .sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'zh-CN'))
      return { ok: true, data: list }
    } catch (e) {
      return catchError(e, '读取项目目录失败')
    }
  })

  // 在系统资源管理器中打开项目根目录。
  handleIpc(CH.fileOpenProjectDir, async (_e, args: { projectId: string }) => {
    try {
      const projectId = args?.projectId
      const p = store.data.projects.find((x) => x.id === projectId)
      if (!p) return fail('项目不存在')
      if (!existsSync(p.rootPath)) return fail('项目目录不存在')
      const err = await shell.openPath(p.rootPath)
      if (err) return fail(err)
      return { ok: true, data: null }
    } catch (e) {
      return catchError(e, '打开项目目录失败')
    }
  })
}
