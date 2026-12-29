// 2026-12-01 · 0.28.2 校验主窗口 IPC 并在迁移期间暂停业务请求。
import { handleIpc } from '@/util/ipc'
// 品牌资产库模块 —— LOGO / 色值 / 字体 / 标准版式的版本管理、项目引用与 PDF 规范导出。
// 品牌库独立存放在 <数据目录>/brand/library.json，文件按资产 + 版本分目录保存，
// 旧版本只追加不覆盖，避免项目引用绑定到被就地改坏的文件。
import { app, BrowserWindow, dialog, net } from 'electron'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync
} from 'fs'
import { promises as fsp } from 'fs'
import type { Stats } from 'fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'
import { removeSync } from 'fs-extra'
import { nanoid } from 'nanoid'
import {
  CH,
  type BrandAsset,
  type BrandAssetKind,
  type BrandAssetVersion,
  type BrandLibrary,
  type BrandLogoCandidate,
  type BrandOutdatedReference,
  type BrandReference,
  type BrandReferencesResult,
  type IpcResult,
  type Project
} from '@shared/types'
import { store } from '@/store'
import {
  isPathInside,
  isRealPathInside,
  isUncPath,
  isValidFileId,
  resolveProjectFile
} from '@/util/security'
import { isPickedPath } from '@/util/pickedPaths'
import { logError, logWarn } from '@/util/logger'
import { runMedia } from '@/media/process'
import { withImageSource } from '@/files/photoProtocol'
import { renderPhoto, writePhotoThumb } from '@/photo/thumbs'
import { createHash } from 'crypto'
import { regularImagePath } from '@/util/security'

/** 单个品牌文件的大小上限：50MB。 */
const MAX_FILE_BYTES = 50 * 1024 * 1024
/** 导出 PDF 时嵌入字体文件的上限：超过后只显示字体名。 */
const MAX_FONT_EMBED_BYTES = 8 * 1024 * 1024
/** 字体预览允许读回的原始字节上限：只有字体能读回，且限制 10MB。 */
const MAX_FONT_DATAURL_BYTES = 10 * 1024 * 1024
/** 导出 PDF 时等待字体加载的上限：超时后继续导出，避免损坏字体卡住隐藏窗口。 */
const FONT_READY_TIMEOUT_MS = 20_000
/** printToPDF 的上限：超时返回中文错误，避免导出永久挂起。 */
const PRINT_TIMEOUT_MS = 20_000
/** SVG 色值提取的读取上限：1MB。 */
const MAX_SVG_PALETTE_BYTES = 1024 * 1024
/** 文件库中「看起来是 LOGO」的文件名规则。 */
const LOGO_NAME_PATTERN = /logo|标志|标识|brandmark|brand-mark/i
/** 明确不是 LOGO 的文件名（如 not-logo / 无logo），优先于上面的识别规则。 */
const LOGO_EXCLUDE_PATTERN = /not[\s_-]?logo|no[\s_-]?logo|notlogo|非logo|无logo/i

/** 各类型允许的扩展名（统一小写，含点）。 */
const LOGO_EXTS = new Set(['.png', '.jpg', '.jpeg', '.svg', '.webp', '.ai', '.psd', '.pdf'])
const FONT_EXTS = new Set(['.ttf', '.otf', '.woff', '.woff2'])
const LAYOUT_EXTS = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.svg'])
/** 能直接嵌入 HTML / 由 nativeImage 读取的图片扩展名。 */
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.svg', '.webp'])

/** 扩展名 → MIME。 */
const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.ai': 'application/postscript',
  '.psd': 'image/vnd.adobe.photoshop',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
}

/** @font-face 的 format 值。 */
const FONT_FORMATS: Record<string, string> = {
  '.ttf': 'truetype',
  '.otf': 'opentype',
  '.woff': 'woff',
  '.woff2': 'woff2'
}

/** 分区标题与引用列表里的类型文案。 */
const KIND_LABELS: Record<BrandAssetKind, string> = {
  logo: 'LOGO',
  color: '色值',
  font: '字体',
  layout: '标准版式'
}

/** 业务校验异常：只有这类异常的 message 会原样返回给渲染进程。 */
class BrandError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BrandError'
  }
}

