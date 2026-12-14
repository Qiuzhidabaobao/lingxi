// 2026-12-01 · 0.28.2 校验主窗口 IPC 并在迁移期间暂停业务请求。
import { handleIpc } from '@/util/ipc'
import { dialog, BrowserWindow, app, shell } from 'electron'
import { renderPhoto } from '@/photo/thumbs'
import { withImageSource } from '@/files/photoProtocol'
import { dirname, join, resolve } from 'path'
import { lstatSync, promises as fs } from 'fs'
import { ensureDirSync, removeSync } from 'fs-extra'
import { CH, type AppAboutInfo, type IpcResult } from '@shared/types'
import { APP_COPYRIGHT, APP_LICENSE, APP_NAME, APP_REPO_URL } from '@shared/about'
import { getConfiguredDataDir } from '@/config'
import { store } from '@/store'
import { getLogDir, initLogger } from '@/util/logger'
import { isRealPathInside, validateOpenPath } from '@/util/security'
import { rememberPickedPath } from '@/util/pickedPaths'

/** 软件级「我的 LOGO」相对数据目录的固定路径（文件统一转成 PNG 保存）。 */
const MY_LOGO_RELATIVE_PATH = 'branding/my-logo.png'
/** 上传 LOGO 的单文件上限：5MB。 */
const MY_LOGO_MAX_BYTES = 5 * 1024 * 1024
/** 上传对话框允许选择的图片扩展名。 */
const MY_LOGO_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp']
/** PNG 文件头：读取时只接受真正的 PNG，避免被篡改的路径把别的文件当 Logo 返回。 */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47])

/** 「我的 LOGO」的绝对路径：固定为 <数据目录>/branding/my-logo.png。 */
function myLogoAbsPath(): string {
  return join(getConfiguredDataDir(), MY_LOGO_RELATIVE_PATH)
}

/**
 * 只看固定位置的「我的 LOGO」是不是真实文件：
 * 符号链接 / 目录联接、越界真实路径一律视为不存在，不再信任 settings.myLogoPath。
 */
function resolvedMyLogoPath(): string | null {
  const abs = myLogoAbsPath()
  try {
    const stats = lstatSync(abs)
    if (stats.isSymbolicLink() || !stats.isFile()) return null
    if (!isRealPathInside(getConfiguredDataDir(), abs)) return null
    return abs
  } catch {
    return null
  }
}

