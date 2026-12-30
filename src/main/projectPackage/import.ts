// 2026-12-07 · 1.2.0 项目包导入：把拖入的 zip 还原成一个全新的项目。
// 安全边界：
// 1. 先识别清单，再对全部条目做路径 / 符号链接 / 体积校验，全部通过后才落盘；
// 2. 所有 JSON 都是不可信数据：逐字段清洗，数组长度受限，未知引用一律丢弃；
// 3. 落盘目标必须位于项目根 / versions / canvas / brand 对应根目录内；
// 4. 任何一步失败都删除新建的项目目录与数据子目录，不留下半成品。
import {
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync
} from 'fs'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'path'
import { Transform } from 'stream'
import { pipeline } from 'stream/promises'
import { nanoid } from 'nanoid'
import type { UnzipFile } from 'unzipper'
import { openZipFile, readZipEntry } from '@/util/zipEntry'
import { CATEGORY_MODES } from '@shared/types'
import { resolveIndustry } from '@shared/industry'
import type {
  BrandAsset,
  BrandAssetVersion,
  BrandLibrary,
  BrandReference,
  CanvasAsset,
  CanvasBoard,
  CanvasNode,
  Category,
  FileGroup,
  FileVersion,
  Label,
  PhotoSession,
  PickProjectConfig,
  Project,
  ProjectDirectory,
  ProjectFile,
  ProjectPackageCounts,
  ProjectPackageImportResult,
  Quotation,
  QuotationFileLink,
  QuotationRow
} from '@shared/types'
import type { Customer, CustomerOrder, OrderLine, OrderReceipt } from '@shared/accounting'
import { getDefaultProjectBaseDir } from '@/config'
import { mergeImportedBrandLibrary } from '@/brand'
import { recomputeAllFinalFlags } from '@/industry/roles'
import { store } from '@/store'
import { isPathInside, validateProjectRoot } from '@/util/security'
import {
  MANIFEST_FILE,
  PACKAGE_FORMAT,
  PACKAGE_FORMAT_VERSION,
  PACKAGE_PATHS,
  emptyCounts,
  normalizeZipEntry,
  stripPackagePrefix,
  uniqueProjectFolder
} from './shared'

const MB = 1024 * 1024
/** 压缩包体积上限：100GB。 */
const MAX_ZIP_BYTES = 100 * 1024 * MB
/** 条目数上限。 */
const MAX_ENTRIES = 200_000
/** 单个条目解压后的上限：50GB。 */
const MAX_ENTRY_BYTES = 50 * 1024 * MB
/** 全部条目解压后的上限：100GB。 */
const MAX_TOTAL_BYTES = 100 * 1024 * MB
/** 业务数组长度上限（文件 / 版本 / 分类 / 组 / 目录 / 报价 / 订单 / 客户等）。 */
const MAX_LIST = 200_000
/** 画布节点 / 素材数量上限。 */
const MAX_CANVAS_ITEMS = 20_000
/** 返回给渲染进程的警告条数上限，避免超大包把提示列表撑爆。 */
const MAX_WARNINGS = 200

/** 各类 JSON 条目单独的大小上限（按项目包布局固定）。 */
const JSON_LIMIT = {
  manifest: 1 * MB,
  project: 2 * MB,
  files: 200 * MB,
  versions: 100 * MB,
  categories: 20 * MB,
  labels: 20 * MB,
  groups: 20 * MB,
  directories: 20 * MB,
  quotations: 50 * MB,
  brand: 20 * MB,
  accounting: 50 * MB,
  canvasBoard: 50 * MB
} as const

/** 旧 id → 新 id 的完整映射表。 */
interface IdMaps {
  files: Map<string, string>
  versions: Map<string, string>
  categories: Map<string, string>
  labels: Map<string, string>
  groups: Map<string, string>
  quotations: Map<string, string>
  rows: Map<string, string>
  orders: Map<string, string>
  lines: Map<string, string>
  customers: Map<string, string>
  brandAssets: Map<string, string>
}

/** 清单解析结果：只保留识别 / 版本校验需要的字段。 */
interface PackageManifest {
  projectId: string
  industry: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown, max = 400): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function nonNegative(value: unknown, fallback = 0): number {
  const number = finite(value, fallback)
  return number >= 0 ? number : fallback
}

function integer(value: unknown, fallback: number): number {
  return Math.trunc(finite(value, fallback))
}

/** 项目 / 素材内的相对路径：拒绝绝对路径、盘符、UNC、反斜杠与 `..`。 */
function safeRelative(value: unknown, max = 4096): string | null {
  if (typeof value !== 'string') return null
  const raw = value.trim().slice(0, max).replace(/\\/g, '/')
  if (!raw || raw.includes('\u0000') || isAbsolute(raw)) return null
  if (/^[A-Za-z]:/.test(raw) || raw.startsWith('//')) return null
  const parts = raw.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null
  return parts.join('/')
}

/** 字符串数组清洗：去空、去重、限长。 */
function stringList(value: unknown, max = 1000): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: string[] = []
  for (const item of value.slice(0, max)) {
    if (typeof item !== 'string') continue
    const textValue = item.trim()
    if (!textValue || result.includes(textValue)) continue
    result.push(textValue)
  }
  return result.length ? result : undefined
}

/** 按 old→new 映射改写 id 数组；未知引用丢弃。 */
function mapIds(value: unknown, map: Map<string, string>, limit = 5000): string[] {
  if (!Array.isArray(value)) return []
  const result: string[] = []
  for (const item of value.slice(0, limit)) {
    if (typeof item !== 'string') continue
    const mapped = map.get(item)
    if (!mapped || result.includes(mapped)) continue
    result.push(mapped)
  }
  return result
}

/** 只保留已成功入库的新 id，避免指向被丢弃的记录。 */
function filterKnownIds(values: unknown, map: Map<string, string>, allowed: Set<string>, limit = 5000): string[] {
  if (!Array.isArray(values)) return []
  const result: string[] = []
  for (const item of values.slice(0, limit)) {
    if (typeof item !== 'string') continue
    const mapped = map.get(item)
    if (!mapped || !allowed.has(mapped) || result.includes(mapped)) continue
    result.push(mapped)
  }
  return result
}

/** 归一化标注色值；非法值回退默认蓝。 */
function normalizeColor(value: unknown): string {
  const color = text(value, 20)
  return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(color) ? color : '#1677ff'
}

/** 路径比较键：Windows 下大小写不敏感。 */
function pathKey(target: string): string {
  const absolute = resolve(target)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/** 同一目录（realpath 后仍在原目录）判断。 */
function sameDir(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b)
}

/** 校验入参 `{ zipPath }`：绝对路径、存在、普通文件、非符号链接、.zip、大小上限、realpath 不换目录。 */
function validateZipPath(raw: unknown): string {
  const args = isRecord(raw) ? raw : {}
  const input = typeof args.zipPath === 'string' ? args.zipPath.trim() : ''
  if (!input) throw new Error('项目包路径不能为空')
  if (input.includes('\u0000')) throw new Error('项目包路径不合法')
  if (!isAbsolute(input)) throw new Error('项目包路径必须是绝对路径')
  const absolute = resolve(input)
  if (!existsSync(absolute)) throw new Error('项目包文件不存在')
  let stats
  try {
    stats = lstatSync(absolute)
  } catch {
    throw new Error('项目包文件不可访问')
  }
  if (stats.isSymbolicLink()) throw new Error('项目包不能是符号链接')
  if (!stats.isFile()) throw new Error('项目包必须是普通文件')
  if (extname(absolute).toLowerCase() !== '.zip') throw new Error('项目包必须是 .zip 文件')
  if (stats.size > MAX_ZIP_BYTES) throw new Error('项目包超过 100GB 上限，无法导入')
  let real: string
  try {
    real = realpathSync.native(absolute)
  } catch {
    throw new Error('项目包真实路径无法解析')
  }
  if (!sameDir(dirname(real), dirname(absolute))) {
    throw new Error('项目包路径经过符号链接或目录联接，已拒绝导入')
  }
  return absolute
}

/** 判断 zip 条目的 Unix mode 是否表示符号链接。 */
function isSymlinkEntry(entry: UnzipFile): boolean {
  const attributes = typeof entry.externalFileAttributes === 'number' ? entry.externalFileAttributes : 0
  const mode = (attributes >>> 16) & 0o170000
  return mode === 0o120000
}

