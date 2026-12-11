// 2026-12-01 · 0.28.2 保护项目路径、定稿与历史版本。
import { handleIpc } from '@/util/ipc'
import { BrowserWindow, dialog, nativeImage, shell } from 'electron'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'path'
import { constants, copyFileSync } from 'fs'
import { nanoid } from 'nanoid'
import {
  copySync,
  ensureDirSync,
  existsSync,
  readFileSync,
  readdirSync,
  removeSync,
  renameSync,
  statSync,
  writeFileSync
} from 'fs-extra'
import { CH } from '@shared/types'
import { ADOBE_DESIGN_EXTENSIONS } from '@shared/designDocuments'
import type {
  FileCopyMode,
  FileDeleteBlocked,
  FileVersion,
  IpcResult,
  ProjectFile,
  ThumbResult
} from '@shared/types'
import { store } from '@/store'
import { hasRoleLabel, projectIndustry, roleLabelId } from '@/industry/roles'
import { toPosix } from '@/util/paths'
import {
  hasReservedDeviceName,
  isDangerousRealFile,
  isPathInside,
  isProjectRegularFile,
  isRealPathInside,
  isUnlinkedPath,
  isValidFileId,
  resolveProjectFile,
  validateOutputDir
} from '@/util/security'
import { sha256File } from '@/util/fileDigest'
import { encodeJpeg } from '@/media/encode'
import { lookupFileLinkUsage, registerAiLinkIpc } from '@/ai/links'
import { collapsePhotoPairs } from '@/photo/pairs'
import { approvedSnapshot, hasFinalLabel, versionSnapshotPath } from './approvedVersion'
import { registerCopyExternalIpc } from './copyExternal'

/** 内置「分支稿」标注的名称：branch 模式复制时自动打上该标注。 */
const BRANCH_LABEL_NAME = '分支稿'
/** 生成不重名文件名的最大尝试次数，防御异常情况下死循环。 */
const COPY_NAME_MAX_ATTEMPTS = 10000

/** 主进程可直接用 nativeImage 缩放的图片扩展名（PSD / PDF / TIFF 等交给渲染端处理）。 */
const NATIVE_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp'])
/** 主进程缩略图的目标宽度（nativeImage 保持宽高比）。 */
const IMAGE_THUMB_WIDTH = 400

/** 归一化扩展名：去空白、转小写、补前导点。 */
function normalizeExt(ext: string): string {
  const lower = (ext || '').trim().toLowerCase()
  if (!lower) return ''
  return lower.startsWith('.') ? lower : `.${lower}`
}

