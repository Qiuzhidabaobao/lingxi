import { contextBridge, ipcRenderer } from 'electron'

// 统一的 IPC 通道封装：renderer 通过 window.api.invoke(channel, ...args) 调用主进程。
// 功能模块不需要修改本文件。
contextBridge.exposeInMainWorld('api', {
  invoke: (channel: string, ...args: unknown[]): Promise<unknown> =>
    ipcRenderer.invoke(channel, ...args),
  on: (channel: string, cb: (...args: unknown[]) => void): (() => void) => {
    const listener = (_e: unknown, ...a: unknown[]): void => cb(...a)
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  }
})
