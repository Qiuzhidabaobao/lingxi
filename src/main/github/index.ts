// 2026-12-01 · 0.28.2 校验主窗口 IPC 并在迁移期间暂停业务请求。
import { handleIpc } from '@/util/ipc'
// GitHub 开源资源浏览 / 下载 / 导入模块 —— IPC 注册
import { dirname, extname, isAbsolute } from 'path'
import { ensureDir, writeFile } from 'fs-extra'
import { Octokit } from 'octokit'
import { CH, type IpcResult, type GitHubFileEntry, type GitHubSearchResult } from '@shared/types'
import { store } from '@/store'
import { hasReservedDeviceName, isDangerousFile, resolveProjectFile } from '@/util/security'

// 统一使用一个 Octokit 实例：有 GITHUB_TOKEN 时认证，否则匿名（受 60 次/小时速率限制）。
const octokit = process.env.GITHUB_TOKEN
  ? new Octokit({ auth: process.env.GITHUB_TOKEN })
  : new Octokit()

interface SearchArgs {
  query: string
  kind: 'repos' | 'code'
}

interface ContentsArgs {
  owner: string
  repo: string
  path?: string
}

interface DownloadArgs {
  projectId: string
  owner: string
  repo: string
  path: string
  name: string
}

/** 将 Octokit 抛出的错误转换为中文提示（403 提示速率限制 / 401 提示需认证）。 */
function toErrorMessage(err: unknown): string {
  const e = err as { status?: number; message?: string }
  if (e?.status === 403) {
    return 'GitHub 拒绝访问（403）：很可能触发了未认证请求的速率限制（60 次/小时），请配置 GITHUB_TOKEN 环境变量后重试'
  }
  if (e?.status === 401) {
    return 'GitHub 认证失败（401）：该操作需要有效 Token，请配置 GITHUB_TOKEN 环境变量后重试'
  }
  if (e?.status === 404) {
    return '未找到对应资源（404）：请检查仓库名、路径或仓库可见性'
  }
  const msg = err instanceof Error ? err.message : String(err)
  return `GitHub 请求失败：${msg}`
}

/** 文件扩展名（小写，含点）；无扩展名返回空串。 */
function fileExt(name: string): string {
  return extname(name || '').toLowerCase()
}

/** 将 contents 接口的单对象 / 数组统一映射为 GitHubFileEntry[]。 */
function mapContents(data: unknown): GitHubFileEntry[] {
  const items = Array.isArray(data) ? data : [data]
  return items
    .filter((it): it is Record<string, unknown> => !!it && typeof it === 'object')
    .map((it) => {
      const isDir = it.type === 'dir'
      const name = typeof it.name === 'string' ? it.name : ''
      return {
        name,
        path: typeof it.path === 'string' ? it.path : name,
        type: isDir ? 'dir' : 'file',
        size: typeof it.size === 'number' ? it.size : undefined,
        downloadUrl: typeof it.download_url === 'string' ? it.download_url : undefined,
        ext: isDir ? undefined : fileExt(name)
      } as GitHubFileEntry
    })
}

/** 下载二进制内容（download_url 指向 raw.githubusercontent.com）。 */
/** GitHub 下载文件大小上限（200MB），避免恶意仓库把主进程内存打满。 */
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024

/** owner / repo 只允许 GitHub 合法的字符（同时挡住 .. / 路径分隔符）。 */
function safeRepoPart(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const s = value.trim()
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(s)) return null
  if (s === '.' || s === '..') return null
  return s
}

/** 仓库内路径逐段白名单校验，返回安全的段数组；非法返回 null。 */
function safePathSegments(value: unknown): string[] | null {
  if (typeof value !== 'string' || !value || isAbsolute(value)) return null
  const parts = value.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length === 0 || parts.length > 32) return null
  const out: string[] = []
  for (const part of parts) {
    if (part === '.' || part === '..') return null
    if (!/^[^<>:"/\\|?*\u0000-\u001f]{1,120}$/.test(part)) return null
    if (hasReservedDeviceName(part) || /[. ]$/.test(part)) return null
    // 不允许把可执行 / 脚本文件导入项目目录
    if (isDangerousFile(part)) return null
    out.push(part)
  }
  return out
}

/** 浏览目录时 path 的基础校验：拒绝绝对路径 / `..` 越级 / 控制字符，返回规范化路径（空串表示仓库根）。 */
function safeContentsPath(value: unknown): string | null {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (!raw) return ''
  if (raw.length > 1024 || /[\u0000-\u001f]/.test(raw)) return null
  const normalized = raw.replace(/\\/g, '/')
  if (normalized.startsWith('/') || isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) {
    return null
  }
  const parts = normalized.split('/').filter((part) => part !== '')
  if (parts.length === 0 || parts.length > 32) return null
  if (parts.some((part) => part === '.' || part === '..')) return null
  return parts.join('/')
}

/** 只允许 GitHub 官方内容域名；避免 token 或请求被重定向到第三方。 */
function isGithubDownloadHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase()
    return (
      host === 'github.com' ||
      host.endsWith('.github.com') ||
      host === 'raw.githubusercontent.com' ||
      host.endsWith('.githubusercontent.com')
    )
  } catch {
    return false
  }
}

