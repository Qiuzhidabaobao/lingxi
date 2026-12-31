const assert = require('node:assert/strict')
const { mkdtemp, readFile, readdir, rename, rm, writeFile, copyFile, cp } = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const JSZip = require('jszip')
const esbuild = createRequire(require.resolve('vite'))('esbuild')

const suite = esbuild.build({
  entryPoints: [path.join(__dirname, '../src/main/designDocuments/index.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  write: false
}).then(({ outputFiles }) => {
  const compiled = { exports: {} }
  new Function('require', 'module', outputFiles[0].text)(require, compiled)
  return compiled.exports
})

async function workspace(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'lingxi-design-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function document(create, title, kind = 'vector', documentId = 'poster') {
  return create({ kind, documentId, schemaVersion: 1 }, new Map([
    ['document', Buffer.from(JSON.stringify({ title }))],
    ['asset/photo', Buffer.from([1, 2, 3])],
    ['asset/photo_copy', Buffer.from([1, 2, 3])]
  ]))
}

test('native files open independently and either extension can be registered', async t => {
  const { createDesignDocument, createDesignDocumentIO, nativeDesignDocumentCodec } = await suite
  const directory = await workspace(t)
  const io = createDesignDocumentIO()
  for (const [kind, extension] of [['vector', '.lxvt'], ['raster', '.lxpx']]) {
    const original = document(createDesignDocument, '初稿', kind)
    const file = path.join(directory, '作品' + extension)
    await io.write(file, original)
    assert.deepEqual(await io.read(file), original)

    const updated = document(createDesignDocument, '定稿', kind)
    await io.write(file, updated)
    assert.deepEqual(await io.read(file), updated)
    assert.equal(updated.blobs.size, 2)
  }

  const vectorPath = path.join(directory, '作品.lxvt')
  const independent = await JSZip.loadAsync(await readFile(vectorPath), { checkCRC32: true })
  const manifest = JSON.parse(await independent.file('manifest.json').async('string'))
  assert.equal(manifest.format, 'lingxi.design-document')
  const recompressed = path.join(directory, '独立打包.lxvt')
  await writeFile(recompressed, await independent.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
  assert.deepEqual(await io.read(recompressed), await io.read(vectorPath))
  const renamed = path.join(directory, '改名.lxpx')
  await copyFile(vectorPath, renamed)
  await assert.rejects(io.read(renamed), /扩展名与设计文档类型不符/)
  const bytes = await readFile(vectorPath)
  const offset = bytes.indexOf(Buffer.from([1, 2, 3]))
  assert.notEqual(offset, -1)
  bytes[offset] ^= 255
  await writeFile(vectorPath, bytes)
  await assert.rejects(io.read(vectorPath), /分块缺失或校验失败/)

  const anotherCodec = {
    ...nativeDesignDocumentCodec,
    extensions: ['.example'],
    async read() { return document(createDesignDocument, '第三方格式') }
  }
  assert.throws(() => createDesignDocumentIO([anotherCodec, anotherCodec]), /重复/)
  const extended = createDesignDocumentIO([nativeDesignDocumentCodec, anotherCodec])
  assert.equal((await extended.read('example.EXAMPLE')).manifest.kind, 'vector')
})

test('parallel snapshots share resources, restore creates a revision and store can move', async t => {
  const { createDesignDocument, createDesignDocumentIO, DesignSnapshotStore } = await suite
  const directory = await workspace(t)
  const root = path.join(directory, 'history')
  const first = document(createDesignDocument, '第一版')
  const second = document(createDesignDocument, '第二版')
  const store = new DesignSnapshotStore(root)
  assert.deepEqual(await store.list(), [])
  const initial = await store.commit(first)
  const [changed, sibling] = await Promise.all([
    store.commit(second, initial.id),
    store.commit(second, initial.id)
  ])
  await assert.rejects(store.commit(document(createDesignDocument, '其他作品', 'vector', 'other'), initial.id), /其他设计文档/)
  const recovered = await store.restore(initial.id, changed.id)
  assert.equal(recovered.parentId, changed.id)
  assert.equal(recovered.restoredFrom, initial.id)
  assert.equal((await store.list('poster')).length, 4)

  const blobRoot = path.join(root, 'blobs')
  const shards = await readdir(blobRoot)
  const blobs = (await Promise.all(shards.map(shard => readdir(path.join(blobRoot, shard))))).flat()
  assert.equal(blobs.length, 3)

  const moved = path.join(directory, 'moved')
  await cp(root, moved, { recursive: true })
  await rename(root, path.join(directory, 'source'))
  const destination = new DesignSnapshotStore(moved)
  assert.deepEqual(await destination.load(sibling.id), second)
  assert.deepEqual(await destination.load(recovered.id), first)
  const io = createDesignDocumentIO()
  const portable = path.join(directory, '旧稿.lxvt')
  await io.write(portable, await destination.load(initial.id))
  await rm(moved, { recursive: true })
  assert.deepEqual(await io.read(portable), first)
})

test('named branches fork from history, compare edits and keep a pinned final', async t => {
  const { createDesignDocument, DesignBranchStore, DesignSnapshotStore } = await suite
  const root = await workspace(t)
  const snapshots = new DesignSnapshotStore(root)
  const original = await snapshots.commit(document(createDesignDocument, '初稿'))
  const mainRevision = await snapshots.commit(document(createDesignDocument, '主稿'), original.id)
  const branches = new DesignBranchStore(root)
  assert.deepEqual(await branches.list(), [])
  const main = await branches.create('主稿', mainRevision.id)
  const alternative = await branches.create(' 方案 B ', original.id)
  await assert.rejects(branches.create('方案 b', original.id), /同名分支/)

  const other = new DesignBranchStore(root)
  const opened = await other.checkout(alternative.id)
  assert.deepEqual(opened.document, await snapshots.load(original.id))
  const revised = createDesignDocument({ kind: 'vector', documentId: 'poster', schemaVersion: 1 }, new Map([
    ['document', Buffer.from('修改后')],
    ['asset/photo', Buffer.from([1, 2, 3])],
    ['asset/new', Buffer.from('素材')]
  ]))
  const head = await other.commit(alternative.id, opened.branch.revision, revised)
  assert.deepEqual((await branches.history(head.id)).map(snapshot => snapshot.id), [
    head.headSnapshotId, original.id
  ])
  assert.equal((await branches.get(main.id)).headSnapshotId, mainRevision.id)
  assert.equal((await branches.list('poster')).length, 2)

  const comparison = await branches.compare(main.headSnapshotId, head.headSnapshotId)
  assert.deepEqual(comparison.added.map(part => part.key), ['asset/new'])
  assert.deepEqual(comparison.removed.map(part => part.key), ['asset/photo_copy'])
  assert.deepEqual(comparison.changed.map(part => part.after.key), ['document'])
  await assert.rejects(branches.markFinal(head.id, head.revision, main.headSnapshotId), /此分支历史/)
  const final = await branches.markFinal(head.id, head.revision, head.headSnapshotId)
  const restored = await branches.restore(final.id, final.revision, original.id)
  assert.equal(restored.finalSnapshotId, head.headSnapshotId)
  assert.equal((await snapshots.get(restored.headSnapshotId)).restoredFrom, original.id)
  assert.deepEqual((await branches.checkout(restored.id)).document, await snapshots.load(original.id))
  assert.deepEqual(await snapshots.load(final.finalSnapshotId), revised)

  const moved = root + '-branch-copy'
  t.after(() => rm(moved, { recursive: true, force: true }))
  await cp(root, moved, { recursive: true })
  assert.deepEqual(await new DesignBranchStore(moved).get(restored.id), restored)
})

test('independent writers cannot silently overwrite a branch', async t => {
  const { createDesignDocument, DesignBranchStore, DesignBranchConflict, DesignSnapshotStore } = await suite
  const root = await workspace(t)
  const snapshots = new DesignSnapshotStore(root)
  const initial = await snapshots.commit(document(createDesignDocument, '初稿'))
  const left = new DesignBranchStore(root)
  const right = new DesignBranchStore(root)
  const branch = await left.create('主稿', initial.id)
  const drafts = ['左稿', '右稿'].map(title => document(createDesignDocument, title))

  const outcomes = await Promise.allSettled([
    left.commit(branch.id, branch.revision, drafts[0]),
    right.commit(branch.id, branch.revision, drafts[1])
  ])
  const winner = outcomes.findIndex(result => result.status === 'fulfilled')
  assert.notEqual(winner, -1)
  const loser = outcomes[1 - winner]
  assert.equal(loser.status, 'rejected')
  assert.ok(loser.reason instanceof DesignBranchConflict)
  if (loser.reason.savedSnapshotId) {
    assert.deepEqual(await snapshots.load(loser.reason.savedSnapshotId), drafts[1 - winner])
  }
  const current = await right.checkout(branch.id)
  assert.equal(current.branch.revision, 2)
  assert.deepEqual(current.document, drafts[winner])
  await assert.rejects(left.commit(branch.id, branch.revision, drafts[0]), DesignBranchConflict)
  await assert.rejects(left.commit(branch.id, current.branch.revision,
    document(createDesignDocument, '异项目', 'vector', 'other')), /其他文档/)
})

test('both native file types carry all branches and old data to an empty offline workspace', async t => {
  const {
    createDesignDocument, createDesignDocumentIO, nativeDesignDocumentCodec, DesignSnapshotStore,
    DesignBranchStore, collectDesignArchive, getDesignArchiveDocument, checkoutDesignArchiveBranch,
    forkDesignArchive, restoreDesignArchive
  } = await suite
  const root = await workspace(t)
  const io = createDesignDocumentIO()

  for (const [kind, extension] of [['vector', '.lxvt'], ['raster', '.lxpx']]) {
    const origin = await mkdtemp(path.join(root, 'origin-'))
    const destination = await mkdtemp(path.join(root, 'destination-'))
    const snapshots = new DesignSnapshotStore(origin)
    const branches = new DesignBranchStore(origin)
    const initial = document(createDesignDocument, '初稿', kind)
    const mainDraft = document(createDesignDocument, '主稿', kind)
    const forkDraft = document(createDesignDocument, '方案乙', kind)
    const base = await snapshots.commit(initial)
    const main = await branches.create('主稿', base.id)
    const edited = await branches.commit(main.id, main.revision, mainDraft)
    const final = await branches.markFinal(edited.id, edited.revision, edited.headSnapshotId)
    const created = await branches.create('方案乙', base.id)
    const side = await branches.commit(created.id, created.revision, forkDraft)
    const originalFile = path.join(origin, '作品' + extension)
    const file = path.join(destination, '作品' + extension)
    await nativeDesignDocumentCodec.writeArchive(originalFile,
      await collectDesignArchive(origin, final.headSnapshotId, final.id))

    await copyFile(originalFile, file)
    await rm(origin, { recursive: true })
    const offline = await nativeDesignDocumentCodec.readArchive(file)
    assert.deepEqual(getDesignArchiveDocument(offline), mainDraft)
    assert.deepEqual(getDesignArchiveDocument(offline, base.id), initial)
    assert.deepEqual(getDesignArchiveDocument(checkoutDesignArchiveBranch(offline, side.id)), forkDraft)
    assert.equal(offline.history.branches.find(branch => branch.id === main.id).finalSnapshotId, final.headSnapshotId)

    const zip = await JSZip.loadAsync(await readFile(file))
    assert.equal(Object.keys(zip.files).filter(name => name.startsWith('blobs/')).length, 4)
    const cacheDirectory = path.join(destination, '默认数据', 'design-cache', 'blobs')
    const cached = await nativeDesignDocumentCodec.readArchive(file, { cacheDirectory })
    for (const [hash, data] of cached.blobs) {
      assert.deepEqual(await readFile(path.join(cacheDirectory, hash.slice(0, 2), hash)), data)
    }
    await rm(cacheDirectory, { recursive: true })
    const recovered = restoreDesignArchive(offline, base.id)
    assert.deepEqual(getDesignArchiveDocument(recovered), initial)
    assert.equal(recovered.history.snapshots.at(-1).restoredFrom, base.id)
    await nativeDesignDocumentCodec.writeArchive(file, forkDesignArchive(recovered, '后续方案', base.id))
    const editedOffline = document(createDesignDocument, '另一台电脑上编辑', kind)
    await io.write(file, editedOffline)
    const reopened = await nativeDesignDocumentCodec.readArchive(file)
    assert.deepEqual(getDesignArchiveDocument(reopened), editedOffline)
    assert.deepEqual(getDesignArchiveDocument(reopened, final.headSnapshotId), mainDraft)
    assert.deepEqual(getDesignArchiveDocument(reopened, side.headSnapshotId), forkDraft)
    assert.equal(reopened.history.branches.length, 3)

    zip.remove('blobs/' + [...forkDraft.blobs.keys()][0])
    const damaged = path.join(destination, '缺少历史素材' + extension)
    await writeFile(damaged, await zip.generateAsync({ type: 'nodebuffer' }))
    await assert.rejects(nativeDesignDocumentCodec.readArchive(damaged), /缺少有效分块/)
  }
})

test('files from the previous codec gain history on save and a cache error does not block opening', async t => {
  const { nativeDesignDocumentCodec: codec, createDesignDocument, getDesignArchiveDocument } = await suite
  const dir = await workspace(t)
  const file = path.join(dir, '旧格式.lxvt')
  const initial = document(createDesignDocument, '旧格式')
  const zip = new JSZip()
  zip.file('manifest.json', JSON.stringify(initial.manifest))
  for (const [hash, data] of initial.blobs) zip.file('blobs/' + hash, data, { createFolders: false })
  await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }))
  assert.deepEqual(await codec.read(file), initial)
  const next = document(createDesignDocument, '新格式')
  await codec.write(file, next)
  const errors = []
  const archive = await codec.readArchive(file, { cacheDirectory: file, onCacheError: error => errors.push(error) })
  assert.equal(errors.length, 1)
  assert.equal(archive.history.snapshots.length, 2)
  assert.deepEqual(getDesignArchiveDocument(archive, archive.history.snapshots[0].id), initial)
  assert.deepEqual(getDesignArchiveDocument(archive), next)
})

