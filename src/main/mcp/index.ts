// 2026-12-29 · 1.6.0 本机 MCP 只读查询入口：显式开启、令牌鉴权、仅监听回环地址。
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer as createHttpServer, type Server } from 'node:http'
import { join } from 'node:path'
import { app } from 'electron'
import { McpServer, createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server'
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from '@modelcontextprotocol/node'
import { z } from 'zod'
import { CH, type IpcResult, type McpStatus, type ProjectFile } from '@shared/types'
import { formatFen, quoteLineTotalFen, receivedFen } from '@shared/accounting'
import { resolveIndustry } from '@shared/industry'
import { store } from '@/store'
import { handleIpc, waitForStorageMigration } from '@/util/ipc'
import { logInfo, logWarn } from '@/util/logger'

const DEFAULT_PORT = 38765
const MIN_PORT = 1024
const MAX_PORT = 65535
const TOOL_LIMIT = 100
const TOOL_DEFAULT_LIMIT = 20
const TOKEN_BYTES = 32

let httpServer: Server | undefined
let mcpHandler: McpHttpHandler | undefined
let boundPort: number | undefined
let lastError: string | undefined
let syncChain: Promise<void> = Promise.resolve()

const validateHost = localhostHostValidation()
const validateOrigin = localhostOriginValidation()

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function normalizePort(raw: unknown): number {
  const value = Number(raw)
  return Number.isInteger(value) && value >= MIN_PORT && value <= MAX_PORT ? value : DEFAULT_PORT
}

function makeToken(): string {
  return randomBytes(TOKEN_BYTES).toString('hex')
}

function ensureToken(): string {
  const settings = store.data.settings
  if (!settings.mcpToken || !/^[a-f0-9]{64}$/i.test(settings.mcpToken)) {
    settings.mcpToken = makeToken()
    store.save()
  }
  return settings.mcpToken
}

function textResult(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }]
  }
}

function errorResult(message: string) {
  return { isError: true, content: [{ type: 'text' as const, text: message }] }
}

async function runTool(work: () => unknown | Promise<unknown>) {
  try {
    if (waitForStorageMigration()) return errorResult('正在迁移数据，请稍后重试')
    return textResult(await work())
  } catch (error) {
    return errorResult(errorMessage(error))
  }
}

function projectName(id: string): string {
  return store.data.projects.find((project) => project.id === id)?.name ?? ''
}

function labelNames(ids: string[]): string[] {
  const byId = new Map(store.data.labels.map((label) => [label.id, label.name]))
  return ids.map((id) => byId.get(id) ?? id).filter(Boolean)
}

function categoryNames(ids: string[]): string[] {
  const byId = new Map(store.data.categories.map((category) => [category.id, category.name]))
  return ids.map((id) => byId.get(id) ?? id).filter(Boolean)
}

function fileSummary(file: ProjectFile) {
  const project = store.data.projects.find((item) => item.id === file.projectId)
  return {
    id: file.id,
    projectId: file.projectId,
    projectName: project?.name ?? '',
    name: file.name,
    relativePath: file.relativePath,
    absolutePath: project ? join(project.rootPath, file.relativePath) : undefined,
    ext: file.ext,
    isFinal: file.isFinal,
    offline: file.offline === true,
    versionCount: file.versionCount,
    currentVersionId: file.currentVersionId ?? null,
    colorMode: file.colorMode,
    size: file.size,
    mtime: file.mtime,
    owners: file.owners ?? [],
    labels: labelNames(file.labelIds),
    categories: categoryNames(file.categoryIds)
  }
}