async function downloadBytes(url: string): Promise<Buffer> {
  if (!isGithubDownloadHost(url)) throw new Error('非 GitHub 官方下载地址，已拒绝')
  // token 只发给 GitHub 自己的域名，不随 raw.githubusercontent.com 的请求外发
  const headers: Record<string, string> = {}
  const host = new URL(url).hostname.toLowerCase()
  if (process.env.GITHUB_TOKEN && (host === 'github.com' || host.endsWith('.github.com'))) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`
  }
  const controller = new AbortController()
  const res = await fetch(url, { headers, signal: controller.signal })
  if (!res.ok) {
    controller.abort()
    throw new Error(`下载文件失败（HTTP ${res.status}）`)
  }
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared > MAX_DOWNLOAD_BYTES) {
    controller.abort()
    throw new Error('文件超过 200MB，已拒绝导入')
  }

  // 流式读取并累计长度：一旦超过上限立刻中断，避免 arrayBuffer() 先把内存打满
  const body = res.body
  if (!body) {
    controller.abort()
    throw new Error('下载文件失败：响应没有内容')
  }
  const reader = body.getReader()
  const chunks: Buffer[] = []
  let received = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      received += value.byteLength
      if (received > MAX_DOWNLOAD_BYTES) {
        controller.abort()
        throw new Error('文件超过 200MB，已拒绝导入')
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    // 提前中断 / 出错时释放连接，避免流一直挂着
    try {
      await reader.cancel()
    } catch {
      // 流已结束或已取消：忽略
    }
  }
  return Buffer.concat(chunks, received)
}

export function registerGithubIpc(): void {
  // ---------------- 搜索 ----------------
  handleIpc(CH.githubSearch, async (_e, args: SearchArgs): Promise<IpcResult<GitHubSearchResult[]>> => {
    try {
      if (args.kind === 'code' && !process.env.GITHUB_TOKEN) {
        return { ok: false, error: '代码搜索需要 GitHub Token：请在环境变量 GITHUB_TOKEN 中配置后重试' }
      }

      if (args.kind === 'repos') {
        const resp = await octokit.request('GET /search/repositories', {
          q: args.query,
          sort: 'stars',
          order: 'desc',
          per_page: 20
        })
        const items = (resp.data as { items?: Array<Record<string, unknown>> }).items ?? []
        const results: GitHubSearchResult[] = items.map((it) => ({
          fullName: String(it.full_name ?? ''),
          htmlUrl: String(it.html_url ?? ''),
          description: typeof it.description === 'string' ? it.description : undefined,
          stars: typeof it.stargazers_count === 'number' ? it.stargazers_count : undefined,
          defaultBranch: typeof it.default_branch === 'string' ? it.default_branch : undefined
        }))
        return { ok: true, data: results }
      }

      // 代码搜索：限定 .ai 文件
      const q = [String(args.query ?? '').trim(), 'extension:ai'].filter(Boolean).join(' ')
      const resp = await octokit.request('GET /search/code', { q, per_page: 20 })
      const items = (resp.data as { items?: Array<Record<string, unknown>> }).items ?? []
      const results: GitHubSearchResult[] = items.map((it) => {
        const repo = (it.repository ?? {}) as Record<string, unknown>
        return {
          fullName: String(repo.full_name ?? ''),
          htmlUrl: String(repo.html_url ?? ''),
          description: typeof it.path === 'string' ? it.path : undefined,
          stars: undefined,
          defaultBranch: undefined
        }
      })
      return { ok: true, data: results }
    } catch (err) {
      return { ok: false, error: toErrorMessage(err) }
    }
  })

  // ---------------- 目录内容 ----------------
  handleIpc(CH.githubContents, async (_e, args: ContentsArgs): Promise<IpcResult<GitHubFileEntry[]>> => {
    try {
      // owner / repo / path 都来自渲染进程：非法时直接返回中文错误，不发出任何请求
      const owner = safeRepoPart(args?.owner)
      const repo = safeRepoPart(args?.repo)
      const path = safeContentsPath(args?.path)
      if (!owner || !repo || path === null) {
        return { ok: false, error: '仓库或路径不合法，已拒绝请求' }
      }
      const resp = path
        ? await octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
            owner,
            repo,
            path
          })
        : await octokit.request('GET /repos/{owner}/{repo}/contents', {
            owner,
            repo
          })
      return { ok: true, data: mapContents(resp.data) }
    } catch (err) {
      return { ok: false, error: toErrorMessage(err) }
    }
  })

  // ---------------- 下载 / 导入 ----------------
  handleIpc(CH.githubDownload, async (_e, args: DownloadArgs): Promise<IpcResult<{ relativePath: string }>> => {
    try {
      const root = store.getProjectRoot(args.projectId)
      if (!root) return { ok: false, error: '项目不存在或已被删除，请重新选择项目' }

      // 先校验路径（不合法时连网络请求都不发）
      const owner = safeRepoPart(args.owner)
      const repo = safeRepoPart(args.repo)
      const segments = safePathSegments(args.path)
      if (!owner || !repo || !segments) {
        return { ok: false, error: '文件路径不合法，已拒绝导入' }
      }
      const relativePath = ['GitHub导入', `${owner}_${repo}`, ...segments].join('/')
      const targetPath = resolveProjectFile(root, relativePath)
      if (!targetPath) return { ok: false, error: '文件路径不合法，已拒绝导入' }

      const resp = await octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
        owner,
        repo,
        path: args.path
      })
      const data = resp.data as { content?: string; download_url?: string | null }

      let buffer: Buffer
      if (data.download_url) {
        buffer = await downloadBytes(data.download_url)
      } else if (data.content) {
        buffer = Buffer.from(data.content.replace(/\s+/g, ''), 'base64')
        // base64 内联内容同样要卡上限，避免超大文件直接写进内存
        if (buffer.length > MAX_DOWNLOAD_BYTES) {
          return { ok: false, error: '文件超过 200MB，已拒绝导入' }
        }
      } else {
        return { ok: false, error: '无法获取文件内容（可能超过大小限制或为二进制资源）' }
      }

      await ensureDir(dirname(targetPath))
      await writeFile(targetPath, buffer)

      return { ok: true, data: { relativePath } }
    } catch (err) {
      return { ok: false, error: toErrorMessage(err) }
    }
  })
}
