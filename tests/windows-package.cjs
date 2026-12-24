// 只读检查 Windows 成品，直接使用项目锁定的 electron-builder 配套工具。
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFileSync, statSync } = require('node:fs')
const { createRequire } = require('node:module')
const { join, resolve } = require('node:path')
const builder = createRequire(createRequire(require.resolve('electron-builder')).resolve('app-builder-lib'))
const { getRawHeader, extractFile } = builder('@electron/asar')
const { FuseV1Options, getCurrentFuseWire } = builder('@electron/fuses')
const { version } = require('../package.json')
const dir = resolve(process.argv[2] || 'release/build-' + version + '/win-unpacked')
const exe = join(dir, 'Lingxi.exe')
const archive = join(dir, 'resources', 'app.asar')
const sha = data => createHash('sha256').update(data).digest('hex')

async function check() {
  const wire = await getCurrentFuseWire(exe)
  for (const name of ['RunAsNode', 'EnableNodeOptionsEnvironmentVariable', 'EnableNodeCliInspectArguments']) {
    assert.equal(wire[FuseV1Options[name]], 48, name)
  }
  for (const name of ['EnableEmbeddedAsarIntegrityValidation', 'OnlyLoadAppFromAsar']) {
    assert.equal(wire[FuseV1Options[name]], 49, name)
  }
  const { header, headerString } = getRawHeader(archive)
  assert.ok(readFileSync(exe).includes(sha(headerString)), '主程序缺少对应的 ASAR 摘要')
  assert.deepEqual(Object.keys(header.files).sort(), ['out', 'package.json'])
  assert.equal(JSON.parse(extractFile(archive, 'package.json')).version, version)
  let js = 0, files = 0
  function visit(folder, prefix) {
    for (const [name, entry] of Object.entries(folder.files)) {
      const path = prefix + name
      if (entry.files) { visit(entry, path + '/'); continue }
      assert.ok(!entry.link && !entry.unpacked, path)
      assert.doesNotMatch(path, /(?:^|\/)(?:\.env|\.gh-token)|\.(?:map|pem|key|pfx|dpapi)$/i)
      const data = extractFile(archive, join(path))
      assert.equal(sha(data), entry.integrity.hash, path)
      if (/\.m?js$/.test(name)) js += data.length
      if (name.endsWith('.html')) assert.ok(data.includes("script-src 'self'"), path)
      files++
    }
  }
  visit(header, '')
  assert.equal(sha(extractFile(archive, join('out/renderer/assets/pdf.worker.min.mjs'))),
    sha(readFileSync(require.resolve('pdfjs-dist/build/pdf.worker.min.mjs'))))
  console.log({ version, files, js, asar: statSync(archive).size })
}
check().catch(error => { console.error(error); process.exitCode = 1 })
