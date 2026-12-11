// 视口驱动的缩略图加载：单个共享 IntersectionObserver + 模块级 LRU 缓存 + 并发上限 4 的任务队列。
// 只有进入 / 临近视口的文件行才会请求缩略图，避免上千个文件同时排队栅格化（PDF / PSD 会拉起
// pdfjs / canvas，一次性全部排队会把渲染进程卡死）。
//
// 缓存策略（0.29.2 调整）：
// - 缓存放在模块级，跨组件实例 / 切换项目 / 切换视图都保留，不再滚几十个文件就被淘汰；
// - 任何扩展名都先读磁盘上已落盘的缩略图（不再判断 file.thumbnailPath 字段），
//   读不到才重新生成一次，生成成功后落盘，下次直接命中；
// - 同一个文件最多尝试 MAX_ATTEMPTS 次，避免坏文件无限重试。
//
// .ai 占位页（0.29.3）：
// Illustrator 保存时没勾选「创建 PDF 兼容文件」会在 PDF 第 1 页写一张样板文字页，
// pdfjs 能渲染出来，于是缩略图变成假页面。现在：
// - 生成时先判定第一页是不是占位页，是就不用这张图；
// - 判定结果按 mtime 落盘（file.aiPreviewCheck），旧版本存下的 .ai 缩略图一律不信任、
//   重新判定一次，避免继续显示历史假页面；
// - 占位页优先用文件内嵌的 XMP 缩略图（真实画面、纯 JS 解码），拿不到就显示文件类型图标。
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProjectFile } from '@shared/types'
import { isAiPlaceholderCheck } from '@shared/aiPlaceholder'
import type { AiPreviewCheck } from '@shared/aiPlaceholder'
import { api } from '@/api'
import {
  detectAiPlaceholderPage,
  isRasterPreviewable,
  renderAiPreview,
  renderRasterPreview
} from '@/utils/preview'

/** 缩略图 LRU 缓存条数上限：超过后淘汰最久未使用的条目。 */
const CACHE_LIMIT = 800
/** 同时生成缩略图的任务数（图片走主进程读盘快速路径，可适当提高；仍有队列兜底防卡死）。 */
const CONCURRENCY = 4
/** 文件行提前 400px 进入视口就开始生成，滚动时不容易看到空白卡片。 */
const ROOT_MARGIN = '400px'
/** 单个文件最多尝试次数：磁盘上没有缩略图时先重新生成一次，仍失败才放弃。 */
const MAX_ATTEMPTS = 2
/** 主进程 nativeImage 可直接缩放的图片扩展名（与主进程 handler 的集合保持一致）。 */
const NATIVE_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp'])
/** 文档类扩展名：先查磁盘缓存，生成成功后回写落盘（PSD 走渲染端栅格化，PS/AI/EPS 可能是主进程预览）。 */
const DOC_RENDER_EXTENSIONS = new Set(['.psd', '.psb', '.pdf', '.ai', '.eps', '.ps'])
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
 * 主进程的内嵌预览只保证是「浏览器能显示的图片」（BMP / JPEG / PNG，例如 XMP 内嵌预览是 JPEG），
 * 但缩略图缓存约定是 `thumbs/<id>.png`。落盘前统一转成 PNG，保证缓存文件内容与扩展名 / MIME 一致；
 * 转换失败则沿用原 dataUrl（不影响显示）。
 */