function buildServer(): McpServer {
  const server = new McpServer(
    { name: 'lingxi-manager', version: app.getVersion() },
    {
      instructions:
        '灵析管理（Lingxi Manager）的本机只读 MCP 入口。先用 list_projects 找项目，再用 search_files / get_file 查文件，用 get_project、list_quotations、get_accounting_summary 查项目、报价和对账信息。所有工具都不会修改文件、数据库或触发扫描。'
    }
  )

  const readOnly = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
  } as const

  server.registerTool(
    'list_projects',
    {
      title: '列出项目',
      description: '列出灵析管理中的项目及文件、版本、报价数量。可按行业筛选，按更新时间倒序。',
      inputSchema: z.object({
        industry: z.enum(['brand', 'photo']).optional().describe('行业：brand=品牌设计，photo=摄影'),
        limit: z.number().int().min(1).max(TOOL_LIMIT).optional().describe('返回数量，默认 50，最多 100')
      }),
      annotations: readOnly
    },
    async ({ industry, limit }) => runTool(() => {
      const max = Math.max(1, Math.min(TOOL_LIMIT, Math.trunc(limit ?? 50)))
      const projects = store.data.projects
        .filter((project) => !industry || resolveIndustry(project.industry) === industry)
        .sort((a, b) => b.updatedAt - a.updatedAt)
      const counts = new Map<string, { files: number; finalFiles: number; versions: number }>()
      for (const file of store.data.files) {
        const entry = counts.get(file.projectId) ?? { files: 0, finalFiles: 0, versions: 0 }
        entry.files += 1
        if (file.isFinal) entry.finalFiles += 1
        counts.set(file.projectId, entry)
      }
      const projectByFile = new Map(store.data.files.map((file) => [file.id, file.projectId]))
      for (const version of store.data.versions) {
        const projectId = projectByFile.get(version.fileId)
        if (!projectId) continue
        const entry = counts.get(projectId)
        if (entry) entry.versions += 1
      }
      const quotations = new Map<string, number>()
      for (const quotation of store.data.quotations) {
        quotations.set(quotation.projectId, (quotations.get(quotation.projectId) ?? 0) + 1)
      }
      return {
        total: projects.length,
        returned: Math.min(projects.length, max),
        items: projects.slice(0, max).map((project) => {
          const stats = counts.get(project.id) ?? { files: 0, finalFiles: 0, versions: 0 }
          return {
            id: project.id,
            name: project.name,
            industry: resolveIndustry(project.industry),
            description: project.description,
            rootPath: project.rootPath,
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
            fileCount: stats.files,
            finalFileCount: stats.finalFiles,
            versionCount: stats.versions,
            quotationCount: quotations.get(project.id) ?? 0
          }
        })
      }
    })
  )

  server.registerTool(
    'search_files',
    {
      title: '搜索项目文件',
      description: '按文件名、相对路径、负责人、标注或文件名扩展名搜索已索引的项目文件。只返回匹配的索引记录，不读取源文件内容。',
      inputSchema: z.object({
        query: z.string().trim().max(200).optional().describe('匹配文件名、路径、负责人或标注名'),
        projectId: z.string().max(200).optional().describe('限定项目 id'),
        ext: z.string().max(20).optional().describe('扩展名，如 .ai / ai / .psd'),
        isFinal: z.boolean().optional().describe('是否只看定稿'),
        limit: z.number().int().min(1).max(TOOL_LIMIT).optional().describe('返回数量，默认 20，最多 100')
      }),
      annotations: readOnly
    },
    async ({ query, projectId, ext, isFinal, limit }) => runTool(() => {
      const max = Math.max(1, Math.min(TOOL_LIMIT, Math.trunc(limit ?? TOOL_DEFAULT_LIMIT)))
      const needle = (query ?? '').trim().toLowerCase()
      const wantedExt = (ext ?? '').trim().toLowerCase()
      const normalizedExt = wantedExt && !wantedExt.startsWith('.') ? `.${wantedExt}` : wantedExt
      const labelById = new Map(store.data.labels.map((label) => [label.id, label.name.toLowerCase()]))
      const matches = store.data.files.filter((file) => {
        if (projectId && file.projectId !== projectId) return false
        if (normalizedExt && file.ext.toLowerCase() !== normalizedExt) return false
        if (isFinal !== undefined && file.isFinal !== isFinal) return false
        if (!needle) return true
        if (file.name.toLowerCase().includes(needle) ||
            file.relativePath.toLowerCase().includes(needle) ||
            (file.owners ?? []).some((owner) => owner.toLowerCase().includes(needle))) return true
        return file.labelIds.some((id) => (labelById.get(id) ?? '').includes(needle))
      })
      return {
        total: matches.length,
        returned: Math.min(matches.length, max),
        items: matches.slice(0, max).map(fileSummary)
      }
    })
  )

  server.registerTool(
    'get_file',
    {
      title: '读取文件详情',
      description: '按文件 id 读取索引详情、版本、定稿快照、标注、分类、色彩模式与摄影选片状态。',
      inputSchema: z.object({
        id: z.string().min(1).max(200).describe('文件 id，来自 search_files 或项目索引')
      }),
      annotations: readOnly
    },
    async ({ id }) => runTool(() => {
      const file = store.data.files.find((item) => item.id === id)
      if (!file) throw new Error('未找到该文件')
      return {
        file: {
          ...fileSummary(file),
          digest: file.digest,
          approvedVersion: file.approvedVersion,
          linkedPaths: (file.linkedPaths ?? []).slice(0, 200),
          linkedPathsCount: file.linkedPaths?.length ?? 0,
          exif: file.exif,
          scores: file.scores,
          sessionId: file.sessionId,
          pickNote: file.pickNote,
          picks: file.picks
        },
        versions: store.data.versions
          .filter((version) => version.fileId === file.id)
          .sort((a, b) => b.versionNo - a.versionNo)
          .map((version) => ({
            id: version.id,
            versionNo: version.versionNo,
            note: version.note,
            snapshotPath: version.snapshotPath,
            labelIds: version.labelIds,
            size: version.size,
            createdAt: version.createdAt,
            isCurrent: file.currentVersionId === version.id,
            isApproved: file.approvedVersion?.versionId === version.id
          }))
      }
    })
  )

  server.registerTool(
    'get_project',
    {
      title: '读取项目详情',
      description: '读取项目基本资料、统计、分类、目录索引和汇总文件夹。',
      inputSchema: z.object({
        projectId: z.string().min(1).max(200).describe('项目 id')
      }),
      annotations: readOnly
    },
    async ({ projectId }) => runTool(() => {
      const project = store.data.projects.find((item) => item.id === projectId)
      if (!project) throw new Error('未找到该项目')
      const files = store.data.files.filter((file) => file.projectId === projectId)
      const fileIds = new Set(files.map((file) => file.id))
      const versions = store.data.versions.filter((version) => fileIds.has(version.fileId))
      const groups = store.data.groups.filter((group) => group.projectId === projectId)
      return {
        project: {
          id: project.id,
          name: project.name,
          industry: resolveIndustry(project.industry),
          description: project.description,
          rootPath: project.rootPath,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
          categoryMode: project.categoryMode
        },
        stats: {
          fileCount: files.length,
          finalFileCount: files.filter((file) => file.isFinal).length,
          versionCount: versions.length,
          categoryCount: store.data.categories.filter((category) => category.projectId === projectId).length,
          directoryCount: store.data.directories.filter((directory) => directory.projectId === projectId).length,
          groupCount: groups.length
        },
        categories: store.data.categories
          .filter((category) => category.projectId === projectId)
          .sort((a, b) => a.order - b.order)
          .map((category) => ({ id: category.id, name: category.name, parentId: category.parentId, order: category.order })),
        groups: groups.map((group) => ({ id: group.id, name: group.name, note: group.note, fileCount: group.fileIds.length }))
      }
    })
  )

  server.registerTool(
    'list_quotations',
    {
      title: '列出报价单',
      description: '列出报价单摘要；可按项目筛选，并可选择返回报价行。金额同时提供分和格式化文本。',
      inputSchema: z.object({
        projectId: z.string().max(200).optional().describe('限定项目 id'),
        includeRows: z.boolean().optional().describe('是否返回报价行，默认 false'),
        limit: z.number().int().min(1).max(TOOL_LIMIT).optional().describe('返回数量，默认 20，最多 100')
      }),
      annotations: readOnly
    },
    async ({ projectId, includeRows, limit }) => runTool(() => {
      const max = Math.max(1, Math.min(TOOL_LIMIT, Math.trunc(limit ?? TOOL_DEFAULT_LIMIT)))
      const quotations = store.data.quotations
        .filter((quotation) => !projectId || quotation.projectId === projectId)
        .sort((a, b) => b.updatedAt - a.updatedAt)
      return {
        total: quotations.length,
        returned: Math.min(quotations.length, max),
        items: quotations.slice(0, max).map((quotation) => {
          let totalFen = 0
          for (const row of quotation.rows) {
            try { totalFen += quoteLineTotalFen(row) } catch { /* 跳过异常行，保留其余金额 */ }
          }
          const order = store.data.accounting.orders.find((item) => item.quotationId === quotation.id)
          return {
            id: quotation.id,
            projectId: quotation.projectId,
            projectName: projectName(quotation.projectId),
            header: {
              projectName: quotation.header.projectName,
              companyName: quotation.header.companyName,
              date: quotation.header.date
            },
            rowCount: quotation.rows.length,
            totalFen,
            total: formatFen(totalFen),
            createdAt: quotation.createdAt,
            updatedAt: quotation.updatedAt,
            confirmedOrder: order ? {
              id: order.id,
              confirmedOn: order.confirmedOn,
              totalFen: order.totalFen,
              total: formatFen(order.totalFen),
              receivedFen: receivedFen(order),
              outstandingFen: order.totalFen - receivedFen(order)
            } : undefined,
            rows: includeRows === true ? quotation.rows.slice(0, 200).map((row) => ({
              id: row.id,
              fileId: row.fileId,
              name: row.name,
              material: row.material,
              process: row.process,
              size: row.size,
              unitPrice: row.unitPrice,
              quantity: row.quantity,
              totalPrice: row.totalPrice,
              linkCount: row.links?.length ?? 0
            })) : undefined,
            rowsTruncated: includeRows === true ? quotation.rows.length > 200 : undefined
          }
        })
      }
    })
  )

  server.registerTool(
    'get_accounting_summary',
    {
      title: '读取报价对账摘要',
      description: '按项目或客户读取已确认订单的金额、已收、未收摘要。只读，不会新增收款或修改订单。',
      inputSchema: z.object({
        projectId: z.string().max(200).optional().describe('限定项目 id'),
        customerId: z.string().max(200).optional().describe('限定客户 id'),
        limit: z.number().int().min(1).max(TOOL_LIMIT).optional().describe('返回订单数量，默认 50，最多 100')
      }),
      annotations: readOnly
    },
    async ({ projectId, customerId, limit }) => runTool(() => {
      const max = Math.max(1, Math.min(TOOL_LIMIT, Math.trunc(limit ?? 50)))
      const customers = new Map(store.data.accounting.customers.map((customer) => [customer.id, customer.name]))
      const orders = store.data.accounting.orders
        .filter((order) => (!projectId || order.projectId === projectId) &&
          (!customerId || order.customerId === customerId))
        .sort((a, b) => b.createdAt - a.createdAt)
      let totalFen = 0
      let received = 0
      const items = orders.map((order) => {
        const paid = receivedFen(order)
        totalFen += order.totalFen
        received += paid
        return {
          id: order.id,
          customerId: order.customerId,
          customerName: customers.get(order.customerId) ?? '',
          projectId: order.projectId,
          projectName: order.projectName,
          quotationId: order.quotationId,
          confirmedOn: order.confirmedOn,
          lineCount: order.lines.length,
          totalFen: order.totalFen,
          total: formatFen(order.totalFen),
          receivedFen: paid,
          received: formatFen(paid),
          outstandingFen: order.totalFen - paid,
          outstanding: formatFen(order.totalFen - paid)
        }
      })
      const returned = items.slice(0, max)
      const shownFen = returned.reduce((sum, item) => sum + item.totalFen, 0)
      const shownReceived = returned.reduce((sum, item) => sum + item.receivedFen, 0)
      return {
        totalOrders: orders.length,
        returned: returned.length,
        items: returned,
        totals: {
          allMatched: {
            totalFen,
            total: formatFen(totalFen),
            receivedFen: received,
            received: formatFen(received),
            outstandingFen: totalFen - received,
            outstanding: formatFen(totalFen - received)
          },
          returnedOnly: {
            totalFen: shownFen,
            total: formatFen(shownFen),
            receivedFen: shownReceived,
            received: formatFen(shownReceived),
            outstandingFen: shownFen - shownReceived,
            outstanding: formatFen(shownFen - shownReceived)
          }
        }
      }
    })
  )

  return server
}

