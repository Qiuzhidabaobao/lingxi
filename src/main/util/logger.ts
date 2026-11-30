import { join } from 'path'
import {
  appendFile,
  appendFileSync,
  ensureDirSync,
  existsSync,
  removeSync,
  renameSync,
  statSync
} from 'fs-extra'
import { getConfiguredDataDir } from '@/config'

/** 单个日志文件的最大体积：3MB，超过后轮转。 */
const MAX_LOG_SIZE = 3 * 1024 * 1024
/** 最多保留的日志文件数量：app.log、app.1.log、app.2.log。 */
const MAX_LOG_FILES = 3

/** 日志目录是否已确认创建成功；失败时下次写日志会重新尝试。 */
let dirReady = false
/** 当前 app.log 的缓存体积：避免每条日志都 statSync（高频率写入时非常伤磁盘）。 */
let currentSize = -1
/** 待写入的日志行；批量异步 append，避免每条日志同步阻塞主进程。 */
let queue: string[] = []
let flushing = false

/** 日志目录：<数据目录>/logs（数据目录可由用户在设置中迁移）。 */
export function getLogDir(): string {
  return join(getConfiguredDataDir(), 'logs')
}

/** 确保日志目录存在。任何失败都被吞掉，绝不影响调用方。 */
export function initLogger(): void {
  try {
    // 切换数据目录前先把旧队列写掉，避免日志跑到新目录
    flushLogQueueSync()
    ensureDirSync(getLogDir())
    dirReady = true
    currentSize = -1
  } catch {
    dirReady = false
  }
}

/** 日志文件路径：index 为 0 时是 app.log，其余为 app.1.log / app.2.log。 */
function logFilePath(index: number): string {
  const suffix = index === 0 ? '' : `.${index}`
  return join(getLogDir(), `app${suffix}.log`)
}

/**
 * 当前日志超过 3MB 时轮转：
 * app.1.log → app.2.log，app.log → app.1.log，旧的 app.2.log 丢弃。
 * 体积用缓存值判断，只有真的需要轮转时才 statSync。
 */
function rotateIfNeeded(): void {
  const current = logFilePath(0)
  if (currentSize < 0) {
    currentSize = existsSync(current) ? statSync(current).size : 0
  }
  if (currentSize < MAX_LOG_SIZE) return
  for (let i = MAX_LOG_FILES - 1; i >= 1; i--) {
    const dst = logFilePath(i)
    if (existsSync(dst)) removeSync(dst)
    const src = logFilePath(i - 1)
    if (existsSync(src)) renameSync(src, dst)
  }
  currentSize = 0
}

/** 把 meta 序列化成单行 JSON；循环引用、Error 等都能安全输出。 */
function stringifyMeta(meta: unknown): string {
  if (meta === undefined) return ''
  try {
    if (meta instanceof Error) {
      return JSON.stringify({ name: meta.name, message: meta.message, stack: meta.stack })
    }
    const json = JSON.stringify(meta)
    return typeof json === 'string' ? json : String(meta)
  } catch {
    return String(meta)
  }
}

/** 异步批量写入队列；写失败时直接丢弃这批日志，绝不影响主流程。 */
function flushLogQueue(): void {
  if (flushing || queue.length === 0) return
  flushing = true
  const batch = queue.join('')
  queue = []
  const file = logFilePath(0)
  try {
    if (!dirReady) {
      ensureDirSync(getLogDir())
      dirReady = true
    }
    try {
      rotateIfNeeded()
    } catch {
      /* 轮转失败不影响本次写入 */
    }
    appendFile(file, batch, 'utf8', (err) => {
      if (!err) currentSize += Buffer.byteLength(batch)
      flushing = false
      if (queue.length > 0) setImmediate(flushLogQueue)
    })
  } catch {
    flushing = false
  }
}

/** 退出 / 切换日志目录时同步写完剩余队列。 */
export function flushLogQueueSync(): void {
  if (queue.length === 0) return
  const batch = queue.join('')
  queue = []
  try {
    if (!dirReady) {
      ensureDirSync(getLogDir())
      dirReady = true
    }
    rotateIfNeeded()
    appendFileSync(logFilePath(0), batch, 'utf8')
    currentSize += Buffer.byteLength(batch)
  } catch {
    /* 日志绝不能影响主流程 */
  }
}

/** 格式化并写入一行日志；任何写入/轮转/控制台错误都不向外抛出。 */
function write(level: string, message: string, meta?: unknown): void {
  try {
    const metaText = stringifyMeta(meta)
    const line = `[${new Date().toISOString()}] [${level}] ${message}${
      metaText ? ` ${metaText}` : ''
    }\n`
    queue.push(line)
    if (!flushing) setImmediate(flushLogQueue)
    try {
      console.log(line.trimEnd())
    } catch {
      /* 控制台不可用时忽略 */
    }
  } catch {
    /* 日志绝不能影响主流程 */
  }
}

export function logInfo(message: string, meta?: unknown): void {
  write('INFO', message, meta)
}

export function logWarn(message: string, meta?: unknown): void {
  write('WARN', message, meta)
}

export function logError(message: string, meta?: unknown): void {
  write('ERROR', message, meta)
}

export function logDebug(message: string, meta?: unknown): void {
  write('DEBUG', message, meta)
}

/** 记录一次耗时（毫秒），meta 可附带上下文，如文件数、RSS 等。 */
export function logPerf(label: string, durMs: number, meta?: unknown): void {
  const duration = Number.isFinite(durMs) ? Math.round(durMs * 100) / 100 : durMs
  write('PERF', `${label} ${duration}ms`, meta)
}