/** 读取 JSON 条目：先按声明大小拦截，再校验实际字节数与 JSON 语法。 */
async function readJsonEntry(entry: UnzipFile, label: string, maxBytes: number): Promise<unknown> {
  const declared = finite(entry.uncompressedSize, 0)
  if (declared > maxBytes) throw new Error(`${label}超过 ${Math.round(maxBytes / MB)}MB 上限`)
  if (declared > MAX_ENTRY_BYTES) throw new Error(`${label}超过单条目 50GB 上限`)
  let buffer: Buffer
  try {
    buffer = await readZipEntry(entry, maxBytes)
  } catch {
    throw new Error(`读取${label}失败，项目包可能已损坏`)
  }
  const content = buffer.toString('utf8').replace(/^\uFEFF/, '').trim()
  if (!content) throw new Error(`${label}内容为空`)
  try {
    return JSON.parse(content) as unknown
  } catch {
    throw new Error(`${label}不是合法的 JSON`)
  }
}

/** 读取“数组型”JSON 条目；条目缺失时返回空数组。 */
async function readArrayEntry(
  entries: Map<string, UnzipFile>,
  entryPath: string,
  label: string,
  maxBytes: number,
  maxItems = MAX_LIST
): Promise<unknown[]> {
  const entry = entries.get(entryPath)
  if (!entry) return []
  const value = await readJsonEntry(entry, label, maxBytes)
  if (!Array.isArray(value)) throw new Error(`${label}格式不正确`)
  if (value.length > maxItems) throw new Error(`${label}数量超过上限（${maxItems}）`)
  return value
}

/** 读取“对象型”JSON 条目；条目缺失返回 null。 */
async function readObjectEntry(
  entries: Map<string, UnzipFile>,
  entryPath: string,
  label: string,
  maxBytes: number
): Promise<Record<string, unknown> | null> {
  const entry = entries.get(entryPath)
  if (!entry) return null
  const value = await readJsonEntry(entry, label, maxBytes)
  if (!isRecord(value)) throw new Error(`${label}格式不正确`)
  return value
}

/** 校验全部条目并建立“包内路径 → 条目”的索引；任何非法条目都拒绝整包。 */
function collectEntries(rawFiles: UnzipFile[], warnings: string[]): Map<string, UnzipFile> {
  if (rawFiles.length > MAX_ENTRIES) throw new Error('项目包条目数量超过 20 万，已拒绝导入')
  const entries = new Map<string, UnzipFile>()
  let totalBytes = 0
  for (const entry of rawFiles) {
    if (!entry || typeof entry.path !== 'string') throw new Error('项目包条目信息不完整，已拒绝导入')
    const isDirectory = entry.type === 'Directory'
    // 目录条目带尾部斜杠：去掉后再走同一套归一化校验。
    const candidate = isDirectory ? entry.path.replace(/\/+$/, '') : entry.path
    const name = normalizeZipEntry(candidate)
    if (!name) throw new Error('项目包包含非法路径条目，已拒绝导入')
    if (isDirectory) continue
    if (isSymlinkEntry(entry)) throw new Error(`项目包包含符号链接条目（${name}），已拒绝导入`)
    const size = finite(entry.uncompressedSize, Number.NaN)
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`项目包条目大小信息异常：${name}`)
    if (size > MAX_ENTRY_BYTES) throw new Error(`项目包条目解压后超过 50GB：${name}`)
    totalBytes += size
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error('项目包解压后总大小超过 100GB，已拒绝导入')
    if (entries.has(name)) warnings.push(`项目包存在重复条目，已使用最后一个：${name}`)
    entries.set(name, entry)
  }
  return entries
}

/** 解析并校验清单；格式或版本不符时抛中文错误。 */
async function readManifest(entries: Map<string, UnzipFile>): Promise<PackageManifest> {
  const entry = entries.get(MANIFEST_FILE)
  if (!entry) throw new Error('不是有效的灵析项目包')
  let value: unknown
  try {
    value = await readJsonEntry(entry, '项目清单', JSON_LIMIT.manifest)
  } catch {
    throw new Error('不是有效的灵析项目包')
  }
  if (!isRecord(value) || value.format !== PACKAGE_FORMAT) {
    throw new Error('不是有效的灵析项目包')
  }
  const formatVersion = Number(value.formatVersion)
  if (!Number.isInteger(formatVersion) || formatVersion < 1) {
    throw new Error('不是有效的灵析项目包')
  }
  if (formatVersion > PACKAGE_FORMAT_VERSION) {
    throw new Error('项目包版本过高，请升级灵析管理')
  }
  const project = isRecord(value.project) ? value.project : {}
  return {
    projectId: text(project.id, 200),
    industry: project.industry
  }
}

/** 暴露一个在外部只读的映射表构造器（内部使用）。 */
function createMaps(): IdMaps {
  return {
    files: new Map(),
    versions: new Map(),
    categories: new Map(),
    labels: new Map(),
    groups: new Map(),
    quotations: new Map(),
    rows: new Map(),
    orders: new Map(),
    lines: new Map(),
    customers: new Map(),
    brandAssets: new Map()
  }
}

/** 为一组记录的 id 生成新 id（同名 / 重复 id 只生成一次）。 */
function assignIds(list: unknown[], kind: string, map: Map<string, string>, warnings: string[]): void {
  for (const raw of list) {
    if (!isRecord(raw)) continue
    const oldId = text(raw.id, 200)
    if (!oldId) continue
    if (map.has(oldId)) {
      warnings.push(`${kind}存在重复 id，已忽略后出现的记录`)
      continue
    }
    map.set(oldId, nanoid())
  }
}

/** 标注：同名复用现有 id，没有同名才新建。 */
function planLabels(list: unknown[], warnings: string[]): { created: Label[]; map: Map<string, string> } {
  const byName = new Map<string, Label>()
  for (const label of store.data.labels) {
    if (!byName.has(label.name)) byName.set(label.name, label)
  }
  let nextOrder = store.data.labels.reduce((max, label) => Math.max(max, finite(label.order, -1)), -1) + 1
  const created: Label[] = []
  const map = new Map<string, string>()
  for (const raw of list) {
    if (!isRecord(raw)) continue
    const name = text(raw.name, 120)
    if (!name) continue
    const oldId = text(raw.id, 200)
    const existing = byName.get(name)
    if (existing) {
      if (oldId && !map.has(oldId)) map.set(oldId, existing.id)
      continue
    }
    const label: Label = {
      id: nanoid(),
      name,
      color: normalizeColor(raw.color),
      kind: raw.kind === 'system' ? 'system' : 'custom',
      order: integer(raw.order, nextOrder)
    }
    nextOrder = Math.max(nextOrder, label.order) + 1
    const description = text(raw.description, 500)
    if (description) label.description = description
    created.push(label)
    byName.set(name, label)
    if (oldId) map.set(oldId, label.id)
  }
  if (created.length > 0) warnings.push(`新建了 ${created.length} 个标注`)
  return { created, map }
}

/** 构造新项目对象：保留 sessions / pickConfig，其余字段逐项清洗。 */
function buildProject(
  raw: Record<string, unknown>,
  manifest: PackageManifest,
  rootPath: string,
  now: number
): Project {
  const name = text(raw.name, 200) || '导入的项目'
  const createdAt = finite(raw.createdAt, now)
  const updatedAt = finite(raw.updatedAt, createdAt)
  const project: Project = {
    id: nanoid(),
    name,
    rootPath,
    createdAt,
    updatedAt,
    industry: resolveIndustry(raw.industry ?? manifest.industry)
  }
  const mode = CATEGORY_MODES.find((key) => key === raw.categoryMode)
  if (mode) project.categoryMode = mode
  const description = text(raw.description, 2000)
  if (description) project.description = description
  const sessions = sanitizeSessions(raw.sessions)
  if (sessions) project.sessions = sessions
  const pickConfig = sanitizePickConfig(raw.pickConfig)
  if (pickConfig) project.pickConfig = pickConfig
  return project
}

/** 拍摄场次：只保留结构完整的基本字段。 */
function sanitizeSessions(value: unknown): PhotoSession[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: PhotoSession[] = []
  for (const item of value.slice(0, MAX_LIST)) {
    if (!isRecord(item)) continue
    const id = text(item.id, 200)
    const name = text(item.name, 200)
    if (!id || !name) continue
    const session: PhotoSession = { id, name, createdAt: finite(item.createdAt, Date.now()) }
    if (typeof item.startAt === 'number' && Number.isFinite(item.startAt)) session.startAt = item.startAt
    if (typeof item.endAt === 'number' && Number.isFinite(item.endAt)) session.endAt = item.endAt
    const folder = text(item.folder, 1000)
    if (folder) session.folder = folder
    const sourceFolders = stringList(item.sourceFolders, 100)
    if (sourceFolders) session.sourceFolders = sourceFolders
    result.push(session)
  }
  return result.length ? result : undefined
}

