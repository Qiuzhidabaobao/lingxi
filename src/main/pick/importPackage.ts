// 2026-12-03 · 1.0.0 选片包导入：安全解析 zip / .lxpick / 目录，对账预览，裁决后写库，支持撤销。
// 安全边界：
// 1. 压缩包条目路径必须是相对路径：拒绝 ..、绝对路径、盘符、UNC、反斜杠开头；
// 2. 只接受协议白名单条目（index.html / data/manifest.js / data/thumbs/*.jpg /
//    data/selections*.json / *.lxpick / 使用说明.txt），其它条目忽略并记 warning；
// 3. 条目数 ≤5000、单条目 ≤50MB、解压总量 ≤4GB、压缩包 ≤2GB；
// 4. JSON 递归检查 __proto__ / constructor / prototype 键；
// 5. 项目内文件路径一律走「项目根 + isPathInside」，绝不读项目外的文件。
import { readFileSync, readdirSync, statSync } from 'fs'
import { join, resolve as resolvePath, isAbsolute, extname } from 'path'
import JSZip from 'jszip'
import { nanoid } from 'nanoid'
import type {
  PickDiffItem,
  PickImportApplyOptions,
  PickImportApplyResult,
  PickImportPreview,
  PickPackagePhoto,
  PickRoundRecord,
  PickStatus,
  PickTracks,
  PickVerdict,
  PickVerdictStrategy,
  ProjectFile
} from '@shared/types'
import { store } from '@/store'
import { isUnlinkedPath } from '@/util/security'
import {
  cleanText,
  clampNumber,
  findProjectOrNull,
  isProtocolDigest,
  nextRoundNo,
  normalizePickStatus,
  normalizeVerdictPolicy,
  originalDigest,
  PICK_COUNT_MAX,
  PICK_NOTE_MAX,
  roundByPackageId,
  sessionNameMap,
  statusOrUnmarked,
  summarizeStatuses,
  verdictPolicyOf,
  writeClientTrack,
  writeEffective,
  type PickSummaryCounts
} from './repository'
import { buildDiffItem, higherStatus, resolveConflict, type DiffContext } from './verdict'

/** 选片包体积上限（协议 §8.3）。 */
const MAX_PACKAGE_BYTES = 2 * 1024 * 1024 * 1024
/** 单个条目解压后的上限。 */
const MAX_ENTRY_BYTES = 50 * 1024 * 1024
/** 全部条目解压后的上限。 */
const MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024
/** 压缩包条目数上限。 */
const MAX_ENTRIES = 5000
/** 单个 .lxpick / selections.json 的大小上限。 */
const MAX_SELECTION_BYTES = 16 * 1024 * 1024
/** 预览令牌有效期：10 分钟。 */
const PREVIEW_TTL_MS = 10 * 60 * 1000
/** 同时保留的预览数量上限。 */
const PREVIEW_LIMIT = 20
/** 一次导入最多处理的照片数（与导出上限一致）。 */
const MAX_IMPORT_PHOTOS = 5000

const MANIFEST_PREFIX = /^\s*window\.PHOTO_MANIFEST\s*=/
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function msg(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim() ? err.message : fallback
}

// ---------------------------------------------------------------------
// 安全 JSON / manifest 解析
// ---------------------------------------------------------------------

/** 递归检查危险键名：JSON.parse 出来的对象也要过一遍，绝不把可疑键带进业务对象。 */
function assertNoForbiddenKeys(value: unknown, depth = 0): void {
  if (depth > 32 || value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenKeys(item, depth + 1)
    return
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) throw new Error('选片包含有不允许的字段名，已拒绝导入')
    assertNoForbiddenKeys((value as Record<string, unknown>)[key], depth + 1)
  }
}

function assertPlainObject(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`选片包已损坏：${label} 不是合法对象`)
  }
}

/** 解析 JSON 文本：拒绝危险键、拒绝非对象根。 */
function parseJsonObject(text: string, label: string): Record<string, unknown> {
  const input = text.replace(/^\uFEFF/, '').trim()
  if (!input) throw new Error(`选片包已损坏：${label} 内容为空`)
  let parsed: unknown
  try {
    parsed = JSON.parse(input)
  } catch {
    throw new Error(`选片包已损坏：${label} 不是合法的 JSON`)
  }
  assertPlainObject(parsed, label)
  assertNoForbiddenKeys(parsed)
  return parsed
}

/** 解析 data/manifest.js：只剥离 window.PHOTO_MANIFEST = 前缀，其余必须是合法 JSON 对象。 */
function parseManifestScript(text: string): Record<string, unknown> {
  const input = text.replace(/^\uFEFF/, '')
  const match = MANIFEST_PREFIX.exec(input)
  if (!match) {
    throw new Error('选片包已损坏：缺少 data/manifest.js 或格式不正确')
  }
  const body = input.slice(match[0].length).trim().replace(/;\s*$/, '')
  return parseJsonObject(body, 'data/manifest.js')
}

/** 校验格式版本：高于 1 提示升级软件。 */
function checkFormatVersion(raw: unknown, label: string): number {
  if (raw === undefined) return 1
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1) {
    throw new Error(`选片包已损坏：${label} 的格式版本不合法`)
  }
  if (raw > 1) throw new Error('该选片包由更新版本的软件导出，请升级软件后导入')
  return 1
}

function cleanPackageId(raw: unknown): string {
  const value = cleanText(raw, 200)
  if (!value) throw new Error('选片包已损坏：缺少 packageId')
  return value
}

