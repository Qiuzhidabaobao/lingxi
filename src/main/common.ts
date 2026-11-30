import { ipcMain, dialog, BrowserWindow, app, shell } from 'electron'
import { CH, type IpcResult } from '@shared/types'
import { getConfiguredDataDir } from '@/config'
import { getLogDir, initLogger } from '@/util/logger'

export function registerCommonIpc(): void {
  ipcMain.handle(
    CH.dialogOpenFolder,
    async (e): Promise<IpcResult<string | null>> => {
      try {
        const win = BrowserWindow.fromWebContents(e.sender)
        if (!win) return { ok: false, error: '窗口不可用' }
        const r = await dialog.showOpenDialog(win, {
          properties: ['openDirectory', 'createDirectory']
        })
        return { ok: true, data: r.canceled ? null : (r.filePaths[0] ?? null) }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '选择文件夹失败' }
      }
    }
  )

  ipcMain.handle(
    CH.dialogOpenFile,
    async (e, filters?: Electron.FileFilter[]): Promise<IpcResult<string | null>> => {
      try {
        const win = BrowserWindow.fromWebContents(e.sender)
        if (!win) return { ok: false, error: '窗口不可用' }
        const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters })
        return { ok: true, data: r.canceled ? null : (r.filePaths[0] ?? null) }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '选择文件失败' }
      }
    }
  )

  ipcMain.handle(
    CH.appPaths,
    async (): Promise<IpcResult<{ userData: string; dataDir: string }>> => ({
      ok: true,
      data: {
        userData: app.getPath('userData'),
        dataDir: getConfiguredDataDir()
      }
    })
  )

  ipcMain.handle(CH.appOpenLogs, async (): Promise<IpcResult<null>> => {
    try {
      // 先确保日志目录存在，避免用户首次打开时目录还不存在
      initLogger()
      const err = await shell.openPath(getLogDir())
      if (err) return { ok: false, error: `打开日志目录失败：${err}` }
      return { ok: true, data: null }
    } catch (err) {
      const detail = err instanceof Error ? err.message : '未知错误'
      return { ok: false, error: `打开日志目录失败：${detail}` }
    }
  })

  ipcMain.handle(
    'shell:openPath',
    async (_e, p: string): Promise<IpcResult<string>> => {
      try {
        const msg = await shell.openPath(p)
        return { ok: true, data: msg }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '打开路径失败' }
      }
    }
  )
}
