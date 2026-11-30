import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

// 渲染进程内使用 pdfjs-dist 时，必须显式指定 worker 脚本地址。
pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

/**
 * 将 PDF 兼容的字节（.ai 以 PDF 兼容方式保存、或 .pdf）渲染为第一页 PNG 缩略图。
 * 渲染失败或内容并非 PDF 兼容时返回 null（不抛错）。
 */
export async function renderThumbDataUrl(bytes: Uint8Array): Promise<string | null> {
  try {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
    // isEvalSupported: false —— 生产 CSP 禁止 eval/new Function，同时避免解析不可信 PDF 时执行动态代码
    const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise
    try {
      const page = await doc.getPage(1)
      const viewport = page.getViewport({ scale: 1 })
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.floor(viewport.width))
      canvas.height = Math.max(1, Math.floor(viewport.height))
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      await page.render({ canvasContext: ctx, viewport }).promise
      return canvas.toDataURL('image/png')
    } finally {
      await doc.destroy()
    }
  } catch {
    return null
  }
}