test('RGB, CMYK and spot palettes with embedded ICC data survive offline history round trips', async t => {
  const { createDesignDocument, nativeDesignDocumentCodec: codec, setDesignColors,
    readDesignColors, getDesignArchiveDocument, forkDesignArchive } = await suite
  const directory = await workspace(t)
  // Synthetic ICC header fixtures exercise storage and colour-space checks, not colour transforms.
  const profile = signature => {
    const bytes = Buffer.alloc(132)
    bytes.writeUInt32BE(bytes.length)
    bytes.write(signature, 16, 'ascii')
    bytes.write('acsp', 36, 'ascii')
    return bytes
  }
  const profiles = new Map([['rgb', profile('RGB ')], ['press', profile('CMYK')]])
  const colors = {
    version: 1,
    workingProfileIds: { rgb: 'rgb', cmyk: 'press' },
    profiles: [
      { id: 'rgb', name: 'RGB test profile', model: 'rgb' },
      { id: 'press', name: 'Press test profile', model: 'cmyk' }
    ],
    palettes: [{ id: 'brand', name: '品牌色', swatches: [
      { id: 'screen', name: '屏幕色', color: { model: 'rgb', channels: [2, 100, 220], profileId: 'rgb' } },
      { id: 'print', name: '四色版', color: { model: 'cmyk', channels: [65.5, 20, 0, 5], profileId: 'press' } },
      { id: 'special', name: '专色', color: {
        model: 'spot', library: { provider: 'Pantone', name: 'Solid Coated', version: 'test' },
        code: 'TEST C', tint: 80, alternate: { model: 'lab', channels: [50, -12.5, 15] }
      } }
    ] }]
  }
  const base = document(createDesignDocument, '配色稿')
  assert.equal(readDesignColors(base), undefined)
  assert.throws(() => setDesignColors(base, colors, new Map([['rgb', profile('CMYK')], ['press', profiles.get('press')]])), /色彩空间不匹配/)
  const invalid = structuredClone(colors)
  invalid.palettes[0].swatches[1].color.channels[0] = 101
  assert.throws(() => setDesignColors(base, invalid, profiles), /颜色分量/)
  for (const [kind, ext] of [['vector', '.lxvt'], ['raster', '.lxpx']]) {
    const file = path.join(directory, '色板' + ext)
    const copy = path.join(directory, '单文件副本' + ext)
    const first = setDesignColors(document(createDesignDocument, '配色稿', kind), colors, profiles)
    await codec.write(file, first)
    const initial = await codec.readArchive(file)
    const edited = structuredClone(colors)
    edited.palettes[0].swatches[2].color.tint = 55
    await codec.writeArchive(file, forkDesignArchive(initial, '专色方案', initial.history.currentSnapshotId))
    await codec.write(file, setDesignColors(first, edited))
    await copyFile(file, copy)
    await rm(file)
    const result = await codec.readArchive(copy)
    assert.deepEqual(readDesignColors(getDesignArchiveDocument(result)).data, edited)
    assert.deepEqual(readDesignColors(getDesignArchiveDocument(result, initial.history.currentSnapshotId)), { data: colors, profiles })
    assert.equal(result.blobs.size, first.blobs.size + 1)
  }
})

