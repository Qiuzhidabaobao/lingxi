// 2026-12-03 · 0.32.0 覆盖链接图索引 / 删除保护 / 项目外链接复制。
// 2026-12-01 · 0.29.0 覆盖客户对账与旧项目升级回归。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { createHash } = require('node:crypto')
const { Readable } = require('node:stream')
const { test } = require('node:test')
const ExcelJS = require('exceljs')
const esbuild = createRequire(require.resolve('vite'))('esbuild')

const project = path.join(__dirname, '..')
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lingxi-regression-'))
process.env.LINGXI_TEST_ROOT = root
const bundleId = '.lingxi-tests-' + path.basename(root) + '.cjs'
const bundle = path.join(project, bundleId)
const { fixture } = require('./electron-stub.cjs')
const legacyProject = path.join(root, 'work')
const otherProject = path.join(root, 'other')
const userData = path.join(root, 'userData')
const oldData = path.join(userData, 'design-fm')

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, value)
}

function read(file) {
  return fs.readFileSync(file, 'utf8')
}

function writeJson(file, value) {
  write(file, JSON.stringify(value, null, 2))
}

const name = '项目稿.eps'
const eps = [
  '%!PS-Adobe-3.0 EPSF-3.0',
  '%%Title: Confirmed artwork',
  '%%DocumentNeededFonts: BrandSans',
  '%%BeginDocument: "项目参考"',
  '%%EndDocument',
  '%%EOF'
].join('\n')

/** 造一份最小的 PDF 兼容 .ai：只在 XMP Ingredients 里记录链接路径，供链接图索引用例使用。 */
function aiWithLinks(paths) {
  const items = paths
    .map((p) => `               <rdf:li rdf:parseType="Resource"><stRef:filePath>${p}</stRef:filePath></rdf:li>`)
    .join('\n')
  return [
    '%PDF-1.4',
    '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>',
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '<rdf:Description xmlns:stRef="http://ns.adobe.com/xap/1.0/sType/ResourceRef#" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/">',
    '<xmpMM:Ingredients><rdf:Bag>',
    items,
    '</rdf:Bag></xmpMM:Ingredients>',
    '</rdf:Description></rdf:RDF></x:xmpmeta>',
    '<?xpacket end="w"?>',
    '%%EOF'
  ].join('\n')
}

const linkedImageName = '主图.png'
const linkedAiName = '引用图.ai'
const linkedAi2Name = '引用图2.ai'
const linkedImageAbs = path.join(legacyProject, '链接图', linkedImageName)
const linkedAiAbs = path.join(legacyProject, '设计源文件', linkedAiName)
const linkedAi2Abs = path.join(legacyProject, '设计源文件', linkedAi2Name)
const externalLinkAbs = path.join(otherProject, '外部素材.png')
const looseAssetAbs = path.join(root, 'loose', '散图.png')
const missingExternalAbs = path.join(root, '不存在的素材', '缺图.png')
const missingInsidePath = '链接图/缺失素材.png'

const file = {
  id: 'artwork', projectId: 'p1', name, relativePath: name, ext: '.eps',
  categoryIds: ['custom-cat'], categoryManual: true, labelIds: ['label-5'],
  currentVersionId: 'oldversion', versionCount: 1, isFinal: true,
  mtime: 0, size: Buffer.byteLength(eps)
}
const legacyQuote = {
  id: 'q1', projectId: 'p1', header: { projectName: '品牌项目', companyName: '设计公司', date: '2026-12-01' },
  rows: [{ id: 'r1', fileId: 'artwork', name: '画册', material: '铜版纸', size: 'A4', unitPrice: 10, quantity: 2,
    links: [
      { id: 'attach1', kind: 'file', fileId: 'artwork' },
      { id: 'legacyforeign', kind: 'file', fileId: 'foreign' }
    ] }],
  createdAt: 1, updatedAt: 1
}

write(path.join(legacyProject, name), eps)
write(path.join(legacyProject, '项目参考', '内部备注.txt'), '内部工作记录')
write(path.join(legacyProject, 'BrandSans.otf'), 'font fixture')
write(path.join(legacyProject, 'Unrelated.otf'), 'another font fixture')
write(path.join(otherProject, 'Reference.txt'), '其他项目文档')
// 链接图 / 项目外链接夹具：用于 ai:linkIndex、删除保护与 files:copyExternal 用例
write(linkedImageAbs, 'linked image bytes')
write(externalLinkAbs, 'external image bytes')
write(looseAssetAbs, 'loose asset bytes')
write(linkedAiAbs, aiWithLinks([
  '链接图/主图.png',
  externalLinkAbs,
  missingExternalAbs,
  missingInsidePath
]))
write(linkedAi2Abs, aiWithLinks(['链接图/主图.png', externalLinkAbs]))
writeJson(path.join(legacyProject, '.designfm', 'project.properties.json'), {
  name: '旧项目名', client: '历史客户', leader: '设计负责人', custom: { 订单: 'A01' }
})
write(path.join(oldData, 'versions/artwork/v1.eps'), '历史版本文件')
write(path.join(oldData, 'branding/my-logo.png'), '旧 LOGO 迁移字节')
write(path.join(oldData, 'canvas/projects/p1/board.json'), '{"nodes":[]}')
write(path.join(oldData, 'brand/_lib/library.json'), '{"assets":[]}')
writeJson(path.join(oldData, 'db.json'), {
  projects: [
    { id: 'p1', name: '旧项目', rootPath: legacyProject, createdAt: 1, updatedAt: 1 },
    { id: 'p2', name: '其他项目', rootPath: otherProject, createdAt: 1, updatedAt: 1 }
  ],
  categories: [{ id: 'custom-cat', projectId: 'p1', parentId: null, kind: 'custom', name: '自定义', order: 1 }],
  labels: [{ id: 'label-5', name: '定稿', kind: 'system', color: '#52c41a', order: 4 }],
  files: [
    file,
    { ...file, id: 'foreign', projectId: 'p2', name: 'Reference.txt', relativePath: 'Reference.txt',
      labelIds: [], categoryIds: [], currentVersionId: null, versionCount: 0, isFinal: false }
  ],
  versions: [{ id: 'oldversion', fileId: 'artwork', versionNo: 1, snapshotPath: 'versions/artwork/v1.eps',
    labelIds: ['label-5'], size: 18, createdAt: 1 }],
  quotations: [legacyQuote]
})

// 测试仅替换打包输入中的公钥，不使用发布私钥，也不绕过真实验签算法。
const crypto = require('node:crypto')
const signer = crypto.generateKeyPairSync('ed25519')
const updateFixture = fs.mkdtempSync(path.join(project, '.lingxi-tests-update-'))
process.once('exit', () => fs.rmSync(updateFixture, { recursive: true, force: true }))
const testPublisher = path.join(updateFixture, 'publisher.json')
writeJson(testPublisher, { pem: signer.publicKey.export({ format: 'pem', type: 'spki' }) })
const updateSource = path.join(project, 'src/main/update/index.ts')
const testUpdate = path.join(updateFixture, 'update.ts')
fs.copyFileSync(updateSource, testUpdate)
esbuild.buildSync({
  absWorkingDir: project,
  stdin: {
    contents: `
      export { findStudioExecutable } from './src/main/designDocuments/studioLauncher'
      export { store } from './src/main/store'
      export { setIpcOwner } from './src/main/util/ipc'
      export { readZipEntry } from './src/main/util/zipEntry'
      export { registerUpdateIpc, cancelUpdateQuit, launchPendingUpdate } from 'test-update'
      export { detectColorMode, parseAiFile } from './src/main/ai'
      export { isProjectRegularFile } from './src/main/util/security'
      export { closeAllPropertiesWatch } from './src/main/properties'
      export { registerAllFeatures } from './src/main/features'
      export { isIllustratorPlaceholderText } from './src/shared/aiPlaceholder'
      export { classifyLinkedPath } from './src/main/ai/links'
      export { withConflictSuffix } from './src/main/files/copyExternal'
      export { buildFileFamily } from './src/renderer/src/features/files/fileFamily'
    `,
    resolveDir: project,
    loader: 'ts'
  },
  alias: {
    'test-update': testUpdate,
    '@/media/process': path.join(__dirname, 'media-inline.ts'),
    '@': path.join(project, 'src/main'),
    '@shared': path.join(project, 'src/shared'),
    electron: path.join(__dirname, 'electron-stub.cjs')
  },
  external: [path.join(__dirname, 'electron-stub.cjs')],
  packages: 'external',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundle
})