/** 选片配置：只接受已知字段，值类型不符就丢弃。 */
function sanitizePickConfig(value: unknown): PickProjectConfig | undefined {
  if (!isRecord(value)) return undefined
  const result: PickProjectConfig = {}
  const policy = value.verdictPolicy
  if (policy === 'client-first' || policy === 'studio-first' || policy === 'take-high' || policy === 'manual') {
    result.verdictPolicy = policy
  }
  if (typeof value.includedCount === 'number' && Number.isFinite(value.includedCount)) {
    result.includedCount = value.includedCount
  }
  if (typeof value.extraPrice === 'number' && Number.isFinite(value.extraPrice)) {
    result.extraPrice = value.extraPrice
  }
  for (const key of ['currency', 'studioName', 'contact', 'watermarkText', 'deadline', 'message'] as const) {
    const textValue = text(value[key], 2000)
    if (!textValue) continue
    result[key] = textValue
  }
  return Object.keys(result).length ? result : undefined
}

/** 分类：重映射 id / parentId，projectId 统一指向新项目。 */
function buildCategories(list: unknown[], projectId: string, maps: IdMaps, warnings: string[]): Category[] {
  const result: Category[] = []
  const used = new Set<string>()
  for (const raw of list) {
    if (!isRecord(raw)) continue
    const oldId = text(raw.id, 200)
    const id = oldId ? maps.categories.get(oldId) : undefined
    if (!id || used.has(id)) continue
    const name = text(raw.name, 200)
    if (!name) {
      warnings.push('项目包中有分类缺少名称，已忽略')
      continue
    }
    used.add(id)
    const parentOld = text(raw.parentId, 200)
    const mappedParent = parentOld ? maps.categories.get(parentOld) : undefined
    const parentId = mappedParent && mappedParent !== id ? mappedParent : null
    result.push({
      id,
      projectId,
      name,
      parentId,
      order: integer(raw.order, result.length),
      kind: raw.kind === 'system' ? 'system' : 'custom'
    })
  }
  return result
}

/** 版本快照文件名：只取最后一段并做基本合法性校验。 */
function versionFileName(value: string): string | null {
  const normalized = value.replace(/\\/g, '/')
  const name = normalized.slice(normalized.lastIndexOf('/') + 1)
  if (!name || name === '.' || name === '..' || name.includes('\u0000')) return null
  return name
}

/** 文件版本：fileId / labelIds 重映射，snapshotPath 改写成新数据目录下的相对路径。 */
function buildVersions(
  list: unknown[],
  maps: IdMaps,
  warnings: string[],
  now: number,
  snapshotPlan: Map<string, string>
): FileVersion[] {
  const result: FileVersion[] = []
  const used = new Set<string>()
  for (const raw of list) {
    if (!isRecord(raw)) continue
    const oldId = text(raw.id, 200)
    const id = oldId ? maps.versions.get(oldId) : undefined
    if (!id || used.has(id)) continue
    const oldFileId = text(raw.fileId, 200)
    const newFileId = oldFileId ? maps.files.get(oldFileId) : undefined
    if (!newFileId) {
      warnings.push('项目包中有版本找不到对应文件，已忽略')
      continue
    }
    const oldSnapshot = text(raw.snapshotPath, 4096).replace(/\\/g, '/')
    const fileName = versionFileName(oldSnapshot)
    if (!fileName) {
      warnings.push('项目包中有版本快照路径不合法，已忽略')
      continue
    }
    used.add(id)
    const snapshotPath = `versions/${newFileId}/${fileName}`
    if (oldSnapshot.startsWith(PACKAGE_PATHS.projectVersionsDir)) {
      snapshotPlan.set(oldSnapshot, snapshotPath)
    } else if (oldSnapshot.startsWith('versions/')) {
      snapshotPlan.set(`project/${oldSnapshot}`, snapshotPath)
    }
    const version: FileVersion = {
      id,
      fileId: newFileId,
      versionNo: integer(raw.versionNo, result.length + 1),
      snapshotPath,
      labelIds: mapIds(raw.labelIds, maps.labels),
      size: nonNegative(raw.size),
      createdAt: finite(raw.createdAt, now)
    }
    const note = text(raw.note, 500)
    if (note) version.note = note
    result.push(version)
  }
  return result
}

/** 拷贝 ProjectFile 的可选元数据（只接受类型正确的值）。 */
function copyOptionalFileFields(raw: Record<string, unknown>, file: ProjectFile): void {
  if (typeof raw.categoryManual === 'boolean') file.categoryManual = raw.categoryManual
  if (typeof raw.offline === 'boolean') file.offline = raw.offline
  if (typeof raw.isRawOriginal === 'boolean') file.isRawOriginal = raw.isRawOriginal
  const owners = stringList(raw.owners, 50)
  if (owners) file.owners = owners
  const digest = text(raw.digest, 128)
  if (/^[a-fA-F0-9]+$/.test(digest)) file.digest = digest
  const linkedPaths = stringList(raw.linkedPaths, 5000)
  if (linkedPaths) file.linkedPaths = linkedPaths
  if (raw.aiPreviewCheck === 'ok' || raw.aiPreviewCheck === 'aiNoPdfCompat' || raw.aiPreviewCheck === 'aiNoPdfCompatXmp') {
    file.aiPreviewCheck = raw.aiPreviewCheck
  }
  if (raw.colorMode === 'CMYK' || raw.colorMode === 'RGB' || raw.colorMode === 'GRAY' ||
    raw.colorMode === 'MIXED' || raw.colorMode === 'UNKNOWN') {
    file.colorMode = raw.colorMode
  }
  if (raw.relationKind === 'version' || raw.relationKind === 'branch') file.relationKind = raw.relationKind
  if (typeof raw.digestMtime === 'number' && Number.isFinite(raw.digestMtime)) file.digestMtime = raw.digestMtime
  if (typeof raw.aiPreviewCheckMtime === 'number' && Number.isFinite(raw.aiPreviewCheckMtime)) {
    file.aiPreviewCheckMtime = raw.aiPreviewCheckMtime
  }
  if (typeof raw.linkedPathsMtime === 'number' && Number.isFinite(raw.linkedPathsMtime)) {
    file.linkedPathsMtime = raw.linkedPathsMtime
  }
  if (typeof raw.exifMtime === 'number' && Number.isFinite(raw.exifMtime)) file.exifMtime = raw.exifMtime
  if (isRecord(raw.exif)) file.exif = raw.exif as unknown as ProjectFile['exif']
  if (isRecord(raw.scores)) file.scores = raw.scores as unknown as ProjectFile['scores']
  if (isRecord(raw.picks)) file.picks = raw.picks as unknown as ProjectFile['picks']
}

/** 文件：id / 分类 / 标注 / 版本 / 母本全部重映射，未知引用丢弃。 */
function buildFiles(
  list: unknown[],
  projectId: string,
  maps: IdMaps,
  acceptedCategories: Set<string>,
  acceptedVersions: Set<string>,
  versionCounts: Map<string, number>,
  warnings: string[]
): ProjectFile[] {
  const result: ProjectFile[] = []
  const used = new Set<string>()
  for (const raw of list) {
    if (!isRecord(raw)) continue
    const oldId = text(raw.id, 200)
    const id = oldId ? maps.files.get(oldId) : undefined
    if (!id || used.has(id)) continue
    const relativePath = safeRelative(raw.relativePath)
    if (!relativePath) {
      warnings.push('项目包中有文件相对路径不合法，已忽略')
      continue
    }
    const name = text(raw.name, 300) || basename(relativePath)
    const ext = text(raw.ext, 20).toLowerCase() || extname(relativePath).toLowerCase()
    const currentOld = text(raw.currentVersionId, 200)
    const currentMapped = currentOld ? maps.versions.get(currentOld) : undefined
    const currentVersionId = currentMapped && acceptedVersions.has(currentMapped) ? currentMapped : null
    const file: ProjectFile = {
      id,
      projectId,
      name,
      relativePath,
      ext,
      categoryIds: filterKnownIds(raw.categoryIds, maps.categories, acceptedCategories),
      labelIds: mapIds(raw.labelIds, maps.labels),
      currentVersionId,
      versionCount: versionCounts.get(id) ?? 0,
      isFinal: false,
      size: nonNegative(raw.size),
      mtime: finite(raw.mtime, Date.now())
    }
    if (isRecord(raw.approvedVersion)) {
      const versionOld = text(raw.approvedVersion.versionId, 200)
      const versionMapped = versionOld ? maps.versions.get(versionOld) : undefined
      if (versionMapped && acceptedVersions.has(versionMapped)) {
        file.approvedVersion = {
          versionId: versionMapped,
          sha256: text(raw.approvedVersion.sha256, 128),
          sourceMtime: finite(raw.approvedVersion.sourceMtime, file.mtime),
          size: nonNegative(raw.approvedVersion.size),
          confirmedAt: finite(raw.approvedVersion.confirmedAt, Date.now())
        }
      }
    }
    copyOptionalFileFields(raw, file)
    if(raw.generatedPhoto===true&&/\.lxpx\.[a-f0-9-]{36}\.png$/i.test(relativePath))file.generatedPhoto=true
    if(isRecord(raw.retouch)){
      const r=raw.retouch,work=maps.files.get(text(r.work,200)),output=maps.files.get(text(r.output,200))
      if(work&&r.source===oldId)file.retouch={source:id,work,output,revision:text(r.revision,120),published:text(r.published,80),stage:r.stage==='返修'||r.stage==='已交付'?r.stage:undefined}
    }
    if(Array.isArray(raw.reviews))file.reviews=raw.reviews.filter(isRecord).flatMap(r=>{
      const key=text(r.id,36)
      if(!/^[a-f0-9-]{36}$/.test(key)||!['通过','返修','待回复'].includes(String(r.state)))return []
      const pos=(n:unknown)=>typeof n==='number'&&n>=0&&n<=1?n:undefined
      return [{id:key,revision:text(r.revision,80),name:text(r.name,160),date:nonNegative(r.date),board:integer(r.board,0),state:String(r.state),
        note:text(r.note,4000),price:nonNegative(r.price),x:pos(r.x),y:pos(r.y),accepted:r.accepted===true}]
    })
    used.add(id)
    result.push(file)
  }
  // 母本 id 需要等全部文件都建好之后再过滤，避免指向被丢弃的记录。
  const acceptedFiles = new Set(result.map((file) => file.id))
  for (const file of result) {
    if (!file.originFileId) continue
    if (!acceptedFiles.has(file.originFileId)) {
      delete file.originFileId
      delete file.relationKind
    }
  }
  return result
}

