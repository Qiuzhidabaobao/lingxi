// 2026-12-03 · 0.32.0 把「项目外链接」复制到项目的「链接图」文件夹。
// =====================================================================
// 只复制、不移动、不删除源文件；也不尝试改写 .ai 里的 XMP 链接
// （Illustrator 不会因为 XMP 或文件位置变化自动重链接）。
// 目标固定为 <项目根>/链接图，文件名冲突时自动加 " (2)" / " (3)" … 后缀。
// =====================================================================
import { handleIpc } from '@/util/ipc'
import { constants } from 'fs'
import type { Stats } from 'fs'
import { promises as fsp } from 'fs'
import { basename, extname, isAbsolute, join, relative, resolve } from 'path'
import { ensureDirSync } from 'fs-extra'
import { CH } from '@shared/types'
import type { IpcResult } from '@shared/types'
import { toPosix } from '@/util/paths'
import {
  isDangerousRealFile,
  isPathInside,
  isRealPathInside,
  isUncPath,
  resolveProjectFile
} from '@/util/security'
import { resolveRegisteredProjectRoot } from '@/ai/links'

/** 项目外链接的固定目标子目录（标准项目文件夹之一）。 */
const LINK_FOLDER_NAME = '链接图'
/** 单个来源文件的大小上限：超过 512MB 不允许复制，避免长时间占住主进程与磁盘。 */
const MAX_EXTERNAL_COPY_BYTES = 512 * 1024 * 1024
/** 同名冲突时的最大尝试次数，防御异常情况下死循环。 */
const MAX_NAME_ATTEMPTS = 10000