const app = require(bundle)

test('管理器优先识别已安装的编辑器，保留便携目录回退，跳过残缺安装', () => {
  const local = path.join(root, 'local')
  const installed = path.join(local, 'Programs', 'LingxiStudio')
  const portable = path.join(root, 'portable', 'LingxiStudio')
  const exe = dir => path.join(dir, 'LingxiStudio.exe')
  const view = dir => path.join(dir, 'runtime', 'StudioView.exe')
  assert.equal(app.findStudioExecutable(portable, local), undefined)
  write(exe(installed), '')
  write(exe(portable), '')
  write(view(portable), '')
  assert.equal(app.findStudioExecutable(portable, local), exe(portable))
  write(view(installed), '')
  assert.equal(app.findStudioExecutable(portable, local), exe(installed))
  assert.equal(app.findStudioExecutable(portable, undefined), exe(portable))
  const custom = path.join(root, '自选 目录', 'LingxiStudio')
  write(exe(custom), '')
  assert.equal(app.findStudioExecutable(portable, local, custom), exe(installed))
  write(view(custom), '')
  if (process.platform === 'win32') assert.equal(app.findStudioExecutable(portable, local, custom), exe(custom))
  assert.equal(app.findStudioExecutable(portable, local, 'relative'), exe(installed))
})