function fail(message: string): never {
  throw new BrandError(message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function textValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 模块内品牌库缓存；数据目录切换后自动失效。 */
let cachedDir = ''
let cachedLibrary: BrandLibrary | null = null

function brandRootDir(): string {
  return join(store.getDataDir(), 'brand')
}

function assetsRootDir(): string {
  return join(brandRootDir(), 'assets')
}

function emptyLibrary(): BrandLibrary {
  return { assets: [], references: [] }
}

function cloneLibrary(lib: BrandLibrary): BrandLibrary {
  return JSON.parse(JSON.stringify(lib)) as BrandLibrary
}

/** #RGB / #RRGGBB → #RRGGBB；格式不合法返回 null。 */
function parseHex(value: unknown): string | null {
  const input = textValue(value)
  const matched = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(input)
  if (!matched) return null
  const digits = matched[1]
  const full =
    digits.length === 3
      ? digits
          .split('')
          .map((char) => `${char}${char}`)
          .join('')
      : digits
  return `#${full.toUpperCase()}`
}

function normalizeHex(value: unknown): string {
  const hex = parseHex(value)
  if (!hex) fail('色值必须是 #RGB 或 #RRGGBB 格式')
  return hex
}

/** 色值转 RGB 文本，供 PDF 展示。 */
function hexToRgbText(hex: string): string {
  const digits = hex.replace('#', '')
  if (digits.length !== 6) return 'RGB(—)'
  const r = Number.parseInt(digits.slice(0, 2), 16)
  const g = Number.parseInt(digits.slice(2, 4), 16)
  const b = Number.parseInt(digits.slice(4, 6), 16)
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return 'RGB(—)'
  return `RGB(${r}, ${g}, ${b})`
}

function mimeForExt(ext: string): string {
  return MIME_BY_EXT[ext.toLowerCase()] ?? 'application/octet-stream'
}

/** 只接受规则内 MIME，避免损坏的库文件把任意内容拼进 data URL / CSS。 */
function safeMime(value: unknown, ext: string): string {
  const mime = textValue(value)
  return /^[a-z]+\/[a-z0-9.+-]+$/i.test(mime) ? mime : mimeForExt(ext)
}

function toBrandRelative(abs: string): string {
  return relative(brandRootDir(), abs).replace(/\\/g, '/')
}

/**
 * 校验并规范化相对品牌资产目录的路径。
 * 兼容相对品牌目录（assets/…）与相对数据目录（brand/assets/…）两种历史写法，
 * 拒绝绝对路径、盘符路径与 .. 穿越，并且必须最终位于 brand/assets 内。
 */
function normalizeStoredRelativePath(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().replace(/\\/g, '/')
  if (!normalized || normalized.includes('\u0000') || isAbsolute(normalized)) return null
  if (/^[A-Za-z]:/.test(normalized)) return null
  if (normalized.split('/').some((part) => part === '' || part === '..')) return null
  const candidates = [resolve(brandRootDir(), normalized), resolve(store.getDataDir(), normalized)]
  if (!candidates.some((candidate) => isPathInside(assetsRootDir(), candidate))) return null
  return normalized
}

/**
 * 把版本记录里的相对路径解析为真实文件：
 * 支持相对品牌目录（assets/…）与相对数据目录（brand/assets/…）两种历史写法，
 * 最终必须落在 brand/assets 内；符号链接 / 目录联接不能把读取引到目录之外。
 */
function resolveStoredFile(relativePath: unknown): string | null {
  const value = normalizeStoredRelativePath(relativePath)
  if (!value) return null
  const candidates = [resolve(brandRootDir(), value), resolve(store.getDataDir(), value)]
  for (const candidate of candidates) {
    if (!isPathInside(assetsRootDir(), candidate)) continue
    try {
      // lstat 不跟随链接：链接文件直接拒绝，避免 data 目录里的链接指向系统文件
      const stats = lstatSync(candidate)
      if (stats.isSymbolicLink() || !stats.isFile()) continue
      // 再用真实路径兜底：父目录是目录联接时，字符串包含判断看不出来
      if (!isRealPathInside(assetsRootDir(), candidate)) continue
      return candidate
    } catch {
      /* 继续尝试另一个候选根目录 */
    }
  }
  return null
}

// ---------------- 品牌库读写 ----------------

function normalizePalette(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const value = item.trim().toUpperCase()
    // palette 只接受完整的 #RRGGBB，不兼容 #RGB
    if (!/^#[0-9A-F]{6}$/.test(value)) continue
    if (seen.has(value)) continue
    seen.add(value)
    result.push(value)
    if (result.length >= 6) break
  }
  return result.length > 0 ? result : undefined
}

function normalizeVersion(raw: unknown): BrandAssetVersion | null {
  if (!isRecord(raw)) return null
  const version = Number(raw.version)
  if (!Number.isInteger(version) || version < 1) return null
  const result: BrandAssetVersion = {
    version,
    createdAt: finiteNumber(raw.createdAt, Date.now())
  }
  if(typeof raw.studioData==='string'&&raw.studioData.length<=2_000_000)result.studioData=raw.studioData
  const fileName = textValue(raw.fileName)
  if (fileName) result.fileName = fileName
  const relativePath = normalizeStoredRelativePath(raw.relativePath)
  if (relativePath) result.relativePath = relativePath
  const previewRelativePath = normalizeStoredRelativePath(raw.previewRelativePath)
  if (previewRelativePath) result.previewRelativePath = previewRelativePath
  const mime = textValue(raw.mime)
  if (mime) result.mime = mime
  if (typeof raw.size === 'number' && Number.isFinite(raw.size) && raw.size >= 0) {
    result.size = raw.size
  }
  const colorValue = parseHex(raw.colorValue)
  if (colorValue) result.colorValue = colorValue
  const fontName = textValue(raw.fontName)
  if (fontName) result.fontName = fontName
  const palette = normalizePalette(raw.palette)
  if (palette) result.palette = palette
  const note = textValue(raw.note)
  if (note) result.note = note
  return result
}

function normalizeAsset(raw: unknown): BrandAsset | null {
  if (!isRecord(raw)) return null
  const id = textValue(raw.id)
  if (!id || !isValidFileId(id)) return null
  const kind = raw.kind
  if (kind !== 'logo' && kind !== 'color' && kind !== 'font' && kind !== 'layout') return null
  const name = textValue(raw.name)
  if (!name) return null

  const versionsRaw = Array.isArray(raw.versions) ? raw.versions : []
  const byVersion = new Map<number, BrandAssetVersion>()
  for (const item of versionsRaw) {
    const version = normalizeVersion(item)
    if (version) byVersion.set(version.version, version)
  }
  if (byVersion.size === 0) return null
  const versions = [...byVersion.values()].sort((a, b) => a.version - b.version)

  const current = Number(raw.currentVersion)
  const currentVersion =
    Number.isInteger(current) && byVersion.has(current)
      ? current
      : versions[versions.length - 1].version
  const createdAt = finiteNumber(raw.createdAt, Date.now())
  const asset: BrandAsset = {
    id,
    kind,
    name: [...name].slice(0, 120).join(''),
    currentVersion,
    versions,
    createdAt,
    updatedAt: finiteNumber(raw.updatedAt, createdAt)
  }
  const description = textValue(raw.description)
  if (description) asset.description = description
  const sourceFileId = textValue(raw.sourceFileId)
  if (sourceFileId && isValidFileId(sourceFileId)) asset.sourceFileId = sourceFileId
  if(typeof raw.studioAlias==='string'&&isValidFileId(raw.studioAlias))asset.studioAlias=raw.studioAlias
  const sourceProjectId = textValue(raw.sourceProjectId)
  if (sourceProjectId) asset.sourceProjectId = sourceProjectId
  return asset
}

function normalizeReference(raw: unknown): BrandReference | null {
  if (!isRecord(raw)) return null
  const id = textValue(raw.id)
  const projectId = textValue(raw.projectId)
  const assetId = textValue(raw.assetId)
  if (!id || !isValidFileId(id)) return null
  if (!projectId || !assetId || !isValidFileId(assetId)) return null
  const assetVersion = Number(raw.assetVersion)
  if (!Number.isInteger(assetVersion) || assetVersion < 1) return null
  const createdAt = finiteNumber(raw.createdAt, Date.now())
  const reference: BrandReference = {
    id,
    projectId,
    assetId,
    assetVersion,
    createdAt,
    updatedAt: finiteNumber(raw.updatedAt, createdAt)
  }
  if(typeof raw.studioFile==='string')reference.studioFile=raw.studioFile
  const label = textValue(raw.label)
  if (label) reference.label = label
  return reference
}

function normalizeLibrary(raw: unknown): BrandLibrary {
  if (!isRecord(raw)) return emptyLibrary()
  const assets = (Array.isArray(raw.assets) ? raw.assets : [])
    .map(normalizeAsset)
    .filter((asset): asset is BrandAsset => asset !== null)
  const assetIds = new Set(assets.map((asset) => asset.id))
  const references = (Array.isArray(raw.references) ? raw.references : [])
    .map(normalizeReference)
    .filter((ref): ref is BrandReference => ref !== null && assetIds.has(ref.assetId))
  return { assets, references }
}

/** 把损坏的品牌库改名备份；改名失败时退回复制。返回备份路径（失败为空串）。 */
function backupBrokenLibrary(file: string): string {
  const stamp = timestampForFile(new Date())
  const backup = `${file}.corrupt-${stamp}`
  try {
    renameSync(file, backup)
    return backup
  } catch {
    try {
      copyFileSync(file, backup)
      unlinkSync(file)
      return backup
    } catch {
      return ''
    }
  }
}

function loadLibraryFromDisk(dir: string): BrandLibrary {
  const file = join(dir, 'brand', 'library.json')
  if (!existsSync(file)) return emptyLibrary()
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return normalizeLibrary(raw)
  } catch (err) {
    const backup = backupBrokenLibrary(file)
    logError('品牌库文件读取失败，已备份并使用空库', { backup, error: err })
    return emptyLibrary()
  }
}

function getLibrary(): BrandLibrary {
  const dir = store.getDataDir()
  const key = resolve(dir)
  if (cachedLibrary && cachedDir === key) return cachedLibrary
  const loaded = loadLibraryFromDisk(dir)
  cachedDir = key
  cachedLibrary = loaded
  return loaded
}

/** 临时文件 + rename 原子替换 library.json；成功后才更新缓存。 */
async function saveLibrary(lib: BrandLibrary): Promise<void> {
  const dir = store.getDataDir()
  const file = join(dir, 'brand', 'library.json')
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    await fsp.mkdir(dirname(file), { recursive: true })
    await fsp.writeFile(tmp, JSON.stringify(lib, null, 2), 'utf8')
    await fsp.rename(tmp, file)
  } catch (err) {
    try {
      await fsp.unlink(tmp)
    } catch {
      /* 临时文件可能未创建 */
    }
    logError('保存品牌库失败', err)
    throw err
  }
  cachedDir = resolve(dir)
  cachedLibrary = lib
}

// ---------------- 输入校验 ----------------

interface BrandCreatePayload {
  kind?: BrandAssetKind
  name?: string
  description?: string
  filePath?: string
  colorValue?: string
  fontName?: string
}

interface BrandAddVersionPayload {
  assetId?: string
  filePath?: string
  colorValue?: string
  fontName?: string
  note?: string
}

interface BrandUpdatePayload {
  assetId?: string
  patch?: { name?: string; description?: string }
}

interface BrandReferencePayload {
  projectId?: string
  assetId?: string
  label?: string
}

interface BrandIdPayload {
  id?: string
}

interface BrandAssetIdPayload {
  assetId?: string
}

interface BrandSyncPayload {
  id?: string
}

interface BrandExportPayload {
  projectId?: string
}

interface BrandImportLogoPayload {
  fileId?: string
  filePath?: string
  name?: string
}

interface BrandAssetDataUrlPayload {
  assetId?: string
  version?: number
}

/** 版本写入所需的原始参数（create / addVersion 共用）。 */
interface VersionInput {
  filePath?: unknown
  colorValue?: unknown
  fontName?: unknown
  note?: unknown
  /** true 表示 filePath 必须来自主进程文件对话框（项目文件 fileId 来源为 false）。 */
  requirePicked?: boolean
}

function cleanName(value: unknown): string {
  const name = textValue(value)
  if (!name) fail('资产名称不能为空')
  if ([...name].length > 120) fail('资产名称不能超过 120 个字符')
  return name
}

function cleanOptionalText(value: unknown): string {
  return textValue(value)
}

function cleanFontName(value: unknown, fileName: string): string {
  const name = textValue(value)
  if (name) return name
  return basename(fileName, extname(fileName)) || '品牌字体'
}

function requireValidId(value: unknown, message: string): string {
  const id = textValue(value)
  if (!id || !isValidFileId(id)) fail(message)
  return id
}

function requireProject(value: unknown): Project {
  const id = textValue(value)
  if (!id) fail('请先选择项目')
  const project = store.data.projects.find((item) => item.id === id)
  if (!project) fail('项目不存在或已被删除')
  return project
}

function asKind(value: unknown): BrandAssetKind {
  if (value === 'logo' || value === 'color' || value === 'font' || value === 'layout') return value
  fail('资产类型只能是 LOGO、色值、字体或标准版式')
}

interface SourceFile {
  abs: string
  ext: string
  size: number
  fileName: string
}

