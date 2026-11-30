import { ipcMain, nativeImage, shell } from 'electron'
import { basename, dirname, extname, join, relative } from 'path'
import { nanoid } from 'nanoid'
import {
  copySync,
  ensureDirSync,
  existsSync,
  readFileSync,
  statSync,
  writeFileSync
} from 'fs-extra'
import { CH } from '@shared/types'
import type { FileCopyMode, FileVersion, ProjectFile, ThumbResult } from '@shared/types'
import { FINAL_LABEL_NAME, store } from '@/store'
import { toPosix } from '@/util/paths'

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

/** 根据 labelIds 重算 isFinal（是否含「定稿」标注）。 */
function recomputeIsFinal(file: ProjectFile): void {
  file.isFinal = file.labelIds.some(
    (id) => store.data.labels.find((l) => l.id === id)?.name === FINAL_LABEL_NAME
  )
}

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

function catchError(e: unknown, fallback: string): { ok: false; error: string } {
  return fail(e instanceof Error ? e.message : fallback)
}

export function registerFilesIpc(): void {
  ipcMain.handle(
    CH.fileList,
    async (
      _e,
      args: { projectId: string; categoryId?: string | null; labelId?: string | null; search?: string }
    ) => {
      try {
        const { projectId, categoryId, labelId, search } = args
        let list = store.data.files.filter((f) => f.projectId === projectId)
        if (categoryId) list = list.filter((f) => f.categoryId === categoryId)
        if (labelId) list = list.filter((f) => f.labelIds.includes(labelId))
        if (search) {
          const q = search.toLowerCase()
          list = list.filter((f) => f.name.toLowerCase().includes(q))
        }
        list.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
        return { ok: true, data: list }
      } catch (e) {
        return catchError(e, '读取文件列表失败')
      }
    }
  )

  ipcMain.handle(CH.fileGet, async (_e, args: { id: string }) => {
    try {
      const file = store.data.files.find((f) => f.id === args.id)
      if (!file) return fail('文件不存在')
      return { ok: true, data: file }
    } catch (e) {
      return catchError(e, '读取文件失败')
    }
  })

  ipcMain.handle(
    CH.fileUpdate,
    async (_e, args: { id: string; patch: Partial<ProjectFile> }) => {
      try {
        const file = store.data.files.find((f) => f.id === args.id)
        if (!file) return fail('文件不存在')
        const { labelIds, categoryId, owners } = args.patch ?? {}
        if (labelIds !== undefined) file.labelIds = labelIds
        if (categoryId !== undefined) file.categoryId = categoryId
        if (Array.isArray(owners)) file.owners = owners
        recomputeIsFinal(file)
        store.save()
        return { ok: true, data: file }
      } catch (e) {
        return catchError(e, '更新文件失败')
      }
    }
  )

  ipcMain.handle(
    CH.fileSetLabels,
    async (_e, args: { id: string; labelIds: string[] }) => {
      try {
        const file = store.data.files.find((f) => f.id === args.id)
        if (!file) return fail('文件不存在')
        file.labelIds = Array.isArray(args.labelIds) ? args.labelIds : []
        recomputeIsFinal(file)
        store.save()
        return { ok: true, data: file }
      } catch (e) {
        return catchError(e, '设置标注失败')
      }
    }
  )

  ipcMain.handle(
    CH.fileSetCategory,
    async (_e, args: { id: string; categoryId: string | null }) => {
      try {
        const file = store.data.files.find((f) => f.id === args.id)
        if (!file) return fail('文件不存在')
        file.categoryId = args.categoryId
        store.save()
        return { ok: true, data: file }
      } catch (e) {
        return catchError(e, '设置分类失败')
      }
    }
  )

  ipcMain.handle(
    CH.fileCreateVersion,
    async (_e, args: { id: string; note?: string }) => {
      try {
        const file = store.data.files.find((f) => f.id === args.id)
        if (!file) return fail('文件不存在')
        const root = store.getProjectRoot(file.projectId)
        if (!root) return fail('项目目录不存在')
        const abs = join(root, file.relativePath)
        if (!existsSync(abs)) return fail('源文件不存在')

        const versions = store.data.versions.filter((v) => v.fileId === file.id)
        const versionNo = versions.reduce((m, v) => Math.max(m, v.versionNo), 0) + 1

        const snapDir = join(store.getVersionsDir(), file.id)
        ensureDirSync(snapDir)
        const ext = file.ext || extname(file.relativePath)
        const snapshotPath = join(snapDir, `v${versionNo}${ext}`)
        copySync(abs, snapshotPath)

        const version: FileVersion = {
          id: nanoid(),
          fileId: file.id,
          versionNo,
          snapshotPath,
          labelIds: [...file.labelIds],
          note: args.note,
          size: statSync(abs).size,
          createdAt: Date.now()
        }
        store.data.versions.push(version)
        file.versionCount = store.data.versions.filter((v) => v.fileId === file.id).length
        file.currentVersionId = version.id
        store.save()
        return { ok: true, data: version }
      } catch (e) {
        return catchError(e, '创建版本失败')
      }
    }
  )

  ipcMain.handle(CH.fileListVersions, async (_e, args: { id: string }) => {
    try {
      const versions = store.data.versions
        .filter((v) => v.fileId === args.id)
        .sort((a, b) => b.versionNo - a.versionNo)
      return { ok: true, data: versions }
    } catch (e) {
      return catchError(e, '读取版本列表失败')
    }
  })

  ipcMain.handle(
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
        const abs = join(root, file.relativePath)
        copySync(version.snapshotPath, abs)
        const st = statSync(abs)
        file.mtime = st.mtimeMs
        file.size = st.size
        store.save()
        return { ok: true, data: file }
      } catch (e) {
        return catchError(e, '还原版本失败')
      }
    }
  )

  ipcMain.handle(CH.fileReveal, async (_e, args: { id: string }) => {
    try {
      const file = store.data.files.find((f) => f.id === args.id)
      if (!file) return fail('文件不存在')
      const root = store.getProjectRoot(file.projectId)
      if (!root) return fail('项目目录不存在')
      shell.showItemInFolder(join(root, file.relativePath))
      return { ok: true, data: null }
    } catch (e) {
      return catchError(e, '定位文件失败')
    }
  })

  // 用系统默认程序打开文件（.ai 交给 Illustrator、.jpg 交给看图软件等）。
  // shell.openPath 的返回值为空字符串表示成功，非空则是系统给出的失败说明。
  ipcMain.handle(CH.fileOpen, async (_e, args: { id: string }) => {
    try {
      const file = store.data.files.find((f) => f.id === args.id)
      if (!file) return fail('文件不存在')
      const root = store.getProjectRoot(file.projectId)
      if (!root) return fail('项目目录不存在')
      const absPath = join(root, file.relativePath)
      // 先自行判断磁盘上是否存在：shell.openPath 对缺失文件只回一个系统英文错误，
      // 这里直接给出可读的中文提示。
      if (!existsSync(absPath)) return fail('文件不存在')
      const err = await shell.openPath(absPath)
      if (err) return fail(err)
      return { ok: true, data: null }
    } catch (e) {
      return catchError(e, '打开文件失败')
    }
  })

  // 原位置复制一份并加上版本号 / 分支后缀。
  // version: <base>_v<n><ext>（n 从 2 起）；branch: <base>_分支<n><ext>（n 从 1 起）。
  // 新文件落在源文件同目录，磁盘已存在或 db 里已有同 relativePath 都视为冲突，序号递增。
  ipcMain.handle(
    CH.fileCopy,
    async (_e, args: { id: string; mode: FileCopyMode }) => {
      try {
        const file = store.data.files.find((f) => f.id === args.id)
        if (!file) return fail('文件不存在')
        const root = store.getProjectRoot(file.projectId)
        if (!root) return fail('项目目录不存在')
        const srcAbs = join(root, file.relativePath)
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

        copySync(srcAbs, newAbs)
        const st = statSync(newAbs)

        // 复制体视为「工作副本」：剔除「定稿」标注后再继承其余标注；
        // branch 模式额外补上内置「分支稿」标注（去重）。
        const finalLabelIds = new Set(
          store.data.labels.filter((l) => l.name === FINAL_LABEL_NAME).map((l) => l.id)
        )
        const labelIds = file.labelIds.filter((id) => !finalLabelIds.has(id))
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
          categoryId: file.categoryId,
          labelIds,
          owners: file.owners ? [...file.owners] : undefined,
          versionCount: 0,
          currentVersionId: null,
          isFinal: false,
          size: st.size,
          mtime: st.mtimeMs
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

  // 读取已落盘的缩略图：优先 file.thumbnailPath，其次约定命名 thumbs/<id>.png。
  // 两者都没有则返回空 dataUrl，让渲染端决定是否现渲染。
  ipcMain.handle(CH.fileThumbDataUrl, async (_e, args: { id: string }) => {
    try {
      const file = store.data.files.find((f) => f.id === args.id)
      if (!file) return fail('文件不存在')
      const candidates: string[] = []
      if (file.thumbnailPath) candidates.push(file.thumbnailPath)
      candidates.push(join(store.getThumbsDir(), `${args.id}.png`))
      for (const p of candidates) {
        if (!existsSync(p)) continue
        const buf = readFileSync(p)
        return { ok: true, data: { dataUrl: `data:image/png;base64,${buf.toString('base64')}` } }
      }
      return { ok: true, data: { dataUrl: '' } }
    } catch (e) {
      return catchError(e, '读取缩略图失败')
    }
  })

  // 主进程缩略图：直接用 nativeImage 读原图并缩放，只把很小的 PNG dataUrl 传给渲染进程，
  // 避免整张原图（可能几十 MB）跨 IPC 传输后在渲染进程里再解码。
  // 快速路径：缩略图已落盘时直接读 PNG，跳过原图解码 + 缩放。
  ipcMain.handle(CH.imageThumb, async (_e, args: { id: string }) => {
    try {
      const file = store.data.files.find((f) => f.id === args.id)
      if (!file) return unsupported()
      const ext = normalizeExt(file.ext || extname(file.relativePath))
      if (!NATIVE_IMAGE_EXTENSIONS.has(ext)) return unsupported()

      const cachedPath = join(store.getThumbsDir(), `${args.id}.png`)
      if (existsSync(cachedPath)) {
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
      const absPath = join(root, file.relativePath)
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
        // 只在内存里记下路径，避免每个缩略图都全量写 db.json
        file.thumbnailPath = cachedPath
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
}