test('缓存写入按首个变更计时，用户操作优先，退出等待在途写入', async (t) => {
  const db = new app.store.constructor()
  db.file = path.join(root, 'simulated.json')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const writes = []
  db.writeAtomic = async (_, json) => { writes.push(JSON.parse(json).sequence) }
  const tick = async (ms) => {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
  for (let i = 1; i <= 17; i++) {
    db.data.sequence = i
    db.save('cache')
    await tick(420)
  }
  assert.deepEqual(writes, [8, 16])
  await db.flush()
  assert.deepEqual(writes, [8, 16, 17])
  db.save('cache')
  db.data.sequence = 18
  db.save()
  db.save('cache')
  await tick(150)
  assert.equal(writes.at(-1), 18)
  let releaseWrite
  db.writeAtomic = async (_, json) => {
    const current = JSON.parse(json).sequence
    if (current === 19) await new Promise(resolve => { releaseWrite = resolve })
    writes.push(current)
  }
  db.data.sequence = 19
  db.save()
  await tick(150)
  db.data.sequence = 20
  db.save('cache')
  const quitting = db.flush()
  releaseWrite()
  await quitting
  await tick(4000)
  assert.deepEqual(writes, [8, 16, 17, 18, 19, 20])
})
const invoke = fixture.invoke
// 纯函数：在 bundle 被清理前先取出来，供下面的独立用例使用。
const { isIllustratorPlaceholderText, classifyLinkedPath, withConflictSuffix, buildFileFamily } = app
const release = () => {
  app.setIpcOwner(fixture.contents, (url) => url === 'file:///lingxi/index.html')
  app.store.init()
  app.registerAllFeatures()
}

test('历史库、既有交付与 0.29.0 客户对账回归', async (t) => {
  t.after(async () => {
    app.closeAllPropertiesWatch()
    await app.store.flush()
    fs.rmSync(bundle, { force: true })
    fs.rmSync(root, { recursive: true, force: true })
  })
  release()
  let approval

  await t.test('空目录扫描后写入文件，监听触发补扫并保留原文件标注', async (t) => {
    const id = 'watch-test'
    const rootPath = path.join(root, id)
    fs.mkdirSync(rootPath)
    app.store.data.projects.push({ id, name: id, rootPath, createdAt: 1, updatedAt: 1 })
    t.after(async () => {
      await invoke('projects:watch', { id, enabled: false })
      for (const key of ['files', 'directories', 'categories']) {
        app.store.data[key] = app.store.data[key].filter(item => item.projectId !== id)
      }
      app.store.data.projects = app.store.data.projects.filter(p => p.id !== id)
    })
    const watch = await invoke('projects:watch', { id, enabled: true })
    assert.equal(watch.ok, true, watch.error)
    assert.equal((await invoke('projects:scan', { id })).data.fileCount, 0)
    const target = path.join(rootPath, '素材', 'logo.ai')
    async function change(content) {
      const dirty = require('node:events').once(fixture.contents, 'projects:dirty', {
        signal: AbortSignal.timeout(5000)
      })
      write(target, content)
      assert.deepEqual(await dirty, [id])
      const result = await invoke('projects:scan', { id, automatic: true })
      assert.equal(result.ok, true, result.error)
      const files = (await invoke('files:list', { projectId: id })).data
      assert.equal(files.length, 1)
      assert.equal(files[0].relativePath, '素材/logo.ai')
      assert.equal(files[0].size, Buffer.byteLength(content))
      return files[0]
    }
    const file = await change('first')
    file.labelIds = ['label-1']
    const updated = await change('updated')
    assert.equal(updated.id, file.id)
    assert.deepEqual(updated.labelIds, ['label-1'])
    await invoke('projects:watch', { id, enabled: false })
    assert.equal(fixture.contents.listenerCount('destroyed'), 0)
  })

  await t.test('外部多选和目录导入不限批量，保留层级、原件及分类，拒绝递归和链接', async (t) => {
    const { app: electron, dialog } = require('./electron-stub.cjs')
    const getPath = electron.getPath
    t.mock.method(electron, 'getPath', key => key === 'appData' ? path.join(root, 'settings', 'roaming') : getPath(key))
    const id = 'bulk-import'
    const rootPath = path.join(root, id)
    const input = path.join(root, 'synthetic')
    const folder = path.join(input, '批次甲')
    const nested = path.join(folder, '子目录', '嵌套.txt')
    const second = path.join(input, '批次乙')
    const data = app.store.data
    data.projects.push({ id, name: id, rootPath, createdAt: 1, updatedAt: 1 })
    t.after(() => {
      for (const key of ['files', 'directories', 'categories']) {
        data[key] = data[key].filter(item => item.projectId !== id)
      }
      data.projects = data.projects.filter(p => p.id !== id)
    })
    write(path.join(rootPath, '0.txt'), 'existing')
    write(nested, 'nested')
    write(path.join(folder, '拒绝.cmd'), 'synthetic')
    write(path.join(folder, '.hidden'), 'hidden')
    fs.mkdirSync(path.join(second, '空目录'), { recursive: true })
    fs.symlinkSync(rootPath, path.join(folder, '循环'), 'junction')
    const loose = Array.from({ length: 128 }, (_, i) => {
      const file = path.join(input, i + '.txt')
      write(file, String(i))
      return file
    })
    write(path.join(input, '类型.csv'), '1,2')
    const options = []
    t.mock.method(dialog, 'showOpenDialog', async (_win, opts) => {
      options.push(opts.properties)
      return { canceled: false, filePaths: opts.properties.includes('openFile') ? loose : [folder, second] }
    })
    const files = await invoke('files:chooseImport', 'files')
    const folders = await invoke('files:chooseImport', 'folders')
    assert.equal(files.data.length, 128)
    assert.equal(folders.data.length, 2)
    assert.ok(options.every(props => props.includes('multiSelections')))
    assert.ok(options[1].includes('openDirectory'))
    const perform = filePaths => invoke('files:importExternal', { projectId: id, filePaths })
    const result = await perform([...files.data, nested, ...folders.data, folder, path.join(input, '类型.csv')])
    assert.equal(result.ok, true, result.error)
    assert.equal(result.data.scanError, undefined)
    assert.equal(result.data.imported, 130, JSON.stringify(result.data.failed.slice(0, 3)))
    assert.equal(result.data.failed.length, 3)
    assert.equal(result.data.directories, 4)
    assert.equal(read(path.join(rootPath, '0.txt')), 'existing')
    assert.equal(read(path.join(rootPath, '0 (1).txt')), '0')
    assert.equal(read(path.join(rootPath, '批次甲', '子目录', '嵌套.txt')), 'nested')
    assert.equal(read(nested), 'nested')
    assert.ok(loose.every(file => fs.existsSync(file)))
    assert.ok(!fs.existsSync(path.join(rootPath, '批次甲', '拒绝.cmd')))
    assert.ok(data.directories.some(d => d.projectId === id && d.relativePath === '批次乙/空目录'))
    const lookup = rel => data.files.find(f => f.projectId === id && f.relativePath === rel)
    const category = rel => lookup(rel).categoryIds.map(cid => data.categories.find(c => c.id === cid).name)
    assert.deepEqual(category('批次甲/子目录/嵌套.txt'), ['批次甲'])
    assert.deepEqual(category('类型.csv'), ['表格'])
    assert.deepEqual(category('0 (1).txt'), ['文档'])
    assert.deepEqual(category('0.txt'), [])
    await invoke('files:setCategories', { id: lookup('1.txt').id, categoryIds: [] })
    const retry = await perform([folder, root, rootPath, path.join(rootPath, '0.txt')])
    assert.equal(retry.data.imported, 1)
    assert.equal(retry.data.failed.length, 6)
    assert.equal((await invoke('projects:scan', { id })).ok, true)
    assert.deepEqual(category('批次甲 (1)/子目录/嵌套.txt'), ['批次甲'])
    assert.deepEqual(category('1.txt'), [])
    assert.deepEqual(category('2.txt'), ['文档'])
    await invoke('categories:plan', { projectId: id, mode: 'type', apply: true })
    assert.equal((await invoke('projects:scan', { id })).ok, true)
    assert.deepEqual(category('批次甲/子目录/嵌套.txt'), ['文档'])
    assert.deepEqual(category('1.txt'), [])
  })

  const exportOptions = {
    projectId: 'p1', scope: 'final', includeFonts: true, includeLinkedImages: true,
    includeVersions: true, includeTable: true
  }

  // 0.32.0：项目链接图索引 / 删除保护 / 项目外链接复制
  await t.test('文件库可从项目 PSD 和 PSB 导入可编辑源稿', async () => {
    const { writePsdBuffer } = require('ag-psd')
    const pixels = { width: 1, height: 1, data: new Uint8ClampedArray([10, 20, 30, 255]) }
    for (const psb of [false, true]) {
      const extension = psb ? '.psb' : '.psd'
      const relativePath = 'adobe-import' + extension
      const id = psb ? 'adobeimportpsb' : 'adobeimportpsd'
      const input = path.join(legacyProject, relativePath)
      const bytes = writePsdBuffer({ width: 1, height: 1,
        children: [{ name: '图层', imageData: pixels }]
      }, { psb })
      write(input, bytes)
      app.store.data.files.push({ id, projectId: 'p1', relativePath, name: relativePath,
        ext: extension, size: bytes.length, mtime: fs.statSync(input).mtimeMs, labelIds: [], versions: [] })
      fixture.choices.save = path.join(root, relativePath + '.lxpx')
      try {
        const route = await invoke('files:open', { id })
        assert.equal(route.data.editorFile.id, id)
        const imported = await invoke('files:importAdobe', { id })
        assert.equal(imported.ok, true, imported.error)
        assert.ok(fs.existsSync(fixture.choices.save))
        assert.deepEqual(fs.readFileSync(input), bytes)
        const opened = await invoke('designEditor:open', id)
        assert.equal(opened.ok, true, opened.error)
        fixture.choices.open=input
        const viaDialog = await invoke('designEditor:choose','p1')
        fixture.choices.open=null
        assert.equal(viaDialog.ok, true, viaDialog.error)
        assert.equal(viaDialog.data.entry.id, id)
        await invoke('designEditor:close',viaDialog.data.session.sessionId)
        const version = await invoke('files:createVersion',{ id, note: '快照' })
        assert.equal(version.ok, true, version.error)
        const copy = await invoke('designEditor:open', id, version.data.id)
        assert.equal(copy.ok, true, copy.error)
        assert.equal(copy.data.document.layers[0].name, '图层')
        await invoke('designEditor:close', copy.data.sessionId)
        const mismatch = await invoke('designEditor:open', 'another-file', version.data.id)
        assert.equal(mismatch.ok, false)
        const layer = opened.data.document.layers[0]
        const edited = await invoke('designEditor:edit', opened.data.sessionId, opened.data.revision,
          { type: 'layer', id: layer.id, name: '已编辑' })
        assert.equal(edited.ok, true, edited.error)
        fixture.choices.save = path.join(root, relativePath + '.edited.lxpx')
        const saved = await invoke('designEditor:saveAs', opened.data.sessionId, edited.data.revision)
        assert.equal(saved.ok, true, saved.error)
        assert.ok(fs.existsSync(fixture.choices.save))
        await invoke('designEditor:close', opened.data.sessionId)
        fixture.choices.save = imported.data
        const conflict = await invoke('files:importAdobe', { id })
        assert.equal(conflict.ok, false)
        assert.match(conflict.error, /已存在/)
      } finally {
        fixture.choices.save = null
        app.store.data.files = app.store.data.files.filter(file => file.id !== id)
        fs.rmSync(input)
      }
    }
  })

  await t.test('链接图索引按项目内外聚合，删除被引用文件返回使用方', async () => {
    const addFile = (id, fileName, relativePath, ext) => {
      const st = fs.statSync(path.join(legacyProject, relativePath))
      app.store.data.files.push({
        id, projectId: 'p1', name: fileName, relativePath, ext,
        categoryIds: [], labelIds: [], currentVersionId: null, versionCount: 0,
        isFinal: false, size: st.size, mtime: st.mtimeMs
      })
    }
    addFile('linkedimage', linkedImageName, `链接图/${linkedImageName}`, '.png')
    addFile('linkedai1', linkedAiName, `设计源文件/${linkedAiName}`, '.ai')
    addFile('linkedai2', linkedAi2Name, `设计源文件/${linkedAi2Name}`, '.ai')

    // 纯函数：项目内 / 项目外 / 项目内缺失 三种路径分类
    const inside = classifyLinkedPath(`链接图/${linkedImageName}`, linkedAiAbs, legacyProject)
    assert.deepEqual([inside.insideProject, inside.outsideProject, inside.exists], [true, false, true])
    const outside = classifyLinkedPath(externalLinkAbs, linkedAiAbs, legacyProject)
    assert.deepEqual([outside.insideProject, outside.outsideProject, outside.exists], [false, true, true])
    const missingInner = classifyLinkedPath(missingInsidePath, linkedAiAbs, legacyProject)
    assert.deepEqual(
      [missingInner.insideProject, missingInner.outsideProject, missingInner.exists],
      [true, false, false]
    )

    // 冷启动（还没有整表索引）：删除保护只增量补算「字节里出现文件名」的 .ai
    const blockedCold = await invoke('files:delete', { id: 'linkedimage' })
    assert.equal(blockedCold.ok, false)
    assert.match(blockedCold.error, /2 个 AI 文件使用/)
    assert.equal(blockedCold.data.usages.length, 2)
    assert.equal(app.store.data.files.some((item) => item.id === 'linkedimage'), true)
    assert.ok(app.store.data.files.find((item) => item.id === 'linkedai1').linkedPaths.length > 0)
    assert.ok(app.store.data.files.find((item) => item.id === 'linkedai2').linkedPaths.length > 0)

    const index = await invoke('ai:linkIndex', { projectId: 'p1' })
    assert.equal(index.ok, true, index.error)
    const usage = index.data.usages.linkedimage
    assert.equal(usage.length, 2)
    assert.deepEqual(usage.map((item) => item.fileName).sort(), [linkedAiName, linkedAi2Name].sort())
    assert.ok(usage.every((item) => item.count === 1))
    const external = index.data.external.find((item) => item.fileName === '外部素材.png')
    assert.ok(external, '项目外链接应单独列出')
    assert.equal(external.outsideProject, true)
    assert.equal(external.exists, true)
    assert.equal(external.usage.length, 2)
    const missingOutside = index.data.external.find((item) => item.fileName === '缺图.png')
    assert.ok(missingOutside, '项目外缺失文件也要列出')
    assert.equal(missingOutside.outsideProject, true)
    assert.equal(missingOutside.exists, false)
    const missingProject = index.data.external.find((item) => item.fileName === '缺失素材.png')
    assert.ok(missingProject, '项目内缺失文件按 project 外条目返回，但 outsideProject=false')
    assert.equal(missingProject.outsideProject, false)
    assert.equal(missingProject.exists, false)
    // 单份 .ai 的链接路径已落盘缓存（mtime + 原始路径）
    const cachedAi = app.store.data.files.find((item) => item.id === 'linkedai1')
    assert.equal(cachedAi.linkedPathsMtime, fs.statSync(linkedAiAbs).mtimeMs)
    assert.equal(cachedAi.linkedPaths.length, 4)

    // 内存整表缓存：签名不变时 scannedAt 不变；refresh 强制重新聚合
    const again = await invoke('ai:linkIndex', { projectId: 'p1' })
    assert.equal(again.data.scannedAt, index.data.scannedAt)
    const refreshed = await invoke('ai:linkIndex', { projectId: 'p1', refresh: true })
    assert.equal(refreshed.ok, true, refreshed.error)

    // 删除保护：被 2 个 .ai 使用 → 拒绝并带回使用方；force=true 才真正删除
    const blocked = await invoke('files:delete', { id: 'linkedimage' })
    assert.equal(blocked.ok, false)
    assert.match(blocked.error, /2 个 AI 文件使用/)
    assert.equal(blocked.data.usages.length, 2)
    assert.equal(app.store.data.files.some((item) => item.id === 'linkedimage'), true)
    const forced = await invoke('files:delete', { id: 'linkedimage', force: true })
    assert.equal(forced.ok, true, forced.error)
    assert.equal(app.store.data.files.some((item) => item.id === 'linkedimage'), false)
    // .ai 自身不是「被引用方」：不带 force 也允许删除
    const deleteAi = await invoke('files:delete', { id: 'linkedai2' })
    assert.equal(deleteAi.ok, true, deleteAi.error)
    assert.equal(app.store.data.files.some((item) => item.id === 'linkedai2'), false)

    // 项目外链接 → 复制到「链接图」，同名自动加 (2)；源文件保留
    const first = await invoke('files:copyExternal', { projectId: 'p1', path: externalLinkAbs })
    assert.equal(first.ok, true, first.error)
    assert.equal(first.data.relativePath, '链接图/外部素材.png')
    assert.equal(read(path.join(legacyProject, '链接图', '外部素材.png')), 'external image bytes')
    assert.equal(read(externalLinkAbs), 'external image bytes')
    const second = await invoke('files:copyExternal', { projectId: 'p1', path: externalLinkAbs })
    assert.equal(second.ok, true, second.error)
    assert.equal(second.data.relativePath, '链接图/外部素材 (2).png')
    assert.equal(withConflictSuffix('素材.png', 2), '素材 (2).png')
    assert.equal(withConflictSuffix('无扩展名', 3), '无扩展名 (3)')
    // 项目里没有「链接图」时自动创建；复制体落在 <项目根>/链接图 下
    const created = await invoke('files:copyExternal', { projectId: 'p2', path: looseAssetAbs })
    assert.equal(created.ok, true, created.error)
    assert.equal(created.data.relativePath, '链接图/散图.png')
    assert.equal(read(path.join(otherProject, '链接图', '散图.png')), 'loose asset bytes')
    assert.equal(read(looseAssetAbs), 'loose asset bytes')
    // 项目内文件 / 相对路径 / 目录一律拒绝
    assert.equal((await invoke('files:copyExternal', { projectId: 'p1', path: linkedImageAbs })).ok, false)
    assert.equal((await invoke('files:copyExternal', { projectId: 'p1', path: '相对路径.png' })).ok, false)
    assert.equal((await invoke('files:copyExternal', { projectId: 'p1', path: path.join(legacyProject, '链接图') })).ok, false)
    assert.equal((await invoke('files:copyExternal', { projectId: 'missing-project', path: externalLinkAbs })).ok, false)
  })

  await t.test('保留旧库，旧定稿经确认后绑定历史快照', async () => {
    const records = await invoke('files:listVersions', { id: 'artwork' })
    assert.equal(records.data[0].versionNo, 1)
    const quote = await invoke('quotation:list', { projectId: 'p1' })
    assert.equal(quote.data[0].rows[0].unitPrice, 10)
    const pending = await invoke('export:run', exportOptions)
    assert.equal(pending.ok, false)
    assert.match(pending.error, /旧定稿需要先/)
    const marked = await invoke('files:setLabels', { id: 'artwork', labelIds: ['label-5'], confirmFinal: true })
    assert.equal(marked.ok, true, marked.error)
    approval = marked.data.approvedVersion
    assert.equal(marked.data.versionCount, 2)
    assert.match(approval.sha256, /^[0-9a-f]{64}$/)
    assert.deepEqual(marked.data.categoryIds, ['custom-cat'])
    write(path.join(legacyProject, name), '新版工作稿')
    const scan = await invoke('projects:scan', { id: 'p1' })
    assert.equal(scan.ok, true, scan.error)
    const chosen = await invoke('files:get', { id: 'artwork' })
    assert.equal(chosen.data.approvedVersion.versionId, approval.versionId)
    assert.notEqual(chosen.data.size, approval.size)
  })

  await t.test('交付使用确认的字节，字体只包含引用项', async () => {
    const reply = await invoke('export:run', exportOptions)
    assert.equal(reply.ok, true, reply.error)
    assert.equal(reply.data.success, true, reply.data.message)
    assert.equal(read(path.join(reply.data.targetDir, '定稿文件', name)), eps)
    assert.equal(read(path.join(reply.data.targetDir, '字体', 'BrandSans.otf')), 'font fixture')
    assert.equal(fs.existsSync(path.join(reply.data.targetDir, '字体', 'Unrelated.otf')), false)
    assert.equal(fs.readdirSync(path.join(reply.data.targetDir, '其他文件')).length, 0)
    assert.ok(fs.statSync(reply.data.zipPath).size > 0)
    assert.match(read(path.join(reply.data.targetDir, '交付文件清单.txt')), /BrandSans\.otf/)
    fixture.choices.confirm = false
    const cancel = await invoke('export:run', { ...exportOptions, exportFolderName: '已取消交付' })
    fixture.choices.confirm = true
    assert.equal(cancel.data.cancelled, true)
    assert.equal(fs.existsSync(path.join(legacyProject, '已取消交付')), false)

    const history = await invoke('export:deliveryHistory', { projectId: 'p1' })
    assert.equal(history.ok, true, history.error)
    assert.equal(history.data.length, 1)
    const [batch] = history.data
    assert.equal(batch.deliveredAt, undefined)
    assert.equal(batch.files[0].versionId, approval.versionId)
    const marked = await invoke('export:deliveryMarkSent', { projectId: 'p1', id: batch.id })
    assert.equal(marked.ok, true, marked.error)
    assert.ok(marked.data.deliveredAt)
    const reopened = await invoke('export:deliveryHistory', { projectId: 'p1' })
    assert.equal(reopened.data[0].deliveredAt, marked.data.deliveredAt)
    const exportedSource = path.join(reply.data.targetDir, '定稿文件', name)
    write(exportedSource, '导出后被修改')
    const copy = path.join(legacyProject, '续改.eps')
    fixture.choices.save = copy
    try {
      const request = { projectId: 'p1', id: batch.id, fileId: 'artwork' }
      const recovered = await invoke('export:deliveryCopySource', request)
      assert.equal(recovered.ok, true, recovered.error)
      assert.equal(read(copy), eps)
      assert.equal((await invoke('export:deliveryCopySource', request)).ok, false)
      assert.equal(read(copy), eps)
    } finally {
      fixture.choices.save = null
      write(exportedSource, eps)
    }
  })

  await t.test('旧属性存档迁移到文本并保持读写', async () => {
    const values = await invoke('properties:get', { projectId: 'p1' })
    assert.equal(values.ok, true, values.error)
    assert.equal(values.data.client, '历史客户')
    const updated = await invoke('properties:save', { projectId: 'p1', props: { ...values.data, contact: '印刷对接' } })
    assert.equal(updated.ok, true, updated.error)
    assert.match(read(path.join(legacyProject, '.designfm', '项目信息.txt')), /印刷对接/)
    assert.ok(fs.existsSync(path.join(legacyProject, '.designfm', 'project.properties.json')))
    assert.equal(app.isProjectRegularFile(legacyProject, path.join(otherProject, 'Reference.txt')), false)
    assert.equal(app.isProjectRegularFile(legacyProject, path.join(legacyProject, '项目参考')), false)
  })

  await t.test('项目根的父子绑定拒绝，旧重叠项目无法一起删除', async () => {
    const nested = path.join(legacyProject, '项目参考')
    const duplicate = await invoke('projects:create', { name: '重复目录', rootPath: nested })
    assert.equal(duplicate.ok, false)
    assert.match(duplicate.error, /重叠/)
    app.store.data.projects.push({ id: 'legacyNested', name: '旧重叠项目', rootPath: nested })
    try {
      const removal = await invoke('projects:remove', { id: 'p1', deleteFiles: true })
      assert.equal(removal.ok, false)
      assert.ok(fs.existsSync(nested))
    } finally {
      app.store.data.projects.pop()
    }
  })

  await t.test('旧报价保留，重复导出附件独立并排除跨项目引用', async () => {
    const destination = path.join(root, 'quotes')
    fs.mkdirSync(destination)
    fixture.choices.save = path.join(destination, '报价单.xlsx')
    const exported = await invoke('quotation:export', { id: 'q1', includeLinks: true })
    assert.equal(exported.ok, true, exported.error)
    assert.deepEqual(exported.data.attachments, [name])
    assert.equal(exported.data.missing.length, 1)
    assert.equal(read(path.join(exported.data.attachmentDir, name)), eps)
    write(path.join(exported.data.attachmentDir, '旧附件.txt'), '原始历史附件')
    const next = await invoke('quotation:export', { id: 'q1', includeLinks: true })
    assert.equal(next.ok, true, next.error)
    assert.notEqual(next.data.attachmentDir, exported.data.attachmentDir)
    assert.equal(read(path.join(exported.data.attachmentDir, '旧附件.txt')), '原始历史附件')
    assert.equal(fs.existsSync(path.join(next.data.attachmentDir, '旧附件.txt')), false)
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.readFile(next.data.path)
    const sheet = workbook.getWorksheet(1)
    assert.equal(sheet.getCell('B3').value, '画册')
    assert.match(sheet.getCell('I3').hyperlink, /附件/)
  })

  await t.test('数据迁移验证完整性，留存旧库与冲突文件', async () => {
    const occupied = path.join(root, 'occupied')
    write(path.join(occupied, 'branding', 'my-logo.png'), '目标旧文件')
    fixture.choices.open = occupied
    await invoke('app:chooseStorage')
    const refused = await invoke('app:setStorage', { dir: occupied })
    assert.equal(refused.ok, false)
    assert.equal(read(path.join(occupied, 'branding', 'my-logo.png')), '目标旧文件')
    const destination = path.join(root, 'data-new')
    fs.mkdirSync(destination)
    fixture.choices.open = destination
    await invoke('app:chooseStorage')
    const moved = await invoke('app:setStorage', { dir: destination })
    assert.equal(moved.ok, true, moved.error)
    assert.equal(moved.data.dataDir, destination)
    assert.equal(read(path.join(destination, 'branding/my-logo.png')), '旧 LOGO 迁移字节')
    assert.equal(read(path.join(destination, 'versions/artwork/v1.eps')), '历史版本文件')
    assert.ok(fs.existsSync(path.join(destination, 'db.json.bak')))
    assert.ok(fs.existsSync(path.join(destination, 'canvas/projects/p1/board.json')))
    assert.ok(fs.existsSync(path.join(destination, 'brand/_lib/library.json')))
    assert.ok(fs.existsSync(path.join(oldData, 'db.json')))
    assert.ok(fs.existsSync(path.join(oldData, 'branding/my-logo.png')))
    assert.equal(app.store.data.files.find((item) => item.id === 'artwork').approvedVersion.versionId, approval.versionId)
    assert.equal(app.store.data.quotations.length, 1)
  })

  let customerId
  let olderOrder
  let currentOrder
  let currentQuote
  const customerName = '测试印制客户'
  const october = '2024-10'
  const november = '2024-11'
  const requested = (quotation, args) => ({
    quotationId: quotation.id, quotationUpdatedAt: quotation.updatedAt, ...args
  })
  const confirmed = async (quotation, args) => {
    const reply = await invoke('accounting:confirm', requested(quotation, args))
    assert.equal(reply.ok, true, reply.error)
    return reply.data
  }
  const saveQuote = async (id, projectId, projectName, rows) => {
    const reply = await invoke('quotation:save', { quotation: {
      id, projectId, header: { projectName, companyName: '设计公司', date: '2024-11' },
      rows, createdAt: 1, updatedAt: 1
    }})
    assert.equal(reply.ok, true, reply.error)
    return reply.data
  }
  const quoteRow = (id, name, unitPrice, quantity, options = {}) => ({
    id, name, unitPrice, quantity, material: '铜版纸', size: 'A4', ...options
  })
  const recordReceipt = async (order, id, amount, receivedOn, note = '') => {
    const reply = await invoke('accounting:addReceipt', { orderId: order.id, id, amount, receivedOn, note })
    assert.equal(reply.ok, true, reply.error)
    return reply.data
  }

  await t.test('旧报价不会自动入账，确认后创建明细且重复确认幂等', async () => {
    const empty = await invoke('accounting:list')
    assert.deepEqual(empty.data, { customers: [], orders: [] })
    const legacy = (await invoke('quotation:list', { projectId: 'p1' })).data.find(q => q.id === 'q1')
    const [first, repeated] = await Promise.all([
      confirmed(legacy, { customerName, confirmedOn: `${october}-29`, dueOn: '2024-11-18', contact: '王经理' }),
      confirmed(legacy, { customerName, confirmedOn: `${october}-29`, dueOn: '2024-11-18', contact: '王经理' })
    ])
    assert.equal(first.id, repeated.id)
    assert.equal(first.lines.length, 1)
    assert.equal(first.totalFen, 2000)
    assert.equal(first.lines[0].item, '画册')
    assert.equal(first.lines[0].material, '铜版纸')
    assert.equal(first.lines[0].unitPriceFen, 1000)
    assert.equal(first.lines[0].totalFen, 2000)
    assert.deepEqual(first.lines[0].production, { status: 'pending' })
    assert.deepEqual(first.lines[0].delivery, { dueOn: '2024-11-18', contact: '王经理' })
    olderOrder = first
    customerId = first.customerId
    const refreshed = (await invoke('quotation:list', { projectId: 'p1' })).data.find(q => q.id === 'q1')
    assert.equal(refreshed.confirmation.orderId, first.id)
    assert.equal((await invoke('quotation:remove', { id: 'q1' })).ok, false)
    assert.equal((await invoke('quotation:save', { quotation: restoredQuote(legacy) })).ok, false)
  })

  function restoredQuote(quote) {
    return { ...quote, header: { ...quote.header, projectName: '修改确认报价' } }
  }

  await t.test('新报价保存工艺和手填总价，创建制作和交付记录', async () => {
    currentQuote = await saveQuote('account-quote-2', 'p2', '品牌包装二期', [
      quoteRow('subcent', '标签', 0.335, 3, { process: '局部 UV' }),
      quoteRow('custom-price', '包装盒', 12.4, 3, { process: '烫金', totalPrice: 12.38 })
    ])
    const stale = await invoke('accounting:confirm', requested(currentQuote, {
      quotationUpdatedAt: currentQuote.updatedAt - 1, customerId, confirmedOn: `${november}-14`
    }))
    assert.equal(stale.ok, false)
    const invalidDay = await invoke('accounting:confirm', requested(currentQuote, {
      customerId, confirmedOn: '2024-02-31'
    }))
    assert.equal(invalidDay.ok, false)
    currentOrder = await confirmed(currentQuote, { customerId, confirmedOn: `${november}-14` })
    assert.equal(currentOrder.totalFen, 1339)
    assert.deepEqual(currentOrder.lines.map(row => [row.process, row.totalFen]), [['局部 UV', 101], ['烫金', 1238]])
    const otherQuote = await saveQuote('account-other-client', 'p1', '另一客户包装', [
      quoteRow('independent', '手提袋', 4.75, 20)
    ])
    await confirmed(otherQuote, { customerName: '独立客户', confirmedOn: `${november}-18` })
    const savedDelivery = await invoke('accounting:updateLine', {
      orderId: currentOrder.id, lineId: currentOrder.lines[1].id, item: '包装盒成品',
      material: '高克重白卡', process: '烫金覆膜', contact: '林工', productionStatus: 'inProgress',
      dueOn: '2024-11-21', deliveredOn: '2024-11-20', totalFen: 1
    })
    assert.equal(savedDelivery.ok, true, savedDelivery.error)
    const line = savedDelivery.data.lines[1]
    assert.equal(line.item, '包装盒成品')
    assert.equal(line.material, '高克重白卡')
    assert.equal(line.process, '烫金覆膜')
    assert.equal(line.production.status, 'ready')
    assert.deepEqual(line.delivery, { dueOn: '2024-11-21', deliveredOn: '2024-11-20', contact: '林工' })
    assert.equal(line.totalFen, 1238)
    fixture.choices.save = path.join(root, 'quotes', '新版报价.xlsx')
    const file = await invoke('quotation:export', { id: currentQuote.id, includeLinks: false })
    assert.equal(file.ok, true, file.error)
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.readFile(file.data.path)
    const sheet = workbook.getWorksheet('报价单')
    assert.equal(sheet.getCell('H3').result, 1.01)
    assert.equal(sheet.getCell('H4').value, 12.38)
    assert.equal(sheet.getCell('H5').result, 13.39)
    assert.equal(sheet.getCell('I2').value, '附件')
    assert.equal(sheet.getCell('J3').value, '局部 UV')
  })

  await t.test('分次收款、跨月订金、超收验证与失败重试', async () => {
    const earlyArgs = [olderOrder, 'receive1', '10.10', `${october}-30`, '首款']
    await Promise.all([recordReceipt(...earlyArgs), recordReceipt(...earlyArgs)])
    await recordReceipt(olderOrder, 'receive2', '5.15', `${november}-15`, '进度款')
    await recordReceipt(currentOrder, 'prepayment', '2.00', `${october}-30`, '订金')
    const refused = await invoke('accounting:addReceipt', {
      orderId: olderOrder.id, id: 'overflow', amount: '4.76', receivedOn: `${november}-20`
    })
    assert.equal(refused.ok, false)
    const invalid = await invoke('accounting:addReceipt', {
      orderId: olderOrder.id, id: 'invalid', amount: '0.009', receivedOn: `${november}-20`
    })
    assert.equal(invalid.ok, false)
    const visible = await invoke('accounting:list')
    const saved = visible.data.orders.find(order => order.id === olderOrder.id)
    assert.equal(saved.receipts.length, 2)
    assert.equal(saved.totalFen - saved.receipts.reduce((sum, receipt) => sum + receipt.amountFen, 0), 475)
    const tempFile = path.join(app.store.getDataDir(), 'db.json.tmp')
    fs.mkdirSync(tempFile)
    try {
      const failed = await invoke('accounting:addReceipt', {
        orderId: olderOrder.id, id: 'retry-case', amount: '1.00', receivedOn: `${november}-20`
      })
      assert.equal(failed.ok, false)
      assert.equal(app.store.data.accounting.orders.find(order => order.id === olderOrder.id).receipts.length, 2)
    } finally {
      fs.rmdirSync(tempFile)
    }
    const reloaded = JSON.parse(read(path.join(app.store.getDataDir(), 'db.json')))
    assert.equal(reloaded.accounting.orders.find(order => order.id === olderOrder.id).receipts.length, 2)
    await recordReceipt(olderOrder, 'retry-case', '1.00', `${november}-20`, '核对后入账')
    const retryResult = await invoke('accounting:list')
    assert.equal(retryResult.data.orders.find(order => order.id === olderOrder.id).receipts.length, 3)
  })

  await t.test('按客户及月份计算期初、期末，并回读 Excel 四张工作表', async () => {
    const query = { customerId, month: november }
    const result = await invoke('accounting:statement', query)
    assert.equal(result.ok, true, result.error)
    const statement = result.data
    assert.deepEqual(
      [statement.openingFen, statement.chargesFen, statement.receiptsFen, statement.closingFen],
      [790, 1339, 615, 1514]
    )
    assert.equal(statement.orders.length, 2)
    assert.ok(statement.orders.every(order => order.projectName !== '另一客户包装'))
    assert.equal(statement.activities[0].type, 'charge')
    assert.equal(statement.activities.at(-1).balanceFen, 1514)
    assert.equal((await invoke('accounting:statement', { customerId, month: '2024-13' })).ok, false)
    fixture.choices.save = path.join(root, 'quotes', '十一月对账.xlsx')
    const exported = await invoke('accounting:exportStatement', query)
    assert.equal(exported.ok, true, exported.error)
    const book = new ExcelJS.Workbook()
    await book.xlsx.readFile(exported.data)
    assert.equal(book.worksheets.length, 4)
    assert.equal(book.getWorksheet('对账汇总').getCell('B2').value, customerName)
    assert.equal(book.getWorksheet('对账汇总').getCell('B6').value, 15.14)
    assert.equal(book.getWorksheet('本月流水').getCell('F3').value, 5.15)
    assert.equal(book.getWorksheet('截至月末的订单余额').getCell('E2').value, 3.75)
    const lines = book.getWorksheet('当前制作交付明细')
    assert.equal(lines.getCell('D4').value, '烫金覆膜')
    assert.equal(lines.getCell('L4').value, '林工')
  })

  await t.test('冲回记入实际月份，重启和二次迁移保留整个账本', async () => {
    const before = await invoke('accounting:statement', { customerId, month: november })
    const reversed = await invoke('accounting:reverseReceipt', { orderId: olderOrder.id, receiptId: 'receive1' })
    assert.equal(reversed.ok, true, reversed.error)
    const same = await invoke('accounting:reverseReceipt', { orderId: olderOrder.id, receiptId: 'receive1' })
    assert.equal(same.data.receipts.find(receipt => receipt.id === 'receive1').reversedAt,
      reversed.data.receipts.find(receipt => receipt.id === 'receive1').reversedAt)
    const historical = await invoke('accounting:statement', { customerId, month: november })
    assert.deepEqual(historical.data, before.data)
    const currentMonth = reversed.data.receipts.find(receipt => receipt.id === 'receive1').reversedOn.slice(0, 7)
    const statement = await invoke('accounting:statement', { customerId, month: currentMonth })
    assert.equal(statement.data.receiptsFen, -1010)
    assert.equal(statement.data.closingFen, 2524)
    await app.store.flush()
    app.store.reload()
    assert.deepEqual((await invoke('accounting:statement', { customerId, month: currentMonth })).data, statement.data)
    const destination = path.join(root, 'account-data-new')
    fs.mkdirSync(destination)
    fixture.choices.open = destination
    await invoke('app:chooseStorage')
    const migrated = await invoke('app:setStorage', { dir: destination })
    assert.equal(migrated.ok, true, migrated.error)
    assert.equal(app.store.data.accounting.orders.length, 3)
    assert.equal(app.store.data.quotations.length, 3)
    assert.equal(app.store.data.versions.find(version => version.id === 'oldversion').fileId, 'artwork')
    assert.equal(read(path.join(destination, 'branding/my-logo.png')), '旧 LOGO 迁移字节')
    assert.deepEqual((await invoke('accounting:statement', { customerId, month: currentMonth })).data, statement.data)
  })
})

test('AI 占位页判定：不写死整句，也不误杀正常作品文字（0.29.3）', () => {
  // Illustrator 24/25 保存的 .ai（未勾选「创建 PDF 兼容文件」）PDF 第 1 页，pdfjs 提取结果
  const placeholder =
    'Adobe® Illustrator®PDF“ PDF ”Adobe Illustrator“Illustrator ”“ ”Adobe Illustrator'
  assert.equal(isIllustratorPlaceholderText(placeholder.repeat(4)), true)
  // 不同版本 / 全角字母 / 少几段引号的写法同样命中（只认词表，不认整句）
  assert.equal(isIllustratorPlaceholderText('ＡＤＯＢＥ illustrator PDF Adobe Illustrator PDF'), true)
  assert.equal(isIllustratorPlaceholderText('Adobe Illustrator PDF'), false) // 太短，保守放过
  // 正常作品：l o g o 3.ai 第一页是 CMYK 色值 + LOGO 文字，必须仍然出图
  assert.equal(
    isIllustratorPlaceholderText('C25 M46 Y100 K0C75 M87 Y100 K21J I N R U I T E'),
    false
  )
  // 空白页（纯矢量作品常见）与提到 Illustrator 的真实文案都不能误判
  assert.equal(isIllustratorPlaceholderText(''), false)
  assert.equal(isIllustratorPlaceholderText('Adobe Illustrator 2026 新品发布会'), false)
  assert.equal(isIllustratorPlaceholderText('Illustrator 教程 PDF 下载'), false)
})

test('文件家族：根识别、版本列表与分支树层级（0.32.0）', () => {
  const makeFile = (id, fileName, originFileId, relationKind) => ({
    id,
    projectId: 'p1',
    name: fileName,
    relativePath: fileName,
    ext: '.ai',
    categoryIds: [],
    labelIds: [],
    currentVersionId: null,
    versionCount: 0,
    isFinal: false,
    size: 1,
    mtime: 1,
    ...(originFileId ? { originFileId } : {}),
    ...(relationKind ? { relationKind } : {})
  })
  const files = [
    makeFile('root', '主稿.ai'),
    makeFile('v2', '主稿_v2.ai', 'root', 'version'),
    makeFile('v3', '主稿_v3.ai', 'v2', 'version'),
    makeFile('b1', '主稿_分支1.ai', 'root', 'branch'),
    makeFile('b2', '主稿_分支2.ai', 'v2', 'branch'),
    makeFile('b3', '主稿_分支3.ai', 'b1', 'branch')
  ]

  // 从分支末端向上识别家族根
  const family = buildFileFamily(files, 'b3')
  assert.equal(family.root.id, 'root')
  // 版本副本按列表顺序，来源是各自的直接母本
  assert.deepEqual(family.versions.map((item) => item.file.id), ['v2', 'v3'])
  assert.deepEqual(family.versions.map((item) => item.sourceName), ['主稿.ai', '主稿_v2.ai'])
  // 分支树：根 → b1 → b3；b2 的母本是版本节点 v2，上提到根
  assert.equal(family.branches.file.id, 'root')
  assert.deepEqual(family.branches.children.map((node) => node.file.id), ['b1', 'b2'])
  const b1 = family.branches.children.find((node) => node.file.id === 'b1')
  assert.ok(b1)
  assert.deepEqual(b1.children.map((node) => node.file.id), ['b3'])
  // 当前是版本节点时，版本列表只列「其它」版本副本，不包含自己
  assert.deepEqual(
    buildFileFamily(files, 'v2').versions.map((item) => item.file.id),
    ['v3']
  )
  // 没有关联文件：版本与分支都为空，详情页不渲染这两个区块
  const solo = makeFile('solo', '独立.ai')
  const lone = buildFileFamily([solo], 'solo')
  assert.equal(lone.versions.length, 0)
  assert.equal(lone.branches.children.length, 0)
  // 当前文件不在列表里返回 null；环形 originFileId 也不能死循环
  assert.equal(buildFileFamily(files, 'missing'), null)
  const cyclic = [
    makeFile('a', 'a.ai', 'b', 'version'),
    makeFile('b', 'b.ai', 'a', 'version')
  ]
  assert.equal(buildFileFamily(cyclic, 'a').root.id, 'b')
})

test('安装包主程序名为 ASCII 且版本号与「关于」页首条一致', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8'))
  // 主程序名必须是纯 ASCII：0.28.2 曾因中文文件名被二次编码成乱码，导致快捷方式指向不存在的文件。
  assert.equal(typeof pkg.build.executableName, 'string')
  assert.equal(/^[\x20-\x7e]+$/.test(pkg.build.executableName), true, 'executableName 必须为 ASCII')
  assert.equal(pkg.build.executableName, 'Lingxi')
  // 面向用户的名称仍然是中文。
  assert.equal(pkg.build.productName, '灵析管理')
  assert.equal(pkg.build.nsis.shortcutName, '灵析管理')
  // 安装包固定 Unicode，避免依赖构建机的 ANSI 代码页。
  assert.equal(pkg.build.nsis.unicode, true)
  // 版本号与「关于」页首条更新说明一致（版本号本身不写死，随发布递增）。
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  const about = fs.readFileSync(path.join(project, 'src/shared/about.ts'), 'utf8')
  assert.equal(about.includes(`version: '${pkg.version}'`), true)
})

