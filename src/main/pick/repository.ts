// 2026-12-03 · 1.0.0 摄影选片包：项目 / 配置 / 三轨数据 / 批次的公共读写层。
// 本文件只做「读数据库 + 轻校验 + 标准写法」，不注册 IPC，也不碰 UI。
// 所有来自渲染进程 / 选片包的值都按不可信处理：先归一化再落库。
import {withFinishes} from '@shared/workflow'
import { statSync } from 'fs'
import { store } from '@/store'
import { industryProfile } from '@shared/industry'
import { projectIndustry } from '@/industry/roles'
import { fileTypeOf } from '@shared/fileTypes'
import { canRetouch, inReviewOrder, retouchOrder } from '@shared/workflow'
import { canPickBrandImage } from '@shared/photoSource'
import { collapsePhotoPairs } from '@/photo/pairs'
import { resolveProjectFile } from '@/util/security'
import { sha256File } from '@/util/fileDigest'
import type {
  PhotoSession,
  PickDecisionSource,
  PickEntry,
  PickProjectConfig,
  PickRoundRecord,
  PickStatus,
  PickTracks,
  PickVerdictStrategy,
  Project,
  ProjectFile
} from '@shared/types'

/** 选片四态：客户端 / 本地轨 / 终选轨只认这四个值。 */
export const PICK_STATUSES: readonly PickStatus[] = ['selected', 'backup', 'rejected', 'unmarked']

/** 冲突裁决策略白名单（与 shared/industry 的 PickVerdictStrategy 一致）。 */
export const VERDICT_POLICIES: readonly PickVerdictStrategy[] = [
  'client-first',
  'studio-first',
  'take-high',
  'manual'
]

/** 客户备注 / 本地备注的最大长度（协议规定 500 字，超出截断并记 warning）。 */
export const PICK_NOTE_MAX = 500
/** 批量标记单次上限：防止渲染进程一次塞进几十万个 id 卡死主进程。 */
export const MAX_BULK_PICKS = 20000
/** 套餐额度 / 加片单价的取值范围（协议硬约束）。 */
export const PICK_COUNT_MAX = 100000
export const PICK_PRICE_MAX = 100000

/** 非常见的摄影原始格式：fileTypeOf 只覆盖 image 一组，RAW 需要额外扩充。 */
const EXTRA_PHOTO_EXTS = new Set([
  '.dng',
  '.cr2',
  '.cr3',
  '.crw',
  '.nef',
  '.nrw',
  '.arw',
  '.srf',
  '.sr2',
  '.raf',
  '.rw2',
  '.raw',
  '.orf',
  '.pef',
  '.srw',
  '.x3f',
  '.3fr',
  '.fff',
  '.iiq',
  '.rwl',
  '.mef',
  '.mos',
  '.k25',
  '.kdc',
  '.dcr',
  '.erf',
  '.heif',
  '.jxl'
])

/** 结果包装：与其它主进程模块保持一致。 */
export const ok = <T>(data: T): { ok: true; data: T } => ({ ok: true, data })
export const fail = (error: string): { ok: false; error: string } => ({ ok: false, error })
export const errText = (err: unknown, fallback = '操作失败'): string => {
  if (err instanceof Error && err.message.trim()) return err.message
  const text = String(err ?? '').trim()
  return text || fallback
}

// ---------------------------------------------------------------------
// 基础校验
// ---------------------------------------------------------------------

/** 数值夹取：非有限数回退默认值；整数位按 digits 四舍五入。 */
export function clampNumber(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
  digits = 0
): number {
  let num: unknown = value
  if (typeof num === 'string' && num.trim() !== '') num = Number(num)
  if (typeof num !== 'number' || !Number.isFinite(num)) return fallback
  const factor = 10 ** digits
  const rounded = Math.round(num * factor) / factor
  return Math.min(max, Math.max(min, rounded))
}

/** 清洗文本：去掉控制字符（保留换行 / 制表符）、trim、按长度截断。 */
export function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLength)
}

/** 归一化选片状态；非法值返回 null（由调用方决定是报错还是回落 unmarked）。 */
export function normalizePickStatus(value: unknown): PickStatus | null {
  return typeof value === 'string' && (PICK_STATUSES as readonly string[]).includes(value)
    ? (value as PickStatus)
    : null
}

