// 2026-12-03 · 1.0.0 启动时从 GitHub 检查最新版本，支持打开下载页与跳过指定版本。
import { app, shell } from 'electron'
import { spawn } from 'node:child_process'
import { createHash, verify } from 'crypto'
import publisher from './publisher.json'
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'fs'
import { pipeline } from 'stream/promises'
import { basename, join } from 'path'
import type {
  IpcResult,
  UpdateAsset,
  UpdateDownloadResult,
  UpdateInfo,
  UpdateProgress
} from '@shared/types'
import { CH, EVT } from '@shared/types'
import { APP_REPO_URL } from '@shared/about'
import { handleIpc } from '@/util/ipc'
import { store } from '@/store'
import { getMainWindow } from '@/window/state'
import { logInfo, logWarn } from '@/util/logger'

/** GitHub 仓库 slug（与 src/shared/about.ts 的仓库地址保持一致）。 */
const REPO_SLUG = 'Qiuzhidabaobao/lingxi'
/** 最新 Release 接口：404 表示仓库还没有发布 Release。 */
const RELEASE_LATEST_API = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`
/** 标签接口：没有 Release 时退化为按第一个 tag_name 判断版本。 */
const TAGS_API = `https://api.github.com/repos/${REPO_SLUG}/tags`
/** 检查结果的缓存时长：6 小时；force=true 时绕过。 */
const CACHE_TTL_MS = 6 * 3600 * 1000
/** 单次 GitHub 请求超时：15 秒。 */
const REQUEST_TIMEOUT_MS = 15_000
/** 请求 GitHub API 时固定携带的请求头。 */
const GITHUB_HEADERS: Record<string, string> = {
  'User-Agent': 'lingxi-updater',
  Accept: 'application/vnd.github+json'
}
/** 允许交给系统浏览器打开的更新域名（GitHub 主站与发布资产域名）。 */
const ALLOWED_UPDATE_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'release-assets.githubusercontent.com'
])

/** 一次 fetch 的结果：HTTP / 网络错误都转换成可读中文，不向外抛异常。 */
type FetchOutcome =
  | { ok: true; data: unknown }
  | { ok: false; status?: number; error: string }

/** 版本号三元组：比较时只认主版本.次版本.修订号，预发布后缀忽略。 */
type SemverTriple = [number, number, number]

/** 模块级缓存：同一进程内 6 小时复用，避免每次启动都请求 GitHub。 */
let cache: { info: UpdateInfo; at: number } | null = null
/** 并发的检查请求合并成同一个 Promise。 */
let inflight: Promise<IpcResult<UpdateInfo>> | null = null
/** 最近一次检查得到的下载 / Release 页面；updateOpen 不传 url 时使用。 */
let lastReleaseUrl = `${APP_REPO_URL}/releases`

const ok = <T>(data: T): IpcResult<T> => ({ ok: true, data })
const fail = (error: string): IpcResult<never> => ({ ok: false, error })

/** 统一把异常转成可读文本（不会把 Error 对象直接拼进返回体）。 */
function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

/** fetch 抛出的异常转成中文提示：超时 / 断网 / DNS 失败各有说明。 */
function describeFetchError(error: unknown): string {
  const name =
    typeof error === 'object' && error !== null && 'name' in error
      ? String((error as { name?: unknown }).name ?? '')
      : ''
  if (name === 'AbortError') return '请求超时（15 秒）'
  const cause =
    typeof error === 'object' && error !== null && 'cause' in error
      ? (error as { cause?: { code?: unknown } }).cause
      : undefined
  const code = typeof cause?.code === 'string' ? cause.code : ''
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '无法连接 GitHub，请检查网络'
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ETIMEDOUT') {
    return '网络连接失败，请稍后重试'
  }
  const message = errorMessage(error)
  if (message.includes('fetch failed')) return '无法连接 GitHub，请检查网络'
  return message
}

/**
 * 严格解析版本号：支持 1.0.0 / v0.32.3 / 1.0.0-beta.1（后缀忽略）。
 * 返回 [major, minor, patch]；格式不合法返回 null。
 */
function parseVersion(raw: unknown): SemverTriple | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim().replace(/^[vV]/, '')
  if (!text) return null
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(text)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** 规范化版本号（去掉 v 前缀与预发布后缀）；非法返回 null。 */
function normalizeVersion(raw: unknown): string | null {
  const parsed = parseVersion(raw)
  return parsed ? parsed.join('.') : null
}