test('ZIP 条目读取验证输出大小并停止读取超限的流', async () => {
  const valid = { uncompressedSize: 3, stream: () => Readable.from([Buffer.from('abc')]) }
  assert.equal((await app.readZipEntry(valid, 3)).toString(), 'abc')
  await assert.rejects(() => app.readZipEntry(valid, 2), /上限/)
  const truncated = { ...valid, uncompressedSize: 4 }
  await assert.rejects(() => app.readZipEntry(truncated, 4), /大小不符/)
  const stream = Readable.from([Buffer.from('ab'), Buffer.from('cd')])
  await assert.rejects(() => app.readZipEntry({ ...valid, stream: () => stream }, 3), /上限/)
  assert.equal(stream.destroyed, true)
})

test('Illustrator 文档模式优先于灰度预览、置入图和混合填色', async t => {
  const { PDFDocument, PDFName } = require('pdf-lib')
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-color-'))
  t.after(() => fs.rmSync(folder, {recursive: true, force: true}))
  const check = async (file, expected) => {
    assert.equal(await app.detectColorMode(file), expected)
    assert.equal((await app.parseAiFile(file, {originalPath:file, projectRoot:folder})).colorMode, expected)
  }
  const legacy = path.join(folder, 'legacy.ai')
  write(legacy, '%!PS-Adobe-3.0\r%%Creator: Adobe Illustrator(R) 8.0\r%%DocumentProcessColors: Magenta Yellow Black\r%%EndComments\r/R {setrgbcolor} def\r/K {setcmykcolor} def')
  await check(legacy, 'CMYK')
  for (const [model, mode] of [[1, 'RGB'], [2, 'CMYK']]) {
    const file = path.join(folder, mode + '.AI')
    const header = '%!PS-Adobe-3.0\r%%Creator: Adobe Illustrator\r%AI9_ColorModel: ' + model + '\r%%EndComments\r'
    write(file, header + '0.8 setgray\n1 0 0 setrgbcolor\n0 0 0 1 setcmykcolor')
    await check(file, mode)
    const pdf = await PDFDocument.create()
    const page = pdf.addPage()
    const context = pdf.context
    const meta = model === 1 ? context.flateStream(header) : context.stream(header)
    page.node.set(PDFName.of('PieceInfo'), context.obj({
      Illustrator: { Private: { AIMetaData: context.register(meta) } }
    }))
    page.node.set(PDFName.of('Contents'), context.register(context.stream('0.5 g\n0 1 1 0 k\n')))
    write(file, await pdf.save({useObjectStreams:false}))
    await check(file, mode)
    if (model === 2) {
      const large = path.join(folder, 'large.ai')
      write(large, '%PDF-1.7\n/AIMetaData 42 0 R\n42 0 obj\n<</Length 200>>stream\n' + header)
      fs.truncateSync(large, 65*1024*1024)
      await check(large, mode)
    }
  }
})