function be16(value) {
  const bytes = Buffer.alloc(2)
  bytes.writeUInt16BE(value)
  return bytes
}

function be32(value) {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(value)
  return bytes
}

function beFloat(value) {
  const bytes = Buffer.alloc(4)
  bytes.writeFloatBE(value)
  return bytes
}

function utf16be(name) {
  return Buffer.from(name + '\0', 'utf16le').swap16()
}

function aseBlock(type, ...chunks) {
  const body = Buffer.concat(chunks)
  return Buffer.concat([be16(type), be32(body.length), body])
}

function aseName(name) {
  const text = utf16be(name)
  return Buffer.concat([be16(text.length / 2), text])
}

function aseColor(name, model, channels, type) {
  return aseBlock(1, aseName(name), Buffer.from(model), ...channels.map(beFloat), be16(type))
}

const aseFixture = Buffer.concat([
  Buffer.from('ASEF'), be16(1), be16(0), be32(4),
  aseBlock(0xc001, aseName('品牌专色组')),
  aseColor('BRAND 42 C', 'LAB ', [0.5, -12, 15], 1),
  aseBlock(0xc002),
  aseColor('四色青', 'CMYK', [1, 0, 0, 0], 2)
])

function acoRecord(model, channels, name) {
  const color = [be16(model), ...channels.map(n => be16(n & 0xffff))]
  if (name !== undefined) {
    const text = utf16be(name)
    color.push(be32(text.length / 2), text)
  }
  return Buffer.concat(color)
}

const redAco = [65535, 0, 0, 0]
const cyanAco = [0, 65535, 65535, 65535]
const acoFixture = Buffer.concat([
  be16(1), be16(1), acoRecord(0, redAco),
  be16(2), be16(3), acoRecord(0, redAco, '红'),
  acoRecord(2, cyanAco, '青'), acoRecord(3, [0, 0, 0, 0], 'Legacy 123 C')
])

test('ASE groups and ACO named records import without guessing proprietary spot values', async () => {
  const { parseDesignSwatches } = await suite
  const ase = parseDesignSwatches(aseFixture, { format: 'ase', name: '交换色板' })
  assert.equal(ase.palettes.length, 2)
  assert.equal(ase.palettes[0].swatches[0].color.model, 'cmyk')
  assert.equal(ase.palettes[1].name, '品牌专色组')
  assert.deepEqual(ase.palettes[1].swatches[0].color.alternate.channels, [50, -12, 15])

  const options = { format: 'aco', name: '自有色库' }
  const aco = parseDesignSwatches(acoFixture, options)
  assert.equal(aco.palettes[0].swatches.length, 2)
  assert.deepEqual(aco.palettes[0].swatches[0].color.channels, [255, 0, 0])
  assert.deepEqual(aco.palettes[0].swatches[1].color.channels, [100, 0, 0, 0])
  assert.deepEqual(aco.skipped, [{ index: 2, name: 'Legacy 123 C', reason: 'unsupported-color' }])
  const pantone = parseDesignSwatches(acoFixture, { ...options,
    library: { provider: 'Pantone', name: 'Test library' },
    spotDefinitions: new Map([[2, { code: 'Test 123 C', alternate: { model: 'lab', channels: [40, 0, 0] } }]])
  })
  assert.equal(pantone.palettes[0].swatches[2].color.code, 'Test 123 C')
  assert.equal(pantone.skipped.length, 0)
  assert.throws(() => parseDesignSwatches(aseFixture.subarray(0, -1), { format: 'ase', name: '损坏色板' }), /不完整/)
  assert.throws(() => parseDesignSwatches(acoFixture.subarray(0, -1), options), /不完整/)
})

test('LittleCMS performs an actual sRGB to D50 Lab conversion and round trip', async () => {
  const { convertIccColors } = await suite
  const red = { model: 'rgb', channels: [255, 0, 0] }
  const rgb = { model: 'rgb' }
  const lab = { model: 'lab' }
  const [converted] = await convertIccColors([red], rgb, lab)
  assert.equal(converted.model, 'lab')
  for (const [index, expected] of [54.29, 80.81, 69.89].entries()) {
    assert.ok(Math.abs(converted.channels[index] - expected) < 0.5, String(converted.channels))
  }
  const [restored] = await convertIccColors([converted], lab, rgb)
  assert.ok(restored.channels.every((value, index) => Math.abs(value - red.channels[index]) < 0.15))
  await assert.rejects(convertIccColors([red], rgb, { model: 'cmyk', profile: Buffer.alloc(132) }), /ICC/)
})

test('imported and ICC-converted palettes retain their versions in vector and raster files', async t => {
  const {
    createDesignDocument, importDesignSwatches, nativeDesignDocumentCodec: codec, readDesignColors,
    setDesignColors, convertDesignPalette, getDesignArchiveDocument, restoreDesignArchive
  } = await suite
  const work = await workspace(t)
  const profilePath = process.env.LINGXI_TEST_CMYK_ICC ||
    (process.platform === 'win32' && path.join(process.env.SystemRoot || 'C:/Windows',
      'System32', 'spool', 'drivers', 'color', 'RSWOP.icm'))
  const press = profilePath && await readFile(profilePath).catch(error => {
    if (process.env.LINGXI_TEST_CMYK_ICC || error.code !== 'ENOENT') throw error
    return undefined
  })
  for (const [kind, extension] of [['vector', '.lxvt'], ['raster', '.lxpx']]) {
    const file = path.join(work, '导入' + extension)
    const portable = path.join(work, '独立' + extension)
    const base = document(createDesignDocument, '活动图', kind)
    const initial = importDesignSwatches(base, aseFixture, {
      format: 'ase', name: '自有色板', library: { provider: 'Pantone', name: 'Test library' }
    }).document
    await codec.write(file, initial)
    const imported = importDesignSwatches(initial, acoFixture, { format: 'aco', name: '印刷参考' })
    const before = readDesignColors(imported.document)
    let result = imported.document
    if (press) {
      const { convertIccColors } = await suite
      const configured = setDesignColors(imported.document, {
        ...before.data, profiles: [{ id: 'press', name: 'Windows SWOP', model: 'cmyk' }],
        workingProfileIds: { cmyk: 'press' }
      }, new Map([['press', press]]))
      const paletteId = imported.palettes[0].id
      await assert.rejects(convertDesignPalette(configured, paletteId, 'press'), /缺少源 ICC/)
      result = await convertDesignPalette(configured, paletteId, 'press', { assumeSrgb: true })
      const red = readDesignColors(result).data.palettes.at(-1).swatches[0].color
      assert.equal(red.model, 'cmyk')
      assert.equal(red.profileId, 'press')
      assert.ok(red.channels[1] > 50 && red.channels[2] > 50)
      const [screen] = await convertIccColors([red], { model: 'cmyk', profile: press }, { model: 'rgb' })
      assert.ok(screen.channels[0] > screen.channels[1] + 80)
      assert.deepEqual(readDesignColors(result).data.palettes[1], before.data.palettes[1])
    }
    await codec.write(file, result)
    await copyFile(file, portable)
    await rm(file)
    const archive = await codec.readArchive(portable)
    assert.deepEqual(readDesignColors(getDesignArchiveDocument(archive)), readDesignColors(result))
    const restored = restoreDesignArchive(archive, archive.history.snapshots[0].id)
    assert.deepEqual(readDesignColors(getDesignArchiveDocument(restored)), readDesignColors(initial))
  }
  if (!press) t.diagnostic('CMYK profile unavailable. Set LINGXI_TEST_CMYK_ICC to exercise the CMYK transform.')
})