/** 比较两个版本号：a > b 返回 1，相等 0，a < b 返回 -1。 */
function compareSemver(a: SemverTriple, b: SemverTriple): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1
  }
  return 0
}

/** latest 是否严格大于 current；任一版本非法都视为没有更新。 */
function isNewerVersion(latest: string, current: string): boolean {
  const latestParsed = parseVersion(latest)
  const currentParsed = parseVersion(current)
  if (!latestParsed || !currentParsed) return false
  return compareSemver(latestParsed, currentParsed) > 0
}

/** 当前运行版本：优先规范化，异常版本号原样展示但不参与大小比较。 */
function currentAppVersion(): string {
  const raw = app.getVersion()
  return normalizeVersion(raw) ?? (raw.trim() || '0.0.0')
}

/** 是否只允许 https 的 GitHub 更新链接。 */
function isAllowedUpdateUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:') return false
    return ALLOWED_UPDATE_HOSTS.has(url.hostname.toLowerCase())
  } catch {
    return false
  }
}

/** 将 Release 的 assets 映射为 UpdateAsset[]：缺字段 / 非 https 的资产直接丢弃。 */
function mapAssets(raw: unknown): UpdateAsset[] {
  if (!Array.isArray(raw)) return []
  const assets: UpdateAsset[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const asset = item as Record<string, unknown>
    const name = typeof asset.name === 'string' ? asset.name.trim() : ''
    const url = typeof asset.browser_download_url === 'string' ? asset.browser_download_url.trim() : ''
    if (!name || !url || !isAllowedUpdateUrl(url)) continue
    const size =
      typeof asset.size === 'number' && Number.isSafeInteger(asset.size) && asset.size > 0
        ? asset.size
        : undefined
    const digest = typeof asset.digest === 'string' ? /^sha256:([a-f0-9]{64})$/i.exec(asset.digest) : null
    assets.push({ name, url, size, sha256: digest?.[1].toLowerCase() })
  }
  return assets
}

/** 把 releases/latest 的响应解析成 UpdateInfo；tag_name 不是合法版本时返回 null。 */
function infoFromRelease(raw: unknown, currentVersion: string, checkedAt: number): UpdateInfo | null {
  if (!raw || typeof raw !== 'object') return null
  const release = raw as Record<string, unknown>
  const latestVersion = normalizeVersion(release.tag_name)
  if (!latestVersion) return null

  const releaseUrl =
    typeof release.html_url === 'string' && isAllowedUpdateUrl(release.html_url)
      ? release.html_url
      : `${APP_REPO_URL}/releases`
  const releaseName =
    typeof release.name === 'string' && release.name.trim()
      ? release.name.trim()
      : typeof release.tag_name === 'string' && release.tag_name.trim()
        ? release.tag_name.trim()
        : undefined
  const releaseNotes = typeof release.body === 'string' ? release.body : undefined
  const publishedAt =
    typeof release.published_at === 'string'
      ? release.published_at
      : typeof release.created_at === 'string'
        ? release.created_at
        : undefined

  return {
    currentVersion,
    latestVersion,
    hasUpdate: isNewerVersion(latestVersion, currentVersion),
    releaseName,
    releaseNotes,
    releaseUrl,
    publishedAt,
    assets: mapAssets(release.assets),
    checkedAt
  }
}

/** 取 tags 响应里的第一个 tag_name（跳过结构异常项）。 */
function firstTagName(raw: unknown): string {
  if (!Array.isArray(raw)) return ''
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const name = (item as Record<string, unknown>).tag_name
    if (typeof name === 'string' && name.trim()) return name.trim()
  }
  return ''
}

/** 没有 Release、只能从 Git 标签判断时的 UpdateInfo。 */
function infoFromTag(
  tagName: string,
  latestVersion: string,
  currentVersion: string,
  checkedAt: number
): UpdateInfo {
  return {
    currentVersion,
    latestVersion,
    hasUpdate: isNewerVersion(latestVersion, currentVersion),
    releaseName: tagName,
    releaseNotes: '仓库暂未发布 Release，此版本来自 Git 标签。',
    releaseUrl: `${APP_REPO_URL}/releases/tag/${encodeURIComponent(tagName)}`,
    assets: [],
    checkedAt
  }
}