/** 归一化选片状态；缺失 / 非法一律按 unmarked（协议默认值）。 */
export function statusOrUnmarked(value: unknown): PickStatus {
  return normalizePickStatus(value) ?? 'unmarked'
}

/** 归一化裁决策略；非法值返回 null。 */
export function normalizeVerdictPolicy(value: unknown): PickVerdictStrategy | null {
  return typeof value === 'string' && (VERDICT_POLICIES as readonly string[]).includes(value)
    ? (value as PickVerdictStrategy)
    : null
}

/** 两条意见是否等价（状态 + 备注；备注缺省与空串等价）。 */
export function sameEntry(
  left: { status?: unknown; note?: unknown } | undefined,
  right: { status?: unknown; note?: unknown } | undefined
): boolean {
  if (!left || !right) return false
  const leftNote = cleanText(left.note, PICK_NOTE_MAX)
  const rightNote = cleanText(right.note, PICK_NOTE_MAX)
  return statusOrUnmarked(left.status) === statusOrUnmarked(right.status) && leftNote === rightNote
}

// ---------------------------------------------------------------------
// 项目 / 文件
// ---------------------------------------------------------------------

/** 取项目；不存在时抛中文错误（所有选片通道的第一步）。 */
export function findProject(projectId: unknown): Project {
  if (typeof projectId !== 'string' || !projectId.trim()) throw new Error('项目 id 无效')
  const project = store.data.projects.find((item) => item.id === projectId)
  if (!project) throw new Error('项目不存在或已被删除')
  return project
}

export function findProjectOrNull(projectId: unknown): Project | null {
  if (typeof projectId !== 'string' || !projectId) return null
  return store.data.projects.find((item) => item.id === projectId) ?? null
}

/** 项目源文件根目录；目录缺失时抛可操作的中文错误。 */
export function projectRootOf(project: Project): string {
  const root = (project.rootPath ?? '').trim()
  if (!root) throw new Error('项目还没有设置源文件目录')
  let isDir = false
  try {
    isDir = statSync(root).isDirectory()
  } catch {
    isDir = false
  }
  if (!isDir) throw new Error('项目源文件目录不存在，请确认磁盘 / 移动硬盘已连接')
  return root
}

/** 文件绝对路径：必须落在项目根内（越界 / 符号链接跳出直接抛错）。 */
export function absOf(file: ProjectFile, projectRoot?: string): string {
  const root = projectRoot ?? store.getProjectRoot(file.projectId)
  if (!root) throw new Error('项目目录不存在')
  const abs = resolveProjectFile(root, file.relativePath)
  if (!abs) throw new Error('文件路径不在项目目录内')
  return abs
}

/** 是否摄影照片（图片分组或常见 RAW 扩展名）。 */
export function isPhotoFile(file: ProjectFile): boolean {
  const group = fileTypeOf(file.ext)
  if (group.key === 'image' || group.key === 'raw') return true
  const ext = (file.ext ?? '').trim().toLowerCase()
  return EXTRA_PHOTO_EXTS.has(ext.startsWith('.') ? ext : `.${ext}`)
}

/** 相对路径自然排序：IMG_2 排在 IMG_10 前面。 */
export function compareByPath(a: ProjectFile, b: ProjectFile): number {
  return a.relativePath.localeCompare(b.relativePath, 'zh-CN', { numeric: true, sensitivity: 'base' })
}

/** 摄影模式折叠同名 RAW + JPG。品牌文件库可分别勾选，必须保留各自的 id。 */
export function photoFilesOf(projectId: string, sessionId?: string): ProjectFile[] {
  const photography = projectIndustry(projectId) === 'photo'
  const files = store.data.files
    .filter((file) => file.projectId === projectId && (photography ? isPhotoFile(file) : canPickBrandImage(file)))
    .filter((file) => !sessionId || file.sessionId === sessionId)
    .sort(compareByPath)
  return photography ? withFinishes(collapsePhotoPairs(files.filter(f=>!f.generatedPhoto)),store.data.files) : files
}

/** 文件库明确勾选的原件可以直接修图，不读取或改变选片标记。 */
export function libraryRetouchOrder(projectId: string, order: string[]): string[] {
  const rows = inReviewOrder(store.data.files.filter(f => f.projectId === projectId), order)
  if (!order.length || new Set(order).size !== order.length || rows.length !== order.length ||
      rows.some(f => f.offline || !canRetouch(f.ext))) throw Error('所选图片已变化，请刷新文件库后重试')
  return order
}

