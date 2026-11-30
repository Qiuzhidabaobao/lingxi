// GitHub 开源资源浏览 / 下载 / 导入模块 —— IPC 注册
import { ipcMain } from 'electron'
import { join, dirname, extname, relative } from 'path'
import { ensureDir, writeFile } from 'fs-extra'
import { Octokit } from 'octokit'
import { CH, type IpcResult, type GitHubFileEntry, type GitHubSearchResult } from '@shared/types'
import { store } from '@/store'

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
async function downloadBytes(url: string): Promise<Buffer> {
  const headers: Record<string, string> = {}
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`
  const res = await fetch(url, { headers })
  if (!res.ok) throw new Error(`下载文件失败（HTTP ${res.status}）`)
  return Buffer.from(await res.arrayBuffer())
}

export function registerGithubIpc(): void {
  // ---------------- 搜索 ----------------
  ipcMain.handle(CH.githubSearch, async (_e, args: SearchArgs): Promise<IpcResult<GitHubSearchResult[]>> => {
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
  ipcMain.handle(CH.githubContents, async (_e, args: ContentsArgs): Promise<IpcResult<GitHubFileEntry[]>> => {
    try {
      const path = args.path && args.path !== '' ? args.path : null
      const resp = path
        ? await octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
            owner: args.owner,
            repo: args.repo,
            path
          })
        : await octokit.request('GET /repos/{owner}/{repo}/contents', {
            owner: args.owner,
            repo: args.repo
          })
      return { ok: true, data: mapContents(resp.data) }
    } catch (err) {
      return { ok: false, error: toErrorMessage(err) }
    }
  })

  // ---------------- 下载 / 导入 ----------------
  ipcMain.handle(CH.githubDownload, async (_e, args: DownloadArgs): Promise<IpcResult<{ relativePath: string }>> => {
    try {
      const root = store.getProjectRoot(args.projectId)
      if (!root) return { ok: false, error: '项目不存在或已被删除，请重新选择项目' }

      const resp = await octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
        owner: args.owner,
        repo: args.repo,
        path: args.path
      })
      const data = resp.data as { content?: string; download_url?: string | null }

      let buffer: Buffer
      if (data.download_url) {
        buffer = await downloadBytes(data.download_url)
      } else if (data.content) {
        buffer = Buffer.from(data.content.replace(/\s+/g, ''), 'base64')
      } else {
        return { ok: false, error: '无法获取文件内容（可能超过大小限制或为二进制资源）' }
      }

      // 写入项目根目录下 GitHub导入/{owner}_{repo}/{path}，保持目录结构
      const segments = args.path.split('/').filter(Boolean)
      const targetPath = join(root, 'GitHub导入', `${args.owner}_${args.repo}`, ...segments)
      await ensureDir(dirname(targetPath))
      await writeFile(targetPath, buffer)

      const relativePath = relative(root, targetPath).replace(/\\/g, '/')
      return { ok: true, data: { relativePath } }
    } catch (err) {
      return { ok: false, error: toErrorMessage(err) }
    }
  })
}
