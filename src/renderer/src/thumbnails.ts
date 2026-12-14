import type { DesignRender } from '@shared/types'

// 独立沙箱没有主窗口 API。按需加载 PDF / PSD 解析器，普通图片不加载这些模块。
declare global {
  interface Window {
    registerDesignRenderer: (renderer: DesignRender) => void
  }
}

window.registerDesignRenderer(async (url, ext, checkOnly) => {
  const response = await fetch(url)
  if (!response.ok) throw new Error('读取设计稿失败')
  const bytes = new Uint8Array(await response.arrayBuffer())
  const preview = await import('./utils/preview')
  if (ext === '.ai') {
    if (checkOnly) return { placeholder: await preview.detectAiPlaceholderPage(bytes) }
    const result = await preview.renderAiPreview(bytes)
    return { placeholder: result.placeholder, dataUrl: result.preview?.dataUrl }
  }
  const rendered = await preview.renderRasterPreview(ext, bytes)
  return { placeholder: false, dataUrl: rendered?.dataUrl }
})