/** 仓库既没有 Release 也没有可用标签时的降级结果：明确告知没有发布版本。 */
function infoWithoutRelease(currentVersion: string, checkedAt: number): UpdateInfo {
  return {
    currentVersion,
    latestVersion: currentVersion,
    hasUpdate: false,
    releaseNotes: '仓库暂未发布 Release',
    releaseUrl: `${APP_REPO_URL}/releases`,
    assets: [],
    checkedAt
  }
}

/** 发起一次带 15 秒超时的 GitHub API GET，所有失败都转换成 FetchOutcome。 */
async function fetchJson(url: string): Promise<FetchOutcome> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: GITHUB_HEADERS,
      signal: controller.signal
    })
    if (!response.ok) {
      const hint =
        response.status === 403 ? '（可能触发 GitHub 速率限制，请稍后重试）' : ''
      return { ok: false, status: response.status, error: `HTTP ${response.status}${hint}` }
    }
    try {
      return { ok: true, data: (await response.json()) as unknown }
    } catch {
      return { ok: false, error: 'GitHub 返回内容不是合法 JSON' }
    }
  } catch (error) {
    return { ok: false, error: describeFetchError(error) }
  } finally {
    clearTimeout(timer)
  }
}

/** 缓存检查结果并同步 updateOpen 的默认地址。 */
function remember(info: UpdateInfo): IpcResult<UpdateInfo> {
  cache = { info, at: Date.now() }
  lastReleaseUrl = isAllowedUpdateUrl(info.releaseUrl)
    ? info.releaseUrl
    : `${APP_REPO_URL}/releases`
  return ok(info)
}

/** 读取未过期的缓存；force 检查与过期缓存都返回 null。 */
function cachedResult(): IpcResult<UpdateInfo> | null {
  if (!cache) return null
  if (Date.now() - cache.at >= CACHE_TTL_MS) return null
  if (cache.info.currentVersion !== currentAppVersion()) return null
  return ok(cache.info)
}

/** 真正执行检查：先 releases/latest，404 或没有可识别版本时降级到 tags。 */
async function performCheck(): Promise<IpcResult<UpdateInfo>> {
  const checkedAt = Date.now()
  const currentVersion = currentAppVersion()

  try {
    const latest = await fetchJson(RELEASE_LATEST_API)
    if (latest.ok) {
      const info = infoFromRelease(latest.data, currentVersion, checkedAt)
      if (info) {
        logInfo('检查更新完成', {
          currentVersion,
          latestVersion: info.latestVersion,
          hasUpdate: info.hasUpdate
        })
        return remember(info)
      }
      logWarn('releases/latest 没有可识别的版本标签，降级到 tags', { currentVersion })
    } else if (latest.status !== 404) {
      logWarn('获取最新 Release 失败', { status: latest.status, error: latest.error })
      return fail(`检查更新失败：${latest.error}`)
    }

    const tags = await fetchJson(TAGS_API)
    if (tags.ok) {
      const tagName = firstTagName(tags.data)
      const latestVersion = normalizeVersion(tagName)
      if (tagName && latestVersion) {
        const info = infoFromTag(tagName, latestVersion, currentVersion, checkedAt)
        logInfo('仓库没有 Release，已按 Git 标签检查更新', {
          currentVersion,
          latestVersion,
          hasUpdate: info.hasUpdate
        })
        return remember(info)
      }
      logWarn('仓库标签里没有合法版本号，按未发布 Release 处理', { currentVersion })
    } else {
      logWarn('获取仓库标签失败，按未发布 Release 处理', {
        status: tags.status,
        error: tags.error
      })
    }

    logInfo('仓库暂未发布 Release', { currentVersion })
    return remember(infoWithoutRelease(currentVersion, checkedAt))
  } catch (error) {
    const message = describeFetchError(error)
    logWarn('检查更新异常', { error: message })
    return fail(`检查更新失败：${message}`)
  }
}

/** 带缓存与并发合并的检查入口；force=true 绕过缓存但仍复用进行中的请求。 */
function checkUpdate(force: boolean): Promise<IpcResult<UpdateInfo>> {
  // 已有请求在跑时直接复用它：即使缓存还没过期，也优先拿到正在刷新的结果
  if (inflight) return inflight
  if (!force) {
    const cached = cachedResult()
    if (cached) return Promise.resolve(cached)
  }
  inflight = performCheck()
    .catch((error): IpcResult<UpdateInfo> => fail(`检查更新失败：${describeFetchError(error)}`))
    .finally(() => {
      inflight = null
    })
  return inflight
}