// ---------------------------------------------------------------------
// 压缩包条目安全校验
// ---------------------------------------------------------------------

type EntryKind = 'index' | 'manifest' | 'thumb' | 'selections' | 'lxpick' | 'readme' | 'other'

/** 校验并归一化条目名；返回 null 表示危险路径，必须拒绝。 */
function safeEntryName(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null
  if (raw.includes('\u0000')) return null
  // 反斜杠一律拒绝：既可能是 Windows 路径穿越，也可能绕过下面的分段检查
  if (raw.includes('\\')) return null
  if (raw.startsWith('/')) return null // 绝对路径 / UNC
  if (/^[A-Za-z]:/.test(raw)) return null // 盘符
  if (/[\u0000-\u001f]/.test(raw)) return null
  const segments = raw.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null
  }
  return segments.join('/')
}

/** 条目是否属于协议白名单。 */
function classifyEntry(name: string): EntryKind {
  if (name === 'index.html') return 'index'
  if (name === 'data/manifest.js') return 'manifest'
  if (/^data\/thumbs\/[A-Za-z0-9._-]+\.jpg$/i.test(name)) return 'thumb'
  if (/^data\/selections\.json$/i.test(name)) return 'selections'
  if (/^data\/selections-[A-Za-z0-9._-]+\.json$/i.test(name)) return 'selections'
  if (/^[A-Za-z0-9._-]+\.lxpick$/i.test(name)) return 'lxpick'
  if (name === '使用说明.txt') return 'readme'
  return 'other'
}

/** macOS / Windows 的垃圾文件：直接忽略，不打扰用户。 */
function isJunkEntry(name: string): boolean {
  return name.startsWith('__MACOSX/') || name === '.DS_Store' || /(^|\/)\.DS_Store$/.test(name) ||
    /(^|\/)Thumbs\.db$/i.test(name) || /(^|\/)desktop\.ini$/i.test(name)
}

/** zip 条目声明的解压后大小（JSZip 内部字段；拿不到时返回 null，读取后再校验）。 */
function declaredSize(entry: JSZip.JSZipObject): number | null {
  const internals = entry as unknown as { _data?: { uncompressedSize?: unknown } }
  const size = internals._data?.uncompressedSize
  return typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : null
}

// ---------------------------------------------------------------------
// 解析结果类型
// ---------------------------------------------------------------------

interface ImportSelectionEntry {
  id: string
  status: PickStatus
  note?: string
}

interface ParsedSelections {
  packageId: string
  savedAt: number
  round: number
  status: 'draft' | 'done'
  clientName?: string
  clientNote?: string
  photos: ImportSelectionEntry[]
  summary: PickSummaryCounts
  warnings: string[]
}

interface ParsedManifest {
  formatVersion: 1
  packageId: string
  projectId: string
  sessionId?: string
  sessionName?: string
  generatedAt: number
  hideAmount: boolean
  round?: number
  photos: PickPackagePhoto[]
  warnings: string[]
}

interface PackageReadResult {
  sourcePath: string
  manifest: ParsedManifest | null
  selections: ParsedSelections
  warnings: string[]
}

/** 预览缓存：token → 解析结果 + 对账结果，apply 直接用，避免包被替换。 */
interface PendingImport {
  token: string
  expiresAt: number
  sourcePath: string
  packageId: string
  projectId: string
  sessionId?: string
  sessionName?: string
  roundNo: number
  exportedAt?: number
  hideAmount: boolean
  selections: ParsedSelections
  manifestPhotos: Map<string, PickPackagePhoto>
  selectionEntries: Map<string, ImportSelectionEntry>
  diffs: PickDiffItem[]
  conflicts: PickDiffItem[]
  warnings: PickDiffItem[]
}

const previews = new Map<string, PendingImport>()

/** 清理过期 / 超量的预览令牌。 */
function purgePreviews(): void {
  const now = Date.now()
  for (const [token, entry] of previews) {
    if (now > entry.expiresAt) previews.delete(token)
  }
  while (previews.size >= PREVIEW_LIMIT) {
    const first = previews.keys().next()
    if (first.done || typeof first.value !== 'string') break
    previews.delete(first.value)
  }
}

// ---------------------------------------------------------------------
// manifest / selections 归一化
// ---------------------------------------------------------------------

function normalizePhoto(raw: unknown, seq: number, warnings: string[]): PickPackagePhoto | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push('已忽略选片包里格式不正确的照片记录')
    return null
  }
  const input = raw as Record<string, unknown>
  const id = cleanText(input.id, 120)
  if (!id) {
    warnings.push('已忽略选片包里缺少 id 的照片记录')
    return null
  }
  const name = cleanText(input.name, 300) || id
  const digest = isProtocolDigest(input.digest) ? input.digest.toLowerCase() : ''
  if (!digest) warnings.push(`照片「${name}」缺少原图摘要，本次导入无法校验原图是否被修改`)

  let pickState: PickPackagePhoto['pickState']
  if (input.pickState && typeof input.pickState === 'object' && !Array.isArray(input.pickState)) {
    const state = input.pickState as Record<string, unknown>
    const status = normalizePickStatus(state.status) ?? 'unmarked'
    const updatedAt = typeof state.updatedAt === 'number' && Number.isFinite(state.updatedAt)
      ? state.updatedAt
      : 0
    const note = cleanText(state.note, PICK_NOTE_MAX)
    pickState = note ? { status, updatedAt, note } : { status, updatedAt }
  }

  const photo: PickPackagePhoto = {
    id,
    seq: clampNumber(input.seq, 0, PICK_COUNT_MAX, seq),
    file: cleanText(input.file, 300),
    name,
    width: clampNumber(input.width, 0, 200000, 0),
    height: clampNumber(input.height, 0, 200000, 0),
    digest,
    star: (clampNumber(input.star, 0, 3, 0) as 0 | 1 | 2 | 3),
    ...(pickState ? { pickState } : {})
  }
  if (typeof input.takenAt === 'number' && Number.isFinite(input.takenAt)) photo.takenAt = input.takenAt
  const groupId = cleanText(input.groupId, 200)
  if (groupId) photo.groupId = groupId
  return photo
}

