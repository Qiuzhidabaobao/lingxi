import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { isIllustratorPlaceholderText } from '@shared/aiPlaceholder'

// 渲染进程内使用 pdfjs-dist 时，必须显式指定 worker 脚本地址。
pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

/** 第一页渲染结果：dataUrl 为 null 表示没渲染出来（占位页 / 非 PDF / 损坏）。 */
export interface PdfPageRender {
  dataUrl: string | null
  /** 第一页文字命中 Illustrator「未创建 PDF 兼容文件」的占位页特征。 */
  placeholder: boolean
}

/** 把 pdfjs 的 textContent items 拼成纯文本（跳过 markedContent 之类的非文字项）。 */
function textOfItems(items: readonly unknown[]): string {
  let text = ''
  for (const item of items) {
    if (item && typeof item === 'object' && 'str' in item) {
      const str = (item as { str?: unknown }).str
      if (typeof str === 'string') text += str
    }
  }
  return text
}

/**
 * 将 PDF 兼容的字节（.ai 以 PDF 兼容方式保存、或 .pdf）渲染为第一页 PNG 缩略图。
 *
 * @param options.checkAiPlaceholder 为 true 时先读第一页文字判断是不是 Illustrator 占位页：
 *   这类 .ai 的第 1 页只是「Adobe® Illustrator® PDF …」样板文字，渲染出来是假页面，
 *   此时返回 { dataUrl: null, placeholder: true }，由调用方改用内嵌预览 / 文件类型图标。
 *   取不到文字（加密、字体异常等）时按普通页面处理，宁可出图也不误杀正常作品。
 */
export async function renderPdfFirstPage(
  bytes: Uint8Array,
  options: { checkAiPlaceholder?: boolean; pageNumber?:number; maxEdge?:number; pages?:(count:number)=>void } = {}
): Promise<PdfPageRender> {
  try {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
    // isEvalSupported: false —— 生产 CSP 禁止 eval/new Function，同时避免解析不可信 PDF 时执行动态代码
    const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise
    try {
      options.pages?.(doc.numPages)
      const page = await doc.getPage(options.pageNumber??1)
      if (options.checkAiPlaceholder) {
        try {
          const textContent = await page.getTextContent()
          if (isIllustratorPlaceholderText(textOfItems(textContent.items))) {
            return { dataUrl: null, placeholder: true }
          }
        } catch {
          /* 文字层读不出来：当作正常页面继续渲染 */
        }
      }
      const bounds = page.getViewport({scale:1})
      const viewport = options.maxEdge?page.getViewport({scale:Math.min(3,options.maxEdge/Math.max(bounds.width,bounds.height))}):bounds
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.floor(viewport.width))
      canvas.height = Math.max(1, Math.floor(viewport.height))
      const ctx = canvas.getContext('2d')
      if (!ctx) return { dataUrl: null, placeholder: false }
      await page.render({ canvasContext: ctx, viewport }).promise
      return { dataUrl: canvas.toDataURL('image/png'), placeholder: false }
    } finally {
      await doc.destroy()
    }
  } catch {
    return { dataUrl: null, placeholder: false }
  }
}

/**
 * 只判定 .ai 第一页是不是 Illustrator 占位页（不渲染，开销比 renderPdfFirstPage 小）。
 * 用于「磁盘上有旧缩略图、但还没用新逻辑验证过」的场景：验证通过就沿用旧图，不必重新渲染。
 * 解析失败 / 取不到文字时返回 false（保守：当作正常文件，走原有渲染或兜底路径）。
 */
export async function detectAiPlaceholderPage(bytes: Uint8Array): Promise<boolean> {
  try {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
    const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise
    try {
      const page = await doc.getPage(1)
      const textContent = await page.getTextContent()
      return isIllustratorPlaceholderText(textOfItems(textContent.items))
    } finally {
      await doc.destroy()
    }
  } catch {
    return false
  }
}

/**
 * 将 PDF 兼容的字节渲染为第一页 PNG 缩略图。
 * 渲染失败或内容并非 PDF 兼容时返回 null（不抛错）；不做占位页判定（逐字节保持旧行为）。
 */
export async function renderThumbDataUrl(bytes: Uint8Array): Promise<string | null> {
  return (await renderPdfFirstPage(bytes)).dataUrl
}