/** 目录索引：projectId 指向新项目，相对路径必须是安全的相对路径。 */
function buildDirectories(list: unknown[], projectId: string, warnings: string[]): ProjectDirectory[] {
  const result: ProjectDirectory[] = []
  const seen = new Set<string>()
  for (const raw of list) {
    if (!isRecord(raw)) continue
    const relativePath = safeRelative(raw.relativePath)
    if (!relativePath || seen.has(relativePath)) {
      if (!relativePath) warnings.push('项目包中有目录路径不合法，已忽略')
      continue
    }
    seen.add(relativePath)
    result.push({
      projectId,
      relativePath,
      name: text(raw.name, 300) || basename(relativePath)
    })
  }
  return result
}

/** 汇总文件夹：id / fileIds 重映射，找不到的文件丢弃。 */
function buildGroups(
  list: unknown[],
  projectId: string,
  maps: IdMaps,
  acceptedFiles: Set<string>,
  warnings: string[],
  now: number
): FileGroup[] {
  const result: FileGroup[] = []
  const used = new Set<string>()
  for (const raw of list) {
    if (!isRecord(raw)) continue
    const oldId = text(raw.id, 200)
    const id = oldId ? maps.groups.get(oldId) : undefined
    if (!id || used.has(id)) continue
    const name = text(raw.name, 200)
    if (!name) {
      warnings.push('项目包中有汇总文件夹缺少名称，已忽略')
      continue
    }
    used.add(id)
    const finalIds: string[] = []
    if (Array.isArray(raw.fileIds)) {
      for (const item of raw.fileIds.slice(0, MAX_LIST)) {
        if (typeof item !== 'string') continue
        const mapped = maps.files.get(item)
        if (!mapped || !acceptedFiles.has(mapped) || finalIds.includes(mapped)) continue
        finalIds.push(mapped)
      }
    }
    const group: FileGroup = {
      id,
      projectId,
      name,
      fileIds: finalIds,
      createdAt: finite(raw.createdAt, now),
      updatedAt: finite(raw.updatedAt, now)
    }
    const note = text(raw.note, 500)
    if (note) group.note = note
    result.push(group)
  }
  return result
}

/** 报价行 id 先统一生成，供客户对账的 quotationRowId 映射。 */
function assignQuotationRows(list: unknown[], maps: IdMaps, warnings: string[]): void {
  for (const raw of list) {
    if (!isRecord(raw)) continue
    const rows = Array.isArray(raw.rows) ? raw.rows : []
    assignIds(rows, '报价行', maps.rows, warnings)
  }
}

/** 报价单：projectId / 行 id / 文件链接全部重映射。 */
function buildQuotations(
  list: unknown[],
  projectId: string,
  maps: IdMaps,
  acceptedFiles: Set<string>,
  warnings: string[],
  now: number
): Quotation[] {
  const result: Quotation[] = []
  const used = new Set<string>()
  const usedRows = new Set<string>()
  for (const raw of list) {
    if (!isRecord(raw)) continue
    const oldId = text(raw.id, 200)
    const id = oldId ? maps.quotations.get(oldId) : undefined
    if (!id || used.has(id)) continue
    const headerRaw = isRecord(raw.header) ? raw.header : {}
    const rowsRaw = Array.isArray(raw.rows) ? raw.rows : []
    if (rowsRaw.length > MAX_LIST) throw new Error('报价行数量超过上限，已拒绝导入')
    const rows: QuotationRow[] = []
    for (const rowRaw of rowsRaw) {
      if (!isRecord(rowRaw)) continue
      const rowOld = text(rowRaw.id, 200)
      const rowId = rowOld ? maps.rows.get(rowOld) : undefined
      if (!rowId || usedRows.has(rowId)) continue
      usedRows.add(rowId)
      const fileOld = text(rowRaw.fileId, 200)
      const fileMapped = fileOld ? maps.files.get(fileOld) : undefined
      const row: QuotationRow = {
        id: rowId,
        name: text(rowRaw.name, 300),
        material: text(rowRaw.material, 300),
        size: text(rowRaw.size, 300),
        unitPrice: finite(rowRaw.unitPrice, 0),
        quantity: finite(rowRaw.quantity, 1)
      }
      if (fileMapped && acceptedFiles.has(fileMapped)) row.fileId = fileMapped
      if(isRecord(rowRaw.artwork)){
        const a=rowRaw.artwork,source=maps.files.get(text(a.source,200))
        if(source&&acceptedFiles.has(source))row.artwork={source,board:integer(a.board,0),label:text(a.label,160),revision:text(a.revision,80)}
      }
      const processText = text(rowRaw.process, 300)
      if (processText) row.process = processText
      if (typeof rowRaw.totalPrice === 'number' && Number.isFinite(rowRaw.totalPrice)) {
        row.totalPrice = rowRaw.totalPrice
      }
      const deliverable = text(rowRaw.deliverable, 300)
      if (deliverable) row.deliverable = deliverable
      const links = buildQuotationLinks(rowRaw.links, maps, acceptedFiles)
      if (links.length) row.links = links
      rows.push(row)
    }
    used.add(id)
    const quotation: Quotation = {
      id,
      projectId,
      header: {
        projectName: text(headerRaw.projectName, 300),
        companyName: text(headerRaw.companyName, 300),
        date: text(headerRaw.date, 100)
      },
      rows,
      createdAt: finite(raw.createdAt, now),
      updatedAt: finite(raw.updatedAt, now)
    }
    const logo = text(headerRaw.logoDataUrl, 4 * MB)
    if (logo) quotation.header.logoDataUrl = logo
    result.push(quotation)
  }
  return result
}

/** 报价单行上的文件链接：file 类型必须能映射到已导入文件，否则丢弃。 */
function buildQuotationLinks(value: unknown, maps: IdMaps, acceptedFiles: Set<string>): QuotationFileLink[] {
  if (!Array.isArray(value)) return []
  const result: QuotationFileLink[] = []
  for (const raw of value.slice(0, 5000)) {
    if (!isRecord(raw)) continue
    const kind = raw.kind
    if (kind !== 'file' && kind !== 'path' && kind !== 'url') continue
    const link: QuotationFileLink = { id: text(raw.id, 200) || nanoid(), kind }
    if (kind === 'file') {
      const mapped = maps.files.get(text(raw.fileId, 200))
      if (!mapped || !acceptedFiles.has(mapped)) continue
      link.fileId = mapped
    }
    const valueText = text(raw.value, 4096)
    if (valueText) link.value = valueText
    const label = text(raw.label, 300)
    if (label) link.label = label
    result.push(link)
  }
  return result
}

/** 客户：重映射 id，保留名称。 */
function buildCustomers(list: unknown[], maps: IdMaps, warnings: string[]): Customer[] {
  const result: Customer[] = []
  const used = new Set<string>()
  for (const raw of list) {
    if (!isRecord(raw)) continue
    const oldId = text(raw.id, 200)
    const id = oldId ? maps.customers.get(oldId) : undefined
    if (!id || used.has(id)) continue
    const name = text(raw.name, 200)
    if (!name) {
      warnings.push('项目包中有客户缺少名称，已忽略')
      continue
    }
    used.add(id)
    result.push({ id, name, createdAt: finite(raw.createdAt, Date.now()) })
  }
  return result
}