/** 最近一次下载完成的安装包：updateInstall 只接受这里记录的路径。 */
type VerifiedInstaller = UpdateDownloadResult & { sha256: string }
let downloadedPackage: VerifiedInstaller | null = null
let downloadInProgress = false
let installInProgress = false
let pendingInstall: VerifiedInstaller | null = null
let quitTimer: NodeJS.Timeout | undefined

export function cancelUpdateQuit(): void {
  if (!pendingInstall) return
  clearTimeout(quitTimer)
  downloadedPackage = pendingInstall
  pendingInstall = null
  installInProgress = false
}

// 仅在编辑器允许关闭、项目数据落盘后执行。NSIS 完成更新后负责启动新版。
export async function launchPendingUpdate(): Promise<void> {
  const pkg = pendingInstall
  if (!pkg) return
  pendingInstall = null
  clearTimeout(quitTimer)
  try {
    await startInstaller(pkg)
  } finally {
    installInProgress = false
  }
}

async function startInstaller(pkg: VerifiedInstaller): Promise<void> {
  if (!(await matchesInstallerDigest(pkg.path, pkg.size, pkg.sha256))) {
    throw new Error('安装包已改变，已停止更新')
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(pkg.path, ['--updated', '/S', '--force-run'], {
      detached: true, windowsHide: true, stdio: 'ignore', shell: false
    })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
  logInfo('已启动静默更新，安装完成后自动重启', { version: pkg.version })
}
let downloadDirectory: string | undefined

async function matchesInstallerDigest(path: string, size: number, expected: string): Promise<boolean> {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(path, { end: size })) {
    bytes += chunk.length
    hash.update(chunk)
  }
  return bytes === size && hash.digest('hex') === expected
}

async function fetchInstaller(url: string, headers: Record<string, string>, signal: AbortSignal) {
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (!isAllowedUpdateUrl(url)) throw new Error('安装包下载地址不安全，已取消')
    const response = await fetch(url, { headers, signal, redirect: 'manual' })
    if (![301, 302, 303, 307, 308].includes(response.status)) return response
    const location = response.headers.get('location')
    await response.body?.cancel()
    if (!location) break
    url = new URL(location, url).href
  }
  throw new Error('安装包下载重定向无效')
}

/** 使用内置公钥验证原始 payload，服务器返回的摘要不能单独授权安装。 */
async function verifyRelease(info: UpdateInfo, asset: UpdateAsset): Promise<void> {
  const manifest = info.assets.find(item => item.name === 'Lingxi-update.json')
  if (!manifest) throw new Error('缺少灵析发布签名清单，已停止更新')
  const limit = 8192
  if (!manifest.size || manifest.size > limit) throw new Error('发布签名清单大小不正确')
  const response = await fetchInstaller(manifest.url, {
    ...GITHUB_HEADERS, Accept: 'application/octet-stream'
  }, AbortSignal.timeout(REQUEST_TIMEOUT_MS))
  if (!response.ok || !response.body) throw new Error('无法获取发布签名清单')
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.length
      if (length > manifest.size) throw new Error('发布签名清单超出声明大小')
      chunks.push(Buffer.from(value))
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  if (length !== manifest.size) throw new Error('发布签名清单不完整')
  const signed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (typeof signed?.payload !== 'string' || typeof signed.signature !== 'string' ||
      !/^[A-Za-z0-9+/]{86}==$/.test(signed.signature) ||
      !verify(null, Buffer.from(signed.payload), publisher.pem, Buffer.from(signed.signature, 'base64'))) {
    throw new Error('灵析发布签名验证失败，已停止更新')
  }
  const data = JSON.parse(signed.payload)
  if (data?.product !== REPO_SLUG || data.version !== info.latestVersion ||
      data.name !== asset.name || data.name !== 'Lingxi-Setup-' + data.version + '.exe' ||
      data.size !== asset.size || data.sha256 !== asset.sha256) {
    throw new Error('安装包与签名清单不一致，已停止更新')
  }
}