function normalizeManifest(raw: Record<string, unknown>): ParsedManifest {
  const warnings: string[] = []
  const formatVersion = checkFormatVersion(raw.formatVersion, 'manifest') as 1
  const packageId = cleanPackageId(raw.packageId)
  const projectId = cleanText(raw.projectId, 120)
  if (!projectId) throw new Error('选片包已损坏：缺少项目 id')
  const rawPhotos = raw.photos
  if (!Array.isArray(rawPhotos)) throw new Error('选片包已损坏：manifest 里没有照片列表')
  if (rawPhotos.length > MAX_IMPORT_PHOTOS) {
    throw new Error(`选片包里的照片超过 ${MAX_IMPORT_PHOTOS} 张，已拒绝导入`)
  }
  const photos: PickPackagePhoto[] = []
  const seen = new Set<string>()
  rawPhotos.forEach((item, index) => {
    const photo = normalizePhoto(item, index + 1, warnings)
    if (!photo) return
    if (seen.has(photo.id)) {
      warnings.push(`选片包里有重复的照片 id（${photo.id}），已按第一条记录处理`)
      return
    }
    seen.add(photo.id)
    photos.push(photo)
  })
  if (!photos.length) throw new Error('选片包已损坏：manifest 里没有有效的照片记录')

  const manifest: ParsedManifest = {
    formatVersion,
    packageId,
    projectId,
    generatedAt: clampNumber(raw.generatedAt, 0, Number.MAX_SAFE_INTEGER, 0),
    hideAmount: raw.hideAmount === true,
    photos,
    warnings
  }
  const sessionId = cleanText(raw.sessionId, 200)
  if (sessionId) manifest.sessionId = sessionId
  const sessionName = cleanText(raw.sessionName, 200)
  if (sessionName) manifest.sessionName = sessionName
  if (typeof raw.round === 'number' && Number.isFinite(raw.round)) {
    manifest.round = clampNumber(raw.round, 0, PICK_COUNT_MAX, 0)
  }
  return manifest
}

/** 解析并归一化客户回传的选片结果。 */
function normalizeSelections(raw: Record<string, unknown>, label: string): ParsedSelections {
  const warnings: string[] = []
  checkFormatVersion(raw.formatVersion, label)
  const packageId = cleanPackageId(raw.packageId)
  const rawPhotos = raw.photos
  if (!Array.isArray(rawPhotos)) throw new Error(`选片包已损坏：${label} 里没有照片结果`)
  if (rawPhotos.length > MAX_IMPORT_PHOTOS) {
    throw new Error(`选片结果里的照片超过 ${MAX_IMPORT_PHOTOS} 张，已拒绝导入`)
  }
  const photos: ImportSelectionEntry[] = []
  const seen = new Set<string>()
  let truncated = 0
  for (const item of rawPhotos) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      warnings.push('已忽略选片结果里格式不正确的记录')
      continue
    }
    const input = item as Record<string, unknown>
    const id = cleanText(input.id, 120)
    if (!id) {
      warnings.push('已忽略选片结果里缺少 id 的记录')
      continue
    }
    if (seen.has(id)) {
      warnings.push(`选片结果里有重复的照片（${id}），已按第一条记录处理`)
      continue
    }
    seen.add(id)
    const status = normalizePickStatus(input.status)
    if (!status) warnings.push('有照片的选片状态无法识别，已按「未标」处理')
    const rawNote = typeof input.note === 'string' ? input.note : ''
    const note = cleanText(rawNote, PICK_NOTE_MAX)
    if (rawNote.trim().length > PICK_NOTE_MAX) truncated += 1
    const entry: ImportSelectionEntry = { id, status: status ?? 'unmarked' }
    if (note) entry.note = note
    photos.push(entry)
  }
  if (truncated > 0) warnings.push(`有 ${truncated} 条客户备注超过 ${PICK_NOTE_MAX} 字，已截断`)
  if (!photos.length) throw new Error('选片结果里没有照片，请让客户在选片工具里保存后再回传')

  const summary = summarizeStatuses(photos.map((photo) => photo.status))
  // 协议要求 summary 一律重算，客户端自带的统计只作参考
  const declared = raw.summary as PickSummaryCounts | undefined
  if (declared && (declared.selected !== summary.selected ||
      declared.backup !== summary.backup ||
      declared.rejected !== summary.rejected ||
      declared.unmarked !== summary.unmarked)) {
    warnings.push('选片结果自带的统计与实际标记不一致，已按实际标记重新计算')
  }

  const clientRaw = raw.client
  const client = clientRaw && typeof clientRaw === 'object' && !Array.isArray(clientRaw)
    ? (clientRaw as Record<string, unknown>)
    : null
  const clientName = client ? cleanText(client.name, 40) : ''
  const clientNote = client ? cleanText(client.note, 200) : ''

  return {
    packageId,
    savedAt: clampNumber(raw.savedAt, 0, Number.MAX_SAFE_INTEGER, 0),
    round: clampNumber(raw.round, 0, PICK_COUNT_MAX, 0),
    status: raw.status === 'done' ? 'done' : 'draft',
    ...(clientName ? { clientName } : {}),
    ...(clientNote ? { clientNote } : {}),
    photos,
    summary,
    warnings
  }
}

