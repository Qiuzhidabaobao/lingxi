// 先执行构建，再运行 electron --headless tests/media-worker-smoke.cjs [app.asar 路径]。
const { app, BrowserWindow, utilityProcess, nativeImage, protocol } = require('electron')
const { once } = require('node:events')
const { join, resolve } = require('node:path')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { PDFDocument } = require('pdf-lib')

const archive = process.argv.find(arg => arg.endsWith('.asar'))
const root = archive ? resolve(archive, 'out') : resolve(__dirname, '../out')
assert.ok(fs.existsSync(join(root, 'main/mediaWorker.js')), '找不到媒体进程入口 ' + root)
const temp = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'lingxi-standalone-test-'))
app.setPath('userData', temp)
protocol.registerSchemesAsPrivileged([{
  scheme: 'lingxi-photo', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
}])
const deadline = setTimeout(() => { console.error('图片进程测试超时'); app.exit(1) }, 60000)

app.whenReady().then(async () => {
  const pdf = await PDFDocument.create()
  pdf.addPage([400, 300]).drawRectangle({ x: 10, y: 20, width: 240, height: 150 })
  const doc = await pdf.save()
  const input = join(temp, 'design.pdf')
  fs.writeFileSync(input, doc)
  const child = utilityProcess.fork(join(root, 'main/mediaWorker.js'))
  child.on('exit', code => {
    if (code) { console.error('子进程异常终止', code); app.exit(1) }
  })
  await once(child, 'spawn')
  console.log('Worker started', child.pid)
  assert.notEqual(child.pid, process.pid)
  let serial = 0
  async function run(task, ...args) {
    const id = ++serial
    const reply = once(child, 'message')
    child.postMessage({ task, args, id })
    const [result] = await reply
    assert.equal(result.id, id)
    assert.equal(result.error, undefined)
    return result.result
  }
  const info = await run('inspect', input, { digest: true, preview: false, exif: false })
  assert.equal(info.digest, createHash('sha256').update(doc).digest('hex'))
  await run('color', input)
  // 没有 Illustrator 私有数据的兼容稿必须能通过打包后共享的 PDF.js Worker 导入。
  const compatible = join(temp, 'compatible.ai')
  const vector = join(temp, 'compatible.lxvt')
  fs.writeFileSync(compatible, doc)
  assert.equal(await run('importAdobe', compatible, vector), true)
  assert.ok(fs.statSync(vector).size > 0)
  const source = join(temp, 'index.ai')
  const xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description xmlns:stRef="http://ns.adobe.com/xap/1.0/sType/ResourceRef#" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/">' +
    '<xmpMM:Ingredients><rdf:Bag><rdf:li rdf:parseType="Resource"><stRef:filePath>design.pdf</stRef:filePath></rdf:li></rdf:Bag></xmpMM:Ingredients>' +
    '</rdf:Description></rdf:RDF></x:xmpmeta>'
  fs.writeFileSync(source, '%PDF-1.4\n<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>\n' + xmp + '\n<?xpacket end="w"?>\n%%EOF')
  for (const mib of [24, 72]) {
    fs.truncateSync(source, mib * 1024 * 1024)
    const [meta, invalid] = await run('linkStats', temp, ['index.ai', '../outside.ai'])
    assert.ok(!meta.skipped && invalid.skipped)
    const links = await run('readLinks', temp, 'index.ai', meta.mtime, meta.size)
    assert.deepEqual(links, ['design.pdf'])
    assert.equal(await run('readLinks', temp, 'index.ai', meta.mtime, meta.size, 'missing.pdf'), null)
    const [link] = await run('classifyLinks', temp, source, links)
    assert.ok(link.exists && link.insideProject)
  }
  console.log('Source jobs complete, including 24/72 MiB AI indexing')

  protocol.handle('lingxi-photo', request => new Response(doc, {
    headers: { 'Access-Control-Allow-Origin': request.headers.get('Origin') || 'null' }
  }))
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: join(root, 'preload/photo.js'), sandbox: true, offscreen: true,
      nodeIntegration: false, contextIsolation: true, backgroundThrottling: false
    }
  })
  await win.loadFile(join(root, 'renderer/thumbnails.html'))
  console.log('Loaded offscreen renderer')
  const wc = win.webContents
  assert.notEqual(wc.getOSProcessId(), process.pid)
  assert.notEqual(wc.getOSProcessId(), child.pid)
  assert.equal(await wc.executeJavaScript('typeof window.api'), 'undefined')
  async function render(job) {
    const reply = once(wc.ipc, 'photo:rendered')
    wc.send('photo:render', job)
    return (await reply)[1]
  }
  const design = await render({
    source: 'lingxi-photo://task/test', design: { ext: '.ai', checkOnly: false },
    thumbnail: false, metrics: false
  })
  assert.ok(design.design?.dataUrl && !design.design.placeholder, design.error)
  const image = nativeImage.createFromDataURL(design.design.dataUrl)
  const jpeg = image.toJPEG(95)
  const broken = await render({ source: Buffer.from('bad'), thumbnail: true, metrics: false })
  assert.ok(broken.error)
  const photo = await render({ source: jpeg, thumbnail: true, metrics: true, width: 120 })
  assert.ok(photo.png?.length && photo.scores && photo.phash)
  assert.equal(photo.width, 120)
  const cache = join(temp, 'asset@120.png')
  fs.writeFileSync(cache, photo.png)
  const result = await run('readCache', temp, [cache], false)
  assert.equal(result, 'data:image/png;base64,' + Buffer.from(photo.png).toString('base64'))
  assert.ok(Buffer.from(doc).equals(fs.readFileSync(input)))
  console.log('PASS: isolated media processes, AI/PDF, broken input recovery, JPEG, metrics and cache')
  child.kill()
  win.destroy()
  clearTimeout(deadline)
  app.exit(0)
}).catch(error => { console.error(error); app.exit(1) })
