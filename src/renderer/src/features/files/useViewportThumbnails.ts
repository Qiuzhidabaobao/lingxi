// 视口驱动的缩略图加载：单个共享 IntersectionObserver + LRU 缓存 + 并发上限 4 的任务队列。
// 只有进入 / 临近视口的文件行才会请求缩略图，避免上千个文件同时排队栅格化（PDF / PSD 会拉起
// pdfjs / canvas，一次性全部排队会把渲染进程卡死）。
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProjectFile } from '@shared/types'
import { api } from '@/api'
import { isRasterPreviewable, renderRasterPreview } from '@/utils/preview'

/** 缩略图 LRU 缓存条数上限：超过后淘汰最久未使用的条目。 */
const CACHE_LIMIT = 60
/** 同时生成缩略图的任务数（图片走主进程读盘快速路径，可适当提高；仍有队列兜底防卡死）。 */
const CONCURRENCY = 4
/** 文件行提前 400px 进入视口就开始生成，滚动时不容易看到空白卡片。 */
const ROOT_MARGIN = '400px'
/** 主进程 nativeImage 可直接缩放的图片扩展名（与主进程 handler 的集合保持一致）。 */
const NATIVE_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp'])
/** 文档类扩展名：先查磁盘缓存，生成成功后回写落盘（PSD 走渲染端栅格化，PS/AI/EPS 可能是主进程预览）。 */
const DOC_RENDER_EXTENSIONS = new Set(['.psd', '.pdf', '.ai', '.eps', '.ps'])
/**
 * pdfjs 失败后回退到主进程预览（api.ai.previewPs）的扩展名：
 * - .ai / .eps / .ps：主进程解析内嵌位图预览（DOS-EPS 的 TIFF 预览 / %%BeginPreview），纯 JS、不依赖 Ghostscript；
 * - .pdf：主进程尝试 Ghostscript（不可用时返回失败，保持“无法预览”）。
 * 顺序不能反：PDF 兼容的 AI 走 pdfjs 最清晰，只有它渲染不出来才用内嵌预览兜底。
 */
const PS_PREVIEW_FALLBACK_EXTENSIONS = new Set(['.ai', '.eps', '.ps', '.pdf'])

/** 把图片 dataUrl 解码成 Image，失败时 reject（调用方统一 try/catch）。 */
function decodeDataUrlImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      img.onload = null
      img.onerror = null
      resolve(img)
    }
    img.onerror = () => {
      img.onload = null
      img.onerror = null
      reject(new Error('图片解码失败'))
    }
    img.src = dataUrl
  })
}

/**
 * 主进程的内嵌预览返回的是 BMP dataUrl（Chromium 能直接显示），但缩略图缓存约定是
 * `thumbs/<id>.png`。落盘前用 canvas 转成 PNG，保证缓存文件内容与扩展名 / MIME 一致；
 * 转换失败则沿用原 dataUrl（不影响显示）。
 */
async function normalizePreviewDataUrl(dataUrl: string): Promise<string> {
  if (!dataUrl.startsWith('data:image/bmp')) return dataUrl
  try {
    const img = await decodeDataUrlImage(dataUrl)
    const width = img.naturalWidth
    const height = img.naturalHeight
    if (width <= 0 || height <= 0) return dataUrl
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return dataUrl
    ctx.drawImage(img, 0, 0, width, height)
    return canvas.toDataURL('image/png')
  } catch {
    return dataUrl
  }
}

// 模块级队列：所有实例共享同一份并发额度，避免多个组件各自拉起渲染任务。
const taskQueue: Array<() => Promise<void>> = []
let taskRunning = 0

function pumpTasks(): void {
  while (taskRunning < CONCURRENCY && taskQueue.length > 0) {
    const task = taskQueue.shift()
    if (!task) return
    taskRunning += 1
    void task().finally(() => {
      taskRunning -= 1
      pumpTasks()
    })
  }
}

function enqueueTask(task: () => Promise<void>): void {
  taskQueue.push(task)
  pumpTasks()
}

