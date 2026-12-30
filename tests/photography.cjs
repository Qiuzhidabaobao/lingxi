// 2026-12-03 · 1.0.0 摄影版底座回归：行业配置、语义角色、标准文件夹、选片三方合并。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const esbuild = createRequire(require.resolve('vite'))('esbuild')

const project = path.join(__dirname, '..')
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lingxi-photo-'))
process.env.LINGXI_TEST_ROOT = root
const bundleId = '.lingxi-photo-tests-' + path.basename(root) + '.cjs'
const bundle = path.join(project, bundleId)

esbuild.buildSync({
  absWorkingDir: project,
  stdin: {
    contents: `
      export {
        INDUSTRY_PROFILES, resolveIndustry, standardFoldersFor, protectedLabelNames,
        allLabelSeeds, roleLabelName, quotationColumnsFor, canvasEnabledFor
      } from './src/shared/industry'
      export * from './src/shared/workflow'
      export { store } from './src/main/store'
      export {
        recomputeAllFinalFlags, roleLabelId, hasRoleLabel, projectIndustry
      } from './src/main/industry/roles'
      export { compareTracks, resolutionForStrategy } from './src/main/pick/verdict'
      export { __pickImportInternals } from './src/main/pick/importPackage'
      export { inspectPhotoSource, extractEmbeddedJpeg } from './src/main/media/rawPreview'
      export { planCategories } from './src/main/projects/classification'
      export { handlePhotoProtocol, withImageSource } from './src/main/files/photoProtocol'
      export { jobs } from './src/main/media/jobs'
      export { photoUrl, brandReviewIds } from './src/shared/photoSource'
      export { cachedRaw } from './src/main/files/rawCache'
      export { photoFilesOf, applyLocalPick, libraryRetouchOrder, resolveRetouchOrder } from './src/main/pick/repository'
      export { collapsePhotoPairs } from './src/main/photo/pairs'
      export { writeDeliveryCopy } from './src/main/photoExport/delivery'
      export { __photoExportInternals } from './src/main/photoExport'
    `,
    resolveDir: project,
    loader: 'ts'
  },
  alias: {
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
// 与 bundle 内 external 的 electron stub 是同一个模块实例（Node 按绝对路径缓存）。
const { fixture } = require('./electron-stub.cjs')

test('行业配置：品牌版逐项等于旧硬编码，摄影版角色名独立', (t) => {
  t.after(() => fs.rmSync(bundle, { force: true }))
  const brand = app.INDUSTRY_PROFILES.brand
  assert.deepEqual(
    brand.labelTemplate.map((label) => label.name),
    ['草稿', '进行中', '分支稿', '待评审', '定稿', '已废弃', '甲方审稿', '印刷交付', '内部归档']
  )
  assert.deepEqual(brand.standardFolders, ['链接图', '资料', '设计源文件'])
  assert.equal(brand.roleBindings.final, '定稿')
  assert.equal(brand.roleBindings.printDelivery, '印刷交付')

  const photo = app.INDUSTRY_PROFILES.photo
  assert.deepEqual(photo.standardFolders, ['原片', '选片', '精修', '交付', '资料'])
  assert.equal(photo.roleBindings.final, '已交付')
  assert.equal(photo.roleBindings.printDelivery, '待交付')
  assert.equal(photo.roleBindings.selected, '选片中')
  assert.equal(app.canvasEnabledFor('photo'), false)
  assert.equal(app.canvasEnabledFor('brand'), true)

  // 摄影版菜单把原「文件库 / 选片台 / 拍摄管理」合并成单一「图片管理」
  assert.deepEqual(app.INDUSTRY_PROFILES.photo.menuKeys, [
    'photo', 'quotation', 'accounting', 'export', 'github'
  ])
  assert.deepEqual(app.INDUSTRY_PROFILES.brand.menuKeys, [
    'files', 'brand', 'categories', 'quotation', 'accounting', 'export', 'github'
  ])

  assert.equal(app.resolveIndustry(undefined), 'brand')
  assert.equal(app.resolveIndustry('unknown'), 'brand')
  assert.equal(app.resolveIndustry('photo'), 'photo')
  assert.deepEqual(app.standardFoldersFor('photo'), ['原片', '选片', '精修', '交付', '资料'])

  const protectedNames = app.protectedLabelNames()
  for (const name of ['定稿', '印刷交付', '已交付', '待交付']) {
    assert.equal(protectedNames.has(name), true, `${name} 应受保护`)
  }

  // 两套模板并集：品牌九项 + 摄影七项，且按名称去重
  const seeds = app.allLabelSeeds()
  assert.equal(seeds.length, 16)
  assert.equal(new Set(seeds.map((seed) => seed.name)).size, 16)

  // 摄影报价列：套系 / 时长 / 精修张数 / 造型 / 出片量
  const columns = app.quotationColumnsFor('photo')
  assert.deepEqual(columns.map((column) => column.label), [
    '套系', '拍摄时长', '精修张数', '服装造型', '出片量', '单价', '数量'
  ])
})

test('语义角色：品牌「定稿」与摄影「已交付」互不串味，切换行业立即重算', (t) => {
  t.after(async () => {
    await app.store.flush()
    fs.rmSync(bundle, { force: true })
    fs.rmSync(root, { recursive: true, force: true })
  })
  app.store.init()
  const now = Date.now()
  app.store.data.projects = [
    { id: 'pb', name: '品牌项目', rootPath: root, createdAt: now, updatedAt: now, industry: 'brand' },
    { id: 'pp', name: '摄影项目', rootPath: root, createdAt: now, updatedAt: now, industry: 'photo' }
  ]
  const labelId = (name) => {
    const label = app.store.data.labels.find((item) => item.name === name)
    assert.ok(label, `缺少内置标注 ${name}`)
    return label.id
  }
  const base = {
    categoryIds: [], currentVersionId: null, versionCount: 0, size: 1, mtime: 1,
    name: 'a.jpg', ext: '.jpg', relativePath: 'a.jpg'
  }
  app.store.data.files = [
    { ...base, id: 'fb-final', projectId: 'pb', labelIds: [labelId('定稿')] },
    { ...base, id: 'fb-photo-final', projectId: 'pb', labelIds: [labelId('已交付')] },
    { ...base, id: 'fp-final', projectId: 'pp', labelIds: [labelId('已交付')] },
    { ...base, id: 'fp-brand-final', projectId: 'pp', labelIds: [labelId('定稿')] }
  ]
  app.recomputeAllFinalFlags()
  const flags = Object.fromEntries(app.store.data.files.map((file) => [file.id, file.isFinal]))
  assert.deepEqual(flags, {
    'fb-final': true,
    'fb-photo-final': false,
    'fp-final': true,
    'fp-brand-final': false
  })

  assert.equal(app.projectIndustry('pb'), 'brand')
  assert.equal(app.projectIndustry('pp'), 'photo')
  assert.equal(app.roleLabelId('final', 'photo'), labelId('已交付'))
  assert.equal(app.hasRoleLabel(app.store.data.files[2], 'final'), true)

  // 项目方向转换：只改行业标记，标注数据不动，isFinal 立即按新角色重算
  const photoProject = app.store.data.projects.find((item) => item.id === 'pp')
  photoProject.industry = 'brand'
  app.recomputeAllFinalFlags()
  const converted = Object.fromEntries(app.store.data.files.map((file) => [file.id, file.isFinal]))
  assert.equal(converted['fp-final'], false)
  assert.equal(converted['fp-brand-final'], true)
})

test('品牌文件库只允许在线图片进入选片，不增加独立页面，不改变定稿状态', t => {
  const data = app.store.data
  const original = { projects: data.projects, files: data.files }
  t.after(() => Object.assign(data, original))
  data.projects = [{ id: 'brand-test', industry: 'brand' }, { id: 'photo-test', industry: 'photo' }]
  const image = (id, ext, projectId = 'brand-test') => ({
    id, projectId, ext, relativePath: 'a' + ext, categoryIds: [], labelIds: ['final'], isFinal: true
  })
  const rows = [
    image('raw', '.dng'), image('doc', '.pdf'), image('jpeg', '.JPG'),
    { ...image('offline', '.png'), offline: true }, image('text', '.txt'), image('png', '.png')
  ]
  data.files = [...rows, image('other', '.png', 'photo-test'),
    image('photo-raw', '.dng', 'photo-test'), image('photo-jpeg', '.jpg', 'photo-test')]
  assert.ok(!app.INDUSTRY_PROFILES.brand.menuKeys.includes('picker'))
  assert.deepEqual(app.brandReviewIds(rows), ['raw', 'jpeg', 'png'])
  assert.deepEqual(app.brandReviewIds(rows, new Set()), [])
  assert.deepEqual(app.brandReviewIds(rows, new Set(['png', 'offline', 'other', 'raw'])), ['raw', 'png'])
  const files = app.photoFilesOf('brand-test')
  assert.deepEqual(app.inReviewOrder(files, app.brandReviewIds(rows)).map(f => f.id), ['raw', 'jpeg', 'png'])
  assert.equal(app.photoFilesOf('photo-test').find(f => f.id === 'photo-jpeg').companionFileId, 'photo-raw')
  assert.deepEqual(app.libraryRetouchOrder('brand-test', ['jpeg', 'raw']), ['jpeg', 'raw'])
  for (const ids of [[], ['raw', 'raw'], ['other'], ['doc'], ['offline'], ['missing']]) {
    assert.throws(() => app.libraryRetouchOrder('brand-test', ids))
  }
  assert.throws(() => app.resolveRetouchOrder('brand-test', ['raw']))
  app.applyLocalPick(rows[0], 'rejected')
  assert.equal(app.effectiveStatus(rows[0]), 'rejected')
  assert.equal(rows[0].isFinal, true)
  assert.deepEqual(rows[0].labelIds, ['final'])
  assert.equal(rows[2].picks, undefined)
})

test('项目入口、勾选范围与选片顺序在两方向一致', () => {
  assert.equal(app.projectHome('photo'), 'photo')
  assert.equal(app.projectHome(undefined), 'files')
  const files = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  const checked = new Set(['c', 'b'])
  assert.deepEqual([...app.visibleSelection(files.slice(0, 1), checked)], [])
  assert.deepEqual([...app.visibleSelection(files, checked)], ['b', 'c'])
  const updated = { id: 'a', picks: { local: { status: 'backup' } } }
  assert.deepEqual(app.inReviewOrder([updated, ...files.slice(1)], ['c', 'a', 'gone']), [files[2], updated])
  assert.deepEqual(app.inReviewOrder(files, []), [])
})

test('终选决定交付范围，本地打标不会覆盖客户结果，空范围保持为空', () => {
  const client = { id: 'c', picks: { effective: { status: 'backup' }, local: { status: 'selected' } } }
  const mine = { id: 'm', picks: { local: { status: 'selected' } } }
  assert.deepEqual(app.photoQuota([client, mine], { includedCount: 0, extraPrice: 19.9 }),
    { selected: 1, included: 0, extra: 1, extraPrice: 19.9, amount: 19.9 })
  assert.equal(app.photoQuota([client, mine], { includedCount: 1, extraPrice: 30 }).amount, null)
  assert.ok(app.hasPickDifference(client))
  assert.equal(app.hasPickDifference(mine), false)
  assert.deepEqual(app.photoDeliveryRows([client], 'selected'), [])
  assert.deepEqual(app.photoDeliveryRows([client, mine], 'selected'), [mine])
  assert.deepEqual(app.photoDeliveryRows([client, mine], 'session'), [])
})

test('交付清单检查替换、改版和空选，品牌按定稿快照而非工作稿识别', () => {
  const file = { id: 'a', isFinal: true, approvedVersion: { versionId: 'v1', sha256: 'hash' } }
  const draft = { id: 'b' }
  assert.deepEqual(app.brandDeliveryRows([file, draft], [], {}), [file])
  assert.deepEqual(app.brandDeliveryRows([file, draft], [], { scope: 'selected', fileIds: [] }), [])
  assert.deepEqual(app.brandDeliveryRows([file, draft], [], { scope: 'group', groupId: 'gone' }), [])
  const before = app.deliveryKey(file, true)
  assert.equal(app.deliveryKey({ ...file, mtime: 25 }, true), before)
  const next = app.deliveryKey({ ...file, approvedVersion: { versionId: 'v2', sha256: 'hash' } }, true)
  assert.throws(() => app.verifyDelivery([before], [next]), /清单/)
  assert.throws(() => app.verifyDelivery([], [next]), /清单/)
  assert.throws(() => app.verifyDelivery([before, next], [next, before]), /清单/)
  app.verifyDelivery([before, next], [next, before], false)
})

test('选片三方合并：单边改动自动采纳，双改不一致才进冲突', () => {
  assert.equal(app.compareTracks('unmarked', 'unmarked', 'selected'), 'auto-client')
  assert.equal(app.compareTracks('unmarked', 'selected', 'selected'), 'same')
  assert.equal(app.compareTracks('unmarked', 'selected', 'backup'), 'conflict')
  assert.equal(app.compareTracks('unmarked', 'selected', 'unmarked'), 'local-only')
  assert.equal(app.compareTracks('unmarked', 'unmarked', 'unmarked'), 'same')

  assert.equal(app.resolutionForStrategy('client-first'), 'client')
  assert.equal(app.resolutionForStrategy('studio-first'), 'local')
  assert.equal(app.resolutionForStrategy('take-high'), 'high')
  assert.equal(app.resolutionForStrategy('manual'), 'unresolved')
})

test('选片包导入：zip-slip / 绝对路径 / 原型污染 / 版本升级都必须拒绝', () => {
  const internals = app.__pickImportInternals
  assert.equal(internals.safeEntryName('data/thumbs/a.jpg'), 'data/thumbs/a.jpg')
  for (const bad of ['../x.jpg', 'data/../x.jpg', '/etc/passwd', 'C:/x.jpg', 'data\\x.jpg', 'data//x.jpg']) {
    assert.equal(internals.safeEntryName(bad), null, `${bad} 应被拒绝`)
  }

  assert.throws(() => internals.parseJsonObject('{"__proto__":{"polluted":true}}', 'x'))
  assert.throws(() => internals.parseJsonObject('{"constructor":{"prototype":{}}}', 'x'))
  assert.deepEqual(internals.parseJsonObject('{"a":1}', 'x'), { a: 1 })

  const manifest = internals.parseManifestScript(
    'window.PHOTO_MANIFEST = {"formatVersion":2,"packageId":"pk_x","projectId":"p1","photos":[]}'
  )
  assert.throws(() => internals.normalizeManifest(manifest), /升级/)
})

test('摄影模式：同目录同名 RAW + JPG 只保留一张，不同目录互不折叠', () => {
  const base = {
    projectId: 'p1', name: '', relativePath: '', ext: '.jpg', categoryIds: [], labelIds: [],
    currentVersionId: null, versionCount: 0, isFinal: false, size: 1, mtime: 1
  }
  const files = [
    { ...base, id: 'r1', categoryIds: ['raw'], name: 'IMG_0001.CR2', relativePath: '原片/IMG_0001.CR2', ext: '.cr2' },
    { ...base, id: 'j1', name: 'IMG_0001.JPG', relativePath: '原片/IMG_0001.JPG' },
    { ...base, id: 'j2', name: 'IMG_0002.jpg', relativePath: '原片/IMG_0002.jpg' },
    { ...base, id: 'r3', name: 'IMG_0003.NEF', relativePath: '原片/IMG_0003.NEF', ext: '.nef' },
    { ...base, id: 'r4', name: 'IMG_0004.CR2', relativePath: 'A/IMG_0004.CR2', ext: '.cr2' },
    { ...base, id: 'j4', name: 'IMG_0004.jpg', relativePath: 'B/IMG_0004.jpg' }
  ]
  const collapsed = app.collapsePhotoPairs(files)
  assert.deepEqual(collapsed.map((file) => file.id).sort(), ['j1', 'j2', 'j4', 'r3', 'r4'].sort())
  const representative = collapsed.find((file) => file.id === 'j1')
  assert.equal(representative.companionFileId, 'r1')
  assert.equal(representative.companionExt, '.cr2')
  assert.deepEqual(representative.companionCategoryIds, ['raw'])
  assert.deepEqual(representative.categoryIds, [])
  // 原始数组与对象不被修改
  assert.equal(files.length, 6)
  assert.equal(files.find((file) => file.id === 'j1').companionFileId, undefined)
})

test('摄影高清交付图：原图逐字节复制，按 _交付 + 原扩展名命名，重名加 (1)', (t) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lingxi-delivery-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const deliveryDir = path.join(dir, '交付图')
  fs.mkdirSync(deliveryDir)
  const source = path.join(dir, 'IMG_0001.CR2')
  // 含 EXIF / ICC 常见前缀字节的伪 RAW：只要复制，任何重编码都会改变内容。
  const bytes = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0xff, 0xd8, 0xff, 0xe1, 0x00, 0x2a, 0x45, 0x78,
    0x69, 0x66, 0x00, 0x00, 0x4d, 0x4d, 0x00, 0x2a
  ])
  fs.writeFileSync(source, bytes)

  const used = new Set()
  const first = app.writeDeliveryCopy(source, deliveryDir, '项目_场次_001_IMG_0001', used)
  assert.equal(first.bytes, bytes.length)
  assert.equal(path.dirname(first.path), deliveryDir)
  assert.ok(path.basename(first.path).endsWith('_交付.CR2'), path.basename(first.path))
  assert.equal(path.extname(first.path), '.CR2')
  assert.deepEqual(fs.readFileSync(first.path), bytes)

  // 同一 baseName 再复制一次：交给 reserveFilePath 追加 (1)，内容仍然逐字节一致。
  const second = app.writeDeliveryCopy(source, deliveryDir, '项目_场次_001_IMG_0001', used)
  assert.ok(path.basename(second.path).endsWith('_交付(1).CR2'), path.basename(second.path))
  assert.equal(second.bytes, bytes.length)
  assert.deepEqual(fs.readFileSync(second.path), bytes)
})

