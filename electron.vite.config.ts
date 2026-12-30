// 2026-12-01 · 0.28.2 将主进程的运行期依赖封装进安装包。
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { dirname, join, resolve } from 'path'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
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
  "img-src 'self' data: blob: lingxi-canvas: lingxi-brand: lingxi-photo:",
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
    transformIndexHtml(html, context) {
      // 编辑器仅取项目索引内的原图，离屏缩略图窗口还需要临时任务地址。
      const policy = context.filename.endsWith('thumbnails.html')
        ? CSP.replace("connect-src 'self'", "connect-src 'self' lingxi-photo:")
        : context.filename.endsWith('index.html')
          ? CSP.replace("connect-src 'self'", "connect-src 'self' lingxi-photo://source")
          : CSP
      const meta = `    <meta http-equiv="Content-Security-Policy" content="${policy}" />\n`
      // CSP meta 必须放在 head 最前面：放在 </head> 前时，Vite 注入的入口 script/link
      // 已经排在 meta 之前，策略对它们不生效。
      return html.replace('<head>', `<head>\n${meta}`)
    }
  }
}

// 与独立编辑器固定使用同一份 WASM，许可证和源码位置随模块分发。
function cameraRaw(): Plugin {
  return {
    name: 'lingxi-camera-raw',
    buildStart() {
      const modules = createRequire(import.meta.url)
      const entry = modules.resolve('@colorhythm/libraw-wasm')
      const root = dirname(dirname(entry))
      const cstruct = dirname(dirname(createRequire(entry).resolve('typed-cstruct')))
      const wasm = readFileSync(modules.resolve('@colorhythm/libraw-wasm/libraw.wasm'))
      if (createHash('sha256').update(wasm).digest('hex') !==
          'c4cb97a7e4372da41a1ff6ec6e1146f38deb125b733b8bbb2e9c52727953aba8' ||
          JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version !== '1.1.1') {
        throw new Error('RAW 解码器版本或校验失败，请核实来源和许可说明')
      }
      this.emitFile({ type: 'asset', fileName: 'libraw.wasm', source: wasm })
      const notices = [resolve('third-party/LibRaw.txt'), join(root, 'LICENSE'),
        join(root, 'LibRaw/COPYRIGHT'), join(root, 'LibRaw/LICENSE.CDDL'), join(cstruct, 'LICENSE')]
      this.emitFile({ type: 'asset', fileName: 'LibRaw-LICENSE.txt',
        source: notices.map(path => readFileSync(path, 'utf8')).join('\n\n') })
    }
  }
}

// 两个进程分别执行同一份本地 PDF.js Worker。开发模式仍使用各自的模块解析。
const pdfWorker = 'pdfjs-dist/build/pdf.worker.mjs'
export default defineConfig(({ command }) => ({
  main: {
    plugins: [cameraRaw()],
    build: {
      minify: 'esbuild',
      externalizeDeps: false,
      rollupOptions: {
        external: command === 'build' ? [pdfWorker] : [],
        output: {
          chunkFileNames: '[name]-[hash].js',
          paths: { [pdfWorker]: '../renderer/assets/pdf.worker.min.mjs' }
        },
        input: { index: resolve('src/main/index.ts'), mediaWorker: resolve('src/main/media/worker.ts') }
      },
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
    build: {
      minify: 'esbuild',
      rollupOptions: {
        input: { index: resolve('src/preload/index.ts'), photo: resolve('src/preload/photo.ts') }
      }
    },
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  renderer: {
    build: {
      target: 'chrome140',
      minify: 'esbuild',
      cssMinify: true,
      rollupOptions: {
        output: {
          assetFileNames: asset => asset.names.includes('pdf.worker.min.mjs')
            ? 'assets/pdf.worker.min.mjs' : 'assets/[name]-[hash][extname]'
        },
        input: { index: resolve('src/renderer/index.html'), thumbnails: resolve('src/renderer/thumbnails.html') }
      }
    },
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@': resolve('src/renderer/src')
      }
    },
    plugins: [react(), injectCsp()]
  }
}))