// ---------------------------------------------------------------------
// 读包（zip / 目录 / 单文件）
// ---------------------------------------------------------------------

function readEntryText(buffer: Buffer, label: string): string {
  if (buffer.length > MAX_SELECTION_BYTES) {
    throw new Error(`选片包已损坏：${label} 超过 ${MAX_SELECTION_BYTES / 1024 / 1024}MB`)
  }
  return buffer.toString('utf8')
}

/** 从候选结果里挑一个：优先 data/selections.json，其次 savedAt 最新的。 */
function pickLatestSelections(
  candidates: Array<{ name: string; payload: ParsedSelections }>
): ParsedSelections {
  if (!candidates.length) throw new Error('选片包里没有选片结果，请让客户在选片工具里点「完成选片」后再回传')
  const primary = candidates.find((item) => item.name === 'data/selections.json')
  if (primary) return primary.payload
  return candidates.slice().sort((a, b) => (b.payload.savedAt || 0) - (a.payload.savedAt || 0))[0].payload
}

async function readZipPackage(abs: string): Promise<PackageReadResult> {
  let size = 0
  try {
    const stat = statSync(abs)
    if (!stat.isFile()) throw new Error('不是文件')
    size = stat.size
  } catch {
    throw new Error('选片包不存在或无法读取')
  }
  if (size > MAX_PACKAGE_BYTES) throw new Error('选片包超过 2GB，已拒绝导入')

  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(readFileSync(abs))
  } catch (err) {
    throw new Error(`选片包已损坏：无法解压（${msg(err, '不是有效的 zip 文件')}）`)
  }

  const names = Object.keys(zip.files)
  if (names.length > MAX_ENTRIES) {
    throw new Error(`选片包内文件数量超过 ${MAX_ENTRIES}，已拒绝导入`)
  }

  const warnings: string[] = []
  let manifestText: string | null = null
  let totalDeclared = 0
  const selectionCandidates: Array<{ name: string; text: string }> = []

  for (const name of names) {
    const entry = zip.files[name]
    if (!entry || entry.dir) continue
    const safeName = safeEntryName(name)
    if (!safeName) throw new Error(`选片包已损坏：包含不安全的文件路径（${name}）`)
    const kind = classifyEntry(safeName)
    if (kind === 'other') {
      if (!isJunkEntry(safeName)) warnings.push(`已忽略选片包中的非协议文件：${safeName}`)
      continue
    }
    const declared = declaredSize(entry)
    if (declared !== null) {
      if (declared > MAX_ENTRY_BYTES) {
        throw new Error(`选片包已损坏：${safeName} 解压后超过 ${MAX_ENTRY_BYTES / 1024 / 1024}MB`)
      }
      totalDeclared += declared
      if (totalDeclared > MAX_TOTAL_BYTES) {
        throw new Error('选片包解压后总体积超过 4GB，已拒绝导入')
      }
    }
    if (kind === 'thumb' || kind === 'index' || kind === 'readme') continue

    let buffer: Buffer
    try {
      buffer = await entry.async('nodebuffer')
    } catch (err) {
      throw new Error(`选片包已损坏：无法读取 ${safeName}（${msg(err, '解压失败')}）`)
    }
    if (buffer.length > MAX_ENTRY_BYTES) {
      throw new Error(`选片包已损坏：${safeName} 解压后超过 ${MAX_ENTRY_BYTES / 1024 / 1024}MB`)
    }
    const text = readEntryText(buffer, safeName)
    if (kind === 'manifest') {
      if (manifestText !== null) throw new Error('选片包已损坏：data/manifest.js 重复出现')
      manifestText = text
    } else if (kind === 'selections' || kind === 'lxpick') {
      selectionCandidates.push({ name: safeName, text })
    }
  }

  if (!manifestText) throw new Error('选片包已损坏：缺少 data/manifest.js')
  const manifest = normalizeManifest(parseManifestScript(manifestText))

  const parsedCandidates: Array<{ name: string; payload: ParsedSelections }> = []
  for (const candidate of selectionCandidates) {
    try {
      parsedCandidates.push({
        name: candidate.name,
        payload: normalizeSelections(parseJsonObject(candidate.text, candidate.name), candidate.name)
      })
    } catch (err) {
      warnings.push(`已忽略无法解析的选片结果 ${candidate.name}：${msg(err, '格式不正确')}`)
    }
  }
  const selections = pickLatestSelections(parsedCandidates)
  return {
    sourcePath: abs,
    manifest,
    selections,
    warnings: [...warnings, ...manifest.warnings, ...selections.warnings]
  }
}