test('Illustrator inventory decodes Unicode, native geometry and hierarchy', async () => {
  const { parseIllustratorInventory } = await suite
  const lines = [
    ['LINGXI_ILLUSTRATOR_1', '25.0.0', 'DocumentColorSpace.CMYK'],
    ['BOARD', '方形 | 稿', 0, 200, 200, 0],
    ['LAYER', '1', '', '图层', 1, 0],
    ['ITEM', '2', '1', 'GroupItem', '组', 0, 1],
    ['ITEM', '3', '2', 'PathItem', '路径\n一', 0, 0],
    ['PATH', '3', 1, 1, 0, 1],
    ['POINT', '3', 4, -5, 2, -3, 6, -7, 'PointType.SMOOTH']
  ]
  const raw = lines.map(line => line.map(value => encodeURIComponent(String(value))).join('|')).join('\n')
  const inventory = parseIllustratorInventory(raw)
  assert.equal(inventory.artboards[0].name, '方形 | 稿')
  assert.equal(inventory.objects[1].parentId, '2')
  assert.equal(inventory.objects[1].name, '路径\n一')
  assert.deepEqual(inventory.paths[0].points[0].anchor, [4, -5])
  assert.equal(inventory.appearanceVerified, false)
  assert.throws(() => parseIllustratorInventory(raw.replace('POINT|3', 'POINT|9')), /缺少对应路径/)
  assert.throws(() => parseIllustratorInventory(raw.replace('ITEM|3|2', 'ITEM|3|9')), /层级无效/)
})

test('existing AI source opens without Adobe automation or writes to the original', {
  skip: !process.env.LINGXI_TEST_ILLUSTRATOR_FILE
}, async t => {
  const { DesignEditorSessions } = await suite
  const file=process.env.LINGXI_TEST_ILLUSTRATOR_FILE
  const original=await readFile(file)
  const service=new DesignEditorSessions()
  const view=await service.open(file)
  assert.ok(view.document.artboards.length)
  assert.ok(view.document.nodes.length)
  assert.deepEqual(await readFile(file),original)
  t.diagnostic(view.document.nodes.map(o=>o.name).slice(0,6).join(' / '))
})

test('PSD and PSB fixtures decode to bounded Photoshop previews', () => {
  const { initializeCanvas, readPsd, writePsdBuffer } = require('ag-psd')
  initializeCanvas(() => { throw new Error('Expected pixel data, not a Canvas') },
    (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }))
  const pixels = new Uint8ClampedArray([220, 40, 70, 255, 12, 90, 80, 255])
  for (const psb of [false, true]) {
    const source = writePsdBuffer({ width: 2, height: 1,
      imageData: { width: 2, height: 1, data: pixels },
      children: [{ name: '原始图层', imageData: { width: 2, height: 1, data: pixels } }]
    }, { psb })
    assert.equal(source.readUInt16BE(4), psb ? 2 : 1)
    const preview = readPsd(source, { skipLayerImageData: true, skipThumbnail: true, useImageData: true,
      totalMemoryLimit: 128 * 1024 * 1024 })
    assert.deepEqual([...preview.imageData.data], [...pixels])
    assert.equal(preview.children[0].name, '原始图层')
    assert.equal(preview.children[0].imageData, undefined)
  }
})

test('editable vector changes preserve layers, paths, text and history after reopening', async t => {
  const { createVectorDocument, nativeDesignDocumentCodec: codec, readVectorDocument,
    setVectorDocument, getDesignArchiveDocument, illustratorToVector } = await suite
  const directory = await workspace(t)
  const file = path.join(directory, '源稿.lxvt')
  const base = { colorSpace: 'DocumentColorSpace.RGB', hostVersion: '25.0',
    appearanceVerified: false, artboards: [{ name: '画板', rect: [0, 100, 100, 0] }],
    layers: [{ name: '一层', id: '1', parentId: '', visible: true, locked: false }],
    objects: [
      { id: '2', name: '图形', parentId: '1', type: 'PathItem', hidden: false, locked: false },
      { id: '3', name: '文字', parentId: '1', type: 'TextFrame', hidden: false, locked: false }
    ],
    appearances: {
      '2': { opacity: 50, blend: 'BlendModes.NORMAL', clipped: false, order: 0 },
      '3': { opacity: 100, blend: 'BlendModes.NORMAL', clipped: false, order: 1 }
    },
    paths: [{ objectId: '2', filled: true, stroked: false, closed: false, clipping: false,
      points: [{ anchor: [10, 10], left: [8, 9], right: [12, 11], pointType: 'PointType.SMOOTH' }]
    }],
    paints: { '2': { fill: 'rgb,12,23,34', stroke: 'none', width: 0, cap: '', join: '',
      miterLimit: 4, dashed: false, evenOdd: false, overprint: false } },
    texts: { '3': { supported: true, contents: '原始标题', anchor: [14, 70], font: 'ArialMT',
      size: 14, fill: 'rgb,0,0,0' } }
  }
  const vector = illustratorToVector(base)
  assert.throws(() => illustratorToVector({ ...base, paints: {
    '2': { ...base.paints['2'], fill: 'GradientColor' }
  } }), /图形.*GradientColor/)
  await codec.write(file, createVectorDocument('design', vector))
  const before = await codec.read(file)
  const edited = readVectorDocument(before)
  edited.nodes[1].points[0].anchor[0] = 20
  edited.nodes[2].text = '新标题'
  await codec.write(file, setVectorDocument(before, edited))
  const history = await codec.readArchive(file)
  assert.deepEqual(readVectorDocument(getDesignArchiveDocument(history)), edited)
  assert.deepEqual(readVectorDocument(getDesignArchiveDocument(history, history.history.snapshots[0].id)), vector)
})

function ascii85encode(input) {
  let s=''
  for(let i=0;i<input.length;i+=4){
    let v=0, group=''
    for(let j=0;j<4;j++)v=v*256+(input[i+j]??0)
    for(let j=0;j<5;j++){group=String.fromCharCode(33+v%85)+group;v=Math.floor(v/85)}
    s+=group.slice(0,Math.min(5,input.length-i+1))
  }
  return s
}

