const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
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

esbuild.buildSync({
  absWorkingDir: project,
  stdin: {
    contents: `
      export { store } from './src/main/store'
      export { setIpcOwner } from './src/main/util/ipc'
      export { isProjectRegularFile } from './src/main/util/security'
      export { closeAllPropertiesWatch } from './src/main/properties'
      export { registerAllFeatures } from './src/main/features'
    `,
    resolveDir: project,
    loader: 'ts'
  },
  alias: {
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
const invoke = fixture.invoke
const release = () => {
  app.setIpcOwner(fixture.contents, (url) => url === 'file:///lingxi/index.html')
  app.store.init()
  app.registerAllFeatures()
}

test('0.28.1 历史库升级与 0.28.2 交付回归', async (t) => {
  t.after(async () => {
    app.closeAllPropertiesWatch()
    await app.store.flush()
    fs.rmSync(bundle, { force: true })
    fs.rmSync(root, { recursive: true, force: true })
  })
  release()
  let approval

  const exportOptions = {
    projectId: 'p1', scope: 'final', includeFonts: true, includeLinkedImages: true,
    includeVersions: true, includeTable: true
  }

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
})

test('0.28.3 安装包主程序名与版本号一致', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8'))
  // 主程序名必须是 ASCII：安装包里的主程序是唯一的中文文件名，跨构建机 locale 时容易被二次编码；
  // 中文显示名继续由 productName / shortcutName 提供。
  assert.equal(pkg.build.executableName, 'Lingxi')
  assert.match(pkg.build.executableName, /^[\x20-\x7e]+$/)
  assert.equal(pkg.build.productName, '灵析管理')
  assert.equal(pkg.build.nsis.shortcutName, '灵析管理')
  assert.equal(pkg.build.nsis.unicode, true)
  // 「关于」页首条发布说明与 package.json 版本一致，避免升级时漏改。
  const about = fs.readFileSync(path.join(project, 'src/shared/about.ts'), 'utf8')
  assert.equal(/version:\s*'([0-9]+\.[0-9]+\.[0-9]+)'/.exec(about)[1], pkg.version)
})