function authorized(header: string | undefined, token: string | undefined): boolean {
  if (!header || !token) return false
  const expected = Buffer.from(`Bearer ${token}`)
  const actual = Buffer.from(header)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export function getMcpStatus(): McpStatus {
  const settings = store.data.settings
  const configuredPort = normalizePort(settings.mcpPort)
  return {
    enabled: settings.mcpEnabled === true,
    running: httpServer?.listening === true,
    url: `http://127.0.0.1:${boundPort ?? configuredPort}/mcp`,
    port: boundPort ?? configuredPort,
    token: settings.mcpEnabled === true ? settings.mcpToken : undefined,
    error: lastError
  }
}

async function stopServer(): Promise<void> {
  const server = httpServer
  const handler = mcpHandler
  httpServer = undefined
  mcpHandler = undefined
  boundPort = undefined
  if (server) {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    }).catch(() => undefined)
  }
  await handler?.close().catch(() => undefined)
}

export function stopMcpServer(): Promise<void> {
  syncChain = syncChain.then(() => {
    lastError = undefined
    return stopServer()
  })
  return syncChain
}

async function startServer(port: number): Promise<void> {
  const handler = createMcpHandler(buildServer, {
    legacy: 'stateless',
    maxRequestBodySize: 2 * 1024 * 1024,
    onerror: (error) => logWarn('MCP 请求处理失败', { error: error.message })
  })
  const node = toNodeHandler(handler, {
    maxRequestBodySize: 2 * 1024 * 1024,
    onerror: (error) => logWarn('MCP HTTP 转换失败', { error: error.message })
  })
  const server = createHttpServer((req, res) => {
    if (req.url?.split('?', 1)[0] !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
      return
    }
    if (!validateHost(req, res)) return
    if (!validateOrigin(req, res)) return
    // 每次请求都读取当前令牌，重置令牌后旧连接立即失效。
    if (store.data.settings.mcpEnabled !== true || !authorized(req.headers.authorization, store.data.settings.mcpToken)) {
      res.writeHead(401, {
        'Content-Type': 'application/json',
        'WWW-Authenticate': 'Bearer realm="lingxi-mcp"'
      })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    void node(req, res).catch((error: unknown) => {
      logWarn('MCP 请求异常', { error: errorMessage(error) })
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'internal_error' }))
      } else {
        res.destroy()
      }
    })
  })
  // 监听失败时也由 syncMcpServer 的清理分支释放 SDK handler。
  mcpHandler = handler
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.removeListener('error', onError)
      reject(error)
    }
    server.once('error', onError)
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', onError)
      server.on('error', (error) => {
        lastError = `MCP 服务异常：${errorMessage(error)}`
        logWarn('MCP 服务异常', { error: error.message })
      })
      resolve()
    })
  })
  httpServer = server
  boundPort = port
  lastError = undefined
  logInfo('MCP 本机服务已启动', { port })
}