/** 只接受当前项目中仍然终选的列表项。摄影项目的选中状态记在 JPG 上，修图交给配对原片。 */
export function resolveRetouchOrder(projectId: string, order: string[]): string[] {
  const rows = inReviewOrder(photoFilesOf(projectId), order)
  if (!order.length || new Set(order).size !== order.length || retouchOrder(rows).length !== order.length) {
    throw Error('选片状态已变化，请刷新图片管理后重试')
  }
  if (projectIndustry(projectId) !== 'photo') return order
  const raw = new Set(store.data.files.filter(f =>
    f.projectId === projectId && !f.offline && fileTypeOf(f.ext).key === 'raw').map(f => f.id))
  return rows.map(f => f.companionFileId && raw.has(f.companionFileId) ? f.companionFileId : f.id)
}

/** 场次列表：优先项目里已重建的 sessions，缺失时按文件的 sessionId 现场归并。 */
export function sessionsOf(project: Project, files: ProjectFile[]): PhotoSession[] {
  if (Array.isArray(project.sessions) && project.sessions.length > 0) {
    return project.sessions.map((session) => ({ ...session }))
  }
  const out: PhotoSession[] = []
  const seen = new Set<string>()
  for (const file of files) {
    const id = file.sessionId
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, name: id, createdAt: file.mtime || 0 })
  }
  return out
}

/** 项目内 sessionId → 场次名；用于 manifest.groups 与导入预览展示。 */
export function sessionNameMap(project: Project): Map<string, string> {
  const map = new Map<string, string>()
  for (const session of project.sessions ?? []) {
    if (typeof session?.id === 'string' && session.id) map.set(session.id, session.name || session.id)
  }
  return map
}

// ---------------------------------------------------------------------
// 选片配置（行业 / 设置默认 + 项目覆盖）
// ---------------------------------------------------------------------

/** 字符串字段长度上限。 */
const CONFIG_TEXT_LIMITS: Record<'currency' | 'studioName' | 'contact' | 'watermarkText' | 'deadline' | 'message', number> = {
  currency: 8,
  studioName: 80,
  contact: 120,
  watermarkText: 80,
  deadline: 20,
  message: 500
}

/** 项目默认选片配置：行业策略 + 应用设置里的工作室 / 额度默认值。 */
export function defaultPickConfig(projectId: string): PickProjectConfig {
  const settings = store.data.settings
  const profile = industryProfile(projectIndustry(projectId))
  return {
    verdictPolicy: profile.pickDefaults?.verdictPolicy ?? 'client-first',
    includedCount: clampNumber(settings.photoQuotaIncluded, 0, PICK_COUNT_MAX, 30),
    extraPrice: clampNumber(settings.photoExtraPrice, 0, PICK_PRICE_MAX, 80, 2),
    currency: 'CNY',
    studioName: cleanText(settings.photoStudioName, CONFIG_TEXT_LIMITS.studioName),
    contact: cleanText(settings.photoContact, CONFIG_TEXT_LIMITS.contact),
    watermarkText: cleanText(settings.photoWatermarkText, CONFIG_TEXT_LIMITS.watermarkText)
  }
}

/** 宽松规整已落库的配置：坏字段丢弃而不是抛错（保证存量数据能打开选片台）。 */
function mergeStoredConfig(base: PickProjectConfig, saved: unknown): PickProjectConfig {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return base
  const raw = saved as Record<string, unknown>
  const out: PickProjectConfig = { ...base }
  const policy = normalizeVerdictPolicy(raw.verdictPolicy)
  if (policy) out.verdictPolicy = policy
  if (raw.includedCount !== undefined) {
    out.includedCount = clampNumber(raw.includedCount, 0, PICK_COUNT_MAX, base.includedCount ?? 30)
  }
  if (raw.extraPrice !== undefined) {
    out.extraPrice = clampNumber(raw.extraPrice, 0, PICK_PRICE_MAX, base.extraPrice ?? 80, 2)
  }
  for (const key of ['currency', 'studioName', 'contact', 'watermarkText', 'deadline', 'message'] as const) {
    if (raw[key] !== undefined) out[key] = cleanText(raw[key], CONFIG_TEXT_LIMITS[key])
  }
  return out
}

