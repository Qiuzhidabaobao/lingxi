// 2026-12-01 · 0.29.0 验证安装包内置客户对账入口。
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const Module = require('node:module')
const temporaryData = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-bundle-smoke-'))
const packagePath = process.argv[3] ? path.resolve(process.argv[3]) : path.resolve(__dirname, '../package.json')
const expectedVersion = JSON.parse(fs.readFileSync(packagePath, 'utf8')).version
const outputPath = process.argv[2]
  ? path.resolve(path.dirname(process.argv[2]), '..')
  : path.resolve(__dirname, '../out')
const isolatedOutput = path.join(temporaryData, 'out')
const entry = path.join(isolatedOutput, 'main/index.js')
fs.cpSync(outputPath, isolatedOutput, { recursive: true })
process.once('exit', () => fs.rmSync(temporaryData, { recursive: true, force: true }))
const ipc = new Map()
let mainWindow
let preloadAPI

const app = Object.assign(new EventEmitter(), {
  isPackaged: true,
  requestSingleInstanceLock: () => true,
  getVersion: () => JSON.parse(fs.readFileSync(packagePath)).version,
  getPath: (name) => path.join(temporaryData, name),
  getAppPath: () => temporaryData,
  whenReady: () => Promise.resolve(),
  quit() {}
})

class Window extends EventEmitter {
  constructor(options) {
    super()
    assert.equal(options.webPreferences.sandbox, true)
    assert.equal(options.webPreferences.contextIsolation, true)
    assert.equal(options.webPreferences.nodeIntegration, false)
    this.webContents = Object.assign(new EventEmitter(), {
      id: 19,
      mainFrame: { processId: 42, routingId: 7 },
      setWindowOpenHandler() {},
      send() {}
    })
    mainWindow = this
  }
  async loadFile(file) {
    assert.ok(fs.existsSync(file), file)
    this.webContents.mainFrame.url = pathToFileURL(file).href
  }
  static getAllWindows() { return mainWindow ? [mainWindow] : [] }
  static fromWebContents(contents) { return contents === mainWindow?.webContents ? mainWindow : null }
}

const electron = {
  app,
  BrowserWindow: Window,
  shell: {},
  dialog: {},
  ipcMain: { handle: (key, fn) => ipc.set(key, fn), removeHandler: (key) => ipc.delete(key) },
  ipcRenderer: { invoke: (key, ...args) => {
    const sender = mainWindow.webContents
    return ipc.get(key)({ sender, senderFrame: sender.mainFrame }, ...args)
  } },
  contextBridge: { exposeInMainWorld: (name, api) => { if (name === 'api') preloadAPI = api } },
  webUtils: {},
  protocol: { registerSchemesAsPrivileged() {}, handle() {} },
  session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
}
const load = Module._load
Module._load = function(request, parent, isMain) {
  if (request === 'electron') return electron
  return load.call(this, request, parent, isMain)
}
async function boot() {
  require(entry)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(mainWindow)
  require(path.join(path.dirname(entry), '../preload/index.js'))
  const result = await preloadAPI.invoke('app:about')
  const listing = await preloadAPI.invoke('projects:list')
  assert.equal(result.ok, true)
  assert.equal(result.data.version, expectedVersion)
  assert.deepEqual(await preloadAPI.invoke('accounting:list'),
    { ok: true, data: { customers: [], orders: [] } })
  assert.deepEqual(listing, { ok: true, data: [] })
  assert.ok(ipc.size > 50)
  assert.equal(mainWindow.webContents.mainFrame.url.startsWith('file:'), true)
  if (process.env.LINGXI_TEST_MCP === '1') {
    const { once } = require('node:events')
    const probe = require('node:net').createServer()
    probe.listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const mcpPort = probe.address().port
    await new Promise(resolve => probe.close(resolve))
    const setEnabled = mcpEnabled => preloadAPI.invoke('settings:save', { patch: { mcpEnabled, mcpPort } })
    assert.equal((await preloadAPI.invoke('mcp:status')).data.running, false)
    try {
      assert.equal((await setEnabled(true)).ok, true)
      const { data } = await preloadAPI.invoke('mcp:status')
      assert.equal(data.running, true, data.error)
      assert.equal(data.url, 'http://127.0.0.1:' + mcpPort + '/mcp')
      const reply = await fetch(data.url, {
        method: 'POST', signal: AbortSignal.timeout(8000),
        headers: { Authorization: 'Bearer ' + data.token, 'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      })
      const body = await reply.text()
      assert.equal(reply.status, 200, body)
      const event = body.split(/\r?\n/).find(line => line.startsWith('data:'))
      const { result } = JSON.parse(event ? event.slice(5) : body)
      assert.equal(result.tools.length, 6)
      assert.ok(result.tools.every(tool => tool.annotations.readOnlyHint))
      console.log('Packaged MCP tools verified:', result.tools.map(t => t.name).join(', '))
    } finally {
      await setEnabled(false)
      assert.equal((await preloadAPI.invoke('mcp:status')).data.running, false)
    }
  }
  console.log(`Isolated packaged entry loads, preload API and ${ipc.size} IPC handlers initialized`)
}
boot().then(
  () => process.exit(0),
  err => { console.error(err); process.exit(1) }
)