/** 订单行：id / quotationRowId 重映射。 */
function buildOrderLines(
  value: unknown,
  maps: IdMaps,
  acceptedRows: Set<string>,
  warnings: string[]
): OrderLine[] {
  if (!Array.isArray(value)) return []
  if (value.length > MAX_LIST) throw new Error('订单行数量超过上限，已拒绝导入')
  const result: OrderLine[] = []
  const used = new Set<string>()
  for (const raw of value.slice(0, MAX_LIST)) {
    if (!isRecord(raw)) continue
    const oldId = text(raw.id, 200)
    const id = oldId ? maps.lines.get(oldId) : undefined
    if (!id || used.has(id)) continue
    used.add(id)
    const rowOld = text(raw.quotationRowId, 200)
    const rowMapped = rowOld ? maps.rows.get(rowOld) : undefined
    const production = isRecord(raw.production) ? raw.production : {}
    const status = production.status
    const delivery = isRecord(raw.delivery) ? raw.delivery : {}
    const line: OrderLine = {
      id,
      quotationRowId: rowMapped && acceptedRows.has(rowMapped) ? rowMapped : '',
      item: text(raw.item, 300),
      material: text(raw.material, 300),
      process: text(raw.process, 300),
      size: text(raw.size, 300),
      unitPriceFen: integer(raw.unitPriceFen, 0),
      quantity: integer(raw.quantity, 1),
      totalFen: integer(raw.totalFen, 0),
      production: {
        status: status === 'pending' || status === 'inProgress' || status === 'ready' ? status : 'pending'
      },
      delivery: {
        contact: text(delivery.contact, 200)
      }
    }
    const dueOn = text(delivery.dueOn, 50)
    if (dueOn) line.delivery.dueOn = dueOn
    const deliveredOn = text(delivery.deliveredOn, 50)
    if (deliveredOn) line.delivery.deliveredOn = deliveredOn
    result.push(line)
  }
  if (result.length === 0 && Array.isArray(value) && value.length > 0) {
    warnings.push('项目包中有订单行缺少有效 id，已忽略')
  }
  return result
}

/** 收款记录：生成新 id，避免与现有订单的收款冲突。 */
function buildReceipts(value: unknown, now: number): OrderReceipt[] {
  if (!Array.isArray(value)) return []
  const result: OrderReceipt[] = []
  for (const raw of value.slice(0, MAX_LIST)) {
    if (!isRecord(raw)) continue
    const receipt: OrderReceipt = {
      id: nanoid(),
      amountFen: integer(raw.amountFen, 0),
      receivedOn: text(raw.receivedOn, 50),
      note: text(raw.note, 500),
      recordedAt: finite(raw.recordedAt, now)
    }
    if (typeof raw.reversedOn === 'string' && raw.reversedOn.trim()) receipt.reversedOn = raw.reversedOn.trim().slice(0, 50)
    if (typeof raw.reversedAt === 'number' && Number.isFinite(raw.reversedAt)) receipt.reversedAt = raw.reversedAt
    result.push(receipt)
  }
  return result
}

/** 订单：projectId / projectName / quotationId / 行引用全部改写。 */
function buildOrders(
  list: unknown[],
  project: Project,
  maps: IdMaps,
  acceptedQuotations: Set<string>,
  acceptedRows: Set<string>,
  acceptedCustomers: Set<string>,
  warnings: string[],
  now: number
): CustomerOrder[] {
  const result: CustomerOrder[] = []
  const used = new Set<string>()
  for (const raw of list) {
    if (!isRecord(raw)) continue
    const oldId = text(raw.id, 200)
    const id = oldId ? maps.orders.get(oldId) : undefined
    if (!id || used.has(id)) continue
    used.add(id)
    const customerOld = text(raw.customerId, 200)
    const customerMapped = customerOld ? maps.customers.get(customerOld) : undefined
    const quotationOld = text(raw.quotationId, 200)
    const quotationMapped = quotationOld ? maps.quotations.get(quotationOld) : undefined
    result.push({
      id,
      customerId: customerMapped && acceptedCustomers.has(customerMapped) ? customerMapped : '',
      quotationId: quotationMapped && acceptedQuotations.has(quotationMapped) ? quotationMapped : '',
      projectId: project.id,
      projectName: project.name,
      confirmedOn: text(raw.confirmedOn, 50),
      createdAt: finite(raw.createdAt, now),
      totalFen: integer(raw.totalFen, 0),
      lines: buildOrderLines(raw.lines, maps, acceptedRows, warnings),
      receipts: buildReceipts(raw.receipts, now)
    })
  }
  return result
}

/** 品牌库版本内的相对路径：把旧的资产 id 段替换成新 id。 */
function rewriteBrandPath(value: unknown, oldAssetId: string, newAssetId: string): string | null {
  const relative = safeRelative(value)
  if (!relative || !relative.startsWith('assets/')) return null
  const parts = relative.slice('assets/'.length).split('/')
  if (parts[0] === oldAssetId) parts[0] = newAssetId
  if (parts[0] !== newAssetId) return null
  return `assets/${parts.join('/')}`
}

