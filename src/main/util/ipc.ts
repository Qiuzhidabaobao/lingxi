// 2026-12-01 · 0.28.2 校验主窗口 IPC 并在迁移期间暂停业务请求。
import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { CH } from '@shared/types'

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

/** 存储切换期间暂停业务入口，等此前已受理的请求全部结束。 */
export function handleIpc<Args extends unknown[]>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: Args) => unknown
): void {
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
    const pending = Promise.resolve().then(() => handler(event, ...args))
    inFlight.add(pending)
    try {
      return await pending
    } finally {
      inFlight.delete(pending)
    }
  })
}