function statSource(abs: string): Stats {
  try {
    return statSync(abs)
  } catch {
    fail('文件不存在或无法访问')
  }
}

/**
 * 校验用户选择的品牌源文件：绝对路径、非 UNC、存在且是文件、大小与扩展名合法。
 * requirePicked 为 true 时还要求该路径是主进程文件对话框刚刚选中的，
 * 防止渲染进程直接构造任意本地路径导入 / 复制。
 */
function validateSource(
  value: unknown,
  allowed: ReadonlySet<string>,
  kindLabel: string,
  requirePicked: boolean
): SourceFile {
  const input = textValue(value)
  if (!input) fail(`请选择${kindLabel}文件`)
  if (input.includes('\u0000') || isUncPath(input)) {
    fail('不支持网络路径，请选择本地文件')
  }
  if (!isAbsolute(input)) fail('文件路径必须是绝对路径')
  const abs = resolve(input)
  if (requirePicked && !isPickedPath(abs)) fail('请通过「选择文件」按钮选择文件')
  const stats = statSource(abs)
  if (!stats.isFile()) fail('请选择文件，不能是文件夹')
  if (stats.size > MAX_FILE_BYTES) fail('单个文件不能超过 50MB')
  const ext = extname(abs).toLowerCase()
  if (!allowed.has(ext)) fail(`仅支持 ${[...allowed].join('、')} 格式`)
  return { abs, ext, size: stats.size, fileName: basename(abs) }
}

/** 源文件先复制到临时文件再改名，避免中途失败留下半个版本文件。 */
async function copyBrandFile(src: string, dest: string): Promise<void> {
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`
  try {
    await fsp.mkdir(dirname(dest), { recursive: true })
    await fsp.copyFile(src, tmp)
    await fsp.rename(tmp, dest)
  } catch (err) {
    try {
      await fsp.unlink(tmp)
    } catch {
      /* 临时文件可能未创建 */
    }
    logError('复制品牌文件失败', err)
    throw new BrandError('复制品牌文件失败，请检查文件是否可读')
  }
}

function removeAssetDirQuietly(assetId: string): void {
  try {
    removeSync(join(assetsRootDir(), assetId))
  } catch (err) {
    logWarn('清理品牌资产目录失败', err)
  }
}

// ---------------- 色值自动识别 ----------------

/** 单个通道按 16 量化；255 落在最后一档，便于过滤纯白。 */
function quantizeChannel(value: number): number {
  return Math.min(255, Math.round(value / 16) * 16)
}

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (value: number): string =>
    Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`.toUpperCase()
}

function hexToRgbTriplet(hex: string): [number, number, number] {
  const digits = hex.replace('#', '')
  if (digits.length !== 6) return [0, 0, 0]
  return [
    Number.parseInt(digits.slice(0, 2), 16),
    Number.parseInt(digits.slice(2, 4), 16),
    Number.parseInt(digits.slice(4, 6), 16)
  ]
}

function isNearWhite(hex: string): boolean {
  const [r, g, b] = hexToRgbTriplet(hex)
  return r > 245 && g > 245 && b > 245
}

/** 两个颜色是否足够接近：RGB 各通道差值都小于 24。 */
function isCloseColor(a: string, b: string): boolean {
  const [ar, ag, ab] = hexToRgbTriplet(a)
  const [br, bg, bb] = hexToRgbTriplet(b)
  return Math.abs(ar - br) < 24 && Math.abs(ag - bg) < 24 && Math.abs(ab - bb) < 24
}

/** 按出现次数排序，最多 6 个；过滤接近纯白，若过滤后为空则保留原结果。 */
function paletteFromCounts(counts: Map<string, number>, filterWhite: boolean): string[] {
  const all = [...counts.entries()]
  if (all.length === 0) return []
  const visible = filterWhite ? all.filter(([hex]) => !isNearWhite(hex)) : all
  const selected = visible.length > 0 ? visible : all
  selected.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))

  // 同一色系的渐变很容易占满 6 个名额：把各通道差值都小于 24 的颜色合并到占比最高的代表色
  const merged: Array<[string, number]> = []
  for (const [hex, count] of selected) {
    const hit = merged.find(([other]) => isCloseColor(hex, other))
    if (hit) {
      hit[1] += count
    } else {
      merged.push([hex, count])
    }
  }
  merged.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  return merged.slice(0, 6).map(([hex]) => hex)
}

/** PNG / JPG / JPEG / WEBP：缩放后按 BGRA 取样，忽略透明像素。 */
async function paletteFromRaster(abs: string): Promise<string[]> {
  try {
    const { bitmap } = await withImageSource(abs, source =>
      renderPhoto({ source, thumbnail: false, metrics: false, sampleColors: true }))
    if (!bitmap) return []
    const counts = new Map<string, number>()
    // Electron 的原始位图是 BGRA：b, g, r, a
    for (let i = 0; i + 3 < bitmap.length; i += 4) {
      const b = bitmap[i]
      const g = bitmap[i + 1]
      const r = bitmap[i + 2]
      const alpha = bitmap[i + 3]
      if (alpha < 24) continue
      const hex = rgbToHex(quantizeChannel(r), quantizeChannel(g), quantizeChannel(b))
      counts.set(hex, (counts.get(hex) ?? 0) + 1)
    }
    return paletteFromCounts(counts, true)
  } catch {
    return []
  }
}

/** SVG：直接从文本提取 #RGB / #RRGGBB 与 rgb(r,g,b)。 */
async function paletteFromSvg(abs: string): Promise<string[]> {
  try {
    const stats = await fsp.stat(abs)
    if (!stats.isFile() || stats.size > MAX_SVG_PALETTE_BYTES) return []
    const raw = await fsp.readFile(abs, 'utf8')
    const counts = new Map<string, number>()
    const add = (hex: string): void => {
      const normalized = parseHex(hex)
      if (!normalized) return
      counts.set(normalized, (counts.get(normalized) ?? 0) + 1)
    }

    for (const matched of raw.matchAll(/#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})\b/g)) {
      add(matched[0])
    }
    for (const matched of raw.matchAll(
      /rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)/gi
    )) {
      const r = Number(matched[1])
      const g = Number(matched[2])
      const b = Number(matched[3])
      if (r > 255 || g > 255 || b > 255) continue
      add(rgbToHex(r, g, b))
    }
    return paletteFromCounts(counts, true)
  } catch {
    return []
  }
}

/** AI / PDF：复用 parseAiFile 提取的色值；PSD 暂不提取。 */
async function paletteFromDocument(abs: string, ext: string): Promise<string[]> {
  if (ext === '.psd') return []
  try {
    const parsed = await runMedia('document', abs, assetsRootDir())
    const result: string[] = []
    const seen = new Set<string>()
    for (const color of parsed.colors ?? []) {
      const hex = parseHex(color.hex)
      if (!hex || seen.has(hex)) continue
      seen.add(hex)
      result.push(hex)
      if (result.length >= 6) break
    }
    return result
  } catch {
    return []
  }
}

/** 统一的 LOGO 色值提取入口：失败一律返回空数组，绝不阻断资产创建。 */
async function extractLogoPalette(abs: string, ext: string): Promise<string[]> {
  try {
    if (ext === '.svg') return paletteFromSvg(abs)
    if (IMAGE_EXTS.has(ext)) return paletteFromRaster(abs)
    if (ext === '.ai' || ext === '.pdf') return await paletteFromDocument(abs, ext)
    return []
  } catch {
    return []
  }
}

/** 把文件库缩略图复制成 LOGO 预览图；失败或不存在时返回 undefined。 */
async function createLogoPreview(fileId: string, assetId: string, version: number): Promise<string | undefined> {
  if (!isValidFileId(fileId)) return undefined
  const source = join(store.getThumbsDir(), `${fileId}.png`)
  try {
    if (!(await fsp.lstat(source)).isFile()) return undefined
  } catch {
    return undefined
  }
  const dest = join(assetsRootDir(), assetId, `v${version}-preview.png`)
  try {
    await fsp.mkdir(dirname(dest), { recursive: true })
    await fsp.copyFile(source, dest)
    return toBrandRelative(dest)
  } catch (err) {
    try {
      if (existsSync(dest)) unlinkSync(dest)
    } catch {
      /* 尽力清理 */
    }
    logWarn('复制 LOGO 预览图失败', err)
    return undefined
  }
}

// ---------------- 版本与资产操作 ----------------

interface BuiltVersion {
  version: BrandAssetVersion
  filePath?: string
}