test('摄影一键导出集成：勾选高清交付图写出原图副本，不缩放、不转码', async (t) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lingxi-export-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  app.store.init()
  const projectRoot = path.join(dir, '项目')
  fs.mkdirSync(projectRoot, { recursive: true })
  // 伪 CR2：含 EXIF 头字节；只要走了 canvas 重编码或缩放，字节就不可能保持一致。
  const sourceBytes = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0xff, 0xd8, 0xff, 0xe1,
    0x00, 0x2a, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x4d, 0x4d, 0x00, 0x2a
  ])
  fs.writeFileSync(path.join(projectRoot, 'IMG_0042.CR2'), sourceBytes)
  const now = Date.now()
  app.store.data.projects = [
    {
      id: 'p-export', name: '导出测试', rootPath: projectRoot,
      createdAt: now, updatedAt: now, industry: 'photo'
    }
  ]
  app.store.data.files = [
    {
      id: 'f-export', projectId: 'p-export', name: 'IMG_0042.CR2', ext: '.cr2',
      relativePath: 'IMG_0042.CR2', categoryIds: [], labelIds: [], currentVersionId: null,
      versionCount: 0, isFinal: false, size: sourceBytes.length, mtime: now
    }
  ]

  const targetDir = path.join(dir, '导出')
  fs.mkdirSync(targetDir)
  fixture.choices.open = targetDir
  const internals = app.__photoExportInternals
  const chosen = await internals.chooseTargetDir({ sender: fixture.contents })
  assert.equal(chosen, targetDir)

  const options = { projectId: 'p-export', scope: 'all', targetDir, includeDelivery: true,
    includePreview: false, format: 'original', quality: 80, longEdge: 0 }
  await assert.rejects(internals.runPhotoExport({ ...options, expectedDelivery: ['stale'] }), /清单/)
  const raw = app.store.data.files[0]
  app.store.data.files.push({ ...raw, id: 'jpeg', name: 'IMG_0042.jpg', relativePath: 'IMG_0042.jpg', ext: '.jpg', offline: true })
  await assert.rejects(internals.runPhotoExport(options), /没有符合条件/)
  app.store.data.files.pop()
  assert.equal(fs.readdirSync(targetDir).length, 0)
  const result = await internals.runPhotoExport({
    expectedDelivery: [app.deliveryKey(raw)],
    projectId: 'p-export',
    scope: 'all',
    targetDir,
    // 故意传最容易触发重编码的旧参数：交付图仍必须是原图复制。
    format: 'jpeg',
    longEdge: 1600,
    quality: 80,
    watermark: null,
    includePreview: false,
    includeDelivery: true,
    toSrgb: false,
    naming: '{project}_{seq}_{name}',
    includeManifest: false
  })

  assert.equal(result.success, true)
  assert.equal(result.previewCount, 0)
  assert.equal(result.deliveryCount, 1)
  assert.equal(result.files.length, 1)
  const outFile = result.files[0]
  assert.equal(path.dirname(outFile), path.join(result.targetDir, '交付图'))
  assert.ok(path.basename(outFile).endsWith('_交付.CR2'), path.basename(outFile))
  assert.equal(fs.statSync(outFile).size, sourceBytes.length)
  assert.deepEqual(fs.readFileSync(outFile), sourceBytes)
  const only={...options,finishedOnly:true}
  await assert.rejects(internals.runPhotoExport(only),/成片/)
  function record(name,id,bytes){
    const src=path.join(projectRoot,name)
    fs.writeFileSync(src,bytes)
    const f={...raw,id,name,relativePath:name,ext:path.extname(name),size:bytes.length,mtime:fs.statSync(src).mtimeMs}
    app.store.data.files.push(f)
    return f
  }
  raw.mtime=fs.statSync(path.join(projectRoot,raw.name)).mtimeMs
  const work=record(raw.name+'.lxpx','work',Buffer.from('work'))
  const {PNG}=require('pngjs')
  const bytes=PNG.sync.write(new PNG({width:2,height:2}))
  const end=record(raw.name+'.lxpx.'+require('node:crypto').randomUUID()+'.png','end',bytes)
  end.generatedPhoto=true
  raw.retouch={source:raw.id,work:work.id,output:end.id,revision:app.photoRevision(raw)+'/'+app.photoRevision(work),published:app.photoRevision(end)}
  const result2=await internals.runPhotoExport(only)
  assert.deepEqual(fs.readFileSync(result2.files[0]),bytes)
  raw.retouch.stage='返修'
  await assert.rejects(internals.runPhotoExport(only),/成片/)
  delete raw.retouch.stage
  fs.appendFileSync(path.join(projectRoot,work.name),'changed')
  await assert.rejects(internals.runPhotoExport(only),/已变化/)
})

