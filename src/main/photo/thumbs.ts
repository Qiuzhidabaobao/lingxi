import { app, BrowserWindow } from 'electron'
import { promises as fs } from 'fs'
import { randomUUID } from 'crypto'
import { createQueue } from '@/media/queue'
import { join } from 'path'
import type { PhotoRenderJob, PhotoRenderResult } from '@shared/types'
import { store } from '@/store'
import { isValidFileId } from '@/util/security'

let worker: BrowserWindow | undefined
let idle: NodeJS.Timeout | undefined
let exiting = false

function dispose(): void {
  clearTimeout(idle)
  if (worker && !worker.isDestroyed()) worker.destroy()
  worker = undefined
}

app.on('will-quit', () => {
  exiting = true
  dispose()
})

// 文件库、品牌资产、报价单和摄影分析共用一个沙箱，同一时刻只有一张原图在解码。
const queue = createQueue(1)
export function renderPhoto(job: PhotoRenderJob): Promise<PhotoRenderResult> {
  return queue.run(() => render(job))
}

async function render(job: PhotoRenderJob): Promise<PhotoRenderResult> {
  if (exiting) throw new Error('应用正在退出')
  clearTimeout(idle)
  try {
    if (!worker || worker.isDestroyed()) {
      worker = new BrowserWindow({
        show: false, width: 32, height: 32,
        webPreferences: {
          preload: join(__dirname, '../preload/photo.js'),
          sandbox: true, contextIsolation: true, nodeIntegration: false,
          offscreen: true, backgroundThrottling: false
        }
      })
      worker.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      worker.webContents.on('will-navigate', event => event.preventDefault())
      const startup = setTimeout(dispose, 30_000)
      try {
        if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
          await worker.loadURL(new URL('/thumbnails.html', process.env.ELECTRON_RENDERER_URL).href)
        } else {
          await worker.loadFile(join(__dirname, '../renderer/thumbnails.html'))
        }
      } finally {
        clearTimeout(startup)
      }
    }
    const contents = worker.webContents
    return await new Promise<PhotoRenderResult>((resolve, reject) => {
      const ipc = contents.ipc
      const cleanup = (): void => {
        clearTimeout(timer)
        ipc.removeListener('photo:rendered', finish)
        contents.removeListener('render-process-gone', failed)
        contents.removeListener('destroyed', failed)
      }
      const finish = (_event: Electron.IpcMainEvent, result: PhotoRenderResult): void => {
        cleanup()
        resolve(result)
      }
      const failed = (): void => {
        cleanup()
        reject(new Error('图片处理窗口退出或超时'))
      }
      const timer = setTimeout(failed, 30_000)
      ipc.once('photo:rendered', finish)
      contents.once('render-process-gone', failed)
      contents.once('destroyed', failed)
      contents.send('photo:render', job)
    })
  } catch (error) {
    dispose()
    throw error
  } finally {
    if (worker) idle = setTimeout(dispose, 15_000)
  }
}

/** 原子写入仅供网格使用的 PNG，不改动原图。 */
export async function writePhotoThumb(
  fileId: string, png: Uint8Array, size?: number, current: () => boolean = () => true
): Promise<string> {
  if (!isValidFileId(fileId) || !png.length) throw new Error('缩略图无效')
  const dir = store.getThumbsDir()
  const target = join(dir, fileId + (size ? '@' + size : '') + '.png')
  const temp = target + '.' + randomUUID() + '.tmp'
  await fs.mkdir(dir, { recursive: true })
  try {
    await fs.writeFile(temp, png, { flag: 'wx' })
    if (!current() || store.getThumbsDir() !== dir) throw new Error('原图已变动')
    await fs.rename(temp, target)
    return store.toDataRelative(target)
  } catch (error) {
    await fs.unlink(temp).catch(() => undefined)
    throw error
  }
}