/** 目录形态：data/manifest.js + data/selections*.json（或根目录 .lxpick）。 */
function readDirectoryPackage(abs: string): PackageReadResult {
  const warnings: string[] = []
  const manifestPath = join(abs, 'data', 'manifest.js')
  if (!isUnlinkedPath(manifestPath, 'file')) {
    throw new Error('选片包已损坏：缺少 data/manifest.js（请确认选择的是解压后的选片包文件夹）')
  }
  let manifestText: string
  try {
    manifestText = readFileSync(manifestPath, 'utf8')
  } catch (err) {
    throw new Error(`选片包已损坏：无法读取 data/manifest.js（${msg(err, '文件不可读')}）`)
  }
  const manifest = normalizeManifest(parseManifestScript(manifestText))

  const candidates: Array<{ name: string; text: string }> = []
  const dataDir = join(abs, 'data')
  try {
    if (isUnlinkedPath(dataDir, 'directory')) {
      for (const name of readdirSync(dataDir)) {
        if (!/^selections(-[A-Za-z0-9._-]+)?\.json$/i.test(name)) continue
        const file = join(dataDir, name)
        if (!isUnlinkedPath(file, 'file')) continue
        try {
          // 只读取协议大小以内的文件
          if (statSync(file).size > MAX_SELECTION_BYTES) {
            warnings.push(`已忽略过大的选片结果 ${name}`)
            continue
          }
          candidates.push({ name: `data/${name}`, text: readFileSync(file, 'utf8') })
        } catch (err) {
          warnings.push(`无法读取选片结果 ${name}：${msg(err, '文件不可读')}`)
        }
      }
    }
  } catch {
    /* data 目录不可枚举时按没有结果处理 */
  }
  try {
    for (const name of readdirSync(abs)) {
      if (!/^[A-Za-z0-9._-]+\.lxpick$/i.test(name)) continue
      const file = join(abs, name)
      if (!isUnlinkedPath(file, 'file')) continue
      try {
        if (statSync(file).size > MAX_SELECTION_BYTES) {
          warnings.push(`已忽略过大的选片结果 ${name}`)
          continue
        }
        candidates.push({ name, text: readFileSync(file, 'utf8') })
      } catch (err) {
        warnings.push(`无法读取选片结果 ${name}：${msg(err, '文件不可读')}`)
      }
    }
  } catch {
    /* 根目录不可枚举时忽略 */
  }

  const parsedCandidates: Array<{ name: string; payload: ParsedSelections }> = []
  for (const candidate of candidates) {
    try {
      parsedCandidates.push({
        name: candidate.name,
        payload: normalizeSelections(parseJsonObject(candidate.text, candidate.name), candidate.name)
      })
    } catch (err) {
      warnings.push(`已忽略无法解析的选片结果 ${candidate.name}：${msg(err, '格式不正确')}`)
    }
  }
  const selections = pickLatestSelections(parsedCandidates)
  return {
    sourcePath: abs,
    manifest,
    selections,
    warnings: [...warnings, ...manifest.warnings, ...selections.warnings]
  }
}

/** 单文件 .lxpick / .json：只有选片结果，没有 manifest。 */
function readLooseSelections(abs: string): PackageReadResult {
  let size = 0
  try {
    const stat = statSync(abs)
    if (!stat.isFile()) throw new Error('不是文件')
    size = stat.size
  } catch {
    throw new Error('选片包不存在或无法读取')
  }
  if (size > MAX_SELECTION_BYTES) {
    throw new Error(`选片结果超过 ${MAX_SELECTION_BYTES / 1024 / 1024}MB，已拒绝导入`)
  }
  let text: string
  try {
    text = readFileSync(abs, 'utf8')
  } catch (err) {
    throw new Error(`无法读取选片结果：${msg(err, '文件不可读')}`)
  }
  const selections = normalizeSelections(parseJsonObject(text, '选片结果'), '选片结果')
  return { sourcePath: abs, manifest: null, selections, warnings: [...selections.warnings] }
}

async function readPackage(abs: string): Promise<PackageReadResult> {
  let isDir = false
  try {
    isDir = statSync(abs).isDirectory()
  } catch {
    throw new Error('选片包不存在或无法访问')
  }
  if (isDir) return readDirectoryPackage(abs)
  const ext = extname(abs).toLowerCase()
  if (ext === '.zip') return readZipPackage(abs)
  if (ext === '.lxpick' || ext === '.json') return readLooseSelections(abs)
  throw new Error('不支持的选片包格式（支持 .zip / .lxpick / .json 或已解压的文件夹）')
}

// ---------------------------------------------------------------------
// 对账
// ---------------------------------------------------------------------

function importSourcePath(raw: unknown): string {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as { path?: unknown }).path
    : undefined
  if (typeof input !== 'string' || !input.trim()) throw new Error('请选择要导入的选片包')
  const abs = resolvePath(input.trim())
  if (!isAbsolute(abs)) throw new Error('选片包路径必须是绝对路径')
  return abs
}

function packageWarning(text: string): PickDiffItem {
  return { fileId: '', name: '选片包提示', kind: 'missing-in-manifest', message: text }
}

/**
 * 解析选片包并生成对账预览（不写库）。
 * token 只存在内存里，10 分钟内有效；apply 时用 token 取回同一份解析结果，避免包被替换。
 */