/** 主进程不支持的格式统一回 unsupported，交给渲染端自行栅格化。 */
function unsupported(): { ok: true; data: ThumbResult } {
  return { ok: true, data: { unsupported: true } }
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

/** 删除某文件的缩略图缓存（原图缩略图 + 各尺寸小图）。 */
export function removeThumbCache(fileId: string): void {
  if (!isValidFileId(fileId)) return
  try {
    const dir = store.getThumbsDir()
    if (!existsSync(dir)) return
    for (const name of readdirSync(dir)) {
      if (name === `${fileId}.png` || name.startsWith(`${fileId}@`)) {
        removeSync(join(dir, name))
      }
    }
  } catch {
    /* 缩略图只是缓存：删除失败忽略 */
  }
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
        removeThumbCache(file.id)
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
          categoryManual: file.categoryManual === true ? true : undefined,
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
        removeThumbCache(file.id)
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

  // 读取已落盘的缩略图：优先 file.thumbnailPath，其次约定命名 thumbs/<id>.png。
  // 两者都没有则返回空 dataUrl，让渲染端决定是否现渲染。
  handleIpc(CH.fileThumbDataUrl, async (_e, args: { id: string }) => {
    try {
      const file = store.data.files.find((f) => f.id === args.id)
      if (!file) return fail('文件不存在')
      // 缩略图按源文件 mtime 失效：扫描后文件被改动过就忽略旧缓存（绝不返回旧图），
      // 由渲染端 / 下次 photo:analyze 重新生成；旧数据没有 thumbnailMtime 时按未标记处理。
      if (file.thumbnailMtime !== undefined && file.thumbnailMtime !== file.mtime) {
        return { ok: true, data: { dataUrl: '' } }
      }
      const thumbsDir = store.getThumbsDir()
      const candidates: string[] = []
      // 索引里存的是相对数据目录的路径，读取前先解析；旧数据（绝对路径）也兼容
      if (file.thumbnailPath) candidates.push(store.resolveDataPath(file.thumbnailPath))
      candidates.push(join(thumbsDir, `${args.id}.png`))
      for (const p of candidates) {
        // 只认 thumbs 目录内的文件：越界（被篡改 / 手工编辑过 db）直接跳过
        if (!isPathInside(thumbsDir, p)) continue
        if (!existsSync(p)) continue
        const buf = readFileSync(p)
        return { ok: true, data: { dataUrl: `data:image/png;base64,${buf.toString('base64')}` } }
      }
      return { ok: true, data: { dataUrl: '' } }
    } catch (e) {
      return catchError(e, '读取缩略图失败')
    }
  })

  // 选片台全屏预览：按长边 2000 转成 JPEG（canvas 重绘，天然剥离 EXIF/GPS）。
  // 不写缓存：单张按需生成，避免为整项目预生成大图占用数据目录。
  handleIpc(CH.filePreview, async (_e, args: { id?: string }) => {
    try {
      const fileId = typeof args?.id === 'string' ? args.id : ''
      if (!isValidFileId(fileId)) return fail('文件 id 无效')
      const file = store.data.files.find((f) => f.id === fileId)
      if (!file) return fail('文件不存在或已被删除')
      if (file.offline) return fail('文件当前离线，无法预览')
      const root = rootOf(file)
      if (!root) return fail('项目目录不存在')
      const abs = absOf(root, file)
      if (!existsSync(abs)) return fail('源文件不存在')
      if (!isProjectRegularFile(root, abs)) return fail('源文件不是项目内的普通文件')
      const image = await encodeJpeg({ srcPath: abs, longEdge: 2000, quality: 80 })
      return {
        ok: true as const,
        data: {
          dataUrl: `data:image/jpeg;base64,${image.buffer.toString('base64')}`,
          width: image.width,
          height: image.height
        }
      }
    } catch (e) {
      return catchError(e, '生成预览图失败')
    }
  })

  // 主进程缩略图：直接用 nativeImage 读原图并缩放，只把很小的 PNG dataUrl 传给渲染进程，
  // 避免整张原图（可能几十 MB）跨 IPC 传输后在渲染进程里再解码。
  // 快速路径：缩略图已落盘时直接读 PNG，跳过原图解码 + 缩放。
  handleIpc(CH.imageThumb, async (_e, args: { id: string }) => {
    try {
      const fileId = typeof args?.id === 'string' ? args.id : ''
      // id 参与缓存文件名：先过白名单，避免 ../../x 之类的路径穿越
      if (!isValidFileId(fileId)) return unsupported()
      const file = store.data.files.find((f) => f.id === fileId)
      if (!file) return unsupported()
      const ext = normalizeExt(file.ext || extname(file.relativePath))
      if (!NATIVE_IMAGE_EXTENSIONS.has(ext)) return unsupported()

      const cachedPath = join(store.getThumbsDir(), `${fileId}.png`)
      // 缓存按源文件 mtime 失效：文件被改动过时忽略旧 PNG，从原图重新生成并覆盖，
      // 避免文件库 / 选片台继续显示旧图；旧数据没有 thumbnailMtime 时保持兼容。
      const thumbStale =
        file.thumbnailMtime !== undefined && file.thumbnailMtime !== file.mtime
      if (!thumbStale && existsSync(cachedPath)) {
        try {
          const buf = readFileSync(cachedPath)
          if (buf.length > 0) {
            return { ok: true, data: { dataUrl: `data:image/png;base64,${buf.toString('base64')}` } }
          }
        } catch {
          // 缓存读失败：回落到解码原图重新生成
        }
      }

      const root = store.getProjectRoot(file.projectId)
      if (!root) return unsupported()
      const absPath = absOf(root, file)
      if (!existsSync(absPath)) return unsupported()

      const img = nativeImage.createFromPath(absPath)
      if (img.isEmpty()) return unsupported()
      // resize 只给 width，Electron 自动按宽高比缩放
      const resized = img.resize({ width: IMAGE_THUMB_WIDTH, quality: 'good' })
      if (resized.isEmpty()) return unsupported()
      const size = resized.getSize()
      if (size.width <= 0 || size.height <= 0) return unsupported()
      const png = resized.toPNG()

      // 缩略图落盘缓存失败不影响本次返回（磁盘满 / 权限问题等）
      try {
        const thumbsDir = store.getThumbsDir()
        ensureDirSync(thumbsDir)
        writeFileSync(cachedPath, png)
        // 主图已按新 mtime 重建：旧 @size 小图同样失效，先删掉，
        // 避免报价单等入口继续命中上一版的小图缓存。
        if (thumbStale) {
          try {
            for (const name of readdirSync(thumbsDir)) {
              if (!name.startsWith(`${fileId}@`) || !name.toLowerCase().endsWith('.png')) continue
              try {
                removeSync(join(thumbsDir, name))
              } catch {
                // 单个小图删不掉忽略
              }
            }
          } catch {
            // 目录读取失败忽略：旧小图最多在下次重建时被覆盖
          }
        }
        // 索引里存相对数据目录的路径：重启 / 迁移数据目录后仍能命中缓存。
        // save() 是防抖落盘，这里只是标记脏数据，不会让每张缩略图都同步写 db.json。
        file.thumbnailPath = store.toDataRelative(cachedPath)
        // 记录缩略图对应的源文件 mtime：下次读取 / 扫描据此判断缓存是否过期。
        file.thumbnailMtime = file.mtime
        store.save()
      } catch {
        // 忽略缓存写入失败
      }

      return {
        ok: true,
        data: {
          dataUrl: `data:image/png;base64,${png.toString('base64')}`,
          width: size.width,
          height: size.height
        }
      }
    } catch {
      // 任何失败都回 unsupported，让渲染端回落到 readBytes + 栅格化
      return unsupported()
    }
  })

  // 小尺寸缩略图：供报价单等「一屏几十张图」的密集列表使用。
  // 直接把 PNG 缩到 120px 宽再传 dataUrl（通常只有几 KB），避免渲染端一次拉几十 MB 的 400px 图。
  // 结果按尺寸落盘缓存（thumbs/<id>@<size>.png），同一文件重复打开时直接读盘。
  // 契约：任何异常 / 文件不存在都返回空 dataUrl，绝不抛错。
  handleIpc(
    CH.fileThumbSmall,
    async (
      _e,
      args: { id: string; size?: number }
    ): Promise<{ ok: true; data: { dataUrl: string } }> => {
      try {
        const fileId = typeof args?.id === 'string' ? args.id : ''
        // id 直接参与缩略图缓存文件名：先过白名单并确认文件记录存在，否则一律空结果
        if (!isValidFileId(fileId)) return { ok: true, data: { dataUrl: '' } }
        const file = store.data.files.find((f) => f.id === fileId)
        if (!file) return { ok: true, data: { dataUrl: '' } }

        const requested = args?.size
        const size =
          typeof requested === 'number' && Number.isFinite(requested)
            ? Math.min(400, Math.max(32, Math.round(requested)))
            : 120
        const thumbsDir = store.getThumbsDir()
        const toDataUrl = (buf: Buffer): string =>
          `data:image/png;base64,${buf.toString('base64')}`

        // 小图路径必须位于 thumbs 目录内，越界直接当没有缓存
        const smallPath = join(thumbsDir, `${fileId}@${size}.png`)
        if (!isPathInside(thumbsDir, smallPath)) return { ok: true, data: { dataUrl: '' } }

        // 缓存按源文件 mtime 失效：文件被改动过时连 @size 小图 / 400px 主图一起忽略，
        // 从原图重新生成并覆盖小图缓存（RAW / HEIC 等非 native 格式交由 photo 分析重建）。
        const thumbStale =
          file.thumbnailMtime !== undefined && file.thumbnailMtime !== file.mtime

        // 1) 小图磁盘缓存：命中直接返回，跳过解码与缩放
        if (!thumbStale && existsSync(smallPath)) {
          try {
            const buf = readFileSync(smallPath)
            if (buf.length > 0) return { ok: true, data: { dataUrl: toDataUrl(buf) } }
          } catch {
            // 小图缓存读失败：继续走下面的常规路径
          }
        }

        // 2) 已有缓存 thumbs/<id>.png（通常是 400px 宽）：能直接用就直接用
        let png: Buffer | null = null
        const cachedPath = join(thumbsDir, `${fileId}.png`)
        if (!thumbStale && existsSync(cachedPath)) {
          try {
            const buf = readFileSync(cachedPath)
            const img = buf.length > 0 ? nativeImage.createFromBuffer(buf) : null
            if (img && !img.isEmpty()) {
              const sizeInfo = img.getSize()
              if (sizeInfo.width > 0 && sizeInfo.width <= size) {
                // 原图已经足够小：不缩放、不落盘小图，直接把缓存 PNG 发回去
                return { ok: true, data: { dataUrl: toDataUrl(buf) } }
              }
              const resized = img.resize({ width: size, quality: 'good' })
              if (!resized.isEmpty()) png = resized.toPNG()
            }
          } catch {
            // 缓存解码失败：回落到源文件
          }
        }

        // 3) 没有可用缓存（或缓存已过期）：图片类型从项目根目录读源图
        if (!png) {
          const ext = normalizeExt(file.ext || extname(file.relativePath))
          if (!NATIVE_IMAGE_EXTENSIONS.has(ext)) return { ok: true, data: { dataUrl: '' } }
          const root = store.getProjectRoot(file.projectId)
          if (!root) return { ok: true, data: { dataUrl: '' } }
          const absPath = absOf(root, file)
          if (!existsSync(absPath)) return { ok: true, data: { dataUrl: '' } }

          const img = nativeImage.createFromPath(absPath)
          if (img.isEmpty()) return { ok: true, data: { dataUrl: '' } }
          const sizeInfo = img.getSize()
          if (sizeInfo.width <= 0 || sizeInfo.height <= 0) {
            return { ok: true, data: { dataUrl: '' } }
          }
          if (sizeInfo.width <= size) {
            // 源图本身不宽于目标尺寸：直接用原 PNG，不做缩放、不落盘小图
            const sourcePng = img.toPNG()
            if (sourcePng.length === 0) return { ok: true, data: { dataUrl: '' } }
            return { ok: true, data: { dataUrl: toDataUrl(sourcePng) } }
          }
          const resized = img.resize({ width: size, quality: 'good' })
          png = (resized.isEmpty() ? img : resized).toPNG()
        }

        if (!png || png.length === 0) return { ok: true, data: { dataUrl: '' } }

        // 小图落盘缓存失败不影响本次返回（磁盘满 / 权限问题等）
        try {
          ensureDirSync(thumbsDir)
          writeFileSync(smallPath, png)
        } catch {
          // 忽略缓存写入失败
        }
        return { ok: true, data: { dataUrl: toDataUrl(png) } }
      } catch {
        return { ok: true, data: { dataUrl: '' } }
      }
    }
  )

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