test('AI private data decodes real layers, ATE text and Bezier handles with no PDF artwork',async t=>{
  const {PDFDocument,PDFName}=require('pdf-lib')
  const {zstdCompressSync}=require('node:zlib')
  const {DesignEditorSessions}=await suite
  const dir=await workspace(t)
  const src=path.join(dir,'原稿.ai')
  const output=path.join(dir,'新版.lxvt')
  const encoded=s=>Buffer.from('\ufeff'+s,'utf16le').swap16().toString('latin1')
  const font=encoded('ArialMT'), title=encoded('设计稿\r')
  const engine=Buffer.from('/0 << /1 << /0 [ << /0 << /0 << /0 ('+font+') >> >> >> ] >> >> '+
    '/1 << /1 [ << /0 << /0 ('+title+') /6 << /0 [ << /0 << /0 << /6 << /0 0 /1 22 >> >> >> /1 4 >> ] >> >> '+
    '/1 << /2 [ << /6 [ << /0 << /0 [ 110 180 ] >> >> ] >> ] >> >> ] >>','latin1')
  const raw=Buffer.from(['%!PS-Adobe-3.0','%%Creator: Adobe Illustrator','%AI3_Cropmarks: 0 0 320 240',
    '/AI11TextDocument : /ASCII85Decode ,','%'+ascii85encode(engine)+'~>','100 200 /RulerOrigin ,',
    '%AI5_BeginLayer','1 1 1 1 0 0 Lb','(设计层) Ln','0 1 0 0 k','10 12 m','11 13 15 24 18 30 c','F',
    '%_/XMLUID : (徽标) ; (AI10_ArtUID) ,','/AI11Text :','0 /StoryIndex ,',';','LB','%AI5_EndLayer--'].join('\n'))
  const packed=zstdCompressSync?Buffer.concat([Buffer.from('%AI24_ZStandard_Data'),zstdCompressSync(raw)]):raw
  const pdf=await PDFDocument.create()
  const page=pdf.addPage([20,20])
  const stream=chunk=>pdf.context.register(pdf.context.stream(chunk))
  page.node.set(PDFName.of('PieceInfo'),pdf.context.obj({Illustrator:{Private:{
    NumBlock:2,AIPrivateData1:stream(packed.subarray(0,50)),AIPrivateData2:stream(packed.subarray(50))}
  }}))
  const original=Buffer.from(await pdf.save())
  await writeFile(src,original)
  const service=new DesignEditorSessions()
  let view=await service.open(src)
  const [layer,shape,text]=view.document.nodes
  assert.equal(layer.name,'设计层')
  assert.equal(shape.name,'徽标')
  assert.equal(shape.appearance.fill.model,'cmyk')
  assert.deepEqual(shape.points[0].right,[11,13])
  assert.equal(text.text,'设计稿')
  assert.equal(text.size,22)
  assert.deepEqual(text.anchor,[10,20])
  view=service.edit(view.sessionId,view.revision,{type:'text',id:text.id,text:'品牌设计'})
  view=service.edit(view.sessionId,view.revision,{type:'move',id:shape.id,dx:2,dy:3})
  await service.saveAs(view.sessionId,view.revision,output)
  const reopened=(await service.open(output)).document
  assert.equal(reopened.nodes[2].text,'品牌设计')
  assert.deepEqual(reopened.nodes[1].points[0].anchor,[12,9])
  assert.deepEqual(await readFile(src),original)
})

test('AI compatibility pages rebuild vector and text objects locally and report limitations',async t=>{
  const {PDFDocument,rgb}=require('pdf-lib')
  const {DesignEditorSessions,importIllustratorEditable}=await suite
  const dir=await workspace(t)
  const file=path.join(dir,'compatible.ai')
  const copy=path.join(dir,'compatible.lxvt')
  const pdf=await PDFDocument.create()
  const page=pdf.addPage([320,200])
  page.drawRectangle({x:20,y:40,width:100,height:50,color:rgb(1,0,0)})
  page.drawText('Design',{x:20,y:120,size:18})
  pdf.addPage([100,100]).drawText('Two',{x:10,y:50,size:12})
  await writeFile(file,await pdf.save())
  await importIllustratorEditable(file,copy)
  const service=new DesignEditorSessions()
  const opened=await service.open(copy)
  assert.equal(opened.document.artboards.length,2)
  assert.ok(opened.sourceColorWarnings[0].includes('PDF'))
  const pathItem=opened.document.nodes.find(n=>n.type==='path')
  assert.deepEqual(pathItem.points[0].anchor,[20,40])
  assert.deepEqual(pathItem.appearance.fill.channels,[255,0,0])
  const title=opened.document.nodes.find(n=>n.type==='text')
  assert.equal(title.text,'Design')
  assert.deepEqual(title.anchor,[20,120])
  await assert.rejects(importIllustratorEditable(file,copy),/已存在/)
  const {openAdobeForDisplay}=await suite
  const picture=await PDFDocument.create()
  const img=await picture.embedPng(require('pngjs').PNG.sync.write({width:8,height:6,data:Buffer.alloc(8*6*4,164)}))
  picture.addPage([320,200]).drawImage(img,{x:10,y:10,width:150,height:150})
  await writeFile(file,await picture.save())
  const preview=await new DesignEditorSessions(openAdobeForDisplay).open(file)
  assert.equal(preview.preview.kind,'pdf')
  assert.ok(!preview.previewOnly)
  const embedded=preview.document.nodes.find(n=>n.image)
  assert.match(preview.document.images[embedded.image],/^data:image\/png;base64,/)
  const empty=await PDFDocument.create()
  empty.addPage([10,10])
  await writeFile(file,await empty.save())
  await assert.rejects(service.open(file),/未找到可编辑/)
})

test('an existing workspace PSD decodes as a composite preview', {
  skip: !process.env.LINGXI_TEST_PHOTOSHOP_FILE
}, async t => {
  const { initializeCanvas, readPsd } = require('ag-psd')
  initializeCanvas(() => { throw new Error('Expected pixel data, not a Canvas') },
    (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }))
  const source = await readFile(process.env.LINGXI_TEST_PHOTOSHOP_FILE)
  const preview = readPsd(source, { skipLayerImageData: true, skipThumbnail: true, useImageData: true,
    totalMemoryLimit: 128 * 1024 * 1024 })
  assert.ok(preview.imageData.width && preview.imageData.height)
  t.diagnostic(`Photoshop v${source.readUInt16BE(4)}: ${preview.width} × ${preview.height}`)
})

test('Photoshop PSD and PSB migrate separate editable layers and never overwrite a destination', async t => {
  const { writePsdBuffer } = require('ag-psd')
  const { importPhotoshopEditable, nativeDesignDocumentCodec: codec } = await suite
  const directory = await workspace(t)
  const front = new Uint8ClampedArray([20, 50, 180, 170, 0, 0, 0, 0])
  const back = new Uint8ClampedArray([220, 110, 60, 255, 40, 90, 140, 255])
  function imageData(data) { return { width: 2, height: 1, data } }
  const layers = [
    { name: '底图', imageData: imageData(back) },
    { name: '细节', imageData: imageData(front), opacity: 0.5, left: 3, top: 2 }
  ]
  for (const psb of [false, true]) {
    const source = path.join(directory, psb ? '大文件.psb' : '图层.psd')
    const result = source + '.lxpx'
    await writeFile(source, writePsdBuffer({
      width: 12, height: 10, children: layers
    }, { psb }))
    await importPhotoshopEditable(source, result)
    const opened = await codec.read(result)
    const part = key => opened.blobs.get(opened.manifest.parts.find(item => item.key === key).sha256)
    const raster = JSON.parse(part('document').toString('utf8'))
    assert.equal(raster.format, 'lingxi.raster')
    const details = raster.layers.find(layer => layer.name === '细节')
    assert.equal(raster.layers.length, 2)
    assert.equal(details.bounds.x, 3)
    assert.equal(details.bounds.y, 2)
    assert.deepEqual([...part(details.pixels)], [...front])
    const original = await readFile(result)
    await assert.rejects(importPhotoshopEditable(source, result), /迁移目标已存在/)
    assert.deepEqual(await readFile(result), original)
  }
  const unsupported = path.join(directory, '混合.psd')
  await writeFile(unsupported, writePsdBuffer({ width: 12, height: 10,
    children: [{ name: '色相', adjustment: { type: 'hue/saturation' } }]
  }))
  const absent = unsupported + '.lxpx'
  await assert.rejects(importPhotoshopEditable(unsupported, absent), /色相.*hue/)
  await assert.rejects(readFile(absent), { code: 'ENOENT' })
})

