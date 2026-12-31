import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { CH, EVT } from '@shared/types'

// 统一 IPC 桥：只转发契约里声明的通道，渲染进程被注入脚本时也无法调用未授权通道。
const ALLOWED_INVOKE = new Set<string>(Object.values(CH))
const ALLOWED_EVENTS = new Set<string>(Object.values(EVT))

contextBridge.exposeInMainWorld('api',{
  localAI:(op:string,q:unknown={})=>ipcRenderer.invoke('lingxi:local-ai',op,op==='install'?{kind:(q as any).kind}:q),
  importWeights:(kind:string,files:File[])=>ipcRenderer.invoke('lingxi:local-ai','install',{kind,paths:files.map(f=>webUtils.getPathForFile(f))}),
  invoke: (channel: string, ...args: unknown[]): Promise<unknown> => {
    if (!ALLOWED_INVOKE.has(channel)) {
      return Promise.reject(new Error(`不允许的 IPC 通道：${String(channel)}`))
    }
    return ipcRenderer.invoke(channel, ...args)
  },
  on: (channel: string, cb: (...args: unknown[]) => void): (() => void) => {
    if (!ALLOWED_EVENTS.has(channel)) return () => undefined
    const listener = (_e: unknown, ...a: unknown[]): void => cb(...a)
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  },
  // Electron 32+ 已移除 File.path；拖入画布的文件必须通过 webUtils 取真实路径。
  getPathForFile: (file: File): string => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  }
})