/** 从 Release assets 中挑选 Windows 安装包：优先 Setup，其次任意 Lingxi exe。 */
function pickInstallerAsset(assets: UpdateAsset[]): UpdateAsset | null {
  const exes = assets.filter(
    (asset) => /\.exe$/i.test(asset.name) && !/\.blockmap$/i.test(asset.name)
  )
  return (
    exes.find((asset) => /setup/i.test(asset.name)) ??
    exes.find((asset) => /lingxi/i.test(asset.name)) ??
    exes[0] ??
    null
  )
}

/** 下载进度推送：窗口不存在时静默丢弃。 */
function sendProgress(progress: UpdateProgress): void {
  const win = getMainWindow()
  if (!win) return
  try {
    win.webContents.send(EVT.updateProgress, progress)
  } catch {
    /* 窗口正在关闭时忽略 */
  }
}

/** 把远程安装包流式写入临时目录，边下边报进度；支持断点续传。 */
async function downloadInstaller(
  asset: UpdateAsset & { size: number },
  destPath: string,
  version: string,
  startOffset: number
): Promise<void> {
  const controller = new AbortController()
  // 空闲超时：连续 2 分钟没有任何新数据才中止；慢速但仍在下载的连接不会被误杀。
  let lastActivity = Date.now()
  const idleTimer = setInterval(() => {
    if (Date.now() - lastActivity > 2 * 60 * 1000) controller.abort()
  }, 10_000)
  try {
    const headers: Record<string, string> = {
      'User-Agent': 'lingxi-updater',
      Accept: 'application/octet-stream'
    }
    if (startOffset > 0) headers.Range = `bytes=${startOffset}-`
    const response = await fetchInstaller(asset.url, headers, controller.signal)
    if (!response.ok || !response.body) throw new Error('下载安装包失败：HTTP ' + response.status)
    const append = startOffset > 0 && response.status === 206
    const total = asset.size
    const expectedRange = 'bytes ' + startOffset + '-' + (total - 1) + '/' + total
    if (response.status !== 200 && (!append || response.headers.get('content-range') !== expectedRange)) {
      if (startOffset > 0) rmSync(destPath, { force: true })
      throw new Error('安装包续传范围无效，请重试')
    }
    let received = append ? startOffset : 0
    let lastSentAt = 0
    let lastSentBytes = received
    const reader = response.body.getReader()
    async function* chunks(): AsyncGenerator<Uint8Array> {
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          lastActivity = Date.now()
          received += value.length
          if (received > total) throw new Error('安装包超过发布文件大小')
          yield value
          const now = Date.now()
          if (now - lastSentAt >= 200 || received - lastSentBytes >= 2 * 1024 * 1024) {
            lastSentAt = now
            lastSentBytes = received
            sendProgress({ version, received, total, percent: Math.min(99, Math.round(received / total * 100)) })
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined)
      }
    }
    await pipeline(chunks(), createWriteStream(destPath, { flags: append ? 'a' : 'w' }))
    if (received !== total) throw new Error('安装包下载不完整，请重试')
  } finally {
    clearInterval(idleTimer)
    controller.abort()
  }
}

/** 下载指定版本安装包；成功后记录路径供 updateInstall 使用。 */
async function downloadUpdate(versionArg: unknown): Promise<IpcResult<UpdateDownloadResult>> {
  const version = normalizeVersion(versionArg)
  if (!version) return fail('版本号格式不正确，无法下载更新')
  let info = cache && cache.info.latestVersion === version ? cache.info : null
  if (!info) {
    const checked = await checkUpdate(false)
    if (!checked.ok || !checked.data) return fail(checked.error || '检查更新失败')
    info = checked.data
  }
  if (!info.hasUpdate || info.latestVersion !== version) {
    return fail('当前没有可下载的新版本')
  }
  const asset = pickInstallerAsset(info.assets)
  if (!asset) return fail('该版本没有提供 Windows 安装包，请稍后重试')
  const { sha256, size } = asset
  if (!sha256 || !size) return fail('发布信息缺少安装包校验值或文件大小，已取消下载')
  await verifyRelease(info, asset)

  downloadDirectory ??= mkdtempSync(join(app.getPath('temp'), 'lingxi-update-'))
  const dir = join(downloadDirectory, version)
  mkdirSync(dir, { recursive: true })
  const fileName = basename(asset.name).replace(/[^\p{L}\p{N} ._()-]/gu, '_')
  const destPath = join(dir, fileName)
  const existingSize = existsSync(destPath) ? statSync(destPath).size : 0
  if (existingSize !== size || !(await matchesInstallerDigest(destPath, size, sha256))) {
    const offset = existingSize < size ? existingSize : 0
    await downloadInstaller({ ...asset, size }, destPath, version, offset)
    if (!(await matchesInstallerDigest(destPath, size, sha256))) {
      rmSync(destPath, { force: true })
      return fail('安装包 SHA-256 校验失败，请重新下载')
    }
  }
  const result: UpdateDownloadResult = { version, fileName, path: destPath, size }
  downloadedPackage = { ...result, sha256 }
  sendProgress({ version, received: size, total: size, percent: 100 })
  logInfo('更新包下载完成', { version, path: destPath, size })
  return ok(result)
}

