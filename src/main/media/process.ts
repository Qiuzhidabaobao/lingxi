import { app, utilityProcess, type UtilityProcess } from 'electron'
import { join } from 'path'
import type { jobs } from './jobs'
import { createQueue } from './queue'
import { logWarn } from '@/util/logger'

type Tasks = typeof jobs
type Reply = { id: number; result?: unknown; error?: string }
type Pending = { finish: (reply: Reply) => void; timer: NodeJS.Timeout }
let exiting = false

/** 按需启动。较慢的设计稿解析或整份 RAW 摘要不能挡住已有小图的读取。 */
function createService(name: string, concurrency: number, timeout: number) {
  const queue = createQueue(concurrency)
  const pending = new Map<number, Pending>()
  let worker: UtilityProcess | undefined
  let idle: NodeJS.Timeout | undefined
  let serial = 0

  function stop(error: string): void {
    clearTimeout(idle)
    const previous = worker
    worker = undefined
    for (const [id, request] of pending) {
      clearTimeout(request.timer)
      request.finish({ id, error })
    }
    pending.clear()
    previous?.kill()
  }

  function start(): UtilityProcess {
    const child = utilityProcess.fork(join(__dirname, 'mediaWorker.js'), [], { serviceName: name })
    child.on('message', (reply: Reply) => {
      if (worker !== child) return
      const job = pending.get(reply.id)
      if (!job) return
      clearTimeout(job.timer)
      pending.delete(reply.id)
      job.finish(reply)
      if (!pending.size) idle = setTimeout(() => stop('空闲退出'), 30_000)
    })
    child.once('exit', code => {
      if (worker !== child) return
      worker = undefined
      if (code || pending.size) logWarn('图片子进程意外退出', { name, code })
      stop('图片子进程已退出')
    })
    return child
  }

  app.on('will-quit', () => {
    exiting = true
    stop('应用正在退出')
  })

  return (task: keyof Tasks, args: unknown[]): Promise<unknown> => queue.run(async () => {
    if (exiting) throw new Error('应用正在退出')
    clearTimeout(idle)
    const child = worker ??= start()
    return new Promise((resolve, reject) => {
      const id = ++serial
      const timer = setTimeout(() => {
        logWarn('图片处理超时', { name, task })
        stop('图片处理超时')
      }, timeout)
      pending.set(id, { timer, finish: reply => {
        if (reply.error !== undefined) reject(new Error(reply.error))
        else resolve(reply.result)
      } })
      try {
        child.postMessage({ id, task, args })
      } catch {
        stop('无法发送图片任务')
      }
    })
  })
}

const cache = createService('灵析 · 缩略图缓存', 4, 20_000)
const previews = createService('灵析 · RAW 快速预览', 1, 90_000)
const sources = createService('灵析 · 原片与设计稿分析', 1, 90_000)

export function runMedia<K extends keyof Tasks>(task: K, ...args: Parameters<Tasks[K]>): Promise<Awaited<ReturnType<Tasks[K]>>> {
  const run = task === 'rawPreview' ? previews : task === 'readCache' || task === 'removeCache' ? cache : sources
  return run(task, args) as Promise<Awaited<ReturnType<Tasks[K]>>>
}
