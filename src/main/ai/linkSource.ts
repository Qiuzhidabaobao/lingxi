// 由媒体进程处理磁盘访问和 XMP 解析，只返回小型结构化结果。
import { basename, isAbsolute, resolve } from 'path'
import { closeSync, lstatSync, openSync, readFileSync, readSync, statSync } from 'fs'
import { toPosix } from '@/util/paths'
import { isPathInside, resolveProjectFile } from '@/util/security'
import {
  MAX_AI_PARSE_BYTES,
  collectIngredients,
  dedupeStrings,
  isEmbeddedLinkForm,
  linkPathCandidates,
  resolveAsset
} from './index'

/** 单份 .ai 最多保留的链接路径数：防御畸形 XMP 里的海量条目。 */
const MAX_LINKED_PATHS_PER_AI = 10000
/** 超大 .ai 只读文件头这么多字节：XMP / DSC 注释都在前 1MB 内（实测 xpacket 在 206 字节处、1~100KB 结束）。 */
const HEAD_SCAN_BYTES = 4 * 1024 * 1024

/** 链接路径分类结果（纯数据，便于单元测试）。 */
export interface ClassifiedLinkedPath {
  /** AI 里记录的原始路径。 */
  path: string
  fileName: string
  /** 能定位时的绝对路径（正斜杠）。 */
  resolvedPath?: string
  exists: boolean
  /** 是否在项目根目录之外。 */
  outsideProject: boolean
  /** 解析后的绝对路径是否落在项目根内（用于区分「项目内未登记」与真正的项目外文件）。 */
  insideProject: boolean
}

/** 磁盘上的普通文件（拒绝目录 / 设备 / 符号链接 / 目录联接）。 */
function isRegularFileOnDisk(abs: string): boolean {
  try {
    const st = lstatSync(abs)
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * 把 AI 里记录的原始路径分类成「项目内 / 项目外 / 无法定位」。
 * 项目内判定与 parseAiFile 共用 resolveAsset（候选顺序只维护一份）；
 * 项目外则额外检查绝对路径本身是否存在（复制到「链接图」功能要用）。
 */
export function classifyLinkedPath(
  rawPath: string,
  aiAbs: string,
  projectRoot: string
): ClassifiedLinkedPath {
  const raw = typeof rawPath === 'string' ? rawPath.trim() : ''
  const fallbackName = raw ? basename(raw.replace(/[\\/]+$/, '')) : raw
  const missing = (resolvedPath?: string, fileName = fallbackName): ClassifiedLinkedPath => ({
    path: rawPath,
    fileName,
    ...(resolvedPath ? { resolvedPath } : {}),
    exists: false,
    outsideProject: true,
    insideProject: false
  })

  if (!raw || raw.includes('\u0000')) return missing()
  const root = projectRoot ? resolve(projectRoot) : ''

  // 1）项目根内的真实普通文件：与 parseAiFile 完全同一套解析规则
  const inside = resolveAsset(raw, aiAbs, root || null)
  if (inside.exists) {
    return {
      path: rawPath,
      fileName: basename(inside.resolvedPath),
      resolvedPath: inside.resolvedPath,
      exists: true,
      outsideProject: false,
      insideProject: true
    }
  }

  const candidates = linkPathCandidates(raw, aiAbs, root || null)

  // 2）项目外的真实文件（绝对路径，或相对路径按 .ai 目录 / 项目根解析到项目外）
  for (const candidate of candidates) {
    if (root && isPathInside(root, candidate)) continue
    if (isRegularFileOnDisk(candidate)) {
      return {
        path: rawPath,
        fileName: basename(candidate),
        resolvedPath: toPosix(candidate),
        exists: true,
        outsideProject: true,
        insideProject: false
      }
    }
  }

  // 3）文件已不存在：仍按解析后的绝对路径判断它在项目内还是项目外，
  //    前端需要把「项目内缺失」与「项目外缺失」分开提示。
  for (const candidate of candidates) {
    if (root && isPathInside(root, candidate)) {
      return {
        path: rawPath,
        fileName: basename(candidate),
        resolvedPath: toPosix(candidate),
        exists: false,
        outsideProject: false,
        insideProject: true
      }
    }
  }

  // 4）完全无法定位（UNC / 空路径 / 非法字符）
  const first = candidates[0] ?? (isAbsolute(raw) ? resolve(raw) : '')
  return missing(first ? toPosix(first) : undefined, first ? basename(first) : fallbackName)
}

/**
 * 读取 .ai 用于解析链接：超过 MAX_AI_PARSE_BYTES 时只读文件头。
 * XMP 的 xpacket 紧跟在 %PDF 头之后（实测 206 字节处，1~100KB 内结束），DSC 注释同样在文件头，
 * 所以大文件不需要整份读进内存也能拿到全部链接路径。
 */
function readAiBytes(abs: string, size: number): Buffer {
  if (size <= MAX_AI_PARSE_BYTES) return readFileSync(abs)
  const fd = openSync(abs, 'r')
  try {
    const buf = Buffer.allocUnsafe(HEAD_SCAN_BYTES)
    const read = readSync(fd, buf, 0, HEAD_SCAN_BYTES, 0)
    return buf.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

export function linkStats(root: string, names: string[]) {
  return names.map((name) => {
    const abs = resolveProjectFile(root, name)
    if (abs) {
      try {
        const st = statSync(abs)
        if (st.isFile()) return { abs, mtime: st.mtimeMs, size: st.size, skipped: false }
      } catch { /* 文件已移走 */ }
    }
    return { abs: '', size: 0, mtime: 0, skipped: true }
  })
}

export function readLinks(root: string, name: string, mtime: number, size: number, target?: string) {
  // 消息排队期间目录可能被替换，在实际读取前再确认路径和版本。
  const [current] = linkStats(root, [name])
  if (current.skipped || current.mtime !== mtime || current.size !== size) {
    throw new Error('AI 文件已变化，请重新扫描')
  }
  const bytes = readAiBytes(current.abs, size)
  if (target && !bytes.includes(target) && !bytes.includes(target.toLowerCase())) return null
  return dedupeStrings(collectIngredients(bytes)
    .filter((ingredient) => !isEmbeddedLinkForm(ingredient.linkForm))
    .map((ingredient) => ingredient.filePath.trim())
    .filter(Boolean)
  ).slice(0, MAX_LINKED_PATHS_PER_AI)
}