/** Windows 下路径大小写不敏感。 */
function normalizedKey(target: string): string {
  const abs = resolve(target)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

/** 同名冲突时生成 `名称 (n).扩展名`（n ≥ 2）。纯函数，便于单元测试。 */
export function withConflictSuffix(fileName: string, seq: number): string {
  const ext = extname(fileName)
  const stem = ext ? fileName.slice(0, fileName.length - ext.length) : fileName
  return `${stem} (${seq})${ext}`
}

/** 复制失败的底层错误码 → 中文提示（不暴露完整路径）。 */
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

/** 校验来源文件：存在、普通文件、非链接、大小合理，且不在本项目目录内。 */
async function checkSource(
  rawPath: string,
  root: string
): Promise<
  | { ok: true; abs: string; size: number; mtime: Date; atime: Date }
  | { ok: false; reason: string }
> {
  if (!rawPath || rawPath.includes('\u0000')) return { ok: false, reason: '文件路径不合法' }
  if (isUncPath(rawPath)) return { ok: false, reason: '不支持网络路径' }
  if (!isAbsolute(rawPath)) {
    return { ok: false, reason: '文件路径必须是绝对路径' }
  }

  const abs = resolve(rawPath)
  let lst: Stats
  try {
    lst = await fsp.lstat(abs)
  } catch {
    return { ok: false, reason: '源文件不存在或无法访问' }
  }
  if (lst.isSymbolicLink()) return { ok: false, reason: '不支持符号链接 / 快捷方式' }
  if (lst.isDirectory()) return { ok: false, reason: '源路径是文件夹，不是普通文件' }
  if (!lst.isFile()) return { ok: false, reason: '仅支持普通文件' }

  // 路径中间任一段是链接 / 目录联接时 realpath 会与输入不同
  let real = ''
  try {
    real = await fsp.realpath(abs)
  } catch {
    return { ok: false, reason: '文件路径不可访问' }
  }
  if (normalizedKey(real) !== normalizedKey(abs)) {
    return { ok: false, reason: '文件路径包含符号链接 / 目录联接' }
  }
  if (isDangerousRealFile(abs)) {
    return { ok: false, reason: '该类型文件存在安全风险，禁止复制' }
  }
  // 已经在当前项目里的文件不需要再复制一份（避免链接图里出现重复副本）
  if (isPathInside(root, abs)) {
    return { ok: false, reason: '源文件已在项目目录内，无需复制' }
  }

  const st = await fsp.stat(abs)
  if (st.size > MAX_EXTERNAL_COPY_BYTES) {
    return { ok: false, reason: '源文件超过 512MB，暂不支持复制' }
  }
  return { ok: true, abs, size: st.size, mtime: st.mtime, atime: st.atime }
}

/**
 * 把项目外链接的源文件复制到 <项目根>/链接图。
 * 只做复制与命名冲突处理；数据库索引由渲染端复制成功后自行 scan。
 */
async function copyExternalLink(
  projectId: string,
  rawPath: string
): Promise<IpcResult<{ relativePath: string }>> {
  const found = resolveRegisteredProjectRoot(projectId)
  if ('error' in found) return { ok: false, error: found.error }
  const root = found.root

  const source = await checkSource(rawPath, root)
  if (!source.ok) return { ok: false, error: source.reason }

  const linkDir = join(root, LINK_FOLDER_NAME)
  const existing = await fsp.lstat(linkDir).catch(() => null)
  if (existing) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) {
      return { ok: false, error: `项目里的「${LINK_FOLDER_NAME}」不是普通文件夹，无法复制` }
    }
  } else {
    try {
      ensureDirSync(linkDir)
    } catch (err) {
      return { ok: false, error: `创建「${LINK_FOLDER_NAME}」文件夹失败：${copyErrorText((err as NodeJS.ErrnoException).code)}` }
    }
  }
  // 目标目录必须是项目根内的真实目录（防止「链接图」被替换成指向项目外的目录联接）
  if (!isRealPathInside(root, linkDir)) {
    return { ok: false, error: `「${LINK_FOLDER_NAME}」文件夹不在项目目录内（不支持链接目录）` }
  }

  const sourceName = basename(source.abs)
  if (!sourceName) return { ok: false, error: '无法识别源文件名' }

  for (let seq = 1; seq <= MAX_NAME_ATTEMPTS; seq++) {
    const name = seq === 1 ? sourceName : withConflictSuffix(sourceName, seq)
    const target = join(linkDir, name)
    const targetRel = toPosix(relative(root, target))
    // 目标路径同样走安全解析：畸形文件名 / 目录联接都不能跳出项目根
    if (!resolveProjectFile(root, targetRel)) {
      return { ok: false, error: '复制目标路径不在项目目录内' }
    }

    try {
      // COPYFILE_EXCL：目标已存在时返回 EEXIST，换下一个序号重试
      await fsp.copyFile(source.abs, target, constants.COPYFILE_EXCL)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EEXIST') continue
      // 复制中断可能留下半截文件：删掉后再报错，避免链接图里出现坏文件
      await fsp.unlink(target).catch(() => undefined)
      return { ok: false, error: copyErrorText(code) }
    }

    // 保留源文件的修改 / 访问时间；失败忽略，不影响复制结果
    try {
      await fsp.utimes(target, source.atime, source.mtime)
    } catch {
      /* 时间戳保留失败忽略 */
    }

    let copied: Stats
    try {
      copied = await fsp.stat(target)
    } catch {
      await fsp.unlink(target).catch(() => undefined)
      return { ok: false, error: '复制校验失败：无法读取目标文件' }
    }
    if (copied.size !== source.size) {
      await fsp.unlink(target).catch(() => undefined)
      return { ok: false, error: '复制校验失败：文件大小与源文件不一致' }
    }
    return { ok: true, data: { relativePath: targetRel } }
  }

  return { ok: false, error: '同名文件过多，无法生成新文件名' }
}

/** 注册 CH.filesCopyExternal：入参 { projectId, path }。 */
export function registerCopyExternalIpc(): void {
  handleIpc(CH.filesCopyExternal, async (_e, args: { projectId: string; path: string }) => {
    try {
      if (!args || typeof args.projectId !== 'string' || !args.projectId) {
        return { ok: false, error: '项目不存在' }
      }
      if (typeof args.path !== 'string' || !args.path.trim()) {
        return { ok: false, error: '文件路径不能为空' }
      }
      return await copyExternalLink(args.projectId, args.path.trim())
    } catch (err) {
      return {
        ok: false,
        error: '复制项目外链接失败：' + (err instanceof Error ? err.message : String(err))
      }
    }
  })
}