/** 按当前设置启动 / 停止 / 重启 MCP 服务；串行执行，避免开关与端口并发。 */
export function syncMcpServer(): Promise<McpStatus> {
  const run = syncChain.then(async () => {
    const settings = store.data.settings
    if (settings.mcpEnabled !== true) {
      lastError = undefined
      await stopServer()
      return
    }
    const port = normalizePort(settings.mcpPort)
    if (httpServer?.listening && boundPort === port) return
    await stopServer()
    try {
      ensureToken()
      await startServer(port)
    } catch (error) {
      await stopServer()
      const code = (error as NodeJS.ErrnoException).code
      lastError = code === 'EADDRINUSE'
        ? `端口 ${port} 已被占用，请换一个端口`
        : `启动 MCP 服务失败：${errorMessage(error)}`
      logWarn('启动 MCP 服务失败', { port, error: errorMessage(error) })
    }
  }).catch((error: unknown) => {
    lastError = `MCP 服务切换失败：${errorMessage(error)}`
    logWarn('MCP 服务切换失败', { error: errorMessage(error) })
  }).then(() => undefined)
  syncChain = run
  return run.then(() => getMcpStatus())
}

/** 生成新令牌；若服务正在运行，当前请求处理会立即改用新令牌。 */
export function rotateMcpToken(): McpStatus {
  store.data.settings.mcpToken = makeToken()
  store.save()
  return getMcpStatus()
}

export function registerMcpIpc(): void {
  handleIpc(CH.mcpStatus, async (): Promise<IpcResult<McpStatus>> => ({ ok: true, data: getMcpStatus() }))
  handleIpc(CH.mcpRotateToken, async (): Promise<IpcResult<McpStatus>> => {
    try {
      return { ok: true, data: rotateMcpToken() }
    } catch (error) {
      return { ok: false, error: `重置 MCP 令牌失败：${errorMessage(error)}` }
    }
  })
}