test('分类预览与应用一致，手动清空、旧自定义、离线及其他项目不受影响', () => {
  const project = { id: 'test' }
  const categories = [{ id: 'own', projectId: 'test', kind: 'custom', name: '文档', parentId: null }]
  const base = { projectId: project.id, categoryIds: [], relativePath: '说明.txt', ext: '.txt' }
  const files = [
    { ...base }, { ...base, relativePath: '设计/样张.ARW', ext: '.ARW' },
    { ...base, categoryManual: true }, { ...base, categoryIds: ['own'] },
    { ...base, offline: true }, { ...base, projectId: 'other' }
  ]
  const plan = (mode, apply) => app.planCategories(project, categories, files, mode, apply)
  const before = structuredClone({ project, categories, files })
  const preview = plan('mixed', false)
  assert.deepEqual({ project, categories, files }, before)
  assert.deepEqual([preview.current, preview.changed, preview.created, preview.manual, preview.offline],
    ['folder', 2, 1, 2, 1])
  assert.deepEqual(plan('mixed', true), preview)
  assert.equal(plan('mixed', true).changed, 0)
  assert.equal(files[0].categoryIds[0], 'own')
  assert.equal(categories.find(c => c.id === files[1].categoryIds[0]).name, '设计')
  assert.equal(plan('type', true).changed, 1)
  assert.equal(categories.find(c => c.id === files[1].categoryIds[0]).name, 'RAW 原片')
  assert.equal(plan('manual', true).changed, 0)
  assert.equal(project.categoryMode, 'manual')
  assert.equal(plan('folder', true).changed, 2)
  assert.deepEqual(files[0].categoryIds, [])
  assert.deepEqual(files.slice(2), before.files.slice(2))
})

