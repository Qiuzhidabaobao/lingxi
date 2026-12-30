import type { ProjectFile } from './types'
import { fileTypeOf } from './fileTypes'

export const PHOTO_PROTOCOL = 'lingxi-photo'
const imageTypes: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.jfif': 'image/jpeg',
  '.png': 'image/png', '.gif': 'image/gif', '.bmp': 'image/bmp', '.webp': 'image/webp',
  '.avif': 'image/avif', '.ico': 'image/x-icon', '.heic': 'image/heic', '.heif': 'image/heif',
  '.tif': 'image/tiff', '.tiff': 'image/tiff', '.svg': 'image/svg+xml'
}

export function photoMime(ext: string): string | undefined {
  return fileTypeOf(ext).key === 'raw' ? 'image/jpeg' : imageTypes[ext.toLowerCase()]
}

/** 品牌文件库的入口和选片台使用同一套可预览图片范围。 */
export function canPickBrandImage(file: Pick<ProjectFile, 'offline' | 'ext'>): boolean {
  return !file.offline && Boolean(photoMime(file.ext))
}

/** 按当前列表顺序带入图片。明确传入空选择时，绝不扩大到整个项目。 */
export function brandReviewIds(files: readonly ProjectFile[], checked?: ReadonlySet<string>): string[] {
  return files.filter(file => (!checked || checked.has(file.id)) && canPickBrandImage(file)).map(file => file.id)
}

/** 地址仅包含索引 id 和缓存版本，绝不将文件系统路径暴露为 URL。 */
export function photoUrl(file: Pick<ProjectFile, 'id' | 'mtime' | 'size'>): string {
  return `${PHOTO_PROTOCOL}://source/${file.id}?v=${file.mtime}-${file.size}`
}
