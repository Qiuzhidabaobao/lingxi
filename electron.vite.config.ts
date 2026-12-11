// 2026-12-01 · 0.28.2 将主进程的运行期依赖封装进安装包。
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'path'
import type { Plugin } from 'vite'

/**
 * 生产构建时注入 CSP：
 * - 脚本只允许打包产物（无内联脚本，阻断 XSS 直接执行）；
 * - 样式允许 inline（antd 5 cssinjs / React inline style / docx-preview 生成样式）；
 * - 图片 / 字体 / 媒体允许 data: 与 blob:（缩略图、docx 内嵌资源）；
 * - 禁止 iframe / object / 表单提交 / base 标签。
 * 开发模式不注入，避免打断 Vite HMR。
 */
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: lingxi-canvas: lingxi-brand:",
  "font-src 'self' data: blob: lingxi-brand:",
  "media-src 'self' data: blob: lingxi-canvas: lingxi-brand:",
  "worker-src 'self' blob:",
  "connect-src 'self'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'"
].join('; ')

function injectCsp(): Plugin {
  return {
    name: 'lingxi-inject-csp',
    apply: 'build',
    transformIndexHtml(html: string): string {
      const meta = `    <meta http-equiv="Content-Security-Policy" content="${CSP}" />\n`
      // CSP meta 必须放在 head 最前面：放在 </head> 前时，Vite 注入的入口 script/link
      // 已经排在 meta 之前，策略对它们不生效。
      return html.replace('<head>', `<head>\n${meta}`)
    }
  }
}

export default defineConfig({
  main: {
    build: {
      externalizeDeps: false,
      // 保留 unzipper 的可选 S3 依赖在调用分支内，本地 ZIP 处理无需加载它。
      commonjsOptions: { ignore: ['@aws-sdk/client-s3'] }
    },
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@': resolve('src/main')
      }
    }
  },
  preload: {
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@': resolve('src/renderer/src')
      }
    },
    plugins: [react(), injectCsp()]
  }
})