test('RAW 快速预览优先 JPEG，纯传感器 DNG 半尺寸显影并按文件版本刷新', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-raw-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const jpeg = require('jpeg-js')
  const data = Buffer.alloc(512 * 512 * 4)
  for (let i = 0; i < data.length; i++) data[i] = (i * 71 + (i >> 6)) & 255
  const embedded = jpeg.encode({ width: 512, height: 512, data }, 94).data
  assert.ok(embedded.length > 65536)
  const header = Buffer.alloc(64)
  header.write('II')
  header.writeUInt16LE(42, 2)
  header.writeUInt32LE(8, 4)
  header.writeUInt16LE(2, 8)
  for (const [p, tag, n] of [[10, 513, 64], [22, 514, embedded.length]]) {
    header.writeUInt16LE(tag, p)
    header.writeUInt16LE(4, p + 2)
    header.writeUInt32LE(1, p + 4)
    header.writeUInt32LE(n, p + 8)
  }
  const file = path.join(dir, 'test.dng')
  fs.writeFileSync(file, Buffer.concat([header, embedded]))
  assert.deepEqual(await app.jobs.rawPreview(file), embedded)
  const dng = require('./fixtures/dng.cjs')()
  fs.writeFileSync(file, dng)
  const decoded = await app.jobs.rawPreview(file)
  const { width, height, data: pixels } = jpeg.decode(decoded)
  assert.deepEqual([width, height], [80, 60])
  assert.ok(pixels[4 * 65] > pixels[4 * 65 + 2])
  assert.equal(await app.jobs.rawPreview(file), decoded)
  assert.deepEqual(fs.readFileSync(file), dng)
  fs.writeFileSync(file, Buffer.alloc(256))
  await assert.rejects(app.jobs.rawPreview(file), /RAW/)
})