/** 项目最终配置 = 默认值 + 项目覆盖。 */
export function projectPickConfig(projectId: string): PickProjectConfig {
  const base = defaultPickConfig(projectId)
  const project = findProjectOrNull(projectId)
  return mergeStoredConfig(base, project?.pickConfig)
}

/** 项目最终采用的裁决策略：配置 > 行业默认 > client-first。 */
export function verdictPolicyOf(projectId: string): PickVerdictStrategy {
  return projectPickConfig(projectId).verdictPolicy ?? 'client-first'
}

/**
 * 白名单 + 夹取地规整「保存配置」入参，只保留调用方真的提交了的字段。
 * 非对象 / 非法策略直接抛中文错误；数值越界按协议夹取而不是报错。
 */
export function sanitizeConfigPatch(raw: unknown, base: PickProjectConfig): PickProjectConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('选片配置格式不正确')
  const input = raw as Record<string, unknown>
  const out: PickProjectConfig = {}
  if ('verdictPolicy' in input) {
    const value = input.verdictPolicy
    if (value === undefined || value === null || value === '') {
      out.verdictPolicy = base.verdictPolicy ?? 'client-first'
    } else {
      const policy = normalizeVerdictPolicy(value)
      if (!policy) throw new Error('选片裁决策略不合法')
      out.verdictPolicy = policy
    }
  }
  if ('includedCount' in input) {
    out.includedCount = clampNumber(input.includedCount, 0, PICK_COUNT_MAX, base.includedCount ?? 30)
  }
  if ('extraPrice' in input) {
    out.extraPrice = clampNumber(input.extraPrice, 0, PICK_PRICE_MAX, base.extraPrice ?? 80, 2)
  }
  for (const key of ['currency', 'studioName', 'contact', 'watermarkText', 'deadline', 'message'] as const) {
    if (!(key in input)) continue
    const text = cleanText(input[key], CONFIG_TEXT_LIMITS[key])
    out[key] = key === 'deadline' && text && !/^\d{4}-\d{2}-\d{2}$/.test(text) ? '' : text
  }
  return out
}

/** 保存项目选片配置（只写入提交过的字段，其余继续沿用默认值）。 */
export function savePickConfig(projectId: unknown, raw: unknown): PickProjectConfig {
  const project = findProject(projectId)
  const base = defaultPickConfig(project.id)
  const patch = sanitizeConfigPatch(raw, base)
  project.pickConfig = patch
  store.save()
  return projectPickConfig(project.id)
}

// ---------------------------------------------------------------------
// 三轨数据
// ---------------------------------------------------------------------

/** 本地轨写入：同步 pickNote；没有客户轨或客户轨与本地一致时同步终选轨。 */
export function applyLocalPick(file: ProjectFile, status: PickStatus, noteInput?: string): void {
  const now = Date.now()
  const picks: PickTracks = file.picks ? { ...file.picks } : {}
  // 传了备注就以传入值为准（空串 = 清空）；没传则沿用已有的本地备注，避免批量标记抹掉备注
  const note = noteInput === undefined ? (file.pickNote ?? '') : cleanText(noteInput, PICK_NOTE_MAX)
  const local: PickEntry = { status, updatedAt: now }
  if (note) local.note = note
  picks.local = local
  if (!picks.client || sameEntry(picks.client, local)) {
    picks.effective = { ...local, source: 'local', decidedAt: now }
  }
  file.picks = picks
  file.pickNote = note || undefined
}

/** 写入客户轨（客户回传结果）：不动本地轨，只按裁决结果决定终选轨。 */
export function writeClientTrack(
  file: ProjectFile,
  entry: PickEntry,
  round: number,
  packageId: string
): void {
  const picks: PickTracks = file.picks ? { ...file.picks } : {}
  const client: PickEntry = { status: entry.status, updatedAt: entry.updatedAt || Date.now(), round, packageId }
  const note = cleanText(entry.note, PICK_NOTE_MAX)
  if (note) client.note = note
  picks.client = client
  file.picks = picks
}

