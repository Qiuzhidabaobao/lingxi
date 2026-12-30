// 2026-12-01 · 0.28.2 校验主窗口 IPC 并在迁移期间暂停业务请求。
import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { CH } from '@shared/types'
import { logPerf } from './logger'

// Only internal project operations registered here can be reused by the local editor.
export const editorIndex=Symbol('studio index')
const projectHandlers = new Map<string, (event:IpcMainInvokeEvent, args:any)=>any>()
export async function projectOperation(event:IpcMainInvokeEvent, channel:string, args:unknown) {
  const fn=projectHandlers.get(channel)
  if (!fn || !owner || event.sender!==owner || owner.isDestroyed() || migration) throw Error('管理器不可用或正在迁移')
  const task=Promise.resolve().then(()=>fn(event,args))
  inFlight.add(task)
  try {
    const result=await task
    if (!result?.ok) throw Error(result?.error||'操作失败')
    return result.data
  } finally {inFlight.delete(task)}
}
const inFlight = new Set<Promise<unknown>>()
let owner: WebContents | undefined
let trustedUrl: ((url: string) => boolean) | undefined
let migration: Promise<unknown> | undefined

export function setIpcOwner(contents: WebContents, isAppUrl: (url: string) => boolean): void {
  owner = contents
  trustedUrl = isAppUrl
}

export function waitForStorageMigration(): Promise<unknown> | undefined {
  return migration
}

// 只记录主线程同步执行的部分，文件读写或对话框的异步等待不计入。
export function monitorResponsiveness(): void {
  const interval = 250
  let previous = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    const lag = now - previous - interval
    previous = now
    if (lag >= 120 && lag < 15_000) logPerf('main.eventLoopLag', lag, { pending: inFlight.size })
  }, interval)
  timer.unref()

  let nextReport = 0
  handleIpc(CH.appLongTask, (_event, ms: number) => {
    if (!Number.isFinite(ms) || ms < 120 || ms > 60_000 || performance.now() < nextReport) return
    nextReport = performance.now() + 5000
    logPerf('renderer.longTask', ms)
  })
}

/** 存储切换期间暂停业务入口，等此前已受理的请求全部结束。 */
export function handleIpc<Args extends unknown[]>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: Args) => unknown
): void {
  if(new Set<string>([CH.projectScan, CH.fileCreateVersion, CH.fileSetLabels, CH.fileReveal,
    CH.quotationSave, CH.canvasLoad, CH.canvasSave, CH.canvasImportDataUrl, CH.deliveryHistory,
    CH.brandAssetDataUrl, CH.exportRun]).has(channel))projectHandlers.set(channel,handler as any)
  ipcMain.handle(channel, async (event, ...args: Args) => {
    const frame = event.senderFrame
    const mainFrame = event.sender.mainFrame
    if (!owner || event.sender.id !== owner.id || !frame || !mainFrame ||
        frame.processId !== mainFrame.processId || frame.routingId !== mainFrame.routingId ||
        !trustedUrl?.(frame.url)) {
      return { ok: false, error: '请求来源不可用' }
    }
    if (migration) return { ok: false, error: '正在迁移数据，请稍后重试' }
    if (channel === CH.appSetStorage) {
      migration = Promise.allSettled(inFlight).then(() => handler(event, ...args))
      try {
        return await migration
      } finally {
        migration = undefined
      }
    }
    const pending = Promise.resolve().then(() => {
      const start = performance.now()
      try {
        return handler(event, ...args)
      } finally {
        const elapsed = performance.now() - start
        if (elapsed >= 100) logPerf('main.syncIpc', elapsed, { channel })
      }
    })
    inFlight.add(pending)
    try {
      return await pending
    } finally {
      inFlight.delete(pending)
    }
  })
}
