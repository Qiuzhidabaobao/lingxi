// 主进程文件对话框「刚刚选中」的路径白名单。
// 渲染进程的路径参数一律不可信：只有用户亲手在系统对话框里选过的绝对路径，
// 才允许后续的导入 / 复制操作，防止被注入的渲染进程凭空构造任意本地路径。
// 仅保存在内存中，不落盘；重启后自动清空。
import { isAbsolute, resolve } from 'path'

/** 记录的有效期：15 分钟。 */
const PICKED_PATH_TTL_MS = 15 * 60 * 1000

/** 记录表：归一化后的绝对路径 → 记录时间戳。 */
const pickedPaths = new Map<string, number>()

/** Windows 下路径大小写不敏感：统一小写作为键。 */
function normalizePickedPath(abs: string): string {
  const resolved = resolve(abs)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** 清理过期记录，避免 Map 随使用无限增长。 */
function pruneExpired(now: number): void {
  for (const [path, at] of pickedPaths) {
    if (now - at > PICKED_PATH_TTL_MS) pickedPaths.delete(path)
  }
}

/** 记录一次主进程文件对话框选中的绝对路径（非绝对路径直接忽略）。 */
export function rememberPickedPath(abs: string): void {
  if (typeof abs !== 'string' || !abs.trim() || !isAbsolute(abs)) return
  const now = Date.now()
  pruneExpired(now)
  pickedPaths.set(normalizePickedPath(abs), now)
}

/** 该绝对路径是否在有效期内由主进程文件对话框选中过。 */
export function isPickedPath(abs: string): boolean {
  if (typeof abs !== 'string' || !abs.trim() || !isAbsolute(abs)) return false
  const key = normalizePickedPath(abs)
  const at = pickedPaths.get(key)
  if (at === undefined) return false
  if (Date.now() - at > PICKED_PATH_TTL_MS) {
    pickedPaths.delete(key)
    return false
  }
  return true
}
