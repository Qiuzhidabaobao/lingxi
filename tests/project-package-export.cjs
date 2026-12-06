// 2026-12-07 · 1.2.0 项目包导出回归：物理文件遍历、元数据修正、画布 / 品牌 / 报价 / 对账入包。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test, after } = require('node:test')
const esbuild = createRequire(require.resolve('vite'))('esbuild')
const unzipper = require('unzipper')

const project = path.join(__dirname, '..')
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lingxi-pkg-export-'))
process.env.LINGXI_TEST_ROOT = root
const bundleId = '.lingxi-pkg-export-' + path.basename(root) + '.cjs'
const bundle = path.join(project, bundleId)

esbuild.buildSync({
  absWorkingDir: project,
  stdin: {
    contents: `
      export { runProjectPackageExport } from './src/main/projectPackage/export'
      export { store } from './src/main/store'
      export { flushLogQueueSync } from './src/main/util/logger'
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
const { fixture } = require('./electron-stub.cjs')

after(() => {
  // 先同步落盘并清空日志队列，避免异步日志在临时目录删除后再把它建回来。
  app.store.flushSync()
  app.flushLogQueueSync()
  fs.rmSync(bundle, { force: true })
  fs.rmSync(root, { recursive: true, force: true })
})

/** 解压后按条目名建立索引，方便逐项读取。 */
async function openZip(zipPath) {
  const directory = await unzipper.Open.file(zipPath)
  const entries = new Map(directory.files.map((file) => [file.path, file]))
  const buffer = (name) => {
    const entry = entries.get(name)
    assert.ok(entry, `缺少 zip 条目：${name}`)
    return entry.buffer()
  }
  const text = async (name) => (await buffer(name)).toString('utf8')
  const json = async (name) => JSON.parse(await text(name))
  return { directory, entries, buffer, text, json, names: [...entries.keys()] }
}

/** 准备测试数据：项目根、db、画布、品牌库全部落在临时目录。 */
function setupFixture() {
  const now = Date.now()
  const projectRoot = path.join(root, '项目源码')
  const mainBytes = Buffer.from('主视觉内容-AI', 'utf8')
  const noteBytes = Buffer.from('说明内容', 'utf8')
  const infoBytes = Buffer.from('项目信息：测试', 'utf8')
  const snapshotBytes = Buffer.from('snapshot-v1', 'utf8')

  // 项目根：嵌套文件 + .designfm/项目信息.txt + 导出产物目录 + 系统垃圾文件
  fs.mkdirSync(path.join(projectRoot, '设计'), { recursive: true })
  fs.mkdirSync(path.join(projectRoot, '资料'), { recursive: true })
  fs.mkdirSync(path.join(projectRoot, '.designfm'), { recursive: true })
  fs.mkdirSync(path.join(projectRoot, '导出产物'), { recursive: true })
  fs.writeFileSync(path.join(projectRoot, '设计', '主视觉.ai'), mainBytes)
  fs.writeFileSync(path.join(projectRoot, '资料', '说明.txt'), noteBytes)
  fs.writeFileSync(path.join(projectRoot, '.designfm', '项目信息.txt'), infoBytes)
  fs.writeFileSync(path.join(projectRoot, '.designfm', '其他.json'), '{"skip":true}')
  fs.writeFileSync(path.join(projectRoot, '导出产物', '.designfm-export'), 'designfm-export other\n')
  fs.writeFileSync(path.join(projectRoot, '导出产物', '旧文件.txt'), '导出产物不应入包')
  fs.writeFileSync(path.join(projectRoot, '~$临时.docx'), '临时文件不应入包')
  fs.writeFileSync(path.join(projectRoot, '.DS_Store'), 'DS_Store 不应入包')
  fs.writeFileSync(path.join(projectRoot, 'Thumbs.db'), 'Thumbs 不应入包')

  app.store.init()
  const dataDir = app.store.getDataDir()

  // 版本快照：v1 存在，v2 缺失，用于验证计数 / 当前版本 / 定稿引用的修正
  fs.mkdirSync(path.join(dataDir, 'versions', 'file-main'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'versions', 'file-main', 'v1.ai'), snapshotBytes)

  const labelFinal = { id: 'label-test-final', name: '定稿', color: '#52c41a', kind: 'system', order: 0 }
  const labelVersion = { id: 'label-test-version', name: '内部归档', color: '#999999', kind: 'custom', order: 1 }
  const labelUnused = { id: 'label-test-unused', name: '未引用', color: '#123456', kind: 'custom', order: 2 }
  app.store.data.labels = [labelFinal, labelVersion, labelUnused]

  app.store.data.projects = [
    {
      id: 'proj-pkg', name: '项目包测试', rootPath: projectRoot, description: '项目包导出测试',
      createdAt: now, updatedAt: now, industry: 'brand'
    },
    {
      id: 'proj-other', name: '其它项目', rootPath: path.join(root, '其它项目'),
      createdAt: now, updatedAt: now
    }
  ]

  const baseFile = {
    projectId: 'proj-pkg', ext: '.ai', categoryIds: [], labelIds: [], currentVersionId: null,
    versionCount: 0, isFinal: false, size: 0, mtime: now
  }
  app.store.data.files = [
    {
      ...baseFile, id: 'file-main', name: '主视觉.ai', relativePath: '设计/主视觉.ai', ext: '.ai',
      categoryIds: ['cat-main'], labelIds: [labelFinal.id], currentVersionId: 'ver-missing',
      versionCount: 2, isFinal: true, size: mainBytes.length, mtime: now,
      thumbnailPath: 'thumbs/file-main.png', thumbnailMtime: now,
      approvedVersion: {
        versionId: 'ver-main', sha256: 'a'.repeat(64), sourceMtime: now,
        size: snapshotBytes.length, confirmedAt: now
      }
    },
    {
      ...baseFile, id: 'file-offline', name: '离线.psd', relativePath: '资料/离线.psd',
      ext: '.psd', offline: true, size: 1234
    },
    {
      ...baseFile, id: 'file-other', projectId: 'proj-other', name: '别的.ai', relativePath: '别的.ai'
    }
  ]

  app.store.data.versions = [
    {
      id: 'ver-main', fileId: 'file-main', versionNo: 1,
      snapshotPath: 'versions/file-main/v1.ai', labelIds: [labelVersion.id],
      note: '第一版', size: snapshotBytes.length, createdAt: now - 1000
    },
    {
      id: 'ver-missing', fileId: 'file-main', versionNo: 2,
      snapshotPath: 'versions/file-main/v2.ai', labelIds: [],
      size: 5, createdAt: now
    }
  ]

  app.store.data.categories = [
    { id: 'cat-main', projectId: 'proj-pkg', name: '设计', parentId: null, order: 0 },
    { id: 'cat-other', projectId: 'proj-other', name: '其它', parentId: null, order: 0 }
  ]
  app.store.data.groups = [
    {
      id: 'grp-main', projectId: 'proj-pkg', name: '汇总', fileIds: ['file-main'],
      createdAt: now, updatedAt: now
    },
    {
      id: 'grp-other', projectId: 'proj-other', name: '其它汇总', fileIds: [],
      createdAt: now, updatedAt: now
    }
  ]
  app.store.data.directories = [
    { projectId: 'proj-pkg', relativePath: '设计', name: '设计' },
    { projectId: 'proj-pkg', relativePath: '资料', name: '资料' },
    { projectId: 'proj-other', relativePath: '其它', name: '其它' }
  ]

  const externalLinkPath = path.resolve(root, '外部', '参考.pdf')
  app.store.data.quotations = [
    {
      id: 'quote-main', projectId: 'proj-pkg',
      header: { projectName: '项目包测试报价', companyName: '灵析', date: '2026年12月07日' },
      rows: [
        {
          id: 'row-1', name: '主视觉', material: '铜版纸', size: 'A4', unitPrice: 10, quantity: 2,
          links: [
            { id: 'link-path', kind: 'path', value: externalLinkPath, label: '参考' },
            { id: 'link-url', kind: 'url', value: 'https://example.com/a', label: '网页' }
          ]
        }
      ],
      createdAt: now, updatedAt: now
    },
    {
      id: 'quote-other', projectId: 'proj-other',
      header: { projectName: '其它报价', companyName: '灵析', date: '2026年12月07日' },
      rows: [], createdAt: now, updatedAt: now
    }
  ]

  app.store.data.accounting = {
    customers: [
      { id: 'cust-main', name: '客户A', createdAt: now },
      { id: 'cust-unused', name: '未引用客户', createdAt: now },
      { id: 'cust-other', name: '其它客户', createdAt: now }
    ],
    orders: [
      {
        id: 'order-main', customerId: 'cust-main', quotationId: 'quote-main', projectId: 'proj-pkg',
        projectName: '项目包测试', confirmedOn: '2026-12-07', createdAt: now, totalFen: 2000,
        lines: [], receipts: []
      },
      {
        id: 'order-other', customerId: 'cust-other', quotationId: 'quote-other', projectId: 'proj-other',
        projectName: '其它项目', confirmedOn: '2026-12-07', createdAt: now, totalFen: 3000,
        lines: [], receipts: []
      }
    ]
  }

  // 画布：一个存在的素材 + 一个缺失素材
  const canvasDir = path.join(dataDir, 'canvas', 'projects', 'proj-pkg')
  const canvasAssetBytes = Buffer.from('canvas-asset', 'utf8')
  fs.mkdirSync(path.join(canvasDir, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(canvasDir, 'assets', 'canvas-1.png'), canvasAssetBytes)
  fs.writeFileSync(
    path.join(canvasDir, 'board.json'),
    JSON.stringify({
      version: 1,
      projectId: 'proj-pkg',
      nodes: [],
      assets: [
        {
          id: 'canvas-1', name: '素材1', ext: '.png', mime: 'image/png',
          size: canvasAssetBytes.length, kind: 'image', relativePath: 'canvas-1.png', createdAt: now
        },
        {
          id: 'canvas-missing', name: '缺失素材', ext: '.png', mime: 'image/png',
          size: 0, kind: 'image', relativePath: 'missing.png', createdAt: now
        }
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
      updatedAt: now
    })
  )

  // 品牌库：来源资产 / 被引用资产 / 缺失文件资产；另有其它项目资产不入包
  const brandDir = path.join(dataDir, 'brand')
  const brandAssetsDir = path.join(brandDir, 'assets')
  const brandMainBytes = Buffer.from('brand-logo', 'utf8')
  const brandPreviewBytes = Buffer.from('brand-preview', 'utf8')
  const brandRefBytes = Buffer.from('brand-ref', 'utf8')
  fs.mkdirSync(path.join(brandAssetsDir, 'asset-1'), { recursive: true })
  fs.mkdirSync(path.join(brandAssetsDir, 'asset-2'), { recursive: true })
  fs.writeFileSync(path.join(brandAssetsDir, 'asset-1', 'logo.png'), brandMainBytes)
  fs.writeFileSync(path.join(brandAssetsDir, 'asset-1', 'preview.png'), brandPreviewBytes)
  fs.writeFileSync(path.join(brandAssetsDir, 'asset-2', 'v1.png'), brandRefBytes)
  fs.writeFileSync(
    path.join(brandDir, 'library.json'),
    JSON.stringify({
      assets: [
        {
          id: 'asset-1', kind: 'logo', name: 'LOGO', currentVersion: 1,
          versions: [{
            version: 1, relativePath: 'assets/asset-1/logo.png',
            previewRelativePath: 'brand/assets/asset-1/preview.png', createdAt: now
          }],
          sourceProjectId: 'proj-pkg', createdAt: now, updatedAt: now
        },
        {
          id: 'asset-2', kind: 'logo', name: '引用资产', currentVersion: 1,
          versions: [{ version: 1, relativePath: 'assets/asset-2/v1.png', createdAt: now }],
          sourceProjectId: 'proj-other', createdAt: now, updatedAt: now
        },
        {
          id: 'asset-3', kind: 'color', name: '其它项目色值', currentVersion: 1,
          versions: [{ version: 1, colorValue: '#FF0000', createdAt: now }],
          sourceProjectId: 'proj-other', createdAt: now, updatedAt: now
        },
        {
          id: 'asset-4', kind: 'logo', name: '缺失文件资产', currentVersion: 1,
          versions: [{ version: 1, relativePath: 'assets/asset-4/missing.png', createdAt: now }],
          sourceProjectId: 'proj-pkg', createdAt: now, updatedAt: now
        }
      ],
      references: [
        {
          id: 'ref-1', projectId: 'proj-pkg', assetId: 'asset-1', assetVersion: 1,
          createdAt: now, updatedAt: now
        },
        {
          id: 'ref-2', projectId: 'proj-pkg', assetId: 'asset-2', assetVersion: 1,
          createdAt: now, updatedAt: now
        },
        {
          id: 'ref-other', projectId: 'proj-other', assetId: 'asset-3', assetVersion: 1,
          createdAt: now, updatedAt: now
        }
      ]
    })
  )

  return {
    now,
    projectRoot,
    dataDir,
    mainBytes,
    noteBytes,
    infoBytes,
    snapshotBytes,
    canvasAssetBytes,
    brandMainBytes,
    brandPreviewBytes,
    brandRefBytes,
    externalLinkPath,
    labelFinal,
    labelVersion,
    labelUnused
  }
}

const fixtureData = setupFixture()
const allScope = { canvas: true, files: true, quotations: true, brand: true, accounting: true }
const expectedFileBytes =
  fixtureData.mainBytes.length + fixtureData.noteBytes.length + fixtureData.infoBytes.length
const outDir = path.join(root, '导出')
fs.mkdirSync(outDir)

test('项目包导出：入参 / 目标路径校验，取消时返回空统计', async () => {
  await assert.rejects(
    () => app.runProjectPackageExport({
      projectId: 'proj-pkg',
      scope: { canvas: false, files: false, quotations: false, brand: false, accounting: false },
      targetPath: path.join(outDir, '空范围.zip')
    }),
    /请至少选择一项要导出的内容/
  )

  await assert.rejects(
    () => app.runProjectPackageExport({
      projectId: 'proj-pkg',
      scope: allScope,
      targetPath: path.join(fixtureData.projectRoot, '项目内.zip')
    }),
    /项目包不能保存到项目目录内/
  )

  await assert.rejects(
    () => app.runProjectPackageExport({
      projectId: 'proj-missing',
      scope: allScope,
      targetPath: path.join(outDir, '不存在项目.zip')
    }),
    /项目不存在/
  )

  await assert.rejects(
    () => app.runProjectPackageExport({
      projectId: 'proj-pkg',
      scope: allScope,
      targetPath: path.join(outDir, '不是zip.7z')
    }),
    /\.zip/
  )

  // 未传 targetPath：stub 的 showSaveDialog 默认取消
  fixture.choices.save = null
  const cancelled = await app.runProjectPackageExport({ projectId: 'proj-pkg', scope: allScope })
  assert.equal(cancelled.success, false)
  assert.equal(cancelled.cancelled, true)
  assert.equal(cancelled.bytes, 0)
  assert.deepEqual(cancelled.counts, {
    files: 0, fileBytes: 0, versions: 0, canvasAssets: 0,
    brandAssets: 0, quotations: 0, orders: 0, customers: 0
  })
  assert.deepEqual(cancelled.missing, [])
  assert.deepEqual(cancelled.warnings, [])
})

test('项目包导出：全范围入包，布局 / 统计 / 元数据修正与文件去重', async () => {
  const zipPath = path.join(outDir, '项目包测试.zip')
  const result = await app.runProjectPackageExport({
    projectId: 'proj-pkg',
    scope: allScope,
    targetPath: zipPath
  })

  assert.equal(result.success, true)
  assert.equal(result.cancelled, undefined)
  assert.equal(result.zipPath, zipPath)
  assert.ok(result.bytes > 0)
  assert.deepEqual(result.counts, {
    files: 3,
    fileBytes: expectedFileBytes,
    versions: 1,
    canvasAssets: 1,
    brandAssets: 3,
    quotations: 1,
    orders: 1,
    customers: 1
  })
  assert.ok(result.missing.includes('versions/file-main/v2.ai'), JSON.stringify(result.missing))
  assert.ok(result.missing.includes('missing.png'), JSON.stringify(result.missing))
  assert.ok(result.missing.includes('assets/asset-4/missing.png'), JSON.stringify(result.missing))
  assert.ok(
    result.warnings.some((text) => text.includes('本地路径链接')),
    JSON.stringify(result.warnings)
  )
  assert.match(result.message, /项目包已导出：3 个文件 \/ .* MB/)

  const zip = await openZip(zipPath)

  // 所有条目名必须是正斜杠相对路径，不能出现 .. 或盘符
  for (const name of zip.names) {
    assert.ok(!name.includes('\\'), `条目名含反斜杠：${name}`)
    assert.ok(!name.startsWith('/'), `条目名是绝对路径：${name}`)
    assert.ok(!name.split('/').includes('..'), `条目名含 ..：${name}`)
    assert.ok(!/^[A-Za-z]:/.test(name), `条目名含盘符：${name}`)
  }

  // 清单排第一，字段完整
  assert.equal(zip.directory.files[0].path, 'lingxi-project.json')
  const manifest = await zip.json('lingxi-project.json')
  assert.equal(manifest.format, 'lingxi-project-package')
  assert.equal(manifest.formatVersion, 1)
  assert.equal(typeof manifest.appVersion, 'string')
  assert.ok(manifest.exportedAt > 0)
  assert.deepEqual(manifest.scope, allScope)
  assert.deepEqual(manifest.counts, result.counts)
  assert.deepEqual(manifest.project, {
    id: 'proj-pkg', name: '项目包测试', industry: 'brand', description: '项目包导出测试'
  })

  // 项目对象保留旧 rootPath
  const exportedProject = await zip.json('project/project.json')
  assert.equal(exportedProject.id, 'proj-pkg')
  assert.equal(exportedProject.rootPath, fixtureData.projectRoot)

  // 文件记录：含 offline，缺失版本被移除后修正计数 / 当前版本，缩略图清空
  const files = await zip.json('project/files.json')
  assert.deepEqual(files.map((file) => file.id).sort(), ['file-main', 'file-offline'])
  const mainFile = files.find((file) => file.id === 'file-main')
  assert.equal(mainFile.versionCount, 1)
  assert.equal(mainFile.currentVersionId, 'ver-main')
  assert.equal(mainFile.thumbnailPath, undefined)
  assert.equal(mainFile.thumbnailMtime, undefined)
  assert.equal(mainFile.approvedVersion.versionId, 'ver-main')
  const offlineFile = files.find((file) => file.id === 'file-offline')
  assert.equal(offlineFile.offline, true)
  assert.equal(offlineFile.versionCount, 0)
  assert.equal(offlineFile.currentVersionId, null)

  // 分类 / 标注 / 汇总文件夹 / 目录索引：按项目过滤，标注只留被引用的
  const categories = await zip.json('project/categories.json')
  assert.deepEqual(categories.map((category) => category.id), ['cat-main'])
  const labels = await zip.json('project/labels.json')
  assert.deepEqual(
    labels.map((label) => label.id).sort(),
    [fixtureData.labelFinal.id, fixtureData.labelVersion.id].sort()
  )
  const groups = await zip.json('project/groups.json')
  assert.deepEqual(groups.map((group) => group.id), ['grp-main'])
  const directories = await zip.json('project/directories.json')
  assert.deepEqual(
    directories.map((directory) => directory.relativePath).sort(),
    ['资料', '设计'].sort()
  )

  // 版本：缺失快照被剔除，snapshotPath 改成包内路径
  const versions = await zip.json('project/versions.json')
  assert.equal(versions.length, 1)
  assert.equal(versions[0].id, 'ver-main')
  assert.equal(versions[0].snapshotPath, 'project/versions/file-main/v1.ai')
  assert.deepEqual(versions[0].labelIds, [fixtureData.labelVersion.id])
  assert.deepEqual(
    await zip.buffer('project/versions/file-main/v1.ai'),
    fixtureData.snapshotBytes
  )

  // 项目物理文件：嵌套文件 + .designfm/项目信息.txt；导出产物目录 / 临时文件 / 垃圾文件跳过
  assert.deepEqual(
    await zip.buffer('project/files/设计/主视觉.ai'),
    fixtureData.mainBytes
  )
  assert.deepEqual(
    await zip.buffer('project/files/资料/说明.txt'),
    fixtureData.noteBytes
  )
  assert.deepEqual(
    await zip.buffer('project/files/.designfm/项目信息.txt'),
    fixtureData.infoBytes
  )
  assert.ok(!zip.names.includes('project/files/.designfm/其他.json'))
  assert.ok(!zip.names.some((name) => name.startsWith('project/files/导出产物')))
  assert.ok(!zip.names.some((name) => name.includes('~$')))
  assert.ok(!zip.names.some((name) => name.endsWith('.DS_Store')))
  assert.ok(!zip.names.some((name) => name.endsWith('Thumbs.db')))
  assert.ok(!zip.names.includes('project/files/别的.ai'))

  // 画布：board 原样 + 存在素材入包，缺失素材只记 missing
  const board = await zip.json('canvas/board.json')
  assert.equal(board.projectId, 'proj-pkg')
  assert.equal(board.assets.length, 2)
  assert.deepEqual(
    await zip.buffer('canvas/assets/canvas-1.png'),
    fixtureData.canvasAssetBytes
  )

  // 品牌：来源 / 被引用资产入包，路径统一改写成 assets/<assetId>/<文件名>
  const brandLibrary = await zip.json('brand/library.json')
  assert.deepEqual(
    brandLibrary.assets.map((asset) => asset.id).sort(),
    ['asset-1', 'asset-2', 'asset-4']
  )
  assert.deepEqual(
    brandLibrary.references.map((reference) => reference.id).sort(),
    ['ref-1', 'ref-2']
  )
  const asset1 = brandLibrary.assets.find((asset) => asset.id === 'asset-1')
  assert.equal(asset1.versions[0].relativePath, 'assets/asset-1/logo.png')
  assert.equal(asset1.versions[0].previewRelativePath, 'assets/asset-1/preview.png')
  const asset2 = brandLibrary.assets.find((asset) => asset.id === 'asset-2')
  assert.equal(asset2.versions[0].relativePath, 'assets/asset-2/v1.png')
  const asset4 = brandLibrary.assets.find((asset) => asset.id === 'asset-4')
  assert.equal(asset4.versions[0].relativePath, undefined)
  assert.deepEqual(
    await zip.buffer('brand/assets/asset-1/logo.png'),
    fixtureData.brandMainBytes
  )
  assert.deepEqual(
    await zip.buffer('brand/assets/asset-1/preview.png'),
    fixtureData.brandPreviewBytes
  )
  assert.deepEqual(
    await zip.buffer('brand/assets/asset-2/v1.png'),
    fixtureData.brandRefBytes
  )
  assert.ok(!zip.names.some((name) => name.startsWith('brand/assets/asset-3')))

  // 报价单：本地绝对路径链接被剔除，只留网页链接
  const quotations = await zip.json('quotation/quotations.json')
  assert.equal(quotations.length, 1)
  assert.equal(quotations[0].id, 'quote-main')
  assert.deepEqual(
    quotations[0].rows[0].links.map((link) => link.kind),
    ['url']
  )

  // 对账：订单按项目过滤，客户只带被订单引用的
  const accounting = await zip.json('accounting/accounting.json')
  assert.deepEqual(accounting.orders.map((order) => order.id), ['order-main'])
  assert.deepEqual(accounting.customers.map((customer) => customer.id), ['cust-main'])

  // 导出不能修改 store
  const originalMain = app.store.data.files.find((file) => file.id === 'file-main')
  assert.equal(originalMain.versionCount, 2)
  assert.equal(originalMain.currentVersionId, 'ver-missing')
  assert.equal(originalMain.thumbnailPath, 'thumbs/file-main.png')
  assert.equal(originalMain.approvedVersion.versionId, 'ver-main')
})

test('项目包导出：只选画布时不出现其它范围与项目文件', async () => {
  const zipPath = path.join(outDir, '画布包.zip')
  const result = await app.runProjectPackageExport({
    projectId: 'proj-pkg',
    scope: { canvas: true, files: false, quotations: false, brand: false, accounting: false },
    targetPath: zipPath
  })

  assert.equal(result.success, true)
  assert.deepEqual(result.counts, {
    files: 0,
    fileBytes: 0,
    versions: 0,
    canvasAssets: 1,
    brandAssets: 0,
    quotations: 0,
    orders: 0,
    customers: 0
  })

  const zip = await openZip(zipPath)
  assert.ok(zip.names.includes('lingxi-project.json'))
  assert.ok(zip.names.includes('canvas/board.json'))
  assert.ok(zip.names.includes('canvas/assets/canvas-1.png'))
  for (const absent of [
    'project/files.json',
    'project/categories.json',
    'project/labels.json',
    'project/groups.json',
    'project/directories.json',
    'project/versions.json',
    'quotation/quotations.json',
    'accounting/accounting.json',
    'brand/library.json'
  ]) {
    assert.ok(!zip.names.includes(absent), `只选画布时不应出现 ${absent}`)
  }
  assert.ok(!zip.names.some((name) => name.startsWith('project/files/')))
  assert.ok(!zip.names.some((name) => name.startsWith('project/versions/')))
  assert.ok(!zip.names.some((name) => name.startsWith('brand/assets/')))

  const manifest = await zip.json('lingxi-project.json')
  assert.deepEqual(manifest.scope, {
    canvas: true, files: false, quotations: false, brand: false, accounting: false
  })
  assert.deepEqual(manifest.counts, result.counts)
})