test('RAW 本地缓存合并并发，跳过旧图，校验内容与原片版本，清理不影响原片', async t => {
  const dir = fs.mkdtempSync(path.join(root, 'preview-cache-'))
  const original = app.jobs.rawPreview
  t.after(() => {
    app.jobs.rawPreview = original
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const file = path.join(dir, 'fake.cr2'), cache = path.join(dir, 'thumbs')
  fs.mkdirSync(cache)
  fs.writeFileSync(file, 'sample')
  fs.writeFileSync(path.join(cache, 'item.png'), 'obsolete')
  const get = (kind = 'preview', only = false) => app.cachedRaw(cache, 'item', file, kind, () => true, only)
  assert.equal(await get('thumb', true), null)
  let calls = 0
  app.jobs.rawPreview = async () => {
    calls++
    await new Promise(resolve => setTimeout(resolve, 20))
    return Buffer.from('generated-' + calls)
  }
  const pair = await Promise.all([get(), get()])
  assert.deepEqual(pair, [Buffer.from('generated-1'), Buffer.from('generated-1')])
  assert.deepEqual(await get(), pair[0])
  assert.equal(calls, 1)
  fs.writeFileSync(path.join(cache, 'item@raw.jpg'), 'corrupt')
  assert.equal(String(await get()), 'generated-2')
  fs.writeFileSync(file, 'changed')
  assert.equal(await get('preview', true), null)
  assert.equal(String(await get()), 'generated-3')
  fs.writeFileSync(path.join(cache, 'item@120.sig'), 'small')
  fs.writeFileSync(path.join(cache, 'item@thumb.sig'), 'primary')
  await app.jobs.removeCache(cache, ['item'], true)
  assert.ok(!fs.existsSync(path.join(cache, 'item@120.sig')))
  assert.ok(fs.existsSync(path.join(cache, 'item@thumb.sig')))
  assert.equal(String(await get()), 'generated-3')
  await app.jobs.removeCache(cache, ['item'], false)
  assert.deepEqual(fs.readdirSync(cache), [])
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed')
})

test('RAW 跨块、嵌套 JPEG 与摘要共用异步读取，坏图不会误用数据', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-preview-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'test.ARW')
  const block = 1024 * 1024
  const bytes = Buffer.alloc(3 * block)
  const start = block - 1
  bytes.set([255,216,255,225], start)
  bytes.set([255,216,255,224], start + 20)
  bytes.set([255,217], start + 11000)
  bytes.set([255,217], 2 * block - 1)
  fs.writeFileSync(file, bytes)
  let yielded = false
  const pending = app.inspectPhotoSource(file, { digest: true, preview: true, exif: true })
  setImmediate(() => { yielded = true })
  const result = await pending
  assert.ok(yielded)
  assert.deepEqual(result.preview, bytes.subarray(start, 2 * block + 1))
  assert.equal(result.digest, require('node:crypto').createHash('sha256').update(bytes).digest('hex'))
  assert.deepEqual(await app.extractEmbeddedJpeg(file), result.preview)
  fs.writeFileSync(file, Buffer.alloc(50))
  assert.equal(await app.extractEmbeddedJpeg(file), null)
})