export async function previewPickImport(raw: unknown): Promise<PickImportPreview> {
  const abs = importSourcePath(raw)
  const parsed = await readPackage(abs)
  const packageId = parsed.manifest?.packageId ?? parsed.selections.packageId
  if (parsed.manifest && parsed.selections.packageId !== parsed.manifest.packageId) {
    throw new Error('选片结果与选片包不匹配（packageId 不一致），可能混入了别的选片包')
  }

  // 项目归属：优先 manifest.projectId，其次按 packageId 找导出批次
  const roundRecord = roundByPackageId(packageId)
  const projectId = parsed.manifest?.projectId ?? roundRecord?.projectId ?? ''
  if (!projectId) {
    throw new Error('找不到该选片包对应的导出批次，请改用完整的选片包（.zip）导入')
  }
  const project = findProjectOrNull(projectId)
  if (!project) throw new Error('该选片包所属项目在当前软件中不存在（可能已被删除）')
  if (roundRecord && roundRecord.projectId !== projectId) {
    throw new Error('选片包与导出批次的项目不一致，可能混入了别的项目的回传文件')
  }

  const sessionId = parsed.manifest?.sessionId ?? roundRecord?.sessionId
  const sessionNames = sessionNameMap(project)
  const sessionName = parsed.manifest?.sessionName ??
    (sessionId ? sessionNames.get(sessionId) ?? sessionId : undefined)

  const roundNo = roundRecord?.round ??
    (parsed.selections.round > 0 ? parsed.selections.round : nextRoundNo(projectId))

  const filesById = new Map<string, ProjectFile>()
  for (const file of store.data.files) {
    if (file.projectId === projectId) filesById.set(file.id, file)
  }
  const manifestPhotos = new Map<string, PickPackagePhoto>()
  for (const photo of parsed.manifest?.photos ?? []) manifestPhotos.set(photo.id, photo)
  const selectionEntries = new Map<string, ImportSelectionEntry>()
  for (const entry of parsed.selections.photos) selectionEntries.set(entry.id, entry)

  // 备注截断由 normalizeSelections 汇总为包级 warning，这里只需要逐张对账
  const diffs: PickDiffItem[] = []
  const order: string[] = []
  for (const photo of parsed.manifest?.photos ?? []) order.push(photo.id)
  for (const entry of parsed.selections.photos) {
    if (!manifestPhotos.has(entry.id) && !order.includes(entry.id)) order.push(entry.id)
  }

  for (const fileId of order) {
    const file = filesById.get(fileId)
    const photo = manifestPhotos.get(fileId)
    const selection = selectionEntries.get(fileId)
    // manifest 缺失（只拿到 .lxpick）时无法还原导出时的本地标记，
    // 用上一次客户轨近似 base，避免已导入过的结果被重复判成冲突
    const base = photo
      ? statusOrUnmarked(photo.pickState?.status)
      : statusOrUnmarked(file?.picks?.client?.status)
    const ours = statusOrUnmarked(file?.picks?.local?.status)
    const theirs = selection ? selection.status : 'unmarked'
    let digestMismatch = false
    let extraMessage: string | undefined
    // 摘要只为「需要裁决 / 会写入」的照片计算：客户状态与本地一致时终选不会变化，
    // 逐张 sha256 几百个 RAW 会让预览卡死几分钟，这里换取可接受的响应速度。
    const needsDigest = Boolean(
      file && photo && isProtocolDigest(photo.digest) && selection && selection.status !== ours
    )
    if (needsDigest && file && photo) {
      try {
        if (originalDigest(file).toLowerCase() !== photo.digest.toLowerCase()) {
          digestMismatch = true
          extraMessage = '原图摘要与选片包不一致（原图可能被替换或重新导出过）'
        }
      } catch (err) {
        extraMessage = `无法校验原图摘要：${msg(err, '原图不可读')}`
      }
    }
    const context: DiffContext = {
      fileId,
      name: photo?.name ?? file?.name ?? fileId,
      hasFile: Boolean(file),
      hasManifest: Boolean(photo),
      hasSelection: Boolean(selection),
      base,
      ours,
      theirs,
      digestMismatch,
      digestChecked: Boolean(photo && isProtocolDigest(photo.digest)),
      ...(file?.picks?.local?.note ? { localNote: file.picks.local.note } : {}),
      ...(selection?.note ? { clientNote: selection.note } : {}),
      ...(file?.picks?.local ? { localEntry: file.picks.local } : {}),
      ...(selection ? { clientEntry: { status: selection.status, updatedAt: parsed.selections.savedAt || Date.now(), ...(selection.note ? { note: selection.note } : {}) } } : {}),
      ...(extraMessage ? { extraMessage } : {})
    }
    diffs.push(buildDiffItem(context))
    // 每 25 张让出一次事件循环：哈希是同步 I/O，避免大批照片把主进程卡住
    if (diffs.length % 25 === 0) await new Promise<void>((done) => setImmediate(done))
  }

  const conflicts = diffs.filter((item) => item.kind === 'conflict')
  const warnings: PickDiffItem[] = diffs.filter((item) => item.kind === 'digest-mismatch' ||
    item.kind === 'missing-file' || item.kind === 'missing-in-manifest' ||
    item.kind === 'missing-in-result' || item.kind === 'local-only')
  for (const text of parsed.warnings) warnings.push(packageWarning(text))

  const autoCount = diffs.filter((item) => item.kind === 'auto-client' || item.kind === 'same').length
  const exportedAt = roundRecord?.exportedAt ?? parsed.manifest?.generatedAt
  const token = nanoid()
  const previewEntry: PendingImport = {
    token,
    expiresAt: Date.now() + PREVIEW_TTL_MS,
    sourcePath: abs,
    packageId,
    projectId,
    ...(sessionId ? { sessionId } : {}),
    ...(sessionName ? { sessionName } : {}),
    roundNo,
    ...(typeof exportedAt === 'number' && exportedAt > 0 ? { exportedAt } : {}),
    hideAmount: parsed.manifest?.hideAmount === true,
    selections: parsed.selections,
    manifestPhotos,
    selectionEntries,
    diffs,
    conflicts,
    warnings
  }
  purgePreviews()
  previews.set(token, previewEntry)

  const preview: PickImportPreview = {
    packageId,
    projectId,
    ...(sessionId ? { sessionId } : {}),
    ...(sessionName ? { sessionName } : {}),
    round: roundNo,
    ...(parsed.selections.clientName ? { clientName: parsed.selections.clientName } : {}),
    ...(parsed.selections.clientNote ? { clientNote: parsed.selections.clientNote } : {}),
    ...(previewEntry.exportedAt ? { exportedAt: previewEntry.exportedAt } : {}),
    total: parsed.manifest?.photos.length ?? parsed.selections.photos.length,
    autoCount,
    conflicts,
    warnings,
    token,
    sourcePath: abs,
    summary: parsed.selections.summary
  }
  return preview
}