/** 品牌库：资产 / 版本 / 引用全部重映射；返回可合并进现有品牌库的数据。 */
function buildBrandLibrary(
  raw: Record<string, unknown>,
  project: Project,
  oldProjectId: string,
  maps: IdMaps,
  acceptedFiles: Set<string>,
  warnings: string[],
  now: number
): { library: BrandLibrary; acceptedAssets: Set<string> } {
  const assetsRaw = Array.isArray(raw.assets) ? raw.assets : []
  const referencesRaw = Array.isArray(raw.references) ? raw.references : []
  if (assetsRaw.length > MAX_LIST) throw new Error('品牌资产数量超过上限，已拒绝导入')
  if (referencesRaw.length > MAX_LIST) throw new Error('品牌引用数量超过上限，已拒绝导入')
  const assets: BrandAsset[] = []
  const used = new Set<string>()
  for (const item of assetsRaw) {
    if (!isRecord(item)) continue
    const oldId = text(item.id, 200)
    const id = oldId ? maps.brandAssets.get(oldId) : undefined
    if (!id || used.has(id)) continue
    const kind = item.kind
    if (kind !== 'logo' && kind !== 'color' && kind !== 'font' && kind !== 'layout') continue
    const name = text(item.name, 120)
    if (!name) {
      warnings.push('项目包中有品牌资产缺少名称，已忽略')
      continue
    }
    const versionsRaw = Array.isArray(item.versions) ? item.versions : []
    const versions: BrandAssetVersion[] = []
    const usedVersions = new Set<number>()
    for (const versionRaw of versionsRaw.slice(0, 1000)) {
      if (!isRecord(versionRaw)) continue
      const versionNo = integer(versionRaw.version, versions.length + 1)
      if (versionNo < 1 || usedVersions.has(versionNo)) continue
      const version: BrandAssetVersion = { version: versionNo, createdAt: finite(versionRaw.createdAt, now) }
      if(typeof versionRaw.studioData==='string'&&versionRaw.studioData.length<=2_000_000){
        try{
          const {category,variant,scheme,title,kind,geometry}=JSON.parse(versionRaw.studioData)
          if([category,variant,scheme,title].every(v=>typeof v==='string'&&v.length<=120)&&['graphic','color','font'].includes(kind)){
            const shapes=Array.isArray(geometry)?geometry.map(({points,closed,fillRule,appearance,subpaths,outlineColors,name})=>({type:'path',points,closed,fillRule,appearance,subpaths,outlineColors,name})):undefined
            version.studioData=JSON.stringify({category,variant,scheme,title,kind,geometry:shapes})
          }
        }catch{warnings.push('已忽略无效的编辑器资产结构')}
      }
      const fileName = text(versionRaw.fileName, 300)
      if (fileName) version.fileName = fileName
      const relativePath = rewriteBrandPath(versionRaw.relativePath, oldId, id)
      if (relativePath) version.relativePath = relativePath
      const previewRelativePath = rewriteBrandPath(versionRaw.previewRelativePath, oldId, id)
      if (previewRelativePath) version.previewRelativePath = previewRelativePath
      if (typeof versionRaw.size === 'number' && Number.isFinite(versionRaw.size) && versionRaw.size >= 0) {
        version.size = versionRaw.size
      }
      const mime = text(versionRaw.mime, 100)
      if (mime) version.mime = mime
      const colorValue = text(versionRaw.colorValue, 20)
      if (/^#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?$/.test(colorValue)) version.colorValue = colorValue
      const fontName = text(versionRaw.fontName, 200)
      if (fontName) version.fontName = fontName
      const palette = Array.isArray(versionRaw.palette)
        ? versionRaw.palette.filter((color): color is string => typeof color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(color)).slice(0, 6)
        : []
      if (palette.length) version.palette = palette
      const note = text(versionRaw.note, 500)
      if (note) version.note = note
      usedVersions.add(versionNo)
      versions.push(version)
    }
    if (!versions.length) {
      warnings.push('项目包中有品牌资产缺少有效版本，已忽略')
      continue
    }
    versions.sort((a, b) => a.version - b.version)
    const currentRaw = integer(item.currentVersion, versions[versions.length - 1].version)
    const currentVersion = usedVersions.has(currentRaw) ? currentRaw : versions[versions.length - 1].version
    const asset: BrandAsset = {
      id,
      kind,
      name,
      currentVersion,
      versions,
      createdAt: finite(item.createdAt, now),
      updatedAt: finite(item.updatedAt, now)
    }
    const description = text(item.description, 1000)
    if (description) asset.description = description
    const sourceFileOld = text(item.sourceFileId, 200)
    const sourceFileMapped = sourceFileOld ? maps.files.get(sourceFileOld) : undefined
    if (sourceFileMapped && acceptedFiles.has(sourceFileMapped)) asset.sourceFileId = sourceFileMapped
    asset.studioAlias=text(item.studioAlias,200)||oldId
    const sourceProject = text(item.sourceProjectId, 200)
    if (sourceProject) asset.sourceProjectId = oldProjectId && sourceProject === oldProjectId ? project.id : sourceProject
    used.add(id)
    assets.push(asset)
  }
  const acceptedAssets = new Set(assets.map((asset) => asset.id))
  const references: BrandReference[] = []
  for (const item of referencesRaw) {
    if (!isRecord(item)) continue
    const assetOld = text(item.assetId, 200)
    const assetMapped = assetOld ? maps.brandAssets.get(assetOld) : undefined
    if (!assetMapped || !acceptedAssets.has(assetMapped)) {
      warnings.push('项目包中有品牌引用指向不存在的资产，已忽略')
      continue
    }
    const assetVersion = integer(item.assetVersion, 1)
    if (assetVersion < 1) continue
    let referenceProject = text(item.projectId, 200)
    if (oldProjectId && referenceProject === oldProjectId) referenceProject = project.id
    if (!referenceProject) {
      warnings.push('项目包中有品牌引用缺少项目，已忽略')
      continue
    }
    const reference: BrandReference = {
      id: nanoid(),
      projectId: referenceProject,
      assetId: assetMapped,
      assetVersion,
      createdAt: finite(item.createdAt, now),
      updatedAt: finite(item.updatedAt, now)
    }
    const studioId=maps.files.get(text(item.studioFile,200))
    if(studioId&&acceptedFiles.has(studioId))reference.studioFile=studioId
    const label = text(item.label, 300)
    if (label) reference.label = label
    references.push(reference)
  }
  return { library: { assets, references }, acceptedAssets }
}

/** 画布素材：只保留结构完整的记录。 */
function buildCanvasAssets(value: unknown): CanvasAsset[] {
  if (!Array.isArray(value)) return []
  if (value.length > MAX_CANVAS_ITEMS) throw new Error(`画布素材数量超过上限（${MAX_CANVAS_ITEMS}）`)
  const result: CanvasAsset[] = []
  const used = new Set<string>()
  for (const raw of value) {
    if (!isRecord(raw)) continue
    const id = text(raw.id, 200)
    if (!id || used.has(id)) continue
    const kind = raw.kind
    if (kind !== 'image' && kind !== 'video' && kind !== 'audio' && kind !== 'document') continue
    const relativePath = safeRelative(raw.relativePath)
    if (!relativePath) continue
    // 与画布模块的路径规则保持一致：段内不允许冒号。
    if (relativePath.split('/').some((part) => part.includes(':'))) continue
    used.add(id)
    const asset: CanvasAsset = {
      id,
      name: text(raw.name, 300) || basename(relativePath),
      ext: text(raw.ext, 20).toLowerCase() || extname(relativePath).toLowerCase(),
      mime: text(raw.mime, 150) || 'application/octet-stream',
      size: nonNegative(raw.size),
      kind,
      relativePath,
      createdAt: finite(raw.createdAt, Date.now())
    }
    if (typeof raw.width === 'number' && Number.isFinite(raw.width)) asset.width = raw.width
    if (typeof raw.height === 'number' && Number.isFinite(raw.height)) asset.height = raw.height
    result.push(asset)
  }
  return result
}

/** 画布节点：只保留结构完整的记录；素材引用必须存在。 */
function buildCanvasNodes(value: unknown, assetIds: Set<string>,files:Map<string,string>): CanvasNode[] {
  if (!Array.isArray(value)) return []
  if (value.length > MAX_CANVAS_ITEMS) throw new Error(`画布节点数量超过上限（${MAX_CANVAS_ITEMS}）`)
  const result: CanvasNode[] = []
  const used = new Set<string>()
  for (const raw of value) {
    if (!isRecord(raw)) continue
    const id = text(raw.id, 200)
    const kind = raw.kind
    if (!id || used.has(id)) continue
    if (kind !== 'image' && kind !== 'video' && kind !== 'audio' && kind !== 'document' &&
      kind !== 'text' && kind !== 'group') continue
    used.add(id)
    const node: CanvasNode = {
      id,
      kind,
      x: finite(raw.x, 0),
      y: finite(raw.y, 0),
      width: nonNegative(raw.width, 100),
      height: nonNegative(raw.height, 100),
      z: integer(raw.z, 0),
      createdAt: finite(raw.createdAt, Date.now()),
      updatedAt: finite(raw.updatedAt, Date.now())
    }
    if (typeof raw.rotation === 'number' && Number.isFinite(raw.rotation)) node.rotation = raw.rotation
    const link=/^studio\/([\w-]+)\/(\d+)$/.exec(text(raw.studioLink,300))
    if(link&&files.has(link[1]))node.studioLink='studio/'+files.get(link[1])+'/'+link[2]
    const assetId = text(raw.assetId, 200)
    const needsAsset = kind !== 'text' && kind !== 'group'
    // 素材节点必须引用本项目素材；引用丢失时整条节点丢弃，避免画布加载时被判为坏数据。
    if (needsAsset && !(assetId && assetIds.has(assetId))) continue
    if (assetId && assetIds.has(assetId)) node.assetId = assetId
    const textValue = text(raw.text, 20_000)
    if (textValue) node.text = textValue
    const childIds = stringList(raw.childIds, MAX_CANVAS_ITEMS)
    if (childIds) node.childIds = childIds
    const name = text(raw.name, 300)
    if (name) node.name = name
    result.push(node)
  }
  return result
}

/** 画布：改 projectId / updatedAt 后原样落到新项目的画布目录。 */
function buildCanvasBoard(
  raw: Record<string, unknown>,
  projectId: string,
  now: number,
  warnings: string[],files:Map<string,string>
): CanvasBoard {
  const assets = buildCanvasAssets(raw.assets)
  const assetIds = new Set(assets.map((asset) => asset.id))
  const nodes = buildCanvasNodes(raw.nodes, assetIds,files)
  if (nodes.length === 0 && Array.isArray(raw.nodes) && raw.nodes.length > 0) {
    warnings.push('项目包中有画布节点结构不完整，已忽略')
  }
  const viewport = isRecord(raw.viewport) ? raw.viewport : {}
  return {
    version: 1,
    projectId,
    nodes,
    assets,
    viewport: {
      x: finite(viewport.x, 0),
      y: finite(viewport.y, 0),
      zoom: finite(viewport.zoom, 1)
    },
    updatedAt: now
  }
}

/** 项目根不能与现有项目相同或互相包含（Windows 下大小写不敏感）。 */
function findRootConflict(root: string): Project | null {
  const key = pathKey(root)
  for (const project of store.data.projects) {
    const other = typeof project.rootPath === 'string' ? project.rootPath : ''
    if (!other) continue
    const otherKey = pathKey(other)
    if (key === otherKey || isPathInside(otherKey, key) || isPathInside(key, otherKey)) return project
  }
  return null
}

/** 推送警告并限制总条数。 */
function pushWarning(warnings: string[], message: string): void {
  if (warnings.length >= MAX_WARNINGS) return
  if (warnings.length === MAX_WARNINGS - 1) {
    warnings.push('警告过多，后续提示已省略')
    return
  }
  warnings.push(message)
}

/** 写单个 zip 条目到目标文件；父目录按需创建。 */
async function writeEntry(entry: UnzipFile, target: string, remainingBytes: number): Promise<number> {
  mkdirSync(dirname(target), { recursive: true })
  // 同时约束实际输出和导入剩余配额，重复引用也计入配额。
  let written = 0
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      written += chunk.length
      if (written > entry.uncompressedSize || written > remainingBytes) {
        callback(new Error('项目包条目的实际大小超过声明大小'))
        return
      }
      callback(null, chunk)
    },
    flush(callback) {
      callback(written === entry.uncompressedSize ? null : new Error('项目包条目大小不符'))
    }
  })
  try {
    await pipeline(entry.stream(), limit, createWriteStream(target))
  } catch {
    throw new Error(`写入项目包文件失败：${basename(target)}`)
  }
  return written
}