/** 写入缓存并淘汰最久的条目（Map 的插入顺序即 LRU 顺序）。 */
function cachePut(cache: Map<string, string>, fileId: string, dataUrl: string): void {
  cache.delete(fileId)
  cache.set(fileId, dataUrl)
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

export interface ViewportThumbnails {
  /** 读取缩略图缓存；命中会把它移到 LRU 末尾（最近使用）。 */
  thumbOf: (fileId: string) => string | undefined
  /** 主动确保某文件有缩略图（详情抽屉等不在文件行内的场景）。 */
  ensureThumb: (file: ProjectFile) => void
  /** 该文件是否已生成失败（失败不再重试，避免无限请求）。 */
  hasFailed: (fileId: string) => boolean
  /** 丢弃单个文件的缓存与失败标记（文件内容变化后重新生成）。 */
  invalidate: (fileId: string) => void
  /** 清空全部缓存（切换项目 / 刷新 / 重新扫描）。 */
  clear: () => void
  /** 开始观察某个文件行元素（行组件挂载时调用）。 */
  observeRow: (el: Element, fileId: string) => void
  /** 停止观察某个文件行元素（行组件卸载时调用）。 */
  unobserveRow: (el: Element) => void
  /** 缓存版本号：缓存内容每次变化 +1（详情抽屉用它感知缓存被淘汰后重新取图）。 */
  cacheVersion: number
}

/**
 * 文件行缩略图的视口驱动加载器。
 * @param files 当前文件列表，用于把观察到的行映射回文件记录
 * @param projectId 项目 id，切换项目时重建观察器并清空缓存
 */
export function useViewportThumbnails(
  files: ProjectFile[],
  projectId: string | null
): ViewportThumbnails {
  // fileId -> dataUrl，插入顺序即 LRU 顺序
  const cacheRef = useRef<Map<string, string>>(new Map())
  // 正在生成（已入队但未完成）的文件，避免重复入队
  const inflightRef = useRef<Set<string>>(new Set())
  // 生成失败的文件，避免同一文件反复重试
  const failedRef = useRef<Set<string>>(new Set())
  // 缓存代次：清空缓存时 +1，用于丢弃清空之前发出的异步结果
  const genRef = useRef(0)
  const aliveRef = useRef(true)
  // 单个共享观察器：所有文件行共用
  const observerRef = useRef<IntersectionObserver | null>(null)
  // 已挂载的行元素 -> fileId（观察器回调里反查文件）
  const rowFileIdsRef = useRef<Map<Element, string>>(new Map())
  // 缓存版本号：每次缩略图缓存变化 +1，供外部（详情抽屉）在缓存被淘汰后重新取图
  const [cacheVersion, setCacheVersion] = useState(0)

  // 最新文件表：观察器回调是异步的，必须读最新数据（thumbnailPath 可能在扫描后变化）。
  // 注意用空 Map 初始化，再在 effect 里重建，避免每次渲染都构造一次 Map（渲染很频繁）。
  const filesByIdRef = useRef<Map<string, ProjectFile>>(new Map())
  useEffect(() => {
    filesByIdRef.current = new Map(files.map((f) => [f.id, f]))
  }, [files])

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  /** 入队生成一个文件的缩略图（已缓存 / 在途 / 已失败则跳过）。 */
  const ensureThumb = useCallback((file: ProjectFile): void => {
    if (!file || !file.id) return
    const id = file.id
    const ext = (file.ext || '').toLowerCase()
    // .ps 不在渲染端可栅格化列表里（pdfjs 不认），但能靠主进程内嵌预览出图，单独放行。
    const psFallback = PS_PREVIEW_FALLBACK_EXTENSIONS.has(ext)
    if (!isRasterPreviewable(ext) && !psFallback) return
    if (
      cacheRef.current.has(id) ||
      inflightRef.current.has(id) ||
      failedRef.current.has(id)
    ) {
      return
    }
    inflightRef.current.add(id)
    const gen = genRef.current
    enqueueTask(async () => {
      let dataUrl = ''
      try {
        // 图片优先由主进程用 nativeImage 缩成小图：只传一个很小的 dataUrl，
        // 避免把几十 MB 的原图整块读进渲染进程再解码（PSD / PDF 等仍走渲染端栅格化）。
        if (NATIVE_IMAGE_EXTENSIONS.has(ext)) {
          const rt = await api.files.imageThumb(id)
          if (rt.ok && rt.data && rt.data.dataUrl) dataUrl = rt.data.dataUrl
        }
        // PSD / PDF / AI / EPS：先查主进程磁盘缓存（上次渲染已落盘则直接读，秒回），
        // 命中就不再读原图字节 + 拉起 pdfjs / ag-psd 栅格化。
        const needsDocRender = !dataUrl && DOC_RENDER_EXTENSIONS.has(ext)
        if (needsDocRender) {
          const cached = await api.files.thumbDataUrl(id)
          if (cached.ok && cached.data && cached.data.dataUrl) dataUrl = cached.data.dataUrl
        }
        // 主进程不支持（unsupported）/ 失败时，回落到已保存的缩略图
        if (!dataUrl && file.thumbnailPath) {
          const r = await api.files.thumbDataUrl(id)
          if (r.ok && r.data && r.data.dataUrl) dataUrl = r.data.dataUrl
        }
        // 仍然没有：读原始字节在渲染进程里栅格化（PSD / PDF / AI / EPS 等）
        if (!dataUrl) {
          const rb = await api.ai.readBytes(id)
          if (rb.ok && rb.data) {
            const rendered = await renderRasterPreview(ext, rb.data.bytes)
            if (rendered && rendered.dataUrl) {
              dataUrl = rendered.dataUrl
              // 文档类渲染结果落盘，下次直接走上面的读盘快速路径（fire-and-forget，失败忽略）
              if (needsDocRender) {
                void api.ai.saveThumbnail(id, dataUrl).catch(() => undefined)
              }
            }
          }
        }
        // pdfjs 渲染不出来（非 PDF 兼容的 PostScript 版 .ai / .eps / .ps，或 DOS-EPS 二进制封装，
        // 或损坏的 .pdf）时，回退到主进程：.ai/.eps/.ps 解析内嵌位图预览（纯 JS，无需 Ghostscript），
        // .pdf 则尝试 Ghostscript。成功则用该 dataUrl 入缓存并落盘。
        if (!dataUrl && psFallback) {
          const ps = await api.ai.previewPs(id)
          if (ps.ok && ps.data && ps.data.dataUrl) {
            // 内嵌位图预览是 BMP；缩略图缓存是 .png，落盘前统一转成 PNG（保证 MIME 一致）
            dataUrl = await normalizePreviewDataUrl(ps.data.dataUrl)
            // 落盘（fire-and-forget，失败忽略）：下次直接命中磁盘缓存，不必再解析一遍
            if (needsDocRender) {
              void api.ai.saveThumbnail(id, dataUrl).catch(() => undefined)
            }
          }
        }
      } catch {
        dataUrl = ''
      }
      if (genRef.current !== gen) return // 期间清空过缓存，丢弃本次结果
      if (dataUrl) cachePut(cacheRef.current, id, dataUrl)
      else failedRef.current.add(id)
      inflightRef.current.delete(id)
      if (aliveRef.current && genRef.current === gen) setCacheVersion((v) => v + 1)
    })
  }, [])

  /** 读取缓存：命中即刷新 LRU 顺序（渲染期读，只改动 ref 里的 Map，不触发额外渲染）。 */
  const thumbOf = useCallback((fileId: string): string | undefined => {
    const cache = cacheRef.current
    const value = cache.get(fileId)
    if (value === undefined) return undefined
    cache.delete(fileId)
    cache.set(fileId, value)
    return value
  }, [])

  const hasFailed = useCallback((fileId: string): boolean => failedRef.current.has(fileId), [])

  const invalidate = useCallback((fileId: string): void => {
    cacheRef.current.delete(fileId)
    failedRef.current.delete(fileId)
    inflightRef.current.delete(fileId)
    setCacheVersion((v) => v + 1)
  }, [])

  const clear = useCallback((): void => {
    genRef.current += 1
    cacheRef.current.clear()
    inflightRef.current.clear()
    failedRef.current.clear()
    setCacheVersion((v) => v + 1)
    // 重新观察所有行：仍在视口内的行会再收到一次观察回调，重新生成被清掉的可见缩略图
    // （IntersectionObserver 只在相交状态变化时回调，单纯清空缓存不会触发）。
    const io = observerRef.current
    if (io) {
      for (const el of rowFileIdsRef.current.keys()) {
        io.unobserve(el)
        io.observe(el)
      }
    }
  }, [])

  const observeRow = useCallback((el: Element, fileId: string): void => {
    rowFileIdsRef.current.set(el, fileId)
    observerRef.current?.observe(el)
  }, [])

  const unobserveRow = useCallback((el: Element): void => {
    rowFileIdsRef.current.delete(el)
    observerRef.current?.unobserve(el)
  }, [])

  // 重建共享观察器（切换项目时断开旧观察器并重新观察仍挂载的行）。
  useEffect(() => {
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const fileId = rowFileIdsRef.current.get(entry.target)
          if (!fileId) continue
          const file = filesByIdRef.current.get(fileId)
          if (file) ensureThumb(file)
        }
      },
      { rootMargin: ROOT_MARGIN }
    )
    observerRef.current = io
    for (const el of rowFileIdsRef.current.keys()) io.observe(el)
    return () => {
      io.disconnect()
      observerRef.current = null
    }
  }, [ensureThumb, projectId])

  return {
    thumbOf,
    ensureThumb,
    hasFailed,
    invalidate,
    clear,
    observeRow,
    unobserveRow,
    cacheVersion
  }
}
