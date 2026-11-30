// 为 Vite 的 `?url` 资源导入补充类型（构建时由 Vite 解析为资源 URL）。
declare module 'pdfjs-dist/build/pdf.worker.min.mjs?url' {
  const src: string
  export default src
}