test('更新包校验：拒绝不符的摘要，缓存复用和安装前均重新验证', async (t) => {
  app.setIpcOwner(fixture.contents, (url) => url === 'file:///lingxi/index.html')
  app.registerUpdateIpc()
  const original = Buffer.from('update fixture')
  const changed = Buffer.alloc(original.length, 42)
  const sha256 = createHash('sha256').update(original).digest('hex')
  const name = 'Lingxi-Setup-9.0.0.exe'
  const url = 'https://github.com/Qiuzhidabaobao/lingxi/releases/download/v9.0.0/' + name
  const { app: electron, shell } = require('./electron-stub.cjs')
  t.mock.method(electron, 'getPath', () => path.join(root, 'temp'))
  const updateTemp = electron.getPath('temp')
  fs.mkdirSync(updateTemp, { recursive: true })
  t.after(() => fs.rmSync(updateTemp, { recursive: true, force: true }))
  let digest
  let payload = changed
  let downloadCount = 0
  const manifestUrl = url + '.json'
  const fields = { product: 'Qiuzhidabaobao/lingxi', name, version: '9.0.0', size: original.length, sha256 }
  function signed(data, key = signer.privateKey) {
    const payload = JSON.stringify(data)
    return JSON.stringify({payload, signature: crypto.sign(null, Buffer.from(payload), key).toString('base64')})
  }
  let manifest
  t.mock.method(globalThis, 'fetch', async (target) => {
    if (target === manifestUrl) return new Response(manifest)
    if (target === url) {
      downloadCount++
      return new Response(payload)
    }
    return Response.json({ tag_name: 'v9.0.0', assets: [{
      name, browser_download_url: url, size: original.length, digest
    }, ...(manifest ? [{name: 'Lingxi-update.json', browser_download_url: manifestUrl,
      size: Buffer.byteLength(manifest)}] : [])] })
  })
  const open = t.mock.method(shell, 'openPath', async () => '')
  const request = () => invoke('update:download', { version: '9.0.0' })
  assert.match((await request()).error, /缺少安装包校验值/)
  assert.equal(downloadCount, 0)
  digest = 'sha256:' + sha256
  assert.equal((await invoke('update:check', { force: true })).ok, true)
  assert.match((await request()).error, /缺少灵析发布签名/)
  for (const invalid of [
    signed(fields, crypto.generateKeyPairSync('ed25519').privateKey),
    signed(fields).replace('lingxi', 'Lingxi'),
    signed({...fields, product: 'Qiuzhidabaobao/LingHue'}),
    signed({...fields, version: '8.0.0'}),
    signed({...fields, name: 'other.exe'}),
    signed({...fields, size: original.length + 1}),
    signed({...fields, sha256: '0'.repeat(64)})
  ]) {
    manifest = invalid
    await invoke('update:check', { force: true })
    assert.match((await request()).error, /签名/)
    assert.equal(downloadCount, 0)
    assert.equal((await invoke('update:install')).ok, false)
  }
  manifest = signed(fields)
  await invoke('update:check', { force: true })
  assert.match((await request()).error, /SHA-256/)
  assert.equal((await invoke('update:install')).ok, false)
  payload = original
  const downloaded = await request()
  assert.equal(downloaded.ok, true, downloaded.error)
  assert.equal((await request()).ok, true)
  assert.equal(downloadCount, 2)
  fs.writeFileSync(downloaded.data.path, changed)
  const replacement = await request()
  assert.equal(replacement.ok, true, replacement.error)
  assert.equal(downloadCount, 3)
  fs.writeFileSync(replacement.data.path, changed)
  assert.match((await invoke('update:install')).error, /SHA-256/)
  assert.equal(open.mock.callCount(), 0)
  if (process.platform !== 'win32') return
  const { EventEmitter } = require('node:events')
  const spawn = t.mock.method(require('node:child_process'), 'spawn', () => {
    const child = Object.assign(new EventEmitter(), {unref() {}})
    queueMicrotask(() => child.emit('spawn'))
    return child
  })
  const valid = await request()
  assert.equal((await invoke('update:install')).ok, true)
  assert.equal(spawn.mock.callCount(), 0)
  app.cancelUpdateQuit()
  await app.launchPendingUpdate()
  assert.equal(spawn.mock.callCount(), 0)
  assert.equal((await invoke('update:install')).ok, true)
  fs.writeFileSync(valid.data.path, changed)
  await assert.rejects(app.launchPendingUpdate(), /安装包已改变/)
  assert.equal(spawn.mock.callCount(), 0)
  const clean = await request()
  assert.equal((await invoke('update:install')).ok, true)
  await app.launchPendingUpdate()
  await app.launchPendingUpdate()
  assert.equal(spawn.mock.callCount(), 1)
  assert.deepEqual(spawn.mock.calls[0].arguments, [
    clean.data.path, ['--updated', '/S', '--force-run'],
    {detached:true, windowsHide:true, stdio:'ignore', shell:false}
  ])
  assert.equal(open.mock.callCount(), 0)
})
