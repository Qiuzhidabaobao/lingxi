// 2026-12-07 · 1.2.0 项目包端到端往返：导出 zip → 导入为新项目，校验文件、元数据、画布、品牌、报价与对账。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const esbuild = createRequire(require.resolve('vite'))('esbuild')

const project = path.join(__dirname, '..')
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lingxi-pkg-roundtrip-'))
process.env.LINGXI_TEST_ROOT = root
const bundleId = '.lingxi-pkg-roundtrip-' + path.basename(root) + '.cjs'
const bundle = path.join(project, bundleId)

esbuild.buildSync({
  absWorkingDir: project,
  stdin: {
    contents: `
      export { runProjectPackageExport } from './src/main/projectPackage/export'
      export { runProjectPackageImport } from './src/main/projectPackage/import'
      export { store } from './src/main/store'
      export { recomputeAllFinalFlags } from './src/main/industry/roles'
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

test('项目包往返：导出后导入为新项目，文件与五类数据完整还原', async (t) => {
  t.after(async () => {
    await app.store.flush().catch(() => undefined)
    fs.rmSync(bundle, { force: true })
    fs.rmSync(root, { recursive: true, force: true })
  })

  const now = Date.now()
  const projectRoot = path.join(root, '源项目')
  fs.mkdirSync(path.join(projectRoot, '设计'), { recursive: true })
  fs.mkdirSync(path.join(projectRoot, '资料'), { recursive: true })
  fs.mkdirSync(path.join(projectRoot, '.designfm'), { recursive: true })
  const mainBytes = Buffer.from('AI-MAIN-FILE-CONTENT-' + now)
  const textBytes = Buffer.from('说明文件内容')
  const infoBytes = Buffer.from('项目名称=往返测试\n总负责人=测试\n')
  fs.writeFileSync(path.join(projectRoot, '设计', '主视觉.ai'), mainBytes)
  fs.writeFileSync(path.join(projectRoot, '资料', '说明.txt'), textBytes)
  fs.writeFileSync(path.join(projectRoot, '.designfm', '项目信息.txt'), infoBytes)
  // 下面两个都应被导出跳过
  fs.writeFileSync(path.join(projectRoot, '~$临时.docx'), 'lock')
  fs.mkdirSync(path.join(projectRoot, '旧导出'))
  fs.writeFileSync(path.join(projectRoot, '旧导出', '.designfm-export'), 'marker')
  fs.writeFileSync(path.join(projectRoot, '旧导出', '不应入包.txt'), 'skip')

  app.store.init()
  const dataDir = app.store.getDataDir()

  const finalLabel = app.store.data.labels.find((label) => label.name === '定稿')
  assert.ok(finalLabel, '缺少内置「定稿」标注')
  const category = {
    id: 'cat-old', projectId: 'p-old', name: '设计', parentId: null, order: 0, kind: 'system'
  }
  app.store.data.projects = [
    { id: 'p-old', name: '往返测试', rootPath: projectRoot, createdAt: now, updatedAt: now, industry: 'brand', categoryMode: 'mixed' }
  ]
  app.store.data.categories = [category]
  app.store.data.files = [
    {
      id: 'f-old', projectId: 'p-old', name: '主视觉.ai', relativePath: '设计/主视觉.ai', ext: '.ai',
      categoryIds: ['cat-old'], labelIds: [finalLabel.id], currentVersionId: 'ver-old-1',
      versionCount: 2, isFinal: true, size: mainBytes.length, mtime: now
    }
  ]
  app.store.data.groups = [
    { id: 'g-old', projectId: 'p-old', name: '交付汇总', fileIds: ['f-old'], createdAt: now, updatedAt: now }
  ]
  app.store.data.directories = [{ projectId: 'p-old', relativePath: '设计', name: '设计' }]
  app.store.data.versions = [
    {
      id: 'ver-old-1', fileId: 'f-old', versionNo: 1, snapshotPath: 'versions/f-old/v1.ai',
      labelIds: [finalLabel.id], size: mainBytes.length, createdAt: now - 1000
    },
    {
      id: 'ver-old-2', fileId: 'f-old', versionNo: 2, snapshotPath: 'versions/f-old/v2.ai',
      labelIds: [], size: mainBytes.length, createdAt: now
    }
  ]
  const versionDir = path.join(dataDir, 'versions', 'f-old')
  fs.mkdirSync(versionDir, { recursive: true })
  fs.writeFileSync(path.join(versionDir, 'v1.ai'), Buffer.concat([mainBytes, Buffer.from('-v1')]))
  fs.writeFileSync(path.join(versionDir, 'v2.ai'), Buffer.concat([mainBytes, Buffer.from('-v2')]))

  const quotation = {
    id: 'q-old', projectId: 'p-old',
    header: { projectName: '往返测试', companyName: '测试公司', date: '2026-12-07' },
    rows: [
      {
        id: 'row-old', fileId: 'f-old', name: '主视觉', material: '纸张', size: 'A4',
        unitPrice: 100, quantity: 1,
        links: [{ id: 'link-old', kind: 'file', fileId: 'f-old', label: '主视觉' }]
      }
    ],
    createdAt: now, updatedAt: now
  }
  app.store.data.quotations = [quotation]
  app.store.data.accounting = {
    customers: [{ id: 'c-old', name: '客户甲', createdAt: now }],
    orders: [
      {
        id: 'o-old', customerId: 'c-old', quotationId: 'q-old', projectId: 'p-old',
        projectName: '往返测试', confirmedOn: '2026-12-07', createdAt: now, totalFen: 10000,
        lines: [
          {
            id: 'line-old', quotationRowId: 'row-old', item: '主视觉', material: '纸张',
            process: '烫金', size: 'A4', unitPriceFen: 10000, quantity: 1, totalFen: 10000,
            production: { status: 'inProgress' },
            delivery: { dueOn: '2026-12-20', contact: '王经理' }
          }
        ],
        receipts: [{ id: 'r-old', amountFen: 5000, receivedOn: '2026-12-07', note: '订金', recordedAt: now }]
      }
    ]
  }

  // 画布
  const canvasDir = path.join(dataDir, 'canvas', 'projects', 'p-old')
  fs.mkdirSync(path.join(canvasDir, 'assets'), { recursive: true })
  const canvasBytes = Buffer.from('canvas-image-bytes')
  fs.writeFileSync(path.join(canvasDir, 'assets', 'photo.png'), canvasBytes)
  fs.writeFileSync(
    path.join(canvasDir, 'board.json'),
    JSON.stringify({
      version: 1, projectId: 'p-old', updatedAt: now,
      viewport: { x: 12, y: 34, zoom: 1.5 },
      assets: [
        {
          id: 'a-old', name: 'photo.png', ext: '.png', mime: 'image/png', size: canvasBytes.length,
          kind: 'image', relativePath: 'photo.png', createdAt: now
        }
      ],
      nodes: [
        {
          id: 'n-old', kind: 'image', x: 0, y: 0, width: 100, height: 80, z: 1,
          assetId: 'a-old', createdAt: now, updatedAt: now
        },
        { id: 't-old', kind: 'text', text: '画布文字', x: 10, y: 10, width: 100, height: 40, z: 2, createdAt: now, updatedAt: now }
      ]
    })
  )

  // 品牌库
  const brandDir = path.join(dataDir, 'brand')
  fs.mkdirSync(path.join(brandDir, 'assets', 'b-old'), { recursive: true })
  const brandBytes = Buffer.from('brand-logo-bytes')
  fs.writeFileSync(path.join(brandDir, 'assets', 'b-old', 'v1.png'), brandBytes)
  fs.writeFileSync(
    path.join(brandDir, 'library.json'),
    JSON.stringify({
      assets: [
        {
          id: 'b-old', kind: 'logo', name: '品牌 LOGO', currentVersion: 1,
          sourceProjectId: 'p-old', createdAt: now, updatedAt: now,
          versions: [
            {
              version: 1, fileName: 'logo.png', relativePath: 'assets/b-old/v1.png',
              mime: 'image/png', size: brandBytes.length, createdAt: now
            }
          ]
        }
      ],
      references: [
        { id: 'ref-old', projectId: 'p-old', assetId: 'b-old', assetVersion: 1, label: '项目封面', createdAt: now, updatedAt: now }
      ]
    })
  )

  app.recomputeAllFinalFlags()

  // 导出
  const outDir = path.join(root, '导出位置')
  fs.mkdirSync(outDir, { recursive: true })
  const zipPath = path.join(outDir, '往返测试-项目包.zip')
  const exported = await app.runProjectPackageExport({
    projectId: 'p-old',
    scope: { canvas: true, files: true, quotations: true, brand: true, accounting: true },
    targetPath: zipPath
  })
  assert.equal(exported.success, true)
  assert.ok(fs.statSync(zipPath).size > 0)
  assert.equal(exported.counts.files, 3) // 主视觉 + 说明 + .designfm/项目信息.txt
  assert.equal(exported.counts.versions, 2)

  // 导入：stub 的「文档」目录要先存在
  fs.mkdirSync(path.join(root, 'documents'), { recursive: true })
  const imported = await app.runProjectPackageImport({ zipPath })
  assert.equal(imported.isPackage, true)
  assert.ok(imported.projectId && imported.projectId !== 'p-old')
  assert.ok(imported.rootPath && fs.existsSync(imported.rootPath))
  assert.ok(imported.rootPath.startsWith(path.join(root, 'documents')))

  const newProject = app.store.data.projects.find((item) => item.id === imported.projectId)
  assert.ok(newProject)
  assert.equal(newProject.name, '往返测试')
  assert.equal(newProject.industry, 'brand')
  assert.equal(newProject.categoryMode, 'mixed')

  // 物理文件逐字节一致；导出跳过项没有被带过来
  assert.deepEqual(fs.readFileSync(path.join(imported.rootPath, '设计', '主视觉.ai')), mainBytes)
  assert.deepEqual(fs.readFileSync(path.join(imported.rootPath, '资料', '说明.txt')), textBytes)
  assert.deepEqual(fs.readFileSync(path.join(imported.rootPath, '.designfm', '项目信息.txt')), infoBytes)
  assert.equal(fs.existsSync(path.join(imported.rootPath, '~$临时.docx')), false)
  assert.equal(fs.existsSync(path.join(imported.rootPath, '旧导出')), false)

  // 文件元数据 / 分类 / 标注 / 分组全部重映射
  const newFiles = app.store.data.files.filter((item) => item.projectId === imported.projectId)
  assert.equal(newFiles.length, 1)
  const newFile = newFiles[0]
  assert.notEqual(newFile.id, 'f-old')
  assert.equal(newFile.relativePath, '设计/主视觉.ai')
  assert.deepEqual(newFile.labelIds, [finalLabel.id]) // 同名「定稿」复用现有 id
  assert.equal(newFile.isFinal, true)
  const newCategory = app.store.data.categories.find((item) => item.projectId === imported.projectId)
  assert.ok(newCategory)
  assert.notEqual(newCategory.id, 'cat-old')
  assert.deepEqual(newFile.categoryIds, [newCategory.id])
  const newGroup = app.store.data.groups.find((item) => item.projectId === imported.projectId)
  assert.ok(newGroup)
  assert.deepEqual(newGroup.fileIds, [newFile.id])

  // 版本快照：两个都还原；当前版本仍指向旧版（v1），不是最新版
  const newVersions = app.store.data.versions.filter((item) => item.fileId === newFile.id)
  assert.equal(newVersions.length, 2)
  const current = newVersions.find((item) => item.id === newFile.currentVersionId)
  assert.ok(current)
  assert.ok(current.snapshotPath.endsWith('/v1.ai'), current.snapshotPath)
  for (const version of newVersions) {
    const abs = app.store.resolveDataPath(version.snapshotPath)
    assert.ok(fs.existsSync(abs), `缺少版本快照 ${version.snapshotPath}`)
  }

  // 画布：projectId 改写，节点与素材保留
  const newBoardPath = path.join(dataDir, 'canvas', 'projects', imported.projectId, 'board.json')
  const newBoard = JSON.parse(fs.readFileSync(newBoardPath, 'utf8'))
  assert.equal(newBoard.projectId, imported.projectId)
  assert.equal(newBoard.nodes.length, 2)
  assert.equal(newBoard.assets.length, 1)
  assert.deepEqual(
    fs.readFileSync(path.join(dataDir, 'canvas', 'projects', imported.projectId, 'assets', 'photo.png')),
    canvasBytes
  )

  // 品牌：资产 / 引用重映射，文件落盘
  const brandLibrary = JSON.parse(fs.readFileSync(path.join(dataDir, 'brand', 'library.json'), 'utf8'))
  // 原库里的 b-old 仍在；导入资产是新 id 的同名副本。
  const importedRef = brandLibrary.references.find(
    (item) => item.label === '项目封面' && item.projectId === imported.projectId
  )
  assert.ok(importedRef)
  const importedAsset = brandLibrary.assets.find((item) => item.id === importedRef.assetId)
  assert.ok(importedAsset)
  assert.equal(importedAsset.name, '品牌 LOGO')
  assert.notEqual(importedAsset.id, 'b-old')
  assert.ok(importedRef)
  assert.equal(importedRef.projectId, imported.projectId)
  assert.equal(importedRef.assetId, importedAsset.id)
  assert.equal(
    fs.readFileSync(path.join(dataDir, 'brand', 'assets', importedAsset.id, 'v1.png')).toString(),
    brandBytes.toString()
  )

  // 报价单：projectId / 行引用 / 文件链接重映射
  const newQuotation = app.store.data.quotations.find((item) => item.projectId === imported.projectId)
  assert.ok(newQuotation)
  assert.equal(newQuotation.rows[0].fileId, newFile.id)
  assert.equal(newQuotation.rows[0].links[0].fileId, newFile.id)

  // 对账：订单归属新项目，行 / 收款保留
  const newOrder = app.store.data.accounting.orders.find((item) => item.projectId === imported.projectId)
  assert.ok(newOrder)
  assert.equal(newOrder.projectName, '往返测试')
  assert.equal(newOrder.quotationId, newQuotation.id)
  assert.equal(newOrder.lines[0].quotationRowId, newQuotation.rows[0].id)
  assert.equal(newOrder.receipts.length, 1)
  assert.ok(app.store.data.accounting.customers.some((item) => item.id === newOrder.customerId))

  // 二次导入：生成第二个项目，id 互不覆盖
  const second = await app.runProjectPackageImport({ zipPath })
  assert.equal(second.isPackage, true)
  assert.notEqual(second.projectId, imported.projectId)
  assert.notEqual(second.rootPath, imported.rootPath)
  assert.equal(app.store.data.projects.filter((item) => item.name === '往返测试').length, 3)
})
