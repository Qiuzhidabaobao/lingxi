// 报价单缩略图加载器：模块级 LRU 缓存 + 并发上限 4 的任务队列 + 节流合并的进度通知。
//
// 旧实现用 Promise.all 一次性对所有报价行并发调用 api.files.thumbDataUrl，
// 每张图都是 400px 宽 PNG 的 base64（几十 ~ 几百 KB），图片一多就是几十 MB 字符串跨 IPC
// 并一次性解码，渲染进程主线程会直接卡死。这里改为：
// 1) 只取 120px 小图（api.files.thumbSmall），单张通常只有几 KB；
// 2) 模块级 Map 做 LRU 缓存（上限 300），组件卸载 / 重新打开编辑器都不丢，
//    只有切换项目才清空；已缓存的 fileId 直接命中，不再发请求；
// 3) 队列并发上限 4，同一 fileId 用 in-flight 集合去重；
// 4) 进度用 100ms 的节流合并成一次 setState，渐进刷新表格而不是一次性全量重渲染。
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '@/api'
import type { QuotationRow } from '@shared/types'

/** 与主进程 files:thumbSmall 的默认尺寸保持一致。 */
const THUMB_SIZE = 120
/** 缩略图 LRU 缓存条数上限。 */
const CACHE_LIMIT = 300
/** 同时请求缩略图的任务数上限。 */
const CONCURRENCY = 4
/** 进度合并窗口（ms）：每完成若干张图只触发一次组件更新。 */
const FLUSH_INTERVAL = 100

/** fileId → 小图 dataUrl；Map 的插入顺序即 LRU 顺序。 */
const thumbCache = new Map<string, string>()
/** 正在请求的 fileId，避免同一个文件重复入队。 */
const inflight = new Set<string>()
/** 已确认没有缩略图的 fileId，避免每次打开编辑器都重试。 */
const failed = new Set<string>()
/** 模块级任务队列：所有报价单面板实例共享同一份并发额度。 */
const taskQueue: Array<() => Promise<void>> = []
let taskRunning = 0
/** 缓存代次：切换项目 / 清空缓存时 +1，用于丢弃清空之前发出的异步结果。 */
let generation = 0
/** 当前缓存属于哪个项目，用于在切换项目时清空。 */
let cacheProjectId: string | null = null
/** 订阅缩略图缓存变化的组件。 */
const listeners = new Set<() => void>()
let flushTimer: ReturnType<typeof setTimeout> | null = null

/** 节流通知：80~120ms 内多次缩略图到达只合并成一次 setState。 */
function notifyThrottled(): void {
  if (flushTimer !== null) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    for (const listener of listeners) listener()
  }, FLUSH_INTERVAL)
}

/** 写入缓存并淘汰最久未使用的条目（Map 插入顺序即 LRU 顺序）。 */
function putThumb(fileId: string, dataUrl: string): void {
  thumbCache.delete(fileId)
  thumbCache.set(fileId, dataUrl)
  while (thumbCache.size > CACHE_LIMIT) {
    const oldest = thumbCache.keys().next().value
    if (oldest === undefined) break
    thumbCache.delete(oldest)
  }
}

/** 读取缓存；命中时把它移到 LRU 末尾。 */
function readThumb(fileId: string): string | undefined {
  const value = thumbCache.get(fileId)
  if (value === undefined) return undefined
  thumbCache.delete(fileId)
  thumbCache.set(fileId, value)
  return value
}

function clearCache(): void {
  generation += 1
  thumbCache.clear()
  inflight.clear()
  failed.clear()
  // 丢弃还没开始执行的旧任务：它们属于上一个项目，继续跑只会白白占用并发额度。
  taskQueue.length = 0
}

/** 切换项目时清空模块缓存；同一项目（含组件卸载后重开）保留缓存。 */
function switchProject(projectId: string | null): void {
  if (cacheProjectId === projectId) return
  cacheProjectId = projectId
  clearCache()
}

function pump(): void {
  while (taskRunning < CONCURRENCY && taskQueue.length > 0) {
    const task = taskQueue.shift()
    if (!task) return
    taskRunning += 1
    void task()
      .catch(() => undefined)
      .finally(() => {
        taskRunning -= 1
        pump()
      })
  }
}

function enqueue(task: () => Promise<void>): void {
  taskQueue.push(task)
  pump()
}

export interface QuotationThumbs {
  /** 缓存版本号：每次缩略图批量到达 +1，供列定义依赖它刷新缩略图列。 */
  version: number
  /** 读取缩略图（命中会刷新 LRU）；未缓存返回 undefined。 */
  getThumb: (fileId: string | undefined) => string | undefined
  /** 把 rows 里尚未缓存的 fileId 加入队列；已缓存 / 在途 / 已失败的直接跳过。 */
  ensureThumbs: (rows: QuotationRow[]) => void
  /** 主动清空缓存（切换项目时由 hook 自动调用）。 */
  clear: () => void
}

/**
 * 报价单缩略图 hook。
 * @param projectId 当前项目 id；变化时清空模块缓存，避免把上一个项目的图带过来。
 */
export function useQuotationThumbs(projectId: string | null): QuotationThumbs {
  const [version, setVersion] = useState(0)
  const aliveRef = useRef(true)
  const lastProjectRef = useRef<string | null | undefined>(undefined)

  useEffect(() => {
    aliveRef.current = true
    const listener = (): void => {
      if (aliveRef.current) setVersion((v) => v + 1)
    }
    listeners.add(listener)
    return () => {
      aliveRef.current = false
      listeners.delete(listener)
    }
  }, [])

  // 只在项目真正变化时清空缓存；组件卸载 / 重开不会丢图。
  useEffect(() => {
    if (lastProjectRef.current === projectId) return
    lastProjectRef.current = projectId
    switchProject(projectId)
    if (aliveRef.current) setVersion((v) => v + 1)
  }, [projectId])

  const getThumb = useCallback((fileId: string | undefined): string | undefined => {
    if (!fileId) return undefined
    return readThumb(fileId)
  }, [])

  const ensureThumbs = useCallback(
    (rows: QuotationRow[]): void => {
      if (!projectId) return
      switchProject(projectId)
      const gen = generation
      const ids = new Set<string>()
      for (const row of rows) {
        if (row.fileId) ids.add(row.fileId)
      }
      for (const fileId of ids) {
        if (thumbCache.has(fileId) || inflight.has(fileId) || failed.has(fileId)) continue
        inflight.add(fileId)
        enqueue(async () => {
          let dataUrl = ''
          try {
            const r = await api.files.thumbSmall(fileId, THUMB_SIZE)
            if (r.ok && r.data?.dataUrl) dataUrl = r.data.dataUrl
          } catch {
            dataUrl = ''
          } finally {
            // 只有同一代次才清理 in-flight：切项目后会开启新一代请求，
            // 旧请求结束时不能把新请求的 in-flight 标记误删。
            if (gen === generation) inflight.delete(fileId)
          }
          // 期间切换过项目：丢弃本次结果，避免旧项目的图写进新缓存
          if (gen !== generation) return
          if (dataUrl) {
            putThumb(fileId, dataUrl)
            notifyThrottled()
          } else {
            failed.add(fileId)
          }
        })
      }
    },
    [projectId]
  )

  const clear = useCallback((): void => {
    clearCache()
    if (aliveRef.current) setVersion((v) => v + 1)
  }, [])

  return { version, getThumb, ensureThumbs, clear }
}
