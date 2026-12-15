// 构建单文件编辑器，使用与桌面端相同的画板、工具和渲染逻辑。
const { createRequire } = require('node:module')
const path = require('node:path')
const fs = require('node:fs')
const esbuild = createRequire(require.resolve('vite'))('esbuild')
const root = path.resolve(__dirname,'..')
const folder = path.join(root, 'release','editor-preview')
fs.mkdirSync(folder,{recursive:true})
const bundle=esbuild.buildSync({
  absWorkingDir:root, write:false, bundle:true, minify:true, format:'iife', platform:'browser',
  outdir:folder, loader:{'.png':'dataurl'},jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},
  stdin:{contents:`
    import {createRoot} from 'react-dom/client'
    import Editor from './src/renderer/src/features/editor/Editor'
    createRoot(document.getElementById('app')).render(<Editor/>)
  `,loader:'tsx',resolveDir:root}
})
const code=ext=>bundle.outputFiles.find(f=>f.path.endsWith(ext)).text
fs.writeFileSync(path.join(folder,'Lingxi-Editor.html'),`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>灵析编辑器</title><style>body{margin:0;overflow:hidden}${code('.css')}</style></head>
<body><div id="app"></div><script>${code('.js').replaceAll('</script','<\\/script')}</script></body></html>`)
