// 2026-12-07 · 1.2.0 项目包格式的共享常量与安全路径工具：导出 / 导入必须使用同一套布局。
import { existsSync } from 'fs'
import { join } from 'path'
import type { ProjectPackageCounts } from '@shared/types'

/** 清单文件里的 format 值：导入时用它识别「这是不是灵析项目包」。 */
export const PACKAGE_FORMAT = 'lingxi-project-package' as const
/** 当前项目包格式版本；导入遇到更高版本时提示升级软件。 */
export const PACKAGE_FORMAT_VERSION = 1
/** 包根目录的清单文件名。 */
export const MANIFEST_FILE = 'lingxi-project.json'

/**
 * 包内固定布局（全部使用正斜杠）：
 *   lingxi-project.json
 *   project/project.json
 *   project/files.json
 *   project/categories.json
 *   project/labels.json
 *   project/groups.json
 *   project/directories.json
 *   project/versions.json
 *   project/files/<相对项目根目录>
 *   project/versions/<旧 fileId>/<快照文件名>
 *   canvas/board.json
 *   canvas/assets/<相对画布素材目录>
 *   brand/library.json
 *   brand/assets/<相对品牌资产目录>
 *   quotation/quotations.json
 *   accounting/accounting.json
 */
export const PACKAGE_PATHS = {
  manifest: MANIFEST_FILE,
  project: 'project/project.json',
  files: 'project/files.json',
  categories: 'project/categories.json',
  labels: 'project/labels.json',
  groups: 'project/groups.json',
  directories: 'project/directories.json',
  versions: 'project/versions.json',
  projectFilesDir: 'project/files/',
  projectVersionsDir: 'project/versions/',
  canvasBoard: 'canvas/board.json',
  canvasAssetsDir: 'canvas/assets/',
  brandLibrary: 'brand/library.json',
  brandAssetsDir: 'brand/assets/',
  quotations: 'quotation/quotations.json',
  accounting: 'accounting/accounting.json'
} as const

/** 空统计：所有范围都没选时也能返回完整结构。 */
export function emptyCounts(): ProjectPackageCounts {
  return {
    files: 0,
    fileBytes: 0,
    versions: 0,
    canvasAssets: 0,
    brandAssets: 0,
    quotations: 0,
    orders: 0,
    customers: 0
  }
}

/**
 * 校验并归一化 zip 内条目名：只接受相对路径 + 正斜杠。
 * 拒绝绝对路径、盘符、UNC、空段、`.` / `..`、反斜杠与控制字符，防止解压穿越。
 */
export function normalizeZipEntry(name: unknown): string | null {
  if (typeof name !== 'string') return null
  const raw = name.trim()
  if (!raw || raw.includes('\u0000')) return null
  if (raw.includes('\\')) return null
  if (raw.startsWith('/') || raw.startsWith('//')) return null
  if (/^[A-Za-z]:/.test(raw)) return null
  const parts = raw.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null
  return parts.join('/')
}

/** 项目名 → 可用的文件夹名：替换 Windows 非法字符、首尾点 / 空格，保留中文。 */
export function safeProjectFolderName(name: unknown): string {
  const raw = typeof name === 'string' ? name : ''
  const cleaned = raw
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .slice(0, 80)
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim()
  return cleaned || '导入的项目'
}

/** 在父目录下生成不冲突的项目文件夹名：名称 / 名称(2) / 名称(3)… */
export function uniqueProjectFolder(parent: string, name: unknown): { name: string; path: string } {
  const base = safeProjectFolderName(name)
  for (let index = 1; index <= 999; index += 1) {
    const candidate = index === 1 ? base : `${base}(${index})`
    const path = join(parent, candidate)
    if (!existsSync(path)) return { name: candidate, path }
  }
  const fallback = `${base}(${Date.now()})`
  return { name: fallback, path: join(parent, fallback) }
}

/** 包内相对路径是否落在指定前缀下（前缀以 / 结尾）；返回去掉前缀后的相对路径。 */
export function stripPackagePrefix(name: string, prefix: string): string | null {
  if (!name.startsWith(prefix)) return null
  const rest = name.slice(prefix.length)
  return rest ? rest : null
}