test('display mode retains editable PSD layers and can fall back to a read-only composite', async t => {
  const { writePsdBuffer } = require('ag-psd')
  const { DesignEditorSessions, openAdobeForDisplay } = await suite
  const dir = await workspace(t)
  for (const partial of [true, false]) {
    const pathName = path.join(dir, String(partial)+'.psd')
    const bytes = writePsdBuffer({ width: 36,height: 20,
      imageData: {width:36,height:20,data:new Uint8ClampedArray(36*20*4).fill(255)},
      children: [{name:'色相',adjustment:{type:'hue/saturation'}},
        ...(partial?[{name:'标题',text:{text:'灵析',transform:[1,0,0,1,1,10],style:{fontSize:8}}}]:[])]
    })
    await writeFile(pathName,bytes)
    const sessions = new DesignEditorSessions(openAdobeForDisplay)
    const v = await sessions.open(pathName)
    assert.equal(v.preview.kind,'composite')
    assert.ok(v.compatibility.length)
    if(partial) {
      const layer = v.document.layers.find(l=>l.name==='标题')
      assert.equal(layer.text.text,'灵析')
      const changed = sessions.edit(v.sessionId,1,{type:'text',id:layer.id,text:'新版'})
      const copy = path.join(dir,'result.lxpx')
      await sessions.saveStudioCopy(v.sessionId,changed.document,copy)
      const reopened = await sessions.open(copy)
      assert.equal(reopened.document.layers.find(l=>l.name==='标题').text.text,'新版')
    } else {
      assert.equal(v.previewOnly,true)
      assert.throws(()=>sessions.get(v.sessionId))
    }
    assert.deepEqual(await readFile(pathName),bytes)
  }
})

test('source editor keeps Photoshop text, shape handles and original layers across undo and reopen', async t => {
  const { writePsdBuffer } = require('ag-psd')
  const { DesignEditorSessions } = await suite
  const dir = await workspace(t)
  const bytes = writePsdBuffer({ width: 480, height: 360, children: [
    { name: '海报', children: [
      { name: '图形', vectorFill: {type:'color',color:{r:10,g:90,b:155}}, vectorMask:{paths:[
        { open:false, fillRule:'non-zero',operation:'combine',knots:[[30,40],[200,40],[200,150]].map(p=>({linked:false,points:[...p,...p,...p]})) }
      ]}},
      { name: '标题', text:{text:'灵析', transform:[1,0,0,1,30,240],style:{fontSize:36,fillColor:{r:32,g:42,b:66}}} }
    ] }
  ]})
  const file = path.join(dir,'sample.psd')
  const copy = path.join(dir,'result.lxpx')
  await writeFile(file,bytes)
  const service = new DesignEditorSessions()
  let view = await service.open(file)
  const id = view.sessionId
  const [group,shape,title] = view.document.layers
  assert.equal(title.parentId,group.id)
  assert.equal(title.text.text,'灵析')
  view=service.edit(id,view.revision,{type:'text',id:title.id,text:'新版标题'})
  view=service.history(id,view.revision,false)
  assert.equal(view.document.layers[2].text.text,'灵析')
  view=service.history(id,view.revision,true)
  view=service.edit(id,view.revision,{type:'move',id:title.id,dx:14,dy:25})
  view=service.edit(id,view.revision,{type:'text-size',id:title.id,size:48})
  view=service.edit(id,view.revision,{type:'swap',id:title.id,sibling:shape.id})
  shape.vectorMask.paths[0].knots[0].points[2]=90
  view=service.edit(id,view.revision,{type:'vector-mask',id:shape.id,value:shape.vectorMask})
  await service.saveAs(id,view.revision,copy)
  service.close(id)
  const layers=(await service.open(copy)).document.layers
  assert.equal(layers[2].text.text,'新版标题')
  assert.equal(layers[2].text.style.fontSize,48)
  assert.equal(layers[2].order,shape.order)
  assert.deepEqual(layers[2].text.transform,[1,0,0,1,44,265])
  assert.equal(layers[1].vectorMask.paths[0].knots[0].points[2],90)
  assert.deepEqual(await readFile(file),bytes)
})

test('editor opens Photoshop directly, edits layers and writes a new history-bearing file', async t => {
  const { writePsdBuffer } = require('ag-psd')
  const { DesignEditorSessions, nativeDesignDocumentCodec, readRasterDocument,
    getDesignArchiveDocument } = await suite
  const dir = await workspace(t)
  const data = new Uint8ClampedArray([33, 88, 155, 200])
  for (const mode of [1, 3, 4]) {
    for (const psb of [false, true]) {
      const source = path.join(dir, mode + (psb ? '.psb' : '.psd'))
      const output = source + '.lxpx'
      const bytes = writePsdBuffer({ width: 12, height: 12, colorMode: mode,
        children: [{ name: '源图层', imageData: { width: 1, height: 1, data } }]
      }, { psb })
      await writeFile(source, bytes)
      const service = new DesignEditorSessions()
      const opened = await service.open(source)
      const layer = opened.document.layers[0]
      const pixelFormat = mode === 4 ? 'cmyka8' : mode === 1 ? 'graya8' : 'rgba8'
      assert.equal(opened.document.pixelFormat, pixelFormat)
      const pixels = service.readPixels(opened.sessionId, layer.id)
      assert.equal(pixels.length, mode === 4 ? 5 : mode === 1 ? 2 : 4)
      assert.equal(pixels.at(-1), 200)
      if (mode === 4) {
        const { readPsd } = require('ag-psd')
        const raw = readPsd(bytes, { useRawData: true, skipCompositeImageData: true, skipThumbnail: true }).children[0].rawData
        assert.deepEqual([...pixels.subarray(0, 4)], raw.channels.filter(channel => channel.id >= 0)
          .sort((left, right) => left.id - right.id).map(channel => 255 - channel.data.at(-1)))
      }
      const edited = service.edit(opened.sessionId, opened.revision, {
        type: 'layer', id: layer.id, name: '已迁移', x: 2, opacity: 0.75
      })
      assert.throws(() => service.edit(opened.sessionId, opened.revision, { type: 'layer', id: layer.id }), /版本已变化/)
      const replacement = new Uint8Array(pixels)
      replacement[0] = 111
      const changed = service.replacePixels(opened.sessionId, edited.revision, layer.id, replacement)
      await service.saveAs(opened.sessionId, changed.revision, output)
      assert.deepEqual(await readFile(source), bytes)
      const archive = await nativeDesignDocumentCodec.readArchive(output)
      assert.equal(archive.history.snapshots.length, 2)
      assert.equal(readRasterDocument(getDesignArchiveDocument(archive, archive.history.snapshots[0].id)).layers[0].name, '源图层')
      service.close(opened.sessionId)
      const reopened = await service.open(output)
      assert.equal(reopened.document.layers[0].bounds.x, 2)
      assert.equal(reopened.document.layers[0].opacity, 0.75)
      assert.deepEqual(service.readPixels(reopened.sessionId, layer.id), replacement)
    }
  }
})