/** 按资产类型校验输入并生成版本记录；文件类资产会同时复制到版本文件路径。 */
async function buildVersion(
  assetId: string,
  kind: BrandAssetKind,
  input: VersionInput,
  version: number
): Promise<BuiltVersion> {
  const note = cleanOptionalText(input.note)
  const createdAt = Date.now()

  if (kind === 'color') {
    const data: BrandAssetVersion = { version, colorValue: normalizeHex(input.colorValue), createdAt }
    if (note) data.note = note
    return { version: data }
  }

  const allowed = kind === 'logo' ? LOGO_EXTS : kind === 'font' ? FONT_EXTS : LAYOUT_EXTS
  const source = validateSource(
    input.filePath,
    allowed,
    KIND_LABELS[kind],
    input.requirePicked === true
  )
  const dest = join(assetsRootDir(), assetId, `v${version}${source.ext}`)
  if (existsSync(dest)) fail('该品牌版本文件已存在，请刷新后重试')
  await copyBrandFile(source.abs, dest)

  const data: BrandAssetVersion = {
    version,
    fileName: source.fileName,
    relativePath: toBrandRelative(dest),
    mime: mimeForExt(source.ext),
    size: source.size,
    createdAt
  }
  if (kind === 'font') data.fontName = cleanFontName(input.fontName, source.fileName)
  if (kind === 'logo') data.palette = await extractLogoPalette(source.abs, source.ext)
  if (note) data.note = note
  return { version: data, filePath: dest }
}

/** 品牌库写操作串行化：避免并发增加版本 / 引用时互相覆盖。 */
let writeQueue: Promise<void> = Promise.resolve()

function withWriteLock<T>(task: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(task, task)
  writeQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

async function createAsset(payload: BrandCreatePayload): Promise<BrandAsset> {
  const kind = asKind(payload.kind)
  const name = cleanName(payload.name)
  const description = cleanOptionalText(payload.description)
  const existing = getLibrary()
  let id = nanoid()
  while (existing.assets.some((asset) => asset.id === id)) id = nanoid()
  const createdAt = Date.now()

  try {
    // 新建资产的文件只能来自「选择文件」对话框
    const built = await buildVersion(
      id,
      kind,
      {
        filePath: payload.filePath,
        colorValue: payload.colorValue,
        fontName: payload.fontName,
        requirePicked: true
      },
      1
    )
    const lib = cloneLibrary(getLibrary())
    const asset: BrandAsset = {
      id,
      kind,
      name,
      currentVersion: 1,
      versions: [built.version],
      createdAt,
      updatedAt: createdAt
    }
    if (description) asset.description = description
    lib.assets.push(asset)
    await saveLibrary(lib)
    return asset
  } catch (err) {
    removeAssetDirQuietly(id)
    throw err
  }
}

/**
 * 扫描文件库，挑出文件名像 LOGO 且磁盘上真实存在的候选文件。
 * 传入 projectId 时只扫描该项目（项目不存在返回空数组）；不传则保持旧行为扫描全部项目。
 */
function discoverLogos(projectId?: string): BrandLogoCandidate[] {
  const targetId = textValue(projectId)
  const projects = new Map(store.data.projects.map((project) => [project.id, project]))
  const scopedProject = targetId ? projects.get(targetId) : undefined
  // 指定项目但项目不存在：直接返回空数组，不扫描、不泄露其它项目
  if (targetId && !scopedProject) return []

  // imported 映射只构建一次
  const imported = new Map<string, string>()
  for (const asset of getLibrary().assets) {
    if (asset.sourceFileId && !imported.has(asset.sourceFileId)) {
      imported.set(asset.sourceFileId, asset.id)
    }
  }

  // 先按项目过滤文件，避免对其它项目做 basename / 正则 / statSync
  const scopedFiles = targetId
    ? store.data.files.filter((file) => file.projectId === targetId)
    : store.data.files
  const candidates: BrandLogoCandidate[] = []

  for (const file of scopedFiles) {
    try {
      const project = projects.get(file.projectId)
      if (!project) continue
      const fileName = basename(file.relativePath || file.name || '')
      if (!fileName) continue
      // 先排除 not-logo / 无logo 之类的明确否定命名，避免误识别
      if (LOGO_EXCLUDE_PATTERN.test(fileName)) continue
      if (!LOGO_NAME_PATTERN.test(fileName)) continue

      const rawExt = file.ext || extname(fileName)
      const ext = rawExt.toLowerCase()
      const normalizedExt = ext.startsWith('.') ? ext : `.${ext}`
      if (!LOGO_EXTS.has(normalizedExt)) continue

      const abs = resolveProjectFile(project.rootPath, file.relativePath)
      if (!abs) continue
      const stats = statSync(abs)
      if (!stats.isFile()) continue

      const candidate: BrandLogoCandidate = {
        fileId: file.id,
        projectId: project.id,
        projectName: project.name,
        name: basename(fileName, extname(fileName)) || fileName,
        ext: normalizedExt,
        size: Number.isFinite(file.size) ? file.size : stats.size,
        mtime: Number.isFinite(file.mtime) ? file.mtime : stats.mtimeMs
      }
      const importedAssetId = imported.get(file.id)
      if (importedAssetId) candidate.importedAssetId = importedAssetId
      candidates.push(candidate)
    } catch {
      /* 单条候选失败不影响整体列表 */
    }
  }

  candidates.sort((a, b) => b.mtime - a.mtime)
  return candidates.slice(0, 200)
}

/** 从文件库文件或任意本地文件导入 LOGO，自动提取色值并尝试生成缩略图预览。 */
async function importLogo(payload: BrandImportLogoPayload): Promise<BrandAsset> {
  const fileId = textValue(payload.fileId)
  let source: SourceFile
  let sourceFileId: string | undefined
  let sourceProjectId: string | undefined

  if (fileId) {
    if (!isValidFileId(fileId)) fail('文件不存在或已被删除')
    const file = store.data.files.find((item) => item.id === fileId)
    if (!file) fail('文件不存在或已被删除')

    // 同一文件只导入一次，重复点击直接返回已有资产
    const existing = getLibrary().assets.find((asset) => asset.sourceFileId === fileId)
    if (existing) return existing

    const project = store.data.projects.find((item) => item.id === file.projectId)
    if (!project) fail('项目不存在或已被删除')
    const abs = resolveProjectFile(project.rootPath, file.relativePath)
    if (!abs) fail('文件不存在或无法访问')
    // 项目文件来源：路径已由 resolveProjectFile 限定在项目根内，不需要对话框令牌
    source = validateSource(abs, LOGO_EXTS, 'LOGO', false)
    sourceFileId = fileId
    sourceProjectId = project.id
  } else {
    const filePath = textValue(payload.filePath)
    if (!filePath) fail('请选择 LOGO 文件')
    // 其它位置导入：只接受「选择文件」对话框刚刚选中的路径
    source = validateSource(filePath, LOGO_EXTS, 'LOGO', true)
  }

  const requestedName = textValue(payload.name)
  const fallbackName = basename(source.abs, extname(source.abs)) || 'LOGO'
  const name = requestedName
    ? cleanName(requestedName)
    : cleanName([...fallbackName].slice(0, 120).join(''))
  const existing = getLibrary()
  let id = nanoid()
  while (existing.assets.some((asset) => asset.id === id)) id = nanoid()
  const createdAt = Date.now()

  try {
    // fileId 来源无需令牌；filePath 来源已在上面校验过对话框记录
    const built = await buildVersion(
      id,
      'logo',
      { filePath: source.abs, requirePicked: sourceFileId === undefined },
      1
    )
    const asset: BrandAsset = {
      id,
      kind: 'logo',
      name,
      currentVersion: 1,
      versions: [built.version],
      createdAt,
      updatedAt: createdAt
    }
    if (sourceFileId) {
      asset.sourceFileId = sourceFileId
      if (sourceProjectId) asset.sourceProjectId = sourceProjectId
      // AI / PSD / PDF 等不能直接显示的格式，用文件库缩略图做预览
      if (!IMAGE_EXTS.has(source.ext)) {
        const preview = await createLogoPreview(sourceFileId, id, 1)
        if (preview) built.version.previewRelativePath = preview
      }
    }

    const lib = cloneLibrary(getLibrary())
    lib.assets.push(asset)
    await saveLibrary(lib)
    return asset
  } catch (err) {
    removeAssetDirQuietly(id)
    throw err
  }
}

async function addAssetVersion(payload: BrandAddVersionPayload): Promise<BrandAsset> {
  const assetId = requireValidId(payload.assetId, '品牌资产不存在或已被删除')
  const lib = cloneLibrary(getLibrary())
  const asset = lib.assets.find((item) => item.id === assetId)
  if (!asset) fail('品牌资产不存在或已被删除')

  const nextVersion = asset.currentVersion + 1
  let built: BuiltVersion | null = null
  try {
    // 新版本文件只能来自「选择文件」对话框
    built = await buildVersion(
      asset.id,
      asset.kind,
      {
        filePath: payload.filePath,
        colorValue: payload.colorValue,
        fontName: payload.fontName,
        note: payload.note,
        requirePicked: true
      },
      nextVersion
    )
    asset.versions.push(built.version)
    asset.currentVersion = nextVersion
    asset.updatedAt = Date.now()
    await saveLibrary(lib)
    return asset
  } catch (err) {
    // 库没写入成功时，删除刚复制出来的版本文件，保持磁盘与库一致
    if (built?.filePath) {
      try {
        removeSync(built.filePath)
      } catch {
        /* 尽力清理 */
      }
    }
    throw err
  }
}

async function updateAsset(payload: BrandUpdatePayload): Promise<BrandAsset> {
  const assetId = requireValidId(payload.assetId, '品牌资产不存在或已被删除')
  if (!isRecord(payload.patch)) fail('没有可更新的内容')
  const patch = payload.patch
  const lib = cloneLibrary(getLibrary())
  const asset = lib.assets.find((item) => item.id === assetId)
  if (!asset) fail('品牌资产不存在或已被删除')

  let changed = false
  if ('name' in patch) {
    asset.name = cleanName(patch.name)
    changed = true
  }
  if ('description' in patch) {
    const description = cleanOptionalText(patch.description)
    if (description) asset.description = description
    else delete asset.description
    changed = true
  }
  if (!changed) return asset

  asset.updatedAt = Date.now()
  await saveLibrary(lib)
  return asset
}

async function removeAsset(payload: BrandAssetIdPayload): Promise<null> {
  const assetId = requireValidId(payload.assetId, '品牌资产不存在或已被删除')
  const lib = cloneLibrary(getLibrary())
  const index = lib.assets.findIndex((item) => item.id === assetId)
  if (index < 0) fail('品牌资产不存在或已被删除')

  lib.assets.splice(index, 1)
  lib.references = lib.references.filter((ref) => ref.assetId !== assetId)
  await saveLibrary(lib)
  // 文件删除失败不影响资产已经从库里移除
  removeAssetDirQuietly(assetId)
  return null
}

async function addReference(payload: BrandReferencePayload): Promise<BrandReference> {
  const project = requireProject(payload.projectId)
  const assetId = requireValidId(payload.assetId, '品牌资产不存在或已被删除')
  const label = cleanOptionalText(payload.label)
  const lib = cloneLibrary(getLibrary())
  const asset = lib.assets.find((item) => item.id === assetId)
  if (!asset) fail('品牌资产不存在或已被删除')

  const existing = lib.references.find(
    (ref) =>
      ref.projectId === project.id &&
      ref.assetId === assetId &&
      ref.assetVersion === asset.currentVersion &&
      (ref.label ?? '') === label
  )
  const now = Date.now()
  if (existing) {
    // 同项目、同资产、同 label、同版本视为同一处引用：只刷新时间
    existing.updatedAt = now
    await saveLibrary(lib)
    return existing
  }

  // 旧版本同 label 的引用保持原绑定版本不动，这里按当前版本新建一条
  const reference: BrandReference = {
    id: nanoid(),
    projectId: project.id,
    assetId,
    assetVersion: asset.currentVersion,
    createdAt: now,
    updatedAt: now
  }
  if (label) reference.label = label
  lib.references.push(reference)
  await saveLibrary(lib)
  return reference
}

async function removeReference(payload: BrandIdPayload): Promise<null> {
  const referenceId = requireValidId(payload.id, '品牌引用不存在或已被删除')
  const lib = cloneLibrary(getLibrary())
  const index = lib.references.findIndex((ref) => ref.id === referenceId)
  if (index < 0) fail('品牌引用不存在或已被删除')
  lib.references.splice(index, 1)
  await saveLibrary(lib)
  return null
}

function listReferences(payload: { projectId?: string }): BrandReferencesResult {
  const project = requireProject(payload.projectId)
  const lib = getLibrary()
  const assets = new Map(lib.assets.map((asset) => [asset.id, asset]))
  const references = lib.references
    .filter((ref) => ref.projectId === project.id && assets.has(ref.assetId))
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt)

  const outdated: BrandOutdatedReference[] = []
  for (const ref of references) {
    const asset = assets.get(ref.assetId)
    if (!asset) continue
    if (ref.assetVersion < asset.currentVersion) {
      outdated.push({
        ...ref,
        assetName: asset.name,
        assetKind: asset.kind,
        currentVersion: asset.currentVersion
      })
    }
  }
  return { references, outdated }
}

