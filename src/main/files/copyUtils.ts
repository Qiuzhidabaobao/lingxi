import { resolve } from 'path'

/** Windows 下路径大小写不敏感。 */
export function normalizedKey(target: string): string {
  const abs = resolve(target)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

/** 复制失败的底层错误码 → 中文提示（不暴露完整路径）。 */
export function copyErrorText(code: string | undefined): string {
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