/** 注册自动更新相关的 5 个 IPC 通道。 */
export function registerUpdateIpc(): void {
  // 检查最新版本：是否自动检查由渲染端读取设置后决定，主进程不主动弹窗
  handleIpc(
    CH.updateCheck,
    async (_e, args?: { force?: boolean }): Promise<IpcResult<UpdateInfo>> => {
      try {
        return await checkUpdate(args?.force === true)
      } catch (error) {
        return fail(`检查更新失败：${errorMessage(error)}`)
      }
    }
  )

  // 下载安装包：渲染端在发现新版本后自动调用，进度通过 EVT.updateProgress 推送
  handleIpc(
    CH.updateDownload,
    async (_e, args?: { version?: string }): Promise<IpcResult<UpdateDownloadResult>> => {
      if (downloadInProgress || installInProgress) return fail('正在处理更新，请稍后重试')
      downloadInProgress = true
      downloadedPackage = null
      try {
        return await downloadUpdate(args?.version)
      } catch (error) {
        return fail(`下载更新包失败：${errorMessage(error)}`)
      } finally {
        downloadInProgress = false
      }
    }
  )

  // 启动已下载的安装包并退出软件；只接受本进程记录过的路径
  handleIpc(CH.updateInstall, async (): Promise<IpcResult<null>> => {
    if (downloadInProgress || installInProgress) return fail('正在处理更新，请稍后重试')
    installInProgress = true
    try {
      const pkg = downloadedPackage
      if (!pkg || !existsSync(pkg.path)) return fail('安装包尚未下载完成，请重新检查更新')
      downloadedPackage = null
      if (!(await matchesInstallerDigest(pkg.path, pkg.size, pkg.sha256))) {
        rmSync(pkg.path, { force: true })
        return fail('安装包 SHA-256 校验失败，请重新下载')
      }
      if (process.platform !== 'win32') return fail('仅支持 Windows 安装版自动更新')
      pendingInstall = pkg
      quitTimer = setTimeout(() => app.quit(), 400)
      return ok(null)
    } catch (error) {
      return fail(`启动安装程序失败：${errorMessage(error)}`)
    } finally {
      if (!pendingInstall) installInProgress = false
    }
  })

  // 打开下载页：仅保留兼容通道，UI 不再跳转浏览器
  handleIpc(CH.updateOpen, async (_e, args?: { url?: string }): Promise<IpcResult<null>> => {
    try {
      const raw = typeof args?.url === 'string' ? args.url.trim() : ''
      const target = raw || lastReleaseUrl
      if (!isAllowedUpdateUrl(target)) {
        return fail('该更新链接不在允许范围内，已拒绝打开')
      }
      await shell.openExternal(target)
      return ok(null)
    } catch (error) {
      return fail(`打开下载链接失败：${errorMessage(error)}`)
    }
  })

  // 跳过指定版本：写入设置，下次启动不再提示（主进程不判断，渲染端比对）
  handleIpc(CH.updateSkip, async (_e, args?: { version?: string }): Promise<IpcResult<null>> => {
    try {
      const version = normalizeVersion(args?.version)
      if (!version) return fail('版本号格式不正确，无法跳过该版本')
      store.data.settings.skippedUpdateVersion = version
      store.save()
      logInfo('已跳过更新版本', { version })
      return ok(null)
    } catch (error) {
      return fail(`保存跳过版本失败：${errorMessage(error)}`)
    }
  })
}