async function syncReference(payload: BrandSyncPayload): Promise<BrandReference> {
  const referenceId = requireValidId(payload.id, '品牌引用不存在或已被删除')
  const lib = cloneLibrary(getLibrary())
  const reference = lib.references.find((ref) => ref.id === referenceId)
  if (!reference) fail('品牌引用不存在或已被删除')
  const asset = lib.assets.find((item) => item.id === reference.assetId)
  if (!asset) fail('品牌资产不存在或已被删除')

  if(reference.studioFile)fail('请在编辑器更新并保存引用稿')
  reference.assetVersion = asset.currentVersion
  reference.updatedAt = Date.now()
  await saveLibrary(lib)
  return reference
}

async function assetDataUrl(payload: BrandAssetDataUrlPayload): Promise<{ dataUrl: string }> {
  const assetId = requireValidId(payload.assetId, '品牌资产不存在或已被删除')
  const asset = getLibrary().assets.find((item) => item.id === assetId)
  if (!asset) fail('品牌资产不存在或已被删除')

  // 只有字体预览需要读回原始字节：LOGO / 版式 / 色值一律不返回文件内容，
  // 即使渲染进程被注入，也无法借这个通道读取已导入文件的原文
  if (asset.kind !== 'font') fail('仅字体预览支持读取文件')

  let versionNumber = asset.currentVersion
  if (payload.version !== undefined && payload.version !== null) {
    versionNumber = Number(payload.version)
    if (!Number.isInteger(versionNumber) || versionNumber < 1) fail('品牌版本号无效')
  }
  const version = asset.versions.find((item) => item.version === versionNumber)
  if (!version) fail('品牌版本不存在')

  const abs = resolveStoredFile(version.relativePath)
  if (!abs) fail('品牌文件不存在或已被删除')
  let size = 0
  try {
    size = (await fsp.stat(abs)).size
  } catch {
    fail('品牌文件无法读取，请检查文件权限')
  }
  if (size > MAX_FONT_DATAURL_BYTES) fail('字体文件超过 10MB，无法预览')

  try {
    const data = await fsp.readFile(abs)
    const ext = extname(abs).toLowerCase()
    return { dataUrl: `data:${safeMime(version.mime, ext)};base64,${data.toString('base64')}` }
  } catch {
    fail('品牌文件无法读取，请检查文件权限')
  }
}

// ---------------- PDF 导出 ----------------