/** 写终选轨；status 为 null 表示清空终选（reset：都不要，重裁）。 */
export function writeEffective(
  file: ProjectFile,
  entry: PickEntry | null,
  source: PickDecisionSource
): void {
  const picks: PickTracks = file.picks ? { ...file.picks } : {}
  if (!entry) {
    delete picks.effective
    file.picks = picks
    return
  }
  const now = Date.now()
  const effective: PickEntry & { source?: PickDecisionSource; decidedAt?: number } = {
    status: entry.status,
    updatedAt: entry.updatedAt || now,
    source,
    decidedAt: now
  }
  const note = cleanText(entry.note, PICK_NOTE_MAX)
  if (note) effective.note = note
  picks.effective = effective
  file.picks = picks
}

/** 有效状态的来源：终选轨优先，没有终选时回落到本地轨（与选片台展示一致）。 */
export function effectiveStatusOf(file: ProjectFile): PickStatus {
  return statusOrUnmarked(file.picks?.effective?.status ?? file.picks?.local?.status)
}

export interface PickSummaryCounts {
  selected: number
  backup: number
  rejected: number
  unmarked: number
}

/** 统计一组状态的分布。 */
export function summarizeStatuses(statuses: Iterable<PickStatus>): PickSummaryCounts {
  const out: PickSummaryCounts = { selected: 0, backup: 0, rejected: 0, unmarked: 0 }
  for (const status of statuses) out[status] += 1
  return out
}

/** 统计一组文件的本地轨（导出批次 summary 用）。 */
export function summarizeLocalPicks(files: Iterable<ProjectFile>): PickSummaryCounts {
  const list: PickStatus[] = []
  for (const file of files) list.push(statusOrUnmarked(file.picks?.local?.status))
  return summarizeStatuses(list)
}

// ---------------------------------------------------------------------
// 批次（PickRoundRecord）
// ---------------------------------------------------------------------

/** 某项目的全部批次：导出时间倒序（同一时间按轮次倒序）。 */
export function roundsOf(projectId: string): PickRoundRecord[] {
  return store.data.pickRounds
    .filter((round) => round && round.projectId === projectId)
    .sort((a, b) => (b.exportedAt || 0) - (a.exportedAt || 0) || (b.round || 0) - (a.round || 0))
}

/** 该项目下一个轮次号 = 已有最大轮次 + 1。 */
export function nextRoundNo(projectId: string): number {
  let max = 0
  for (const round of store.data.pickRounds) {
    if (round?.projectId !== projectId) continue
    if (typeof round.round === 'number' && round.round > max) max = round.round
  }
  return max + 1
}

export function roundByPackageId(packageId: string): PickRoundRecord | undefined {
  return store.data.pickRounds.find((round) => round?.packageId === packageId)
}

// ---------------------------------------------------------------------
// 原图摘要
// ---------------------------------------------------------------------

/** 摘要缓存：key 含磁盘上的真实 size/mtime，文件一改就失效。 */
const digestCache = new Map<string, string>()
const DIGEST_CACHE_LIMIT = 20000

/**
 * 计算原图 sha256（带缓存）。返回带 `sha256:` 前缀的协议格式。
 * 文件不存在 / 越界会抛中文错误，由调用方转成 skipped 或 warning。
 */
export function originalDigest(file: ProjectFile): string {
  const abs = absOf(file)
  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(abs)
  } catch {
    throw new Error('原图不存在或已被移动')
  }
  if (!stat.isFile()) throw new Error('原图路径不是文件')
  const key = `${file.id}|${stat.size}|${stat.mtimeMs}`
  const cached = digestCache.get(key)
  if (cached) return cached
  const digest = `sha256:${sha256File(abs)}`
  if (digestCache.size >= DIGEST_CACHE_LIMIT) digestCache.clear()
  digestCache.set(key, digest)
  return digest
}

/** 只接受 `sha256:<64hex>` 形式的摘要；其它值视为「包内没有可用摘要」。 */
export function isProtocolDigest(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/i.test(value)
}

// ---------------------------------------------------------------------
// 导出路径授权（对话框确认的路径白名单）
// ---------------------------------------------------------------------

/** 最近一次由「选择保存位置」对话框确认的 zip 路径；其它任意路径一律拒绝。 */
let confirmedExportTarget: string | null = null

/** 路径比较键：Windows 下大小写不敏感。 */
export function pathKey(target: string): string {
  const normalized = target.replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function rememberExportTarget(target: string): void {
  confirmedExportTarget = target
}

export function isConfirmedExportTarget(target: string): boolean {
  return confirmedExportTarget !== null && pathKey(confirmedExportTarget) === pathKey(target)
}