/** 记录新建的数据子目录，失败时只删这些目录，绝不动既有数据。 */
function rememberDir(dirs: string[], dir: string): void {
  if (!dirs.includes(dir)) dirs.push(dir)
}

/** 错误信息：业务中文错误原样保留，系统 errno 错误统一改成中文兜底（不泄露完整路径）。 */
function describeImportError(err: unknown): Error {
  if (err instanceof Error) {
    const message = err.message.trim()
    // Node 的 fs 错误带 code（如 EEXIST / ENOSPC），即使路径里有中文也不能当成业务提示。
    const code = (err as NodeJS.ErrnoException).code
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(code)) {
      return new Error('导入项目包失败，已清理未完成的数据')
    }
    if (/^[A-Z][A-Z0-9_]+:\s/.test(message)) {
      return new Error('导入项目包失败，已清理未完成的数据')
    }
    if (message && /[\u4e00-\u9fff]/.test(message)) return err
  }
  return new Error('导入项目包失败，已清理未完成的数据')
}

/**
 * 项目包导入主入口。
 * 返回 isPackage=false 表示这个 zip 不是灵析项目包，调用方应按普通文件导入处理。
 */
export async function runProjectPackageImport(raw: unknown): Promise<ProjectPackageImportResult> {
  const zipPath = validateZipPath(raw)
  let archive
  try {
    archive = await openZipFile(zipPath)
  } catch {
    throw new Error('项目包无法读取或已损坏')
  }
  const rawFiles = Array.isArray(archive.files) ? archive.files : []

  // 识别：没有清单就不是项目包；普通 zip 不做任何安全校验，避免影响普通文件导入。
  let hasManifest = false
  for (const entry of rawFiles) {
    if (entry.type === 'Directory') continue
    if (normalizeZipEntry(entry.path) === MANIFEST_FILE) {
      hasManifest = true
      break
    }
  }
  if (!hasManifest) return { isPackage: false }

  const warnings: string[] = []
  const entries = collectEntries(rawFiles, warnings)
  const manifest = await readManifest(entries)
  const now = Date.now()

  const projectRaw = await readObjectEntry(entries, PACKAGE_PATHS.project, '项目信息', JSON_LIMIT.project)
  if (!projectRaw) throw new Error('项目包缺少项目信息')
  const oldProjectId = text(projectRaw.id, 200) || manifest.projectId

  // 项目根：系统「文档」下的不冲突目录，校验通过后才创建。
  const baseDir = getDefaultProjectBaseDir()
  const folder = uniqueProjectFolder(baseDir, text(projectRaw.name, 200) || '导入的项目')
  const root = folder.path
  const rootError = validateProjectRoot(root, true)
  if (rootError) throw new Error(rootError)
  const conflict = findRootConflict(root)
  if (conflict) throw new Error(`导入目录与已有项目「${conflict.name}」冲突，请先移动该项目`)

  // 读取全部 JSON 并完成映射（此阶段不写盘）。
  const fileList = await readArrayEntry(entries, PACKAGE_PATHS.files, '文件列表', JSON_LIMIT.files)
  const categoryList = await readArrayEntry(entries, PACKAGE_PATHS.categories, '分类列表', JSON_LIMIT.categories)
  const versionList = await readArrayEntry(entries, PACKAGE_PATHS.versions, '版本列表', JSON_LIMIT.versions)
  const groupList = await readArrayEntry(entries, PACKAGE_PATHS.groups, '汇总文件夹列表', JSON_LIMIT.groups)
  const directoryList = await readArrayEntry(entries, PACKAGE_PATHS.directories, '目录列表', JSON_LIMIT.directories)
  const labelList = await readArrayEntry(entries, PACKAGE_PATHS.labels, '标注列表', JSON_LIMIT.labels)
  const quotationList = await readArrayEntry(entries, PACKAGE_PATHS.quotations, '报价单列表', JSON_LIMIT.quotations)
  const accountingRaw = await readObjectEntry(entries, PACKAGE_PATHS.accounting, '客户对账数据', JSON_LIMIT.accounting)
  const brandRaw = await readObjectEntry(entries, PACKAGE_PATHS.brandLibrary, '品牌库数据', JSON_LIMIT.brand)
  const boardRaw = await readObjectEntry(entries, PACKAGE_PATHS.canvasBoard, '画布数据', JSON_LIMIT.canvasBoard)

  const maps = createMaps()
  assignIds(fileList, '文件', maps.files, warnings)
  assignIds(categoryList, '分类', maps.categories, warnings)
  assignIds(versionList, '版本', maps.versions, warnings)
  assignIds(groupList, '汇总文件夹', maps.groups, warnings)
  const labelPlan = planLabels(labelList, warnings)
  maps.labels = labelPlan.map
  assignIds(quotationList, '报价单', maps.quotations, warnings)
  assignQuotationRows(quotationList, maps, warnings)
  const customerList = accountingRaw && Array.isArray(accountingRaw.customers) ? accountingRaw.customers : []
  const orderList = accountingRaw && Array.isArray(accountingRaw.orders) ? accountingRaw.orders : []
  if (customerList.length > MAX_LIST) throw new Error('客户数量超过上限，已拒绝导入')
  if (orderList.length > MAX_LIST) throw new Error('订单数量超过上限，已拒绝导入')
  assignIds(customerList, '客户', maps.customers, warnings)
  assignIds(orderList, '订单', maps.orders, warnings)
  for (const rawOrder of orderList) {
    if (!isRecord(rawOrder)) continue
    const lines = Array.isArray(rawOrder.lines) ? rawOrder.lines : []
    assignIds(lines, '订单行', maps.lines, warnings)
  }
  const brandAssetsRaw = brandRaw && Array.isArray(brandRaw.assets) ? brandRaw.assets : []
  assignIds(brandAssetsRaw, '品牌资产', maps.brandAssets, warnings)

  const project = buildProject(projectRaw, manifest, root, now)
  const categories = buildCategories(categoryList, project.id, maps, warnings)
  const acceptedCategories = new Set(categories.map((category) => category.id))
  const snapshotPlan = new Map<string, string>()
  const versions = buildVersions(versionList, maps, warnings, now, snapshotPlan)
  const acceptedVersions = new Set(versions.map((version) => version.id))
  const versionCounts = new Map<string, number>()
  for (const version of versions) {
    versionCounts.set(version.fileId, (versionCounts.get(version.fileId) ?? 0) + 1)
  }
  const files = buildFiles(
    fileList,
    project.id,
    maps,
    acceptedCategories,
    acceptedVersions,
    versionCounts,
    warnings
  )
  const acceptedFiles = new Set(files.map((file) => file.id))
  const groups = buildGroups(groupList, project.id, maps, acceptedFiles, warnings, now)
  const directories = buildDirectories(directoryList, project.id, warnings)
  const quotations = buildQuotations(
    quotationList,
    project.id,
    maps,
    acceptedFiles,
    warnings,
    now
  )
  const acceptedQuotations = new Set(quotations.map((quotation) => quotation.id))
  const acceptedRows = new Set<string>()
  for (const quotation of quotations) {
    for (const row of quotation.rows) acceptedRows.add(row.id)
  }
  const customers = buildCustomers(customerList, maps, warnings)
  const acceptedCustomers = new Set(customers.map((customer) => customer.id))
  const orders = buildOrders(
    orderList,
    project,
    maps,
    acceptedQuotations,
    acceptedRows,
    acceptedCustomers,
    warnings,
    now
  )
  const brand = buildBrandLibrary(
    brandRaw ?? {},
    project,
    oldProjectId,
    maps,
    acceptedFiles,
    warnings,
    now
  )
  const board = boardRaw ? buildCanvasBoard(boardRaw, project.id, now, warnings,maps.files) : null

  const dataDir = store.getDataDir()
  const versionsRoot = join(dataDir, 'versions')
  const canvasProjectDir = join(dataDir, 'canvas', 'projects', project.id)
  const brandAssetsRoot = join(dataDir, 'brand', 'assets')

  const metadataPaths = Object.values(PACKAGE_PATHS)
  let remainingBytes = MAX_TOTAL_BYTES
  for (const path of metadataPaths) remainingBytes -= entries.get(path)?.uncompressedSize ?? 0
  async function extractEntry(entry: UnzipFile, target: string): Promise<number> {
    const written = await writeEntry(entry, target, remainingBytes)
    remainingBytes -= written
    return written
  }

  const counts: ProjectPackageCounts = emptyCounts()
  counts.files = files.length
  counts.versions = versions.length
  counts.quotations = quotations.length
  counts.orders = orders.length
  counts.customers = customers.length
  counts.brandAssets = brand.library.assets.length

  // 记录本次导入的新 id：失败时按 id 精确回滚，避免误删并发操作写入的其它项目数据。
  const newLabelIds = new Set(labelPlan.created.map((label) => label.id))
  const newVersionIds = new Set(versions.map((version) => version.id))
  const newCustomerIds = new Set(customers.map((customer) => customer.id))
  let rootCreated = false
  const createdDataDirs: string[] = []
  let storeMutated = false

  /** 删除本次新建的项目根与数据子目录。 */
  const cleanupCreated = (): void => {
    for (const dir of [...createdDataDirs].reverse()) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* 尽力清理，单个目录失败不影响其它清理 */
      }
    }
    if (rootCreated) {
      try {
        rmSync(root, { recursive: true, force: true })
      } catch {
        /* 尽力清理 */
      }
    }
  }

  /** 回滚 store 里本次追加的数据（只删除本次新建的记录）。 */
  const rollbackStore = (): void => {
    store.data.projects = store.data.projects.filter((item) => item.id !== project.id)
    store.data.files = store.data.files.filter((item) => item.projectId !== project.id)
    store.data.versions = store.data.versions.filter((item) => !newVersionIds.has(item.id))
    store.data.categories = store.data.categories.filter((item) => item.projectId !== project.id)
    store.data.labels = store.data.labels.filter((item) => !newLabelIds.has(item.id))
    store.data.groups = store.data.groups.filter((item) => item.projectId !== project.id)
    store.data.directories = store.data.directories.filter((item) => item.projectId !== project.id)
    store.data.quotations = store.data.quotations.filter((item) => item.projectId !== project.id)
    store.data.accounting.customers = store.data.accounting.customers.filter(
      (item) => !newCustomerIds.has(item.id)
    )
    store.data.accounting.orders = store.data.accounting.orders.filter(
      (item) => item.projectId !== project.id
    )
    try {
      recomputeAllFinalFlags()
    } catch {
      /* 回滚阶段不再抛出，避免掩盖原始错误 */
    }
  }

  try {
    // 非递归创建：目录若在检查后被别的进程抢占，直接失败而不是误删别人的目录。
    mkdirSync(root)
    rootCreated = true

    const expectedFilePaths = new Set(files.map((file) => file.relativePath))
    const writtenFilePaths = new Set<string>()

    for (const [name, entry] of entries) {
      // 固定 JSON 已在前面读取，这里只处理需要落盘的条目。
      if (name === MANIFEST_FILE) continue
      if (name === PACKAGE_PATHS.project || name === PACKAGE_PATHS.files ||
        name === PACKAGE_PATHS.categories || name === PACKAGE_PATHS.labels ||
        name === PACKAGE_PATHS.groups || name === PACKAGE_PATHS.directories ||
        name === PACKAGE_PATHS.versions || name === PACKAGE_PATHS.quotations ||
        name === PACKAGE_PATHS.accounting || name === PACKAGE_PATHS.brandLibrary ||
        name === PACKAGE_PATHS.canvasBoard) {
        continue
      }

      const projectFileRelative = stripPackagePrefix(name, PACKAGE_PATHS.projectFilesDir)
      if (projectFileRelative) {
        const target = resolve(root, projectFileRelative)
        if (!isPathInside(root, target)) {
          pushWarning(warnings, `项目文件路径越界，已忽略：${name}`)
          continue
        }
        counts.fileBytes += await extractEntry(entry, target)
        writtenFilePaths.add(projectFileRelative)
        continue
      }

      const versionRelative = stripPackagePrefix(name, PACKAGE_PATHS.projectVersionsDir)
      if (versionRelative) {
        const planned = snapshotPlan.get(name)
        let target: string | null = null
        if (planned) {
          target = resolve(dataDir, planned)
          const newFileId = planned.split('/')[1]
          if (newFileId) rememberDir(createdDataDirs, join(versionsRoot, newFileId))
        } else {
          const slash = versionRelative.indexOf('/')
          const oldFileId = slash >= 0 ? versionRelative.slice(0, slash) : ''
          const rest = slash >= 0 ? versionRelative.slice(slash + 1) : ''
          const newFileId = oldFileId ? maps.files.get(oldFileId) : undefined
          if (!newFileId || !rest) {
            pushWarning(warnings, `版本快照找不到对应文件，已忽略：${name}`)
            continue
          }
          target = resolve(versionsRoot, newFileId, rest)
          rememberDir(createdDataDirs, join(versionsRoot, newFileId))
        }
        if (!isPathInside(versionsRoot, target)) {
          pushWarning(warnings, `版本快照路径越界，已忽略：${name}`)
          continue
        }
        await extractEntry(entry, target)
        continue
      }

      const canvasRelative = stripPackagePrefix(name, PACKAGE_PATHS.canvasAssetsDir)
      if (canvasRelative) {
        const target = resolve(canvasProjectDir, 'assets', canvasRelative)
        if (!isPathInside(join(canvasProjectDir, 'assets'), target)) {
          pushWarning(warnings, `画布素材路径越界，已忽略：${name}`)
          continue
        }
        rememberDir(createdDataDirs, canvasProjectDir)
        await extractEntry(entry, target)
        counts.canvasAssets += 1
        continue
      }

      const brandRelative = stripPackagePrefix(name, PACKAGE_PATHS.brandAssetsDir)
      if (brandRelative) {
        const parts = brandRelative.split('/')
        const oldAssetId = parts[0]
        const newAssetId = maps.brandAssets.get(oldAssetId)
        if (!newAssetId) {
          pushWarning(warnings, `品牌素材找不到对应资产，已忽略：${name}`)
          continue
        }
        if (!brand.acceptedAssets.has(newAssetId)) {
          pushWarning(warnings, `品牌素材所属资产未导入，已忽略：${name}`)
          continue
        }
        parts[0] = newAssetId
        const target = resolve(brandAssetsRoot, parts.join('/'))
        if (!isPathInside(brandAssetsRoot, target)) {
          pushWarning(warnings, `品牌素材路径越界，已忽略：${name}`)
          continue
        }
        rememberDir(createdDataDirs, join(brandAssetsRoot, newAssetId))
        await extractEntry(entry, target)
        continue
      }

      pushWarning(warnings, `已忽略未知条目：${name}`)
    }

    // 项目文件条目缺失只提示，不中断：记录仍保留，用户可重新扫描项目。
    for (const relativePath of expectedFilePaths) {
      if (!writtenFilePaths.has(relativePath)) {
        pushWarning(warnings, `项目包缺少文件内容：${relativePath}`)
      }
    }

    if (board) {
      const boardFile = join(canvasProjectDir, 'board.json')
      if (!isPathInside(canvasProjectDir, boardFile)) throw new Error('画布路径不合法')
      rememberDir(createdDataDirs, canvasProjectDir)
      mkdirSync(canvasProjectDir, { recursive: true })
      await writeTextFile(boardFile, JSON.stringify(board, null, 2))
    }

    // 入库：只追加，不修改其它项目的数据。
    storeMutated = true
    store.data.labels.push(...labelPlan.created)
    store.data.categories.push(...categories)
    store.data.files.push(...files)
    store.data.versions.push(...versions)
    store.data.groups.push(...groups)
    store.data.directories.push(...directories)
    store.data.quotations.push(...quotations)
    store.data.accounting.customers.push(...customers)
    store.data.accounting.orders.push(...orders)
    store.data.projects.push(project)
    recomputeAllFinalFlags()
    store.save()
    await store.flush()

    // 品牌库最后合并：文件已提前写入 brand/assets，这里只追加库记录。
    await mergeImportedBrandLibrary(brand.library)
  } catch (err) {
    if (storeMutated) {
      rollbackStore()
      try {
        store.save()
        await store.flush()
      } catch {
        /* 回滚落盘失败不覆盖原始错误 */
      }
    }
    cleanupCreated()
    throw describeImportError(err)
  }

  const message =
    counts.files > 0
      ? `已导入项目「${project.name}」：文件 ${counts.files} 个，版本 ${counts.versions} 个`
      : `已导入项目「${project.name}」`
  return {
    isPackage: true,
    projectId: project.id,
    projectName: project.name,
    rootPath: root,
    counts,
    warnings,
    message
  }
}

/** 写入一个小型文本文件（画板 JSON）；失败时抛中文错误。 */
async function writeTextFile(target: string, content: string): Promise<void> {
  mkdirSync(dirname(target), { recursive: true })
  await new Promise<void>((resolvePromise, reject) => {
    const stream = createWriteStream(target)
    stream.on('error', () => reject(new Error(`写入画布数据失败：${basename(target)}`)))
    stream.on('finish', () => resolvePromise())
    stream.end(content, 'utf8')
  })
}
