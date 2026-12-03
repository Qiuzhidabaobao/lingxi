// 2026-12-03 · 1.0.0 摄影模式：RAW + 同名 JPG 视为同一张照片，列表只返回一次。
// 两边的文件记录都保留在数据库里（版本、原片保护、统计仍可各自使用），
// 只在「文件库 / 选片台」的展示层折叠；以 JPG 作为代表（缩略图与预览可直接用），
// RAW 的 id 通过 companionFileId 附带，UI 可显示 RAW+JPG 徽标。
import { fileTypeOf } from '@shared/fileTypes'
import type { ProjectFile } from '@shared/types'

/** 找不到同名配对时返回 null。 */
const JPEG_EXTS = new Set(['.jpg', '.jpeg', '.jfif'])

/** 相对路径 → 配对键：目录 + 不含扩展名的文件名（小写，Windows 大小写不敏感）。 */
function pairKey(file: ProjectFile): string | null {
  const relative = (file.relativePath || '').replace(/\\/g, '/')
  const slash = relative.lastIndexOf('/')
  const dir = slash >= 0 ? relative.slice(0, slash + 1) : ''
  const base = slash >= 0 ? relative.slice(slash + 1) : relative
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return null
  return `${dir}${base.slice(0, dot)}`.toLowerCase()
}

/** 是否 RAW 原片（用共享文件类型表，避免两处扩展名列表漂移）。 */
function isRaw(file: ProjectFile): boolean {
  return fileTypeOf(file.ext || '').key === 'raw'
}

/** 是否 JPG 预览件。 */
function isJpeg(file: ProjectFile): boolean {
  const ext = (file.ext || '').toLowerCase()
  return JPEG_EXTS.has(ext.startsWith('.') ? ext : `.${ext}`)
}

/**
 * 折叠同名 RAW + JPG：同一目录、同一文件名（不含扩展名）只保留一张。
 * - 同时存在时保留 JPG 作为代表，附带 `companionFileId` / `companionExt` 指向 RAW；
 * - 只有 RAW 或只有 JPG 时原样返回；
 * - 不修改传入数组，也不修改数据库里的原文件对象。
 */
export function collapsePhotoPairs<T extends ProjectFile>(files: T[]): T[] {
  const groups = new Map<string, { raw?: T; jpeg?: T }>()
  for (const file of files) {
    if (!isRaw(file) && !isJpeg(file)) continue
    const key = pairKey(file)
    if (!key) continue
    const group = groups.get(key) ?? {}
    if (isRaw(file)) {
      if (!group.raw) group.raw = file
    } else if (!group.jpeg) {
      group.jpeg = file
    }
    groups.set(key, group)
  }

  const hidden = new Set<string>()
  const companions = new Map<string, { id: string; ext: string }>()
  for (const group of groups.values()) {
    // 只有两边都在时才需要折叠；单独存在的 RAW / JPG 不动
    if (!group.raw || !group.jpeg) continue
    hidden.add(group.raw.id)
    companions.set(group.jpeg.id, { id: group.raw.id, ext: group.raw.ext })
  }
  if (hidden.size === 0) return files

  const out: T[] = []
  for (const file of files) {
    if (hidden.has(file.id)) continue
    const companion = companions.get(file.id)
    out.push(companion
      ? { ...file, companionFileId: companion.id, companionExt: companion.ext }
      : file)
  }
  return out
}