test('Photoshop masks, blending, adjustments and nested smart pixels survive editing and reopening', async t => {
  const { writePsdBuffer } = require('ag-psd')
  const { DesignEditorSessions } = await suite
  const directory = await workspace(t)
  const child32 = new Float32Array([0.125, 1.5, 0.25, 1])
  const childBytes = writePsdBuffer({ width: 1, height: 1, bitsPerChannel: 32,
    children: [{ name: 'HDR 子图层', imageData: { width: 1, height: 1, data: child32 } }]
  }, { psb: true })
  const linkedId = 'fb53be11-1b43-47dd-bce8-badb061d21fb'
  for (const psb of [false, true]) {
    const input = path.join(directory, psb ? '特性.psb' : '特性.psd')
    const output = input + '.lxpx'
    const imageData = { width: 1, height: 1, data: new Uint16Array([2305, 4507, 6003, 65535]) }
    const mask = { left: 0, top: 0, imageData: { width: 1, height: 1,
      data: new Uint16Array([10001, 10001, 10001, 65535]) } }
    const vectorMask = { paths: [{ open: false, operation: 'combine', fillRule: 'non-zero',
      knots: [[0, 0], [1, 0], [1, 1], [0, 1]].map(([x, y]) => ({ linked: true, points: [x, y, x, y, x, y] })) }] }
    const filter = { enabled: true, validAtPosition: true, maskEnabled: false, maskLinked: false,
      maskExtendWithWhite: false, list: [{
        type: 'gaussian blur', name: '高斯模糊', opacity: 1, enabled: true, blendMode: 'normal', hasOptions: true,
        foregroundColor: { r: 0, g: 0, b: 0 }, backgroundColor: { r: 255, g: 255, b: 255 },
        filter: { radius: { units: 'Pixels', value: 5 } }
      }] }
    await writeFile(input, writePsdBuffer({ width: 2, height: 2, bitsPerChannel: 16,
      linkedFiles: [{ id: linkedId, name: '嵌入.psb', data: childBytes }],
      children: [
        { name: '调色', adjustment: { type: 'exposure', exposure: 0.3, offset: 0, gamma: 1 } },
        { name: '嵌入', imageData, placedLayer: { id: linkedId, type: 'raster', width: 1,
          height: 1, transform: [0, 0, 1, 0, 1, 1, 0, 1], filter } },
        { name: '蒙版', imageData, blendMode: 'multiply', mask, vectorMask }
      ]
    }, { psb }))
    const service = new DesignEditorSessions()
    const opened = await service.open(input)
    assert.equal(opened.document.pixelFormat, 'rgba16')
    const masked = opened.document.layers.find(layer => layer.name === '蒙版')
    assert.equal(masked.blendMode, 'multiply')
    assert.equal(Buffer.from(service.readPixels(opened.sessionId, masked.id, 'mask')).readUInt16BE(), 10001)
    const changed = service.edit(opened.sessionId, opened.revision, { type: 'blend', id: masked.id, mode: 'screen' })
    const adjusted = service.edit(opened.sessionId, changed.revision, { type: 'adjustment',
      id: opened.document.layers.find(layer => layer.name === '调色').id,
      value: { type: 'exposure', exposure: 1.25, offset: 0, gamma: 1 } })
    const maskEdited = service.replacePixels(opened.sessionId, adjusted.revision, masked.id,
      Buffer.from([0x12, 0x34]), 'mask')
    const smart = opened.document.layers.find(layer => layer.type === 'smart')
    const vector = structuredClone(masked.vectorMask)
    vector.paths[0].knots[0].points[2] = 0.25
    const geometry = service.edit(opened.sessionId, maskEdited.revision, { type: 'vector-mask', id: masked.id, value: vector })
    const filters = structuredClone(smart.smart.filters)
    filters.filters[0].radius = 8
    const filtered = service.edit(opened.sessionId, geometry.revision, { type: 'smart-filters', id: smart.id, value: filters })
    const child = service.openSmart(opened.sessionId, smart.id)
    assert.equal(child.document.pixelFormat, 'rgba32f')
    const childId = child.document.layers[0].id
    const pixels = Buffer.from(service.readPixels(child.sessionId, childId))
    assert.equal(pixels.readFloatBE(4), 1.5)
    pixels.writeFloatBE(2.5, 4)
    const childEdited = service.replacePixels(child.sessionId, child.revision, childId, pixels)
    const applied = service.applySmart(opened.sessionId, filtered.revision, child.sessionId, childEdited.revision)
    await service.saveAs(opened.sessionId, applied.revision, output)
    service.close(child.sessionId)
    service.close(opened.sessionId)
    const reopened = await service.open(output)
    assert.equal(reopened.document.layers.find(layer => layer.id === masked.id).blendMode, 'screen')
    assert.equal(reopened.document.layers.find(layer => layer.type === 'adjustment').adjustment.exposure, 1.25)
    assert.equal(Buffer.from(service.readPixels(reopened.sessionId, masked.id, 'mask')).readUInt16BE(), 0x1234)
    assert.equal(reopened.document.layers.find(layer => layer.id === smart.id).smart.filters.filters[0].radius, 8)
    assert.equal(reopened.document.layers.find(layer => layer.id === masked.id).vectorMask.paths[0].knots[0].points[2], 0.25)
    const childReopened = service.openSmart(reopened.sessionId, smart.id)
    assert.equal(Buffer.from(service.readPixels(childReopened.sessionId, childId)).readFloatBE(4), 2.5)
  }
})

test('an existing workspace Photoshop project retains editable layer blends after resaving', {
  skip: !process.env.LINGXI_TEST_PHOTOSHOP_FILE
}, async t => {
  const { DesignEditorSessions } = await suite
  const directory = await workspace(t)
  const service = new DesignEditorSessions()
  const opened = await service.open(process.env.LINGXI_TEST_PHOTOSHOP_FILE)
  const layer = opened.document.layers.find(layer => layer.blendMode === 'multiply')
  assert.ok(layer)
  const edited = service.edit(opened.sessionId, opened.revision, { type: 'blend', id: layer.id, mode: 'screen' })
  const output = path.join(directory, '真实分层稿.lxpx')
  await service.saveAs(opened.sessionId, edited.revision, output)
  service.close(opened.sessionId)
  const reopened = await service.open(output)
  assert.equal(reopened.document.layers.find(item => item.id === layer.id).blendMode, 'screen')
  t.diagnostic(`Editable Photoshop source: ${opened.document.width} × ${opened.document.height}, ${opened.document.layers.length} layers and groups`)
})

test('same-directory Photoshop linked objects become editable portable child documents', async t => {
  const { writePsdBuffer } = require('ag-psd')
  const { DesignEditorSessions } = await suite
  const root = await workspace(t)
  const imageData = { width: 1, height: 1, data: new Uint8ClampedArray([10, 40, 80, 255]) }
  const childBytes = writePsdBuffer({ width: 1, height: 1, children: [{ name: '链接像素', imageData }] })
  const name = '链接.psd'
  const source = path.join(root, name)
  const parent = path.join(root, '外链.psb')
  const output = path.join(root, '独立.lxpx')
  const id = '2ba3650e-a735-4bd1-9662-dfc49ad7523a'
  const make = relativePath => writePsdBuffer({ width: 4, height: 4,
    linkedFiles: [{ id, name, linkedFile: { fileSize: childBytes.length, name,
      relativePath, fullPath: source, originalPath: source } }],
    children: [{ name: '外链层', imageData, placedLayer: { id, type: 'raster', external: true,
      width: 1, height: 1, transform: [0, 0, 1, 0, 1, 1, 0, 1] } }]
  }, { psb: true })
  await writeFile(source, childBytes)
  await writeFile(parent, make('../' + name))
  const service = new DesignEditorSessions()
  await assert.rejects(service.open(parent), /同目录相对路径/)
  await writeFile(parent, make('./' + name))
  const opened = await service.open(parent)
  const linked = opened.document.layers[0]
  assert.equal(linked.smart.sourceName, name)
  const child = service.openSmart(opened.sessionId, linked.id)
  const layerId = child.document.layers[0].id
  const changed = service.replacePixels(child.sessionId, child.revision, layerId, new Uint8Array([90, 40, 80, 255]))
  const applied = service.applySmart(opened.sessionId, opened.revision, child.sessionId, changed.revision)
  await service.saveAs(opened.sessionId, applied.revision, output)
  assert.deepEqual(await readFile(source), childBytes)
  await rm(source)
  service.close(opened.sessionId)
  service.close(child.sessionId)
  const reopened = await service.open(output)
  const standalone = service.openSmart(reopened.sessionId, linked.id)
  assert.deepEqual([...service.readPixels(standalone.sessionId, layerId)], [90, 40, 80, 255])
})

