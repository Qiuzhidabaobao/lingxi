// 2026-12-07 · 1.2.0 项目包 IPC：整项目导出为 zip / 把拖入的 zip 还原成项目。
import { CH, type IpcResult, type ProjectPackageExportResult, type ProjectPackageImportResult } from '@shared/types'
import { handleIpc } from '@/util/ipc'
import { logError } from '@/util/logger'
import { runProjectPackageExport } from './export'
import { runProjectPackageImport } from './import'

/** 异常转中文：业务层已写中文时原样透出，系统英文错误补中文前缀。 */
function packageError(err: unknown, fallback: string): string {
  const text = err instanceof Error ? err.message.trim() : String(err ?? '').trim()
  if (!text) return fallback
  if (/[\u4e00-\u9fff]/.test(text)) return text
  return `${fallback}：${text}`
}

/** 统一包装 IpcResult，避免异常穿透到渲染进程。 */
async function wrap<T>(fallback: string, task: () => Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, data: await task() }
  } catch (err) {
    const error = packageError(err, fallback)
    logError(fallback, { error })
    return { ok: false, error }
  }
}

/** 注册项目包导出 / 导入两个 IPC 通道（由 features.ts 统一接线）。 */
export function registerProjectPackageIpc(): void {
  handleIpc(CH.projectPackageExport, async (_event, raw): Promise<IpcResult<ProjectPackageExportResult>> =>
    wrap('导出项目包失败', () => runProjectPackageExport(raw))
  )
  handleIpc(CH.projectPackageImport, async (_event, raw): Promise<IpcResult<ProjectPackageImportResult>> =>
    wrap('导入项目包失败', () => runProjectPackageImport(raw))
  )
}
