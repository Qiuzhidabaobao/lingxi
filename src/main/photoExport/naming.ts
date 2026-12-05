// 2026-12-06 · 1.1.0 摄影导出的纯命名 / 路径工具：清洗片段、扩展名白名单、同名避让。
// 抽成独立模块，供 photoExport/index 与 delivery 复用，也便于单测直接调用。
import { existsSync } from 'fs'
import { basename, extname, join, resolve } from 'path'
import { hasReservedDeviceName } from '@/util/security'

/** 路径比较键：Windows 下大小写不敏感，忽略末尾斜杠。 */
export function pathKey(target: string): string {
  const normalized = resolve(target).replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** 清洗文件名 / 目录名片段：去掉 Windows 非法字符、控制首尾点与空格，并避开保留设备名。 */
export function cleanSegment(value: unknown, fallback: string): string {
  const raw = typeof value === 'string' ? value : ''
  let text = raw
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 100)
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim()
  if (!text) return fallback
  if (hasReservedDeviceName(text)) text = `_${text}`
  return text || fallback
}

/** 扩展名白名单：只保留常见的「.字母数字」形式，避免异常数据拼出奇怪文件名。 */
export function safeFileExt(value: string): string {
  return /^\.[A-Za-z0-9]{1,10}$/.test(value) ? value : ''
}

/** 清洗完整文件名（保留合法扩展名）。 */
export function safeFileName(fileName: string): string {
  const ext = extname(fileName)
  if (safeFileExt(ext)) {
    return `${cleanSegment(basename(fileName, ext), '照片')}${ext}`
  }
  return cleanSegment(fileName, '照片')
}

/** 生成不与磁盘 / 本次导出已占用路径冲突的文件名：name.jpg → name(1).jpg → name(2).jpg。 */
export function reserveFilePath(dir: string, fileName: string, used: Set<string>): string {
  const safe = safeFileName(fileName)
  const rawExt = extname(safe)
  const ext = safeFileExt(rawExt)
  const stem = ext ? basename(safe, rawExt) : safe
  let candidate = join(dir, safe)
  let index = 1
  while (existsSync(candidate) || used.has(pathKey(candidate))) {
    candidate = join(dir, `${stem}(${index})${ext}`)
    index += 1
  }
  used.add(pathKey(candidate))
  return candidate
}