test('局部变形保留独立像素引用、互补蒙版和撤销记录',async t=>{
  const {DesignEditorSessions}=await suite
  const root=await workspace(t)
  const source=path.join(root,'selection.psd')
  const data=new Uint8ClampedArray(4*4*4).fill(225)
  await writeFile(source,require('ag-psd').writePsdBuffer({width:4,height:4,children:[{name:'图层',imageData:{width:4,height:4,data}}]}))
  const service=new DesignEditorSessions(),view=await service.open(source)
  const id=view.document.layers[0].id
  const mask={paths:[{open:false,operation:'combine',fillRule:'even-odd',knots:[[0,0],[2,0],[2,2],[0,2]].map(([x,y])=>({linked:false,points:[x,y,x,y,x,y]}))}]}
  const adjusted=service.edit(view.sessionId,view.revision,{type:'selection-copy',id,mask,rect:[0,0,2,2],matrix:[1,0,0,1,1,0]})
  const [original,copy]=adjusted.document.layers
  assert.equal(original.vectorMask.invert,true)
  assert.deepEqual(copy.vectorMask,mask)
  assert.notEqual(copy.pixels,original.pixels)
  assert.deepEqual(service.readPixels(view.sessionId,id),service.readPixels(view.sessionId,copy.id))
  const output=path.join(root,'selection.lxpx')
  await service.saveAs(view.sessionId,adjusted.revision,output)
  const reopened=await service.open(output)
  assert.equal(reopened.document.layers.length,2)
  assert.deepEqual(reopened.document.layers[1].placement,[1,0,0,1,1,0])
  const undo=service.history(view.sessionId,adjusted.revision,false)
  assert.equal(undo.document.layers.length,1)
})

test('existing LXVT live effects can still be edited after retiring the host bridge',async t=>{
  const {DesignEditorSessions,createVectorDocument,nativeDesignDocumentCodec}=await suite
  const root=await workspace(t)
  const source=path.join(root,'既有外观.lxvt')
  const base={locked:false,visible:true,order:0,name:'图层',appearance:{opacity:1}}
  const shape={...base,type:'path',closed:true,parentId:'1',fillRule:'nonzero',
    points:[[10,10],[20,10],[20,20],[10,20]].map(p=>({anchor:p,left:p,right:p,smooth:false}))}
  const doc=createVectorDocument('effects',{format:'lingxi.vector',version:1,units:'pt',coordinates:'y-up',
    artboards:[{name:'画板',rect:[0,100,100,0]}],nodes:[
      {...base,type:'layer',id:'1',parentId:''},
      {...shape,id:'2',appearance:{opacity:1,effects:[{type:'round-corners',radius:12}]}},
      {...shape,id:'3',order:1,appearance:{opacity:1,effects:[{type:'offset-path',offset:8,join:2,miterLimit:4}]}}
    ]})
  await nativeDesignDocumentCodec.writeNew(source,doc)
  const service=new DesignEditorSessions()
  const opened=await service.open(source)
  const rounded=service.edit(opened.sessionId,opened.revision,{type:'live-effects',id:'2',effects:[{type:'round-corners',radius:7}]})
  const edited=service.edit(opened.sessionId,rounded.revision,{type:'live-effects',id:'3',effects:[{type:'offset-path',offset:4,join:2,miterLimit:4}]})
  const output=path.join(root,'新版.lxvt')
  await service.saveAs(edited.sessionId,edited.revision,output)
  const restored=await service.open(output)
  assert.equal(restored.document.nodes[1].appearance.effects[0].radius,7)
  assert.equal(restored.document.nodes[2].appearance.effects[0].offset,4)
})

test('Photoshop image links keep editable pixels and smart filter settings offline', async t => {
  const { writePsdBuffer } = require('ag-psd')
  const { PNG } = require('pngjs')
  const { decode, encode } = require('jpeg-js')
  const { DesignEditorSessions } = await suite
  const root = await workspace(t)
  const data = Buffer.from([25, 45, 65, 255])
  const fixtures = [
    ['.png', process.env.LINGXI_TEST_LINKED_PNG, PNG.sync.write({ width: 1, height: 1, data })],
    ['.jpg', process.env.LINGXI_TEST_LINKED_JPEG, encode({ width: 1, height: 1, data }, 90).data]
  ]
  for (const [ext, realFile, fallback] of fixtures) {
    const asset = realFile ? await readFile(realFile) : fallback
    const size = ext === '.png' ? PNG.sync.read(asset) : decode(asset, { useTArray: true })
    const filename = '素材' + ext
    const link = path.join(root, filename)
    const source = path.join(root, '图片外链' + ext + '.psd')
    const output = path.join(root, '独立稿' + ext + '.lxpx')
    const id = '2ba3650e-a735-4bd1-9662-dfc49ad7523a'
    await writeFile(link, asset)
    const base = { name: '锐化与表面模糊', opacity: 1, enabled: true, blendMode: 'normal', hasOptions: true,
      foregroundColor: { r: 0, g: 0, b: 0 }, backgroundColor: { r: 255, g: 255, b: 255 } }
    await writeFile(source, writePsdBuffer({ width: 4, height: 4,
      linkedFiles: [{ id, name: filename, linkedFile: { fileSize: asset.length, name: filename,
        relativePath: './' + filename, fullPath: link, originalPath: link } }],
      children: [{ name: '图片外链', placedLayer: { id, type: 'raster', external: true,
        width: size.width, height: size.height, transform: [0, 0, 1, 0, 1, 1, 0, 1],
        filter: { enabled: true, validAtPosition: true, maskEnabled: false, maskLinked: false,
          maskExtendWithWhite: false, list: [
            { ...base, type: 'unsharp mask', filter: { amount: 50, radius: { units: 'Pixels', value: 2 }, threshold: 3 } },
            { ...base, type: 'surface blur', filter: { radius: { units: 'Pixels', value: 4 }, threshold: 20 } }
          ] } } }]
    }))
    const service = new DesignEditorSessions()
    const opened = await service.open(source)
    const layer = opened.document.layers[0]
    const filters = structuredClone(layer.smart.filters)
    assert.equal(filters.filters.length, 2)
    const sharp = filters.filters.find(filter => filter.type === 'unsharp mask')
    assert.equal(sharp.amount, 50)
    sharp.amount = 80
    const filtered = service.edit(opened.sessionId, opened.revision, { type: 'smart-filters', id: layer.id, value: filters })
    const child = service.openSmart(opened.sessionId, layer.id)
    const target = child.document.layers[0].id
    const pixels = service.readPixels(child.sessionId, target)
    pixels[0] = 99
    const updated = service.replacePixels(child.sessionId, child.revision, target, pixels)
    const applied = service.applySmart(opened.sessionId, filtered.revision, child.sessionId, updated.revision)
    await service.saveAs(opened.sessionId, applied.revision, output)
    await rm(link)
    service.close(opened.sessionId)
    service.close(child.sessionId)
    const current = await service.open(output)
    assert.equal(current.document.layers[0].smart.filters.filters.find(filter => filter.type === 'unsharp mask').amount, 80)
    const reopenedFilters = structuredClone(current.document.layers[0].smart.filters)
    reopenedFilters.filters.find(filter => filter.type === 'surface blur').threshold = 25
    assert.equal(service.edit(current.sessionId, current.revision, {
      type: 'smart-filters', id: layer.id, value: reopenedFilters
    }).document.layers[0].smart.filters.filters.find(filter => filter.type === 'surface blur').threshold, 25)
    const linked = service.openSmart(current.sessionId, layer.id)
    assert.equal(service.readPixels(linked.sessionId, target)[0], 99)
  }
})