/** 读取固定位置的「我的 LOGO」：仅接受 ≤5MB 的真实 PNG，异常一律按未设置处理。 */
async function readMyLogoBuffer(): Promise<Buffer | null> {
  const abs = resolvedMyLogoPath()
  if (!abs) return null
  try {
    if ((await fs.stat(abs)).size > MY_LOGO_MAX_BYTES) return null
    const buffer = await fs.readFile(abs)
    if (buffer.length === 0 || buffer.length > MY_LOGO_MAX_BYTES) return null
    if (!buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return null
    return buffer
  } catch {
    return null
  }
}

/** 统一的中文错误信息：保留底层细节，便于排查。 */
function errorDetail(err: unknown, fallback: string): string {
  const detail = err instanceof Error ? err.message : String(err ?? '')
  return detail ? `${fallback}：${detail}` : fallback
}

export function registerCommonIpc(): void {
  handleIpc(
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

  handleIpc(
    CH.dialogOpenFile,
    async (e, filters?: Electron.FileFilter[]): Promise<IpcResult<string | null>> => {
      try {
        const win = BrowserWindow.fromWebContents(e.sender)
        if (!win) return { ok: false, error: '窗口不可用' }
        const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters })
        const picked = r.canceled ? null : (r.filePaths[0] ?? null)
        // 记住用户亲手选中的路径：品牌导入 / 新增版本只接受这里出现过的绝对路径
        if (picked) rememberPickedPath(picked)
        return { ok: true, data: picked }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '选择文件失败' }
      }
    }
  )

  handleIpc(
    CH.appPaths,
    async (): Promise<IpcResult<{ userData: string; dataDir: string }>> => ({
      ok: true,
      data: {
        userData: app.getPath('userData'),
        dataDir: getConfiguredDataDir()
      }
    })
  )

  // 设置「关于」页的运行时信息：版本号与运行环境实时读取，其余取共享常量
  handleIpc(CH.appAbout, async (): Promise<IpcResult<AppAboutInfo>> => {
    try {
      return {
        ok: true,
        data: {
          name: APP_NAME,
          version: app.getVersion(),
          electron: process.versions.electron,
          platform: process.platform,
          license: APP_LICENSE,
          repoUrl: APP_REPO_URL,
          copyright: APP_COPYRIGHT
        }
      }
    } catch {
      return { ok: false, error: '读取应用信息失败' }
    }
  })

  handleIpc(CH.appOpenLogs, async (): Promise<IpcResult<null>> => {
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

  handleIpc(
    CH.appOpenPath,
    async (_e, p: string): Promise<IpcResult<string>> => {
      try {
        // 只允许打开真实存在的本地路径；拒绝 UNC 与 .exe/.bat/.lnk 等可执行类型
        const invalid = validateOpenPath(p)
        if (invalid) return { ok: false, error: invalid }
        const msg = await shell.openPath(resolve(p))
        return { ok: true, data: msg }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '打开路径失败' }
      }
    }
  )

  // 读取软件级「我的 LOGO」：固定读取 <数据目录>/branding/my-logo.png
  // 不再按 settings.myLogoPath 任意解析路径，避免被篡改的 db.json 指向其它文件
  handleIpc(
    CH.appGetMyLogo,
    async (): Promise<IpcResult<{ dataUrl: string } | null>> => {
      try {
        const buffer = await readMyLogoBuffer()
        if (!buffer) return { ok: true, data: null }
        return {
          ok: true,
          data: { dataUrl: `data:image/png;base64,${buffer.toString('base64')}` }
        }
      } catch (err) {
        return { ok: false, error: errorDetail(err, '读取 LOGO 失败') }
      }
    }
  )

  // 上传软件级「我的 LOGO」：路径只能来自主进程对话框，不接受渲染进程传参
  handleIpc(
    CH.appUploadMyLogo,
    async (e): Promise<IpcResult<{ dataUrl: string } | null>> => {
      try {
        const win = BrowserWindow.fromWebContents(e.sender)
        if (!win) return { ok: false, error: '窗口不可用' }
        const r = await dialog.showOpenDialog(win, {
          properties: ['openFile'],
          filters: [{ name: '图片', extensions: MY_LOGO_EXTENSIONS }]
        })
        if (r.canceled || !r.filePaths[0]) return { ok: true, data: null }

        const sourcePath = r.filePaths[0]
        const stats = await fs.stat(sourcePath)
        if (!stats.isFile()) return { ok: false, error: '请选择图片文件' }
        if (stats.size > MY_LOGO_MAX_BYTES) return { ok: false, error: '图片不能超过 5MB' }

        // 统一转成 PNG：兼容 jpg / webp，同时保证后续导出能直接按 png 写入
        const { png: bytes } = await withImageSource(sourcePath, source =>
          renderPhoto({ source, thumbnail: true, metrics: false, width: Number.MAX_SAFE_INTEGER, maxHeight: Number.MAX_SAFE_INTEGER }))
        if (!bytes?.length) return { ok: false, error: '无法识别该图片，请选择有效的 PNG / JPG / WEBP 文件' }
        if (bytes.length > MY_LOGO_MAX_BYTES) return { ok: false, error: '转换 PNG 后超过 5MB，请选择较小的图片' }
        const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)

        const target = myLogoAbsPath()
        ensureDirSync(dirname(target))
        // 先写临时文件再改名：避免写到一半中断留下损坏的 logo。
        // 临时名带 pid + 时间戳且用 wx 独占创建，防止被预置符号链接 / 同名文件干扰
        const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
        try {
          await fs.writeFile(tmp, png, { flag: 'wx' })
          await fs.rename(tmp, target)
        } catch (err) {
          try {
            removeSync(tmp)
          } catch {
            /* 临时文件清理失败不影响错误上报 */
          }
          throw err
        }

        store.data.settings = { ...store.data.settings, myLogoPath: MY_LOGO_RELATIVE_PATH }
        store.save()
        return {
          ok: true,
          data: { dataUrl: `data:image/png;base64,${png.toString('base64')}` }
        }
      } catch (err) {
        return { ok: false, error: errorDetail(err, '上传 LOGO 失败') }
      }
    }
  )

  // 清除软件级「我的 LOGO」：删除文件并清空设置
  handleIpc(CH.appClearMyLogo, async (): Promise<IpcResult<null>> => {
    try {
      removeSync(myLogoAbsPath())
      store.data.settings = { ...store.data.settings, myLogoPath: undefined }
      store.save()
      return { ok: true, data: null }
    } catch (err) {
      return { ok: false, error: errorDetail(err, '删除 LOGO 失败') }
    }
  })
}