test('本地大图协议逐字节返回原图并拒绝非图片、离线和越界文件', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-original-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const original = Buffer.concat([Buffer.from('Exif and untampered source'), Buffer.alloc(200000, 37)])
  fs.writeFileSync(path.join(dir, 'source.jpg'), original)
  fs.writeFileSync(path.join(dir, 'note.txt'), 'text')
  const file = { projectId: 'photo', id: 'first', relativePath: 'source.jpg', mtime: 1, size: original.length }
  app.store.data.projects = [{ id: 'photo', rootPath: dir }]
  app.store.data.files = [file]
  const get = () => app.handlePhotoProtocol(new Request(app.photoUrl(file)))
  const response = await get()
  assert.equal(response.headers.get('content-type'), 'image/jpeg')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), original)
  file.offline = true
  assert.equal((await get()).status, 404)
  file.offline = false
  file.relativePath = 'note.txt'
  assert.equal((await get()).status, 404)
  file.relativePath = '../outside.jpg'
  assert.equal((await get()).status, 404)
})

test('摄影与品牌共享缩略图缓存，只读取 PNG，批量失效不误删其他文件', async t => {
  const dir = fs.mkdtempSync(path.join(root, 'media-cache-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const names = ['logo.png', 'logo@120.png', 'logo@400.png', 'raw.png', 'logo2@120.png', 'logo@private.txt']
  for (const name of names) fs.writeFileSync(path.join(dir, name), png)
  const bad = path.join(dir, 'bad.png')
  fs.writeFileSync(bad, 'file contents')
  assert.equal(await app.jobs.readCache(dir, [bad, path.join(dir, 'logo@private.txt')], false), null)
  assert.equal(await app.jobs.readCache(dir, [bad, path.join(dir, 'logo.png')], false), 'data:image/png;base64,' + png.toString('base64'))
  assert.deepEqual(await app.jobs.readCache(dir, [path.join(dir, 'raw.png')], true), png)
  assert.equal(await app.jobs.readCache(path.join(dir, 'other'), [path.join(dir, 'raw.png')], true), null)
  await app.jobs.removeCache(dir, ['logo'], true)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['bad.png', 'logo.png', 'logo2@120.png', 'logo@private.txt', 'raw.png'])
  await app.jobs.removeCache(dir, ['raw', 'logo'], false)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['bad.png', 'logo2@120.png', 'logo@private.txt'])
})

test('离屏设计稿任务结束或发生异常时立即撤销临时读取地址', async t => {
  const dir = fs.mkdtempSync(path.join(root, 'design-source-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const source = path.join(dir, 'document.pdf')
  fs.writeFileSync(source, '%PDF-test')
  let temporary
  const get = () => app.handlePhotoProtocol(new Request(temporary))
  await app.withImageSource(source, async url => {
    temporary = url
    assert.ok(!url.includes('document.pdf'))
    assert.equal(await (await get()).text(), '%PDF-test')
  })
  assert.equal((await get()).status, 404)
  await assert.rejects(app.withImageSource(source, async url => {
    temporary = url
    throw new Error('decoder failed')
  }), /decoder failed/)
  assert.equal((await get()).status, 404)
})
