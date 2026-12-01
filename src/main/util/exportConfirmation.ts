// 2026-12-01 · 0.28.2 校验交付版本、资源与实际文件清单。
import { BrowserWindow, dialog, shell } from 'electron'

/** 本地预览由用户主动打开，确认之前不发布暂存文件。 */
export async function confirmExport(
  window: BrowserWindow,
  title: string,
  message: string,
  detail: string,
  manifest?: string
): Promise<boolean> {
  for (;;) {
    const result = await dialog.showMessageBox(window, {
      type: 'question',
      title,
      message,
      detail,
      buttons: manifest ? ['取消', '确认导出', '打开完整清单'] : ['取消', '确认导出'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    if (result.response !== 2 || !manifest) return result.response === 1
    const error = await shell.openPath(manifest)
    if (error) dialog.showErrorBox('无法打开清单', error)
  }
}