async function normalizePreviewDataUrl(dataUrl: string): Promise<string> {
  if (dataUrl.startsWith('data:image/png')) return dataUrl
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

/**
 * 缩略图缓存条目。`stamp` 是生成时文件记录的 mtime：
 * 文件内容变了（重新扫描 / 替换 / 重命名）时用它判断缓存是否过期，避免显示旧图。
 */
interface ThumbCacheEntry {
  dataUrl: string
  stamp: number
}

/**
 * 模块级共享缓存：跨组件实例 / 切换项目 / 切换视图都保留。
 * 之前缓存挂在 hook 内部（每个实例一份、上限 60 条），滚过几十个文件就被淘汰，
 * 再滚回去又要重新解析一遍，视觉上就是「缩略图明明加载过，后面又变成加载中」。
 */
const sharedCache = new Map<string, ThumbCacheEntry>()
/** 每个文件已尝试生成的次数（磁盘没有缩略图时允许重新生成一次）。 */
const sharedAttempts = new Map<string, number>()
/** .ai 第一页判定结果的运行时缓存（落盘副本在 file.aiPreviewCheck，这里只用于本会话加速）。 */
const sharedAiChecks = new Map<string, AiPreviewCheck>()

/** 读取文件内嵌的 XMP 缩略图并统一成 PNG dataUrl；没有 / 失败返回空串。 */
async function loadXmpThumb(id: string): Promise<string> {
  try {
    const rt = await api.ai.xmpThumbnail(id)
    if (!rt.ok || !rt.data || !rt.data.dataUrl) return ''
    return await normalizePreviewDataUrl(rt.data.dataUrl)
  } catch {
    return ''
  }
}

/**
 * 落盘 .ai 判定结果并刷新会话缓存。
 * 判定为 aiNoPdfCompat 时主进程会顺带删除旧版本生成的占位页缩略图（见 CH.aiSetPreviewCheck），
 * 所以下次不会再从磁盘读到假页面。
 */
async function markAiCheck(
  key: string,
  id: string,
  check: AiPreviewCheck,
  mtime: number
): Promise<AiPreviewCheck> {
  sharedAiChecks.set(key, check)
  try {
    await api.ai.setPreviewCheck(id, check, mtime)
  } catch {
    /* 落盘失败只影响下次启动要重新判定，不影响本次显示 */
  }
  return check
}

function cacheKey(projectId: string | null, fileId: string): string {
  return `${projectId ?? ''}\u0000${fileId}`
}

/** 写入缓存并淘汰最久的条目（Map 的插入顺序即 LRU 顺序）。 */
function cachePut(key: string, entry: ThumbCacheEntry): void {
  sharedCache.delete(key)
  sharedCache.set(key, entry)
  while (sharedCache.size > CACHE_LIMIT) {
    const oldest = sharedCache.keys().next().value
    if (oldest === undefined) break
    sharedCache.delete(oldest)
  }
}

export interface ViewportThumbnails {
  /** 读取缩略图缓存；命中会把它移到 LRU 末尾（最近使用）。 */
  thumbOf: (fileId: string) => string | undefined
  /** 主动确保某文件有缩略图（详情抽屉等不在文件行内的场景）。 */
  ensureThumb: (file: ProjectFile) => void
  /** 该文件是否已生成失败（尝试次数用尽，不再重试）。 */
  hasFailed: (fileId: string) => boolean
  /**
   * .ai 第一页判定结果（ok / aiNoPdfCompat / aiNoPdfCompatXmp）；
   * 详情抽屉据此提示「保存时未勾选『创建 PDF 兼容文件』」。
   */
  aiCheckOf: (fileId: string) => AiPreviewCheck | undefined
  /** 丢弃单个文件的缓存与失败标记（文件内容变化后重新生成）。 */
  invalidate: (fileId: string) => void
  /** 重置观察器与失败标记；缓存保留，切回项目时直接显示已加载过的图。 */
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
 * @param projectId 项目 id，切换项目时重建观察器（缓存按项目隔离并保留）
 */
export function useViewportThumbnails(
  files: ProjectFile[],
  projectId: string | null
): ViewportThumbnails {
  // 正在生成（已入队但未完成）的文件，避免重复入队
  const inflightRef = useRef<Set<string>>(new Set())
  // 缓存代次：清空失败标记时 +1，用于丢弃旧代次发出的异步结果
  const genRef = useRef(0)
  const aliveRef = useRef(true)
  // 当前项目 id：ensureThumb 是稳定回调（不随渲染重建），必须读 ref 里的最新值
  const projectRef = useRef<string | null>(projectId)
  // 单个共享观察器：所有文件行共用
  const observerRef = useRef<IntersectionObserver | null>(null)
  // 已挂载的行元素 -> fileId（观察器回调里反查文件）
  const rowFileIdsRef = useRef<Map<Element, string>>(new Map())
  // 缓存版本号：每次缩略图缓存变化 +1，供外部（详情抽屉）在缓存被淘汰后重新取图
  const [cacheVersion, setCacheVersion] = useState(0)

  // 最新文件表：观察器回调是异步的，必须读最新数据。
  // 注意用空 Map 初始化，再在 effect 里重建，避免每次渲染都构造一次 Map（渲染很频繁）。
  const filesByIdRef = useRef<Map<string, ProjectFile>>(new Map())
  useEffect(() => {
    filesByIdRef.current = new Map(files.map((f) => [f.id, f]))
  }, [files])

  // 文件记录变化（重新扫描 / 替换 / 重命名）后，丢弃内容已变的缓存，其余直接复用。
  useEffect(() => {
    projectRef.current = projectId
    let dropped = false
    for (const file of files) {
      const key = cacheKey(projectId, file.id)
      const entry = sharedCache.get(key)
      if (entry && entry.stamp !== (file.mtime ?? 0)) {
        sharedCache.delete(key)
        sharedAttempts.delete(key)
        dropped = true
      }
      // 文件内容变了：上次的 .ai 判定（占位页 / 可渲染）也跟着失效，需要重新判定。
      if (
        sharedAiChecks.has(key) &&
        file.aiPreviewCheckMtime !== (file.mtime ?? 0)
      ) {
        sharedAiChecks.delete(key)
      }
    }
    if (dropped) setCacheVersion((v) => v + 1)
  }, [files, projectId])

  useEffect(() => {
    projectRef.current = projectId
  }, [projectId])

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  /** 入队生成一个文件的缩略图（已缓存 / 在途 / 尝试次数用尽则跳过）。 */
  const ensureThumb = useCallback((file: ProjectFile): void => {
    if (!file || !file.id) return
    const id = file.id
    const key = cacheKey(projectRef.current, id)
    const ext = (file.ext || '').toLowerCase()
    // .ps 不在渲染端可栅格化列表里（pdfjs 不认），但能靠主进程内嵌预览出图，单独放行。
    const psFallback = PS_PREVIEW_FALLBACK_EXTENSIONS.has(ext)
    if (!isRasterPreviewable(ext) && !psFallback) return
    if (
      sharedCache.has(key) ||
      inflightRef.current.has(key) ||
      (sharedAttempts.get(key) ?? 0) >= MAX_ATTEMPTS
    ) {
      return
    }
    inflightRef.current.add(key)
    const gen = genRef.current
    const isAi = ext === '.ai'
    const mtime = file.mtime ?? 0
    // 只有判定时的 mtime 与当前一致，才认为落盘的判定仍然有效（文件重新保存过就重判）。
    const persistedCheck =
      isAi && file.aiPreviewCheckMtime === mtime ? file.aiPreviewCheck : undefined
    enqueueTask(async () => {
      let dataUrl = ''
      let check: AiPreviewCheck | undefined = sharedAiChecks.get(key) ?? persistedCheck
      // 未经验证的 .ai 磁盘缩略图先拿在手里：第一页文字判定通过后才敢沿用（避免显示历史占位页）。
      let untrustedDiskThumb = ''
      try {
        // 1) 磁盘上已落盘的缩略图：命中就直接用（不再判断 thumbnailPath 字段）。
        //    图片类走主进程的 imageThumb 快速路径，它内部同样先查缓存、没有再解码原图并落盘。
        //    .ai 例外：旧版本可能把占位页存成了缩略图，只有确认过（aiPreviewCheck=ok/占位页用内嵌预览）
        //    的缓存才可信，否则先做一次「第一页文字」判定，验证通过再沿用。
        if (NATIVE_IMAGE_EXTENSIONS.has(ext)) {
          const rt = await api.files.imageThumb(id)
          if (rt.ok && rt.data && rt.data.dataUrl) dataUrl = rt.data.dataUrl
        } else if (!isAi || check === 'ok' || check === 'aiNoPdfCompatXmp') {
          const cached = await api.files.thumbDataUrl(id)
          if (cached.ok && cached.data && cached.data.dataUrl) dataUrl = cached.data.dataUrl
        } else {
          const cached = await api.files.thumbDataUrl(id)
          if (cached.ok && cached.data && cached.data.dataUrl) untrustedDiskThumb = cached.data.dataUrl
        }
        // 2) 磁盘上没有可信缩略图（缓存被清理 / 旧版本的占位页 / 从没生成过）→ 重新生成一次。
        if (!dataUrl) {
          if (isAi && isAiPlaceholderCheck(check)) {
            // 已知是占位页：绝不再解析 PDF 页面（否则又会渲染出假页面），直接用内嵌 XMP 预览。
            dataUrl = await loadXmpThumb(id)
            if (dataUrl) check = await markAiCheck(key, id, 'aiNoPdfCompatXmp', mtime)
          } else if (isAi) {
            const rb = await api.ai.readBytes(id)
            if (rb.ok && rb.data) {
              if (untrustedDiskThumb) {
                // 有旧缩略图：只判定第一页文字（不渲染）。不是占位页就沿用旧图，省一次栅格化。
                const placeholder = await detectAiPlaceholderPage(rb.data.bytes)
                if (!placeholder) {
                  dataUrl = untrustedDiskThumb
                  check = await markAiCheck(key, id, 'ok', mtime)
                } else {
                  check = await markAiCheck(key, id, 'aiNoPdfCompat', mtime)
                  dataUrl = await loadXmpThumb(id)
                  if (dataUrl) check = await markAiCheck(key, id, 'aiNoPdfCompatXmp', mtime)
                }
              } else {
                const rendered = await renderAiPreview(rb.data.bytes)
                if (rendered.placeholder) {
                  // 占位页：先落盘判定并清掉旧版本存下的假页面缩略图，再尝试 XMP 内嵌预览。
                  check = await markAiCheck(key, id, 'aiNoPdfCompat', mtime)
                  dataUrl = await loadXmpThumb(id)
                  if (dataUrl) check = await markAiCheck(key, id, 'aiNoPdfCompatXmp', mtime)
                } else if (rendered.preview) {
                  dataUrl = rendered.preview.dataUrl
                  check = await markAiCheck(key, id, 'ok', mtime)
                  void api.ai.saveThumbnail(id, dataUrl).catch(() => undefined)
                }
              }
            }
          } else {
            const rb = await api.ai.readBytes(id)
            if (rb.ok && rb.data) {
              const rendered = await renderRasterPreview(ext, rb.data.bytes)
              if (rendered && rendered.dataUrl) {
                dataUrl = rendered.dataUrl
                if (DOC_RENDER_EXTENSIONS.has(ext)) {
                  void api.ai.saveThumbnail(id, dataUrl).catch(() => undefined)
                }
              }
            }
          }
          // 占位页拿到内嵌预览后也要落盘：下次直接命中，不用再解析文件。
          if (dataUrl && isAi && check === 'aiNoPdfCompatXmp') {
            void api.ai.saveThumbnail(id, dataUrl).catch(() => undefined)
          }
        }
        // 3) pdfjs 渲染不出来（非 PDF 兼容的 PostScript 版 .ai / .eps / .ps，或 DOS-EPS 二进制封装，
        //    或损坏的 .pdf）时，回退到主进程：解析内嵌位图预览，失败再尝试 Ghostscript。
        //    已判定为占位页的 .ai 绝不走这里：Ghostscript 会把同一张假页面再渲染一遍。
        if (!dataUrl && psFallback && !isAiPlaceholderCheck(check)) {
          const ps = await api.ai.previewPs(id)
          if (ps.ok && ps.data && ps.data.dataUrl) {
            // 内嵌预览可能是 BMP / JPEG；缩略图缓存是 .png，落盘前统一转成 PNG（保证 MIME 一致）
            dataUrl = await normalizePreviewDataUrl(ps.data.dataUrl)
            if (dataUrl) void api.ai.saveThumbnail(id, dataUrl).catch(() => undefined)
            // 内嵌预览是真画面：记为可渲染，下次可信磁盘缓存，不必重复解析。
            if (dataUrl && isAi && !check) check = await markAiCheck(key, id, 'ok', mtime)
          }
        }
      } catch {
        dataUrl = ''
      }
      inflightRef.current.delete(key)
      if (genRef.current !== gen) return // 期间重置过，丢弃本次结果
      if (dataUrl) {
        sharedAttempts.delete(key)
        cachePut(key, { dataUrl, stamp: file.mtime ?? 0 })
      } else {
        sharedAttempts.set(key, (sharedAttempts.get(key) ?? 0) + 1)
      }
      if (aliveRef.current && genRef.current === gen) setCacheVersion((v) => v + 1)
    })
  }, [])

  /** 读取缓存：命中即刷新 LRU 顺序（渲染期读，只改动模块级 Map，不触发额外渲染）。 */
  const thumbOf = useCallback(
    (fileId: string): string | undefined => {
      const key = cacheKey(projectRef.current, fileId)
      const entry = sharedCache.get(key)
      if (entry === undefined) return undefined
      sharedCache.delete(key)
      sharedCache.set(key, entry)
      return entry.dataUrl
    },
    []
  )

  const hasFailed = useCallback(
    (fileId: string): boolean =>
      (sharedAttempts.get(cacheKey(projectRef.current, fileId)) ?? 0) >= MAX_ATTEMPTS,
    []
  )

  /**
   * .ai 第一页判定结果：优先读本次会话的实时判定，其次读文件记录里落盘的那份
   * （落盘判定要 mtime 一致才作数，文件被重新保存过就当作未知）。
   */
  const aiCheckOf = useCallback((fileId: string): AiPreviewCheck | undefined => {
    const key = cacheKey(projectRef.current, fileId)
    const live = sharedAiChecks.get(key)
    if (live) return live
    const file = filesByIdRef.current.get(fileId)
    if (!file) return undefined
    if ((file.ext || '').toLowerCase() !== '.ai') return undefined
    if (file.aiPreviewCheckMtime !== (file.mtime ?? 0)) return undefined
    return file.aiPreviewCheck
  }, [])

  const invalidate = useCallback((fileId: string): void => {
    const key = cacheKey(projectRef.current, fileId)
    sharedCache.delete(key)
    sharedAttempts.delete(key)
    sharedAiChecks.delete(key)
    inflightRef.current.delete(key)
    setCacheVersion((v) => v + 1)
  }, [])

  const clear = useCallback((): void => {
    // 只重置失败标记与观察器；缓存本身保留，切回项目 / 刷新时已加载过的图立刻能显示。
    genRef.current += 1
    inflightRef.current.clear()
    const prefix = `${projectRef.current ?? ''}\u0000`
    for (const key of sharedAttempts.keys()) {
      if (key.startsWith(prefix)) sharedAttempts.delete(key)
    }
    setCacheVersion((v) => v + 1)
    // 重新观察所有行：仍在视口内的行会再收到一次观察回调，补上还没加载的缩略图
    // （IntersectionObserver 只在相交状态变化时回调，单纯清空失败标记不会触发）。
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
    aiCheckOf,
    invalidate,
    clear,
    observeRow,
    unobserveRow,
    cacheVersion
  }
}