function timestampForFile(date: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`
}

function formatDateTime(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}

/** HTML 转义：所有来自用户 / 文件名的文本都必须先经过这里。 */
function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char)
}

function currentVersionOf(asset: BrandAsset): BrandAssetVersion | null {
  const current = asset.versions.find((version) => version.version === asset.currentVersion)
  if (current) return current
  return asset.versions.length > 0 ? asset.versions[asset.versions.length - 1] : null
}

function fileDataUrl(abs: string, mime: string, cache: Map<string, string | null>): string | null {
  if (cache.has(abs)) return cache.get(abs) ?? null
  let result: string | null = null
  try {
    const stats = statSync(abs)
    if (stats.isFile() && stats.size <= MAX_FILE_BYTES) {
      result = `data:${mime};base64,${readFileSync(abs).toString('base64')}`
    }
  } catch {
    result = null
  }
  cache.set(abs, result)
  return result
}

function renderImageCard(
  asset: BrandAsset,
  version: BrandAssetVersion,
  imageCache: Map<string, string | null>
): string {
  if (!version.relativePath) return '<div class="missing">文件缺失</div>'
  const abs = resolveStoredFile(version.relativePath)
  if (!abs) return '<div class="missing">文件缺失</div>'
  const ext = extname(abs).toLowerCase()

  // 标准版式里的 PDF 无法直接当图片嵌入，只显示文件名
  if (asset.kind === 'layout' && ext === '.pdf') {
    const fileName = version.fileName || basename(abs)
    return `<div class="pdf-file">${escapeHtml(fileName)}</div>`
  }
  if (!IMAGE_EXTS.has(ext)) return '<div class="missing">文件无法预览</div>'
  const data = fileDataUrl(abs, safeMime(version.mime, ext), imageCache)
  if (!data) return '<div class="missing">文件无法预览</div>'
  return `<img src="${data}" alt="${escapeHtml(asset.name)}" />`
}

/** LOGO 卡片：优先用预览图，其次原图；AI/PSD/PDF 无预览时显示文件名，并附带自动色板。 */
function renderLogoCard(
  asset: BrandAsset,
  version: BrandAssetVersion,
  imageCache: Map<string, string | null>
): string {
  let media = ''
  const previewAbs = version.previewRelativePath
    ? resolveStoredFile(version.previewRelativePath)
    : null
  const originalAbs = version.relativePath ? resolveStoredFile(version.relativePath) : null

  let data: string | null = null
  if (previewAbs) {
    const previewExt = extname(previewAbs).toLowerCase()
    if (IMAGE_EXTS.has(previewExt)) {
      data = fileDataUrl(previewAbs, safeMime(undefined, previewExt), imageCache)
    }
  }
  if (!data && originalAbs) {
    const originalExt = extname(originalAbs).toLowerCase()
    if (IMAGE_EXTS.has(originalExt)) {
      data = fileDataUrl(originalAbs, safeMime(version.mime, originalExt), imageCache)
    }
  }

  if (data) {
    media = `<img src="${data}" alt="${escapeHtml(asset.name)}" />`
  } else if (originalAbs) {
    media = `<div class="file-name">${escapeHtml(version.fileName || basename(originalAbs))}</div>`
  } else {
    media = '<div class="missing">文件缺失</div>'
  }

  const palette = Array.isArray(version.palette) ? version.palette : []
  if (palette.length === 0) return media
  const swatches = palette
    .map(
      (hex) =>
        `<span class="palette-item"><span class="palette-dot" style="background:${escapeHtml(hex)}"></span>${escapeHtml(hex)}</span>`
    )
    .join('')
  return `${media}<div class="palette">${swatches}</div>`
}

function renderFontCard(
  asset: BrandAsset,
  version: BrandAssetVersion,
  fontFaces: string[]
): string {
  const fontName = version.fontName || asset.name || '品牌字体'
  const title = `<div class="font-name">字体名称：${escapeHtml(fontName)}</div>`
  if (!version.relativePath) return `${title}<div class="missing">字体文件缺失</div>`
  const abs = resolveStoredFile(version.relativePath)
  if (!abs) return `${title}<div class="missing">字体文件缺失</div>`

  let size = 0
  try {
    size = statSync(abs).size
  } catch {
    return `${title}<div class="missing">字体文件无法读取</div>`
  }
  // 大字体嵌入会让 HTML / PDF 体积失控，超过 8MB 只显示字体名
  if (size > MAX_FONT_EMBED_BYTES) return title

  let base64 = ''
  try {
    base64 = readFileSync(abs).toString('base64')
  } catch {
    return `${title}<div class="missing">字体文件无法读取</div>`
  }
  const ext = extname(abs).toLowerCase()
  const family = `BrandFont${fontFaces.length}`
  const format = FONT_FORMATS[ext] ?? 'truetype'
  const mime = safeMime(version.mime, ext)
  fontFaces.push(
    `@font-face { font-family: '${family}'; src: url(data:${mime};base64,${base64}) format('${format}'); }`
  )
  return `${title}<div class="font-sample" style="font-family:'${family}'">品牌字体示例 Aa 灵析管理</div>`
}

function renderAssetCard(
  asset: BrandAsset,
  imageCache: Map<string, string | null>,
  fontFaces: string[]
): string {
  const version = currentVersionOf(asset)
  if (!version) {
    return `<div class="card"><div class="card-head"><span class="asset-name">${escapeHtml(asset.name)}</span></div><div class="missing">暂无版本</div></div>`
  }

  let body = ''
  if (asset.kind === 'color') {
    if (version.colorValue) {
      const rgb = hexToRgbText(version.colorValue)
      body = `<div class="swatch" style="background:${escapeHtml(version.colorValue)}"></div><div class="color-line"><span class="hex">${escapeHtml(version.colorValue)}</span><span class="rgb">${escapeHtml(rgb)}</span></div>`
    } else {
      body = '<div class="missing">未设置色值</div>'
    }
  } else if (asset.kind === 'font') {
    body = renderFontCard(asset, version, fontFaces)
  } else if (asset.kind === 'logo') {
    body = renderLogoCard(asset, version, imageCache)
  } else {
    body = renderImageCard(asset, version, imageCache)
  }

  const description = asset.description
    ? `<p class="desc">${escapeHtml(asset.description)}</p>`
    : ''
  const note = version.note ? `<p class="note">版本说明：${escapeHtml(version.note)}</p>` : ''
  return `<div class="card"><div class="card-head"><span class="asset-name">${escapeHtml(asset.name)}</span><span class="badge">v${version.version}</span></div>${body}${description}${note}</div>`
}

function renderSection(
  title: string,
  assets: BrandAsset[],
  imageCache: Map<string, string | null>,
  fontFaces: string[]
): string {
  if (assets.length === 0) return ''
  const cards = assets
    .map((asset) => renderAssetCard(asset, imageCache, fontFaces))
    .join('\n')
  return `<section class="section"><h2>${escapeHtml(title)}</h2><div class="grid">${cards}</div></section>`
}

function renderReferencesSection(project: Project | null): string {
  if (!project) return ''
  const lib = getLibrary()
  const assets = new Map(lib.assets.map((asset) => [asset.id, asset]))
  const references = lib.references
    .filter((ref) => ref.projectId === project.id && assets.has(ref.assetId))
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt)

  if (references.length === 0) {
    return '<section class="section"><h2>项目引用</h2><p class="empty">该项目暂无品牌引用。</p></section>'
  }
  const items = references.map((ref) => {
    const asset = assets.get(ref.assetId)
    if (!asset) return ''
    const label = ref.label || '未填写引用说明'
    return `<li><span class="ref-label">${escapeHtml(label)}</span><span class="ref-meta">${escapeHtml(asset.name)}（${escapeHtml(KIND_LABELS[asset.kind])}）· 绑定版本 v${ref.assetVersion}</span></li>`
  })
  return `<section class="section"><h2>项目引用</h2><ul class="ref-list">${items.join('\n')}</ul></section>`
}

const EXPORT_CSS = `
@page { size: A4; margin: 15mm 14mm; }
* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { margin: 0; color: #262626; font-family: 'Microsoft YaHei', 'PingFang SC', 'Noto Sans CJK SC', sans-serif; font-size: 12px; line-height: 1.6; }
h1 { margin: 0 0 6px; font-size: 26px; letter-spacing: 2px; }
.meta { color: #666; font-size: 11px; padding-bottom: 10px; border-bottom: 2px solid #1677ff; }
.section { margin-top: 22px; page-break-inside: avoid; }
.section h2 { margin: 0 0 10px; padding-left: 8px; font-size: 16px; border-left: 4px solid #1677ff; }
.grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.card { padding: 10px; border: 1px solid #e5e5e5; border-radius: 8px; page-break-inside: avoid; }
.card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.asset-name { font-weight: 600; word-break: break-all; }
.badge { flex: none; padding: 0 6px; color: #1677ff; font-size: 10px; border: 1px solid #91caff; border-radius: 10px; }
.card img { display: block; width: 100%; max-height: 160px; object-fit: contain; }
.swatch { width: 100%; height: 66px; border: 1px solid #d9d9d9; border-radius: 6px; }
.color-line { display: flex; justify-content: space-between; gap: 8px; margin-top: 6px; }
.hex { font-weight: 600; letter-spacing: 1px; }
.rgb { color: #666; }
.pdf-file, .file-name { padding: 18px 10px; color: #555; text-align: center; background: #fafafa; border: 1px dashed #d9d9d9; border-radius: 6px; word-break: break-all; }
.palette { display: flex; flex-wrap: wrap; gap: 6px 10px; margin-top: 8px; }
.palette-item { display: inline-flex; align-items: center; gap: 4px; color: #555; font-size: 10px; }
.palette-dot { width: 14px; height: 14px; border: 1px solid #d9d9d9; border-radius: 3px; }
.font-name { margin-bottom: 8px; font-weight: 600; word-break: break-all; }
.font-sample { padding: 12px 10px; font-size: 18px; background: #fafafa; border: 1px dashed #d9d9d9; border-radius: 6px; }
.desc, .note { margin: 8px 0 0; color: #666; font-size: 11px; word-break: break-word; }
.missing { padding: 18px 10px; color: #999; text-align: center; background: #fafafa; border: 1px dashed #d9d9d9; border-radius: 6px; }
.empty { color: #999; }
.ref-list { margin: 0; padding-left: 18px; }
.ref-list li { margin-bottom: 4px; }
.ref-label { margin-right: 8px; font-weight: 600; }
.ref-meta { color: #666; }
`

function buildExportHtml(project: Project | null): string {
  const lib = getLibrary()
  const groups: Record<BrandAssetKind, BrandAsset[]> = {
    logo: [],
    color: [],
    font: [],
    layout: []
  }
  for (const asset of lib.assets) groups[asset.kind].push(asset)
  for (const kind of ['logo', 'color', 'font', 'layout'] as const) {
    groups[kind].sort(
      (a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name, 'zh-CN')
    )
  }

  const imageCache = new Map<string, string | null>()
  const fontFaces: string[] = []
  const sections = [
    renderSection('LOGO', groups.logo, imageCache, fontFaces),
    renderSection('色值', groups.color, imageCache, fontFaces),
    renderSection('字体', groups.font, imageCache, fontFaces),
    renderSection('标准版式', groups.layout, imageCache, fontFaces)
  ]
    .filter((section) => section !== '')
    .join('\n')

  const projectLine = project ? `　项目：${escapeHtml(project.name)}` : ''
  const body =
    sections || '<p class="empty">品牌库中还没有资产。</p>'
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'" />
<meta charset="utf-8" />
<title>品牌规范</title>
<style>
${fontFaces.join('\n')}
${EXPORT_CSS}
</style>
</head>
<body>
<header class="doc-head">
<h1>品牌规范</h1>
<div class="meta">生成日期：${escapeHtml(formatDateTime(Date.now()))}${projectLine}</div>
</header>
${body}
${renderReferencesSection(project)}
</body>
</html>`
}

function defaultPdfPath(): string {
  try {
    return join(app.getPath('documents'), '品牌规范.pdf')
  } catch {
    return '品牌规范.pdf'
  }
}

/** 等待指定毫秒数：用于给字体加载 / 打印加超时，避免隐藏窗口永久挂起。 */
function delay(ms: number): Promise<void> {
  return new Promise((resolveTimer) => {
    setTimeout(resolveTimer, ms)
  })
}

async function exportBrandPdf(
  payload: BrandExportPayload,
  sender: Electron.WebContents
): Promise<{ path?: string; canceled?: boolean }> {
  let project: Project | null = null
  const projectId = textValue(payload.projectId)
  if (projectId) project = requireProject(projectId)

  const options: Electron.SaveDialogOptions = {
    title: '导出品牌规范',
    defaultPath: defaultPdfPath(),
    filters: [{ name: 'PDF 文件', extensions: ['pdf'] }]
  }
  const owner = BrowserWindow.fromWebContents(sender)
  const result = owner
    ? await dialog.showSaveDialog(owner, options)
    : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return { canceled: true }

  let tempDir = ''
  let pdfWindow: BrowserWindow | null = null
  try {
    // 临时 HTML 只写到系统临时目录：成功后 / 失败后都整体删除，
    // 不在数据目录留下带品牌素材 base64 的残留文件
    tempDir = mkdtempSync(join(tmpdir(), 'design-fm-brand-'))
    const htmlPath = join(tempDir, 'brand-guide.html')
    await fsp.writeFile(htmlPath, buildExportHtml(project), 'utf8')

    pdfWindow = new BrowserWindow({
      show: false,
      width: 960,
      height: 1280,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        backgroundThrottling: false
      }
    })
    // 导出页不允许打开任何新窗口
    pdfWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

    await pdfWindow.loadFile(htmlPath)
    // 等字体加载完成，避免 printToPDF 时字体回退成系统字体；超时后继续导出
    await Promise.race([
      pdfWindow.webContents
        .executeJavaScript('document.fonts.ready.then(() => true)')
        .catch(() => undefined),
      delay(FONT_READY_TIMEOUT_MS)
    ])
    const pdf = await Promise.race([
      pdfWindow.webContents.printToPDF({
        printBackground: true,
        pageSize: 'A4'
      }),
      delay(PRINT_TIMEOUT_MS).then(() => {
        throw new BrandError('导出 PDF 超时，请重试或减少字体 / 图片数量')
      })
    ])
    await fsp.writeFile(result.filePath, pdf)
    return { path: result.filePath }
  } finally {
    if (pdfWindow && !pdfWindow.isDestroyed()) pdfWindow.destroy()
    if (tempDir) {
      try {
        removeSync(tempDir)
      } catch {
        /* 临时目录清理失败：不影响导出结果 */
      }
    }
  }
}

// ---------------- 自定义协议 ----------------

function notFound(): Response {
  return new Response('', { status: 404 })
}

const loadingBrandThumbs = new Map<string, Promise<Uint8Array | null>>()

async function brandThumb(path: string): Promise<Uint8Array | null> {
  const ext = extname(path).toLowerCase()
  const document = ['.ai', '.pdf', '.psd'].includes(ext)
  if (!document && !IMAGE_EXTS.has(ext)) return null
  const dir = store.getThumbsDir()
  const { size, mtimeMs } = await fsp.stat(path)
  const key = 'brand_' + createHash('sha256').update(JSON.stringify([path, size, mtimeMs])).digest('hex')
  const pending = loadingBrandThumbs.get(key)
  if (pending) return pending
  const task = (async () => {
    const cached = await runMedia('readCache', dir, [join(dir, key + '.png')], true)
    if (cached && typeof cached !== 'string') return cached
    const result = await withImageSource(path, source => renderPhoto({
      source, metrics: false, thumbnail: true,
      design: document ? { ext, checkOnly: false } : undefined
    }))
    if (!result.png) return null
    if (dir === store.getThumbsDir()) await writePhotoThumb(key, result.png).catch(() => undefined)
    return result.png
  })().finally(() => loadingBrandThumbs.delete(key))
  loadingBrandThumbs.set(key, task)
  return task
}

async function previewPath(value: unknown): Promise<string | null> {
  const name = normalizeStoredRelativePath(value)
  if (!name) return null
  const root = assetsRootDir()
  for (const path of [resolve(brandRootDir(), name), resolve(store.getDataDir(), name)]) {
    const allowed = await regularImagePath(root, relative(root, path))
    if (allowed) return allowed
  }
  return null
}

/**
 * lingxi-brand://asset/<assetId>@<version>
 * 只允许读取 brand/assets 内的真实文件；非法地址、资产或版本不存在一律 404。
 */
export async function handleBrandProtocol(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url)
    if (url.host.toLowerCase() !== 'asset') return notFound()
    const matched = /^\/([A-Za-z0-9_-]{1,80})@(\d+)$/.exec(url.pathname)
    if (!matched) return notFound()
    const assetId = matched[1]
    const versionNumber = Number(matched[2])
    if (!Number.isSafeInteger(versionNumber) || versionNumber < 1) return notFound()

    const asset = getLibrary().assets.find((item) => item.id === assetId)
    if (!asset) return notFound()
    const version = asset.versions.find((item) => item.version === versionNumber)
    if (!version) return notFound()

    const preview = url.searchParams.get('preview') === '1'
    const abs = (preview ? await previewPath(version.previewRelativePath) : null) ??
      await previewPath(version.relativePath)
    if (!abs) return notFound()
    if (preview && (asset.kind === 'logo' || asset.kind === 'layout')) {
      const png = await brandThumb(abs).catch(() => null)
      if (!png) return notFound()
      return new Response(png as Uint8Array<ArrayBuffer>, { headers: { 'Content-Type': 'image/png' } })
    }
    return await net.fetch(pathToFileURL(abs).toString(), { headers: request.headers })
  } catch (err) {
    logWarn('品牌协议请求失败', err)
    return notFound()
  }
}

// ---------------- IPC ----------------

const okResult = <T>(data: T): IpcResult<T> => ({ ok: true, data })
const failResult = (error: string): IpcResult<never> => ({ ok: false, error })

/** 统一错误文案：业务异常原样返回，底层异常只记日志并返回中文兜底文案，避免泄露路径。 */
function describeError(err: unknown, fallback: string): string {
  if (err instanceof BrandError) return err.message
  logError(fallback, err)
  return fallback
}

export function registerBrandIpc(): void {
  handleIpc(CH.brandList, async (): Promise<IpcResult<BrandLibrary>> => {
    try {
      const lib = getLibrary()
      return okResult({ assets: lib.assets, references: lib.references })
    } catch (err) {
      return failResult(describeError(err, '读取品牌库失败'))
    }
  })

  handleIpc(
    CH.brandDiscoverLogos,
    async (_e, args?: { projectId?: string }): Promise<IpcResult<BrandLogoCandidate[]>> => {
      try {
        // 空字符串按未传处理，保持旧调用全量扫描的兼容行为
        const projectId = textValue(args?.projectId) || undefined
        return okResult(discoverLogos(projectId))
      } catch (err) {
        logError('扫描 LOGO 候选失败', err)
        return okResult([])
      }
    }
  )

  handleIpc(
    CH.brandImportLogo,
    async (_e, args: BrandImportLogoPayload): Promise<IpcResult<BrandAsset>> => {
      try {
        return okResult(await withWriteLock(() => importLogo(args ?? {})))
      } catch (err) {
        return failResult(describeError(err, '导入 LOGO 失败'))
      }
    }
  )

  handleIpc(
    CH.brandCreate,
    async (_e, args: BrandCreatePayload): Promise<IpcResult<BrandAsset>> => {
      try {
        return okResult(await withWriteLock(() => createAsset(args ?? {})))
      } catch (err) {
        return failResult(describeError(err, '新增品牌资产失败'))
      }
    }
  )

  handleIpc(
    CH.brandAddVersion,
    async (_e, args: BrandAddVersionPayload): Promise<IpcResult<BrandAsset>> => {
      try {
        return okResult(await withWriteLock(() => addAssetVersion(args ?? {})))
      } catch (err) {
        return failResult(describeError(err, '新增品牌版本失败'))
      }
    }
  )

  handleIpc(
    CH.brandUpdate,
    async (_e, args: BrandUpdatePayload): Promise<IpcResult<BrandAsset>> => {
      try {
        return okResult(await withWriteLock(() => updateAsset(args ?? {})))
      } catch (err) {
        return failResult(describeError(err, '更新品牌资产失败'))
      }
    }
  )

  handleIpc(
    CH.brandRemove,
    async (_e, args: BrandAssetIdPayload): Promise<IpcResult<null>> => {
      try {
        return okResult(await withWriteLock(() => removeAsset(args ?? {})))
      } catch (err) {
        return failResult(describeError(err, '删除品牌资产失败'))
      }
    }
  )

  handleIpc(
    CH.brandReference,
    async (_e, args: BrandReferencePayload): Promise<IpcResult<BrandReference>> => {
      try {
        return okResult(await withWriteLock(() => addReference(args ?? {})))
      } catch (err) {
        return failResult(describeError(err, '添加品牌引用失败'))
      }
    }
  )

  handleIpc(
    CH.brandUnreference,
    async (_e, args: BrandIdPayload): Promise<IpcResult<null>> => {
      try {
        return okResult(await withWriteLock(() => removeReference(args ?? {})))
      } catch (err) {
        return failResult(describeError(err, '删除品牌引用失败'))
      }
    }
  )

  handleIpc(
    CH.brandReferences,
    async (_e, args: { projectId?: string }): Promise<IpcResult<BrandReferencesResult>> => {
      try {
        return okResult(listReferences(args ?? {}))
      } catch (err) {
        return failResult(describeError(err, '读取品牌引用失败'))
      }
    }
  )

  handleIpc(
    CH.brandSyncReference,
    async (_e, args: BrandSyncPayload): Promise<IpcResult<BrandReference>> => {
      try {
        return okResult(await withWriteLock(() => syncReference(args ?? {})))
      } catch (err) {
        return failResult(describeError(err, '同步品牌引用失败'))
      }
    }
  )

  handleIpc(
    CH.brandAssetDataUrl,
    async (_e, args: BrandAssetDataUrlPayload): Promise<IpcResult<{ dataUrl: string }>> => {
      try {
        return okResult(await assetDataUrl(args ?? {}))
      } catch (err) {
        return failResult(describeError(err, '读取品牌文件失败'))
      }
    }
  )

  handleIpc(
    CH.brandExportPdf,
    async (
      e,
      args: BrandExportPayload
    ): Promise<IpcResult<{ path?: string; canceled?: boolean }>> => {
      try {
        return okResult(await exportBrandPdf(args ?? {}, e.sender))
      } catch (err) {
        return failResult(describeError(err, '导出品牌规范失败'))
      }
    }
  )
}

/**
 * 项目包导入专用：把已重映射好 id 的品牌资产 / 引用追加进当前品牌库。
 * 素材文件由导入逻辑提前写入 <数据目录>/brand/assets，这里只负责库记录落盘。
 */
export async function mergeImportedBrandLibrary(incoming: BrandLibrary): Promise<void> {
  const lib = getLibrary()
  lib.assets.push(...incoming.assets)
  lib.references.push(...incoming.references)
  await saveLibrary(lib)
}

export function studioBrands(projectId:string){
  const lib=getLibrary()
  const refs=lib.references.filter(r=>r.projectId===projectId)
  return lib.assets.filter(a=>!a.sourceProjectId||a.sourceProjectId===projectId||refs.some(r=>r.assetId===a.id)).map(a=>{
    const v=a.versions.find(v=>v.version===a.currentVersion)!
    const {studioData,...rest}=v
    let props:any={}
    if(studioData){const {category,variant,scheme,title,kind}=JSON.parse(studioData);props={category,variant,scheme,title,kind}}
    return {...rest,id:a.id,alias:a.studioAlias,title:a.name,kind:a.kind==='logo'||a.kind==='layout'?'graphic':a.kind,
      category:({logo:'品牌标志',layout:'标准版式',color:'品牌色',font:'品牌字体'})[a.kind],variant:'',scheme:'默认',...props,
      versions:a.versions.map(x=>x.version),refs:refs.filter(r=>r.assetId===a.id),editable:a.sourceProjectId===projectId}
  })
}
export async function studioBrandRead(projectId:string,id:string,version:number){
  if(!studioBrands(projectId).some(a=>a.id===id))throw Error('未关联此品牌资产')
  const v=getLibrary().assets.find(a=>a.id===id)?.versions.find(v=>v.version===version)
  if(!v)throw Error('找不到指定品牌版本')
  const path=resolveStoredFile(v.previewRelativePath||v.relativePath)
  const src=path&&/\.(png|jpe?g|webp|svg)$/i.test(path)&&statSync(path).size<16*1024*1024?
    'data:'+mimeForExt(extname(path).toLowerCase())+';base64,'+(await fsp.readFile(path)).toString('base64'):''
  return {...(v.studioData?JSON.parse(v.studioData):{}),src,colorValue:v.colorValue,fontName:v.fontName}
}
export function studioPublish(projectId:string,p:any){
 return withWriteLock(async()=>{
  const {title,category,variant,scheme,kind,geometry,src}=p
  if(![title,category,variant,scheme].every(v=>typeof v==='string'&&v.length<=120)||!title.trim()||!category.trim())throw Error('请填写名称和类型（最多 120 字）')
  const lib=cloneLibrary(getLibrary()), now=Date.now()
  const type=kind==='color'?'color':kind==='font'?'font':'logo'
  let a=lib.assets.find(a=>a.id===p.id)
  if(p.id&&(!a||a.sourceProjectId!==projectId||a.kind!==type||p.version!==a.currentVersion))throw Error('资产已更新或属于其他项目，请刷新')
  if(!a){
    a={id:nanoid(),kind:type,name:cleanName(title),sourceProjectId:projectId,currentVersion:0,versions:[],createdAt:now,updatedAt:now}
    lib.assets.push(a)
  }
  const studioData=JSON.stringify({title,category,variant,scheme,kind,geometry})
  if(studioData.length>2000000)throw Error('图形过大，请拆分后添加')
  const v:BrandAssetVersion={version:a.currentVersion+1,createdAt:now,studioData,note:scheme+' · '+variant}
  if(type==='color')v.colorValue=normalizeHex(p.colorValue)
  else if(type==='font')v.fontName=cleanName(p.fontName)
  else{
    if(typeof src!=='string'||!src.startsWith('data:image/png;base64,'))throw Error('缺少图形预览')
    const buf=Buffer.from(src.slice(22),'base64')
    if(buf.length>16*1024*1024||buf.toString('hex',0,8)!=='89504e470d0a1a0a')throw Error('图形格式或大小不符合要求')
    const path=join(assetsRootDir(),a.id,'v'+v.version+'-'+nanoid()+'.png')
    await fsp.mkdir(dirname(path),{recursive:true})
    await fsp.writeFile(path,buf,{flag:'wx'})
    Object.assign(v,{relativePath:toBrandRelative(path),fileName:title+'.png',mime:'image/png',size:buf.length})
  }
  a.description=[category,variant,scheme].filter(Boolean).join(' · ')
  a.versions.push(v);a.currentVersion=v.version;a.updatedAt=now
  await saveLibrary(lib)
  return {id:a.id,version:v.version}
 })
}
export function studioUsage(projectId:string,fileId:string,name:string,rows:any[]){
 return withWriteLock(async()=>{
  const lib=cloneLibrary(getLibrary()), now=Date.now()
  const brands=studioBrands(projectId)
  const allowed=new Set(brands.map(a=>a.id))
  for(const row of rows)if(!allowed.has(row.id))row.id=brands.find(a=>a.alias&&a.alias===row.id)?.id
  lib.references=lib.references.filter(r=>r.projectId!==projectId||r.studioFile!==fileId)
  for(const r of rows)if(allowed.has(r.id)&&Number.isInteger(r.version)&&r.version>0)
    lib.references.push({projectId,studioFile:fileId,id:nanoid(),assetId:r.id,assetVersion:r.version,
      label:(name+' · '+r.board+' · '+r.count+' 处').slice(0,300),createdAt:now,updatedAt:now})
  await saveLibrary(lib)
 })
}