// ---------------------------------------------------------------------
// 应用导入
// ---------------------------------------------------------------------

const VERDICT_ACTIONS: readonly PickVerdict['action'][] = [
  'adopt-client',
  'keep-local',
  'take-high',
  'reset'
]

function parseApplyOptions(raw: unknown): {
  token: string
  strategy: PickVerdictStrategy | null
  verdicts: Map<string, PickVerdict['action']>
  markDone: boolean
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('导入参数格式不正确')
  const input = raw as PickImportApplyOptions & Record<string, unknown>
  const token = typeof input.token === 'string' ? input.token.trim() : ''
  if (!token) throw new Error('导入预览已失效，请重新预览后再导入')
  let strategy: PickVerdictStrategy | null = null
  const rawStrategy = (raw as Record<string, unknown>).strategy
  if (rawStrategy !== undefined && rawStrategy !== null && rawStrategy !== '') {
    strategy = normalizeVerdictPolicy(rawStrategy)
    if (!strategy) throw new Error('选片裁决策略不合法')
  }
  const verdicts = new Map<string, PickVerdict['action']>()
  if (input.verdicts !== undefined) {
    if (!Array.isArray(input.verdicts)) throw new Error('逐条裁决格式不正确')
    if (input.verdicts.length > MAX_IMPORT_PHOTOS) throw new Error('逐条裁决数量过多')
    for (const item of input.verdicts) {
      if (!item || typeof item !== 'object') continue
      const fileId = cleanText((item as PickVerdict).fileId, 120)
      const action = (item as PickVerdict).action
      if (!fileId || !VERDICT_ACTIONS.includes(action)) continue
      verdicts.set(fileId, action)
    }
  }
  return { token, strategy, verdicts, markDone: input.markDone === true }
}

/**
 * 应用导入：写客户轨 + 按策略 / 逐条裁决写终选轨，并保存撤销快照。
 * 返回本轮统计；失败抛中文错误。
 */
