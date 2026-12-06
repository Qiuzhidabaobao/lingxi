// 2026-12-07 · 1.2.0 项目包导入回归：识别、id 重映射、画布 / 品牌 / 报价 / 对账落盘、安全拒绝。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const esbuild = createRequire(require.resolve('vite'))('esbuild')
const { ZipArchive } = require('archiver')
const JSZip = require('jszip')

const project = path.join(__dirname, '..')
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lingxi-package-'))
process.env.LINGXI_TEST_ROOT = root
const bundleId = '.lingxi-package-tests-' + path.basename(root) + '.cjs'
const bundle = path.join(project, bundleId)

esbuild.buildSync({
  absWorkingDir: project,
  stdin: {
    contents: `
      export { runProjectPackageImport } from './src/main/projectPackage/import'
      export { store } from './src/main/store'
      export { recomputeAllFinalFlags } from './src/main/industry/roles'
      export { getDefaultProjectBaseDir, getDefaultDataDir } from './src/main/config'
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

/** 用 archiver 生成 zip；条目名保持调用方传入的原样（用于构造恶意条目）。 */
function writeZip(target, entries) {
  return new Promise((resolvePromise, reject) => {
    const output = fs.createWriteStream(target)
    const archive = new ZipArchive({ zlib: { level: 9 } })
    let settled = false
    const fail = (err) => {
      if (settled) return
      settled = true
      archive.abort()
      output.destroy()
      reject(err)
    }
    output.on('close', () => {
      if (settled) return
      settled = true
      resolvePromise()
    })
    output.on('error', fail)
    archive.on('error', fail)
    archive.on('warning', fail)
    archive.pipe(output)
    for (const [name, data] of entries) {
      archive.append(Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'), { name })
    }
    void archive.finalize().catch(fail)
  })
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

test('项目包导入：新项目落盘、id 重映射、品牌 / 画布 / 报价 / 对账合并', async (t) => {
  const documents = path.join(root, 'documents')
  fs.mkdirSync(documents, { recursive: true })
  app.store.init()
  t.after(async () => {
    try {
      // 清空 store，避免同一进程里的其它测试读到导入数据；再整体落盘一次。
      for (const key of [
        'projects', 'files', 'versions', 'categories', 'labels', 'groups', 'directories', 'quotations'
      ]) {
        app.store.data[key].length = 0
      }
      app.store.data.accounting.customers.length = 0
      app.store.data.accounting.orders.length = 0
      app.store.flushSync()
    } catch {
      /* 测试清理不关心落盘结果 */
    }
    fs.rmSync(bundle, { force: true })
    fs.rmSync(root, { recursive: true, force: true })
  })

  const now = Date.now()
  const old = {
    project: 'old-project-1',
    file: 'old-file-1',
    version: 'old-version-1',
    category: 'old-category-1',
    label: 'old-label-1',
    group: 'old-group-1',
    quotation: 'old-quotation-1',
    row: 'old-row-1',
    order: 'old-order-1',
    line: 'old-line-1',
    customer: 'old-customer-1',
    canvasAsset: 'old-canvas-asset-1',
    brandAsset: 'old-brand-asset-1',
    brandRef: 'old-brand-ref-1'
  }
  const fileBytes = Buffer.from('项目文件内容 v1\n', 'utf8')
  const versionBytes = Buffer.from('版本快照内容 v1\n', 'utf8')
  const canvasBytes = Buffer.from('canvas-asset-bytes', 'utf8')
  const brandBytes = Buffer.from('brand-logo-bytes', 'utf8')

  const manifest = {
    format: 'lingxi-project-package',
    formatVersion: 1,
    appVersion: '0.9.0',
    exportedAt: now,
    project: { id: old.project, name: '导入测试项目', industry: 'brand', description: '项目包导入测试' },
    scope: { canvas: true, files: true, quotations: true, brand: true, accounting: true },
    counts: { files: 1, fileBytes: fileBytes.length, versions: 1, canvasAssets: 1, brandAssets: 1, quotations: 1, orders: 1, customers: 1 }
  }
  const projectJson = {
    id: old.project,
    name: '导入测试项目',
    rootPath: 'C:/旧项目',
    description: '项目包导入测试',
    createdAt: now - 1000,
    updatedAt: now - 500,
    industry: 'brand',
    sessions: [{ id: 'old-session-1', name: '场次一', createdAt: now - 400 }],
    pickConfig: { includedCount: 30, extraPrice: 80, currency: 'CNY', verdictPolicy: 'client-first' }
  }
  const filesJson = [{
    id: old.file,
    projectId: old.project,
    name: '设计稿.txt',
    relativePath: '设计源文件/设计稿.txt',
    ext: '.txt',
    categoryIds: [old.category],
    labelIds: [old.label],
    currentVersionId: old.version,
    versionCount: 1,
    isFinal: false,
    size: fileBytes.length,
    mtime: now - 300,
    owners: ['设计师'],
    digest: 'abc123'
  }]
  const categoriesJson = [{
    id: old.category, projectId: old.project, name: '设计稿分类', parentId: null, order: 0, kind: 'custom'
  }]
  const labelsJson = [{ id: old.label, name: '定稿', color: '#52c41a', kind: 'system', order: 4 }]
  const groupsJson = [{
    id: old.group, projectId: old.project, name: '汇总文件夹', fileIds: [old.file, 'missing-file'],
    createdAt: now, updatedAt: now
  }]
  const directoriesJson = [{ projectId: old.project, relativePath: '设计源文件', name: '设计源文件' }]
  const versionsJson = [{
    id: old.version, fileId: old.file, versionNo: 1,
    snapshotPath: 'project/versions/old-file-1/设计稿-v1.txt',
    labelIds: [old.label], note: '初始版本', size: versionBytes.length, createdAt: now
  }]
  const board = {
    version: 1,
    projectId: old.project,
    nodes: [{
      id: 'old-node-1', kind: 'document', x: 10, y: 20, width: 120, height: 80, z: 1,
      assetId: old.canvasAsset, createdAt: now, updatedAt: now
    }],
    assets: [{
      id: old.canvasAsset, name: '旧素材.txt', ext: '.txt', mime: 'text/plain',
      size: canvasBytes.length, kind: 'document', relativePath: '旧素材.txt', createdAt: now
    }],
    viewport: { x: 0, y: 0, zoom: 1 },
    updatedAt: now
  }
  const brandLibrary = {
    assets: [{
      id: old.brandAsset,
      kind: 'logo',
      name: '旧LOGO',
      currentVersion: 1,
      versions: [{
        version: 1,
        fileName: 'logo.bin',
        relativePath: `assets/${old.brandAsset}/logo.bin`,
        mime: 'application/octet-stream',
        size: brandBytes.length,
        createdAt: now
      }],
      sourceProjectId: old.project,
      createdAt: now,
      updatedAt: now
    }],
    references: [{
      id: old.brandRef, projectId: old.project, assetId: old.brandAsset,
      assetVersion: 1, label: '封面', createdAt: now, updatedAt: now
    }]
  }
  const quotations = [{
    id: old.quotation,
    projectId: old.project,
    header: { projectName: '导入测试项目', companyName: '测试公司', date: '2026年12月07日' },
    rows: [{
      id: old.row, fileId: old.file, name: '设计稿', material: '纸张', process: '印刷',
      size: 'A4', unitPrice: 100, quantity: 2,
      links: [{ id: 'old-link-1', kind: 'file', fileId: old.file, label: '设计稿' }]
    }],
    createdAt: now,
    updatedAt: now
  }]
  const accounting = {
    customers: [{ id: old.customer, name: '测试客户', createdAt: now }],
    orders: [{
      id: old.order,
      customerId: old.customer,
      quotationId: old.quotation,
      projectId: old.project,
      projectName: '旧项目名',
      confirmedOn: '2026-12-01',
      createdAt: now,
      totalFen: 20000,
      lines: [{
        id: old.line,
        quotationRowId: old.row,
        item: '设计稿',
        material: '纸张',
        process: '印刷',
        size: 'A4',
        unitPriceFen: 10000,
        quantity: 2,
        totalFen: 20000,
        production: { status: 'pending' },
        delivery: { contact: '张三' }
      }],
      receipts: [{ id: 'old-receipt-1', amountFen: 10000, receivedOn: '2026-12-02', note: '订金', recordedAt: now }]
    }]
  }

  const zipPath = path.join(root, 'project-package.zip')
  await writeZip(zipPath, [
    ['lingxi-project.json', JSON.stringify(manifest)],
    ['project/project.json', JSON.stringify(projectJson)],
    ['project/files.json', JSON.stringify(filesJson)],
    ['project/categories.json', JSON.stringify(categoriesJson)],
    ['project/labels.json', JSON.stringify(labelsJson)],
    ['project/groups.json', JSON.stringify(groupsJson)],
    ['project/directories.json', JSON.stringify(directoriesJson)],
    ['project/versions.json', JSON.stringify(versionsJson)],
    ['project/files/设计源文件/设计稿.txt', fileBytes],
    ['project/versions/old-file-1/设计稿-v1.txt', versionBytes],
    ['canvas/board.json', JSON.stringify(board)],
    ['canvas/assets/旧素材.txt', canvasBytes],
    ['brand/library.json', JSON.stringify(brandLibrary)],
    [`brand/assets/${old.brandAsset}/logo.bin`, brandBytes],
    ['quotation/quotations.json', JSON.stringify(quotations)],
    ['accounting/accounting.json', JSON.stringify(accounting)]
  ])

  const result = await app.runProjectPackageImport({ zipPath })
  assert.equal(result.isPackage, true)
  assert.ok(result.projectId, '应返回新项目 id')
  assert.equal(result.projectName, '导入测试项目')
  assert.equal(path.dirname(result.rootPath), documents, '项目根应位于系统「文档」目录下')
  assert.equal(fs.existsSync(result.rootPath), true)

  const importedProject = app.store.data.projects.find((item) => item.id === result.projectId)
  assert.ok(importedProject, '新项目应写入 store')
  assert.equal(importedProject.rootPath, result.rootPath)
  assert.equal(importedProject.industry, 'brand')
  assert.equal(importedProject.description, '项目包导入测试')
  assert.equal(importedProject.sessions.length, 1)
  assert.equal(importedProject.sessions[0].id, 'old-session-1')
  assert.equal(importedProject.pickConfig.includedCount, 30)
  assert.equal(importedProject.pickConfig.verdictPolicy, 'client-first')

  // 文件内容逐字节一致，id 全部重映射
  const importedFile = app.store.data.files.find((item) => item.projectId === result.projectId)
  assert.ok(importedFile)
  assert.notEqual(importedFile.id, old.file)
  assert.deepEqual(fs.readFileSync(path.join(result.rootPath, importedFile.relativePath)), fileBytes)
  assert.deepEqual(importedFile.owners, ['设计师'])

  // 同名标注复用现有 id，不重复创建；品牌「定稿」角色应让 isFinal 重算为 true
  const seededLabel = app.store.data.labels.find((item) => item.name === '定稿')
  assert.ok(seededLabel)
  assert.deepEqual(importedFile.labelIds, [seededLabel.id])
  assert.equal(importedFile.isFinal, true)
  assert.equal(app.store.data.labels.filter((item) => item.name === '定稿').length, 1)

  // 分类 / 版本 / 汇总文件夹重映射
  const importedCategory = app.store.data.categories.find((item) => item.projectId === result.projectId)
  assert.ok(importedCategory)
  assert.notEqual(importedCategory.id, old.category)
  assert.deepEqual(importedFile.categoryIds, [importedCategory.id])

  const importedVersion = app.store.data.versions.find((item) => item.fileId === importedFile.id)
  assert.ok(importedVersion)
  assert.notEqual(importedVersion.id, old.version)
  assert.equal(importedVersion.snapshotPath, `versions/${importedFile.id}/设计稿-v1.txt`)
  assert.deepEqual(fs.readFileSync(path.join(app.store.getDataDir(), importedVersion.snapshotPath)), versionBytes)

  const importedGroup = app.store.data.groups.find((item) => item.projectId === result.projectId)
  assert.ok(importedGroup)
  assert.notEqual(importedGroup.id, old.group)
  assert.deepEqual(importedGroup.fileIds, [importedFile.id], '不存在的文件引用应被丢弃')

  // 画布：projectId 改为新项目，素材文件落到新项目画布目录
  const boardFile = path.join(app.store.getDataDir(), 'canvas', 'projects', result.projectId, 'board.json')
  const importedBoard = readJson(boardFile)
  assert.equal(importedBoard.projectId, result.projectId)
  assert.notEqual(importedBoard.projectId, old.project)
  assert.equal(importedBoard.assets[0].id, old.canvasAsset)
  const canvasAssetPath = path.join(
    app.store.getDataDir(), 'canvas', 'projects', result.projectId, 'assets', importedBoard.assets[0].relativePath
  )
  assert.deepEqual(fs.readFileSync(canvasAssetPath), canvasBytes)

  // 品牌库：资产 / 引用都用新 id，素材文件按新 id 落盘
  const brandLibraryFile = path.join(app.store.getDataDir(), 'brand', 'library.json')
  const brandLibraryAfter = readJson(brandLibraryFile)
  const importedAsset = brandLibraryAfter.assets.find((item) => item.name === '旧LOGO')
  assert.ok(importedAsset)
  assert.notEqual(importedAsset.id, old.brandAsset)
  assert.equal(importedAsset.sourceProjectId, result.projectId)
  assert.equal(importedAsset.versions[0].relativePath, `assets/${importedAsset.id}/logo.bin`)
  const importedReference = brandLibraryAfter.references.find((item) => item.assetId === importedAsset.id)
  assert.ok(importedReference)
  assert.notEqual(importedReference.assetId, old.brandAsset)
  assert.equal(importedReference.projectId, result.projectId)
  assert.deepEqual(
    fs.readFileSync(path.join(app.store.getDataDir(), 'brand', 'assets', importedAsset.id, 'logo.bin')),
    brandBytes
  )

  // 报价单 / 对账：projectId、行 id、文件引用、订单行引用全部重映射
  const importedQuotation = app.store.data.quotations.find((item) => item.projectId === result.projectId)
  assert.ok(importedQuotation)
  assert.notEqual(importedQuotation.id, old.quotation)
  assert.notEqual(importedQuotation.rows[0].id, old.row)
  assert.equal(importedQuotation.rows[0].fileId, importedFile.id)
  assert.equal(importedQuotation.rows[0].links[0].fileId, importedFile.id)

  const importedOrder = app.store.data.accounting.orders.find((item) => item.projectId === result.projectId)
  assert.ok(importedOrder)
  assert.notEqual(importedOrder.id, old.order)
  assert.equal(importedOrder.projectName, result.projectName)
  assert.equal(importedOrder.quotationId, importedQuotation.id)
  assert.equal(importedOrder.lines[0].quotationRowId, importedQuotation.rows[0].id)
  const importedCustomer = app.store.data.accounting.customers.find((item) => item.id === importedOrder.customerId)
  assert.ok(importedCustomer)
  assert.notEqual(importedCustomer.id, old.customer)

  assert.deepEqual(result.counts, {
    files: 1,
    fileBytes: fileBytes.length,
    versions: 1,
    canvasAssets: 1,
    brandAssets: 1,
    quotations: 1,
    orders: 1,
    customers: 1
  })

  // 同一个包导入第二次：生成第二个项目，互不覆盖
  const second = await app.runProjectPackageImport({ zipPath })
  assert.equal(second.isPackage, true)
  assert.notEqual(second.projectId, result.projectId)
  assert.notEqual(second.rootPath, result.rootPath)
  assert.equal(path.dirname(second.rootPath), documents)
  const secondFile = app.store.data.files.find((item) => item.projectId === second.projectId)
  assert.ok(secondFile)
  assert.notEqual(secondFile.id, importedFile.id)
  assert.deepEqual(fs.readFileSync(path.join(second.rootPath, secondFile.relativePath)), fileBytes)
  assert.equal(fs.existsSync(path.join(result.rootPath, importedFile.relativePath)), true, '第一次导入的文件不能被覆盖')
  assert.equal(app.store.data.projects.filter((item) => item.name === '导入测试项目').length, 2)
  const secondBrandLibrary = readJson(brandLibraryFile)
  const logoAssets = secondBrandLibrary.assets.filter((item) => item.name === '旧LOGO')
  assert.equal(logoAssets.length, 2)
  assert.notEqual(logoAssets[0].id, logoAssets[1].id)

  // 普通 zip（没有清单）应按普通文件处理，不报错
  const plainZip = path.join(root, 'plain.zip')
  await writeZip(plainZip, [['note.txt', Buffer.from('普通文件', 'utf8')]])
  const plain = await app.runProjectPackageImport({ zipPath: plainZip })
  assert.deepEqual(plain, { isPackage: false })

  // 写盘中途失败（文件与同名目录冲突）：必须删除新建的项目目录与已写出的数据子目录
  const failingManifest = { ...manifest, project: { ...manifest.project, name: '导入失败项目' } }
  const failingProject = { ...projectJson, name: '导入失败项目' }
  const failingZip = path.join(root, 'failing.zip')
  const dataDir = app.store.getDataDir()
  const listDir = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [])
  const versionsBefore = listDir(path.join(dataDir, 'versions'))
  const canvasBefore = listDir(path.join(dataDir, 'canvas', 'projects'))
  const brandAssetsBefore = listDir(path.join(dataDir, 'brand', 'assets'))
  await writeZip(failingZip, [
    ['lingxi-project.json', JSON.stringify(failingManifest)],
    ['project/project.json', JSON.stringify(failingProject)],
    ['project/files.json', JSON.stringify(filesJson)],
    ['project/versions.json', JSON.stringify(versionsJson)],
    ['brand/library.json', JSON.stringify(brandLibrary)],
    // 先写出数据目录里的版本 / 画布 / 品牌子目录，再让项目文件写入失败
    ['project/versions/old-file-1/设计稿-v1.txt', versionBytes],
    ['canvas/assets/旧素材.txt', canvasBytes],
    [`brand/assets/${old.brandAsset}/logo.bin`, brandBytes],
    ['project/files/冲突条目', Buffer.from('first', 'utf8')],
    ['project/files/冲突条目/子文件.txt', Buffer.from('second', 'utf8')]
  ])
  const projectsBeforeFailure = app.store.data.projects.length
  await assert.rejects(
    () => app.runProjectPackageImport({ zipPath: failingZip }),
    /清理未完成的数据|写入项目包文件失败/
  )
  assert.equal(app.store.data.projects.length, projectsBeforeFailure)
  assert.equal(
    fs.existsSync(path.join(documents, '导入失败项目')),
    false,
    '导入失败必须删除新建的项目根目录'
  )
  assert.deepEqual(listDir(path.join(dataDir, 'versions')), versionsBefore, '失败时必须删除新建的版本目录')
  assert.deepEqual(
    listDir(path.join(dataDir, 'canvas', 'projects')),
    canvasBefore,
    '失败时必须删除新建的画布目录'
  )
  assert.deepEqual(
    listDir(path.join(dataDir, 'brand', 'assets')),
    brandAssetsBefore,
    '失败时必须删除新建的品牌素材目录'
  )

  // 恶意条目 ../evil.txt 必须整包拒绝，且不能在项目根之外写出文件
  const projectsBefore = app.store.data.projects.length
  const evilZip = path.join(root, 'evil.zip')
  // archiver 会把开头的 ../ 规范化掉，这里用 JSZip 保留原始条目名，精确构造 ../evil.txt。
  const evil = new JSZip()
  evil.file('lingxi-project.json', JSON.stringify(manifest))
  evil.file('project/project.json', JSON.stringify(projectJson))
  evil.file('project/files.json', '[]')
  evil.file('../evil.txt', 'evil', { createFolders: false })
  fs.writeFileSync(evilZip, await evil.generateAsync({ type: 'nodebuffer' }))
  await assert.rejects(() => app.runProjectPackageImport({ zipPath: evilZip }), /非法|项目包/)
  assert.equal(app.store.data.projects.length, projectsBefore, '恶意包不能创建项目')
  assert.equal(fs.existsSync(path.join(documents, 'evil.txt')), false)
  assert.equal(fs.existsSync(path.join(root, 'evil.txt')), false)
  assert.equal(fs.existsSync(path.join(path.dirname(root), 'evil.txt')), false)
})
