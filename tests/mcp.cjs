const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const net = require('node:net')
const { once } = require('node:events')
const { buildSync } = require('node:module').createRequire(require.resolve('vite'))('esbuild')

function request(port, token, method, params = {}, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, method: 'POST', path: '/mcp', agent: false,
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers
      }
    }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body }))
      res.on('error', reject)
    })
    req.setTimeout(8000, () => req.destroy(Error('MCP timeout')))
    req.on('error', reject)
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))
  })
}

async function rpc(port, token, method, params) {
  const { status, body } = await request(port, token, method, params)
  assert.equal(status, 200, body)
  const event = body.split(/\r?\n/).find(line => line.startsWith('data:'))
  const reply = JSON.parse(event ? event.slice(5) : body)
  assert.equal(reply.id, 1)
  assert.equal(reply.error, undefined)
  return reply.result
}

test('本机 MCP 服务与设置', async t => {
  const project = path.resolve(__dirname, '..')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-mcp-'))
  process.env.LINGXI_TEST_ROOT = root
  const { fixture } = require('./electron-stub.cjs')
  const alias = {
    '@': path.join(project, 'src/main'), '@shared': path.join(project, 'src/shared'),
    electron: path.join(__dirname, 'electron-stub.cjs')
  }
  const { outputFiles } = buildSync({
    stdin: { resolveDir: project, loader: 'ts', contents:
      ['mcp', 'settings', 'store', 'util/ipc'].map(name => "export * from './src/main/" + name + "'").join(';') },
    alias, external: [alias.electron], packages: 'external', bundle: true, write: false, platform: 'node', format: 'cjs'
  })
  const mod = {}
  new Function('module', 'require', '__dirname', outputFiles[0].text)(mod, require, project)
  const app = mod.exports
  const blocker = net.createServer()
  t.after(async () => {
    if (blocker.listening) blocker.close()
    await app.stopMcpServer()
    await app.store.flush()
    fs.rmSync(root, { recursive: true, force: true })
  })
  app.setIpcOwner(fixture.contents, () => true)
  app.store.init()
  app.registerSettingsIpc()
  app.registerMcpIpc()
  const save = patch => fixture.invoke('settings:save', { patch })
  const status = async () => (await fixture.invoke('mcp:status')).data
  const listen = async () => {
    blocker.listen(0, '127.0.0.1')
    await once(blocker, 'listening')
    return blocker.address().port
  }
  const close = () => new Promise(resolve => blocker.close(resolve))
  const port = await listen()
  await t.test('默认关闭，拒绝非法端口，提示端口占用并可重新启动', async () => {
    assert.equal((await app.syncMcpServer()).running, false)
    assert.equal((await status()).token, undefined)
    assert.equal((await save({ mcpPort: 80 })).ok, false)
    await save({ mcpEnabled: true, mcpPort: port })
    assert.match((await status()).error, /占用/)
    await close()
    const result = await save({ mcpEnabled: true, mcpToken: 'ignored' })
    assert.equal(result.ok, true)
    assert.equal(result.data.mcpToken, undefined)
    assert.equal((await fixture.invoke('settings:get')).data.mcpToken, undefined)
  })
  const { running, token, url } = await status()
  assert.equal(running, true)
  assert.equal(url, 'http://127.0.0.1:' + port + '/mcp')
  assert.ok(/^[a-f0-9]{64}$/.test(token))
  await t.test('缺少或错误的令牌、非本机 Host 和 Origin 均被拒绝', async () => {
    for (const invalid of [undefined, 'invalid']) {
      assert.equal((await request(port, invalid, 'tools/list')).status, 401)
    }
    for (const headers of [{ Host: 'example.invalid' }, { Origin: 'https://example.invalid' }]) {
      assert.equal((await request(port, token, 'tools/list', {}, headers)).status, 403)
    }
  })
  const call = (name, args = {}) => rpc(port, token, 'tools/call', { name, arguments: args })
  const query = async (name, args) => {
    const r = await call(name, args)
    assert.ok(!r.isError, r.content[0].text)
    return JSON.parse(r.content[0].text)
  }
  await t.test('握手、六项只读工具和参数校验', async () => {
    const init = await rpc(port, token, 'initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' }
    })
    assert.equal(init.serverInfo.name, 'lingxi-manager')
    const { tools } = await rpc(port, token, 'tools/list')
    assert.deepEqual(tools.map(tool => tool.name).sort(), [
      'get_accounting_summary', 'get_file', 'get_project', 'list_projects', 'list_quotations', 'search_files'
    ])
    assert.ok(tools.every(tool => tool.annotations.readOnlyHint && !tool.annotations.destructiveHint))
    assert.ok((await call('search_files', { limit: 101 })).isError)
    assert.ok((await call('get_file', { id: 'missing' })).isError)
  })
  await t.test('虚构项目、版本、报价、收款与冲回查询不改变数据', async () => {
    const db = app.store.data
    db.projects = [{ id: 'p', name: 'P', industry: 'photo', rootPath: root }]
    db.labels = [{ id: 'tag', name: 'violet' }]
    db.files = [{ id: 'f', name: 'a.psd', relativePath: 'a.psd', projectId: 'p', ext: '.psd',
      labelIds: ['tag'], categoryIds: [], isFinal: true, currentVersionId: 'v' }]
    db.versions = [{ id: 'v', fileId: 'f', versionNo: 1 }]
    db.quotations = [{ id: 'q', projectId: 'p', header: {}, rows: [{ unitPrice: 1.25, quantity: 2 }] }]
    db.accounting.orders = [{ id: 'o', projectId: 'p', customerId: 'c', quotationId: 'q', lines: [],
      totalFen: 250, receipts: [{ amountFen: 50 }, { amountFen: 100, reversedOn: '2026-01-02' }] }]
    const before = JSON.stringify(db)
    assert.equal((await query('list_projects', { industry: 'photo' })).items[0].versionCount, 1)
    assert.equal((await query('get_project', { projectId: 'p' })).stats.finalFileCount, 1)
    assert.equal((await query('search_files', { query: 'violet', ext: 'PSD' })).items[0].id, 'f')
    assert.equal((await query('get_file', { id: 'f' })).versions[0].isCurrent, true)
    const quote = (await query('list_quotations')).items[0]
    assert.equal(quote.totalFen, 250)
    assert.equal(quote.rows, undefined)
    const result = await query('get_accounting_summary', { customerId: 'c' })
    assert.equal(result.totals.allMatched.outstandingFen, 200)
    assert.ok(before === JSON.stringify(db))
  })
  await t.test('重置后旧令牌失效，换端口和关闭服务释放监听', async () => {
    const next = (await fixture.invoke('mcp:rotateToken')).data.token
    assert.equal((await request(port, token, 'tools/list')).status, 401)
    const newPort = await listen()
    await close()
    await save({ mcpPort: newPort })
    await assert.rejects(request(port, next, 'tools/list'), { code: 'ECONNREFUSED' })
    assert.equal((await rpc(newPort, next, 'tools/list')).tools.length, 6)
    await save({ mcpEnabled: false })
    assert.equal((await status()).running, false)
    await assert.rejects(request(newPort, next, 'tools/list'), { code: 'ECONNREFUSED' })
  })
})