export function applyPickImport(raw: unknown): PickImportApplyResult {
  const options = parseApplyOptions(raw)
  const entry = previews.get(options.token)
  if (!entry) throw new Error('预览已失效，请重新选择选片包并预览')
  if (Date.now() > entry.expiresAt) {
    previews.delete(options.token)
    throw new Error('预览已过期（超过 10 分钟），请重新选择选片包并预览')
  }
  const strategy = options.strategy ?? verdictPolicyOf(entry.projectId)
  const roundNo = entry.roundNo
  const packageId = entry.packageId
  const now = Date.now()

  const snapshots: Record<string, PickTracks> = {}
  const takeSnapshot = (file: ProjectFile): void => {
    if (Object.prototype.hasOwnProperty.call(snapshots, file.id)) return
    snapshots[file.id] = structuredClone(file.picks ?? {})
  }

  const filesById = new Map<string, ProjectFile>()
  for (const file of store.data.files) {
    if (file.projectId === entry.projectId) filesById.set(file.id, file)
  }

  let applied = 0
  let conflictsResolved = 0
  let skipped = 0

  const clientEntryFor = (fileId: string): ImportSelectionEntry | null =>
    entry.selectionEntries.get(fileId) ?? null

  for (const diff of entry.diffs) {
    const file = filesById.get(diff.fileId)
    const clientEntry = clientEntryFor(diff.fileId)
    const verdictAction = options.verdicts.get(diff.fileId)

    if (diff.kind === 'missing-file' || diff.kind === 'missing-in-result' || diff.kind === 'local-only') {
      skipped += 1
      continue
    }
    if (!file || !clientEntry) {
      skipped += 1
      continue
    }

    const clientPick = {
      status: clientEntry.status,
      updatedAt: now,
      ...(clientEntry.note ? { note: clientEntry.note } : {})
    }

    // 原图摘要不符 / 选片包之外的照片：只有显式裁决「采用客户」才强制写入
    if (diff.kind === 'missing-in-manifest' || diff.kind === 'digest-mismatch') {
      if (verdictAction !== 'adopt-client') {
        skipped += 1
        continue
      }
      takeSnapshot(file)
      writeClientTrack(file, clientPick, roundNo, packageId)
      writeEffective(file, clientPick, 'client')
      applied += 1
      continue
    }

    if (diff.kind === 'auto-client') {
      takeSnapshot(file)
      writeClientTrack(file, clientPick, roundNo, packageId)
      writeEffective(file, clientPick, 'client')
      applied += 1
      continue
    }

    if (diff.kind === 'same') {
      takeSnapshot(file)
      writeClientTrack(file, clientPick, roundNo, packageId)
      // 双方一致：终选沿用本地；本地为空时采用客户结果
      if (file.picks?.local) writeEffective(file, file.picks.local, 'local')
      else writeEffective(file, clientPick, 'client')
      applied += 1
      continue
    }

    // conflict：客户轨无论如何都记录客户意见，再按策略 / 裁决决定终选
    takeSnapshot(file)
    writeClientTrack(file, clientPick, roundNo, packageId)
    const resolution = resolveConflict(strategy, verdictAction)
    if (resolution === 'unresolved') {
      // manual：留在冲突列表里等人工逐条裁决，终选轨保持原样
      applied += 1
      continue
    }
    if (resolution === 'client') {
      writeEffective(file, clientPick, 'client')
    } else if (resolution === 'local') {
      const local = file.picks?.local
      if (local) writeEffective(file, local, 'local')
      else writeEffective(file, clientPick, 'client')
    } else if (resolution === 'high') {
      const localStatus = statusOrUnmarked(file.picks?.local?.status)
      const status = higherStatus(localStatus, clientEntry.status)
      if (status === clientEntry.status) writeEffective(file, clientPick, 'take-high')
      else writeEffective(file, file.picks?.local ?? clientPick, 'take-high')
    } else if (resolution === 'reset') {
      writeEffective(file, null, 'client')
    }
    conflictsResolved += 1
    applied += 1
  }

  // 批次：没有导出记录时补一条（例如换过电脑 / 只拿到回传文件）
  let round = roundByPackageId(packageId)
  if (!round) {
    round = {
      id: nanoid(),
      packageId,
      projectId: entry.projectId,
      exportedAt: entry.exportedAt ?? now,
      status: 'imported',
      round: roundNo
    }
    store.data.pickRounds.push(round)
  }
  round.importedAt = now
  round.status = options.markDone ? 'done' : 'imported'
  round.round = round.round || roundNo
  round.summary = entry.selections.summary
  if (entry.selections.clientName) round.clientName = entry.selections.clientName
  if (entry.sessionId && !round.sessionId) round.sessionId = entry.sessionId
  if (Object.keys(snapshots).length > 0) round.undo = { at: now, picks: snapshots }
  else delete round.undo
  store.save()
  previews.delete(options.token)

  return {
    round,
    applied,
    conflictsResolved,
    skipped,
    undoable: Boolean(round.undo && Object.keys(round.undo.picks).length > 0)
  }
}

// ---------------------------------------------------------------------
// 撤销导入
// ---------------------------------------------------------------------

/** 撤销某次导入：只恢复快照里有的文件，撤销后不可重复撤销。 */
export function undoPickImport(raw: unknown): PickRoundRecord {
  const roundId = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as { roundId?: unknown }).roundId
    : undefined
  if (typeof roundId !== 'string' || !roundId.trim()) throw new Error('批次 id 无效')
  const round = store.data.pickRounds.find((item) => item.id === roundId.trim())
  if (!round) throw new Error('批次不存在或已被删除')
  const undo = round.undo
  if (!undo || !undo.picks || typeof undo.picks !== 'object') {
    throw new Error('该批次没有可撤销的导入记录')
  }
  const entries = Object.entries(undo.picks)
  if (!entries.length) throw new Error('该批次没有可撤销的导入记录')
  const restorable = entries.filter(([fileId]) =>
    store.data.files.some((item) => item.id === fileId))
  if (!restorable.length) throw new Error('导入时涉及的文件已被删除，没有可恢复的数据')
  let restored = 0
  for (const [fileId, picks] of restorable) {
    const file = store.data.files.find((item) => item.id === fileId)
    if (!file) continue
    file.picks = structuredClone(picks ?? {})
    restored += 1
  }
  round.status = 'exported'
  round.importedAt = undefined
  delete round.undo
  store.save()
  if (restored === 0) throw new Error('导入时涉及的文件已被删除，没有可恢复的数据')
  return round
}

// ---------------------------------------------------------------------
// 批次列表
// ---------------------------------------------------------------------

export function listPickRounds(raw: unknown): PickRoundRecord[] {
  const projectId = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as { projectId?: unknown }).projectId
    : undefined
  if (typeof projectId !== 'string' || !projectId.trim()) throw new Error('项目 id 无效')
  if (!findProjectOrNull(projectId)) throw new Error('项目不存在或已被删除')
  return store.data.pickRounds
    .filter((round) => round && round.projectId === projectId)
    .sort((a, b) => (b.exportedAt || 0) - (a.exportedAt || 0) || (b.round || 0) - (a.round || 0))
}

/** 导入模块内部工具导出（供测试 / 诊断检查分类规则）。 */
export const __pickImportInternals = {
  safeEntryName,
  classifyEntry,
  parseJsonObject,
  parseManifestScript,
  normalizeManifest,
  normalizeSelections,
  MAX_PACKAGE_BYTES,
  MAX_ENTRY_BYTES,
  MAX_TOTAL_BYTES,
  MAX_ENTRIES
}
