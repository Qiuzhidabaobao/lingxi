// 2026-12-01 · 0.28.2 限制解析引用资源的文件访问范围。
import { handleIpc } from '@/util/ipc'
// =====================================================================
// Adobe AI 文件解析模块
// - registerAiIpc(): 注册 CH.aiParse / CH.aiReadBytes / CH.aiSaveThumbnail / PS 预览
// - parseAiFile(absolutePath): 解析 .ai（PDF 兼容部分）的 XMP 元数据、链接资源、字体；
//   对 PostScript 版 .ai / .ps / .eps 则解析 DSC 注释。best-effort，任何异常都返回空结构。
// - parseBeginPreview(raw): 纯 JS 解析 PS/AI 内嵌的 DSC %%BeginPreview 灰度位图（不依赖外部程序），
//   生成 24 位 BMP dataUrl。AI 基本都带这段低分辨率预览，是 pdfjs 渲染失败时最稳的兜底。
// - parseDosEpsTiffPreview / decodeTiffPreview: 纯 JS 解 DOS-EPS 二进制封装里的内嵌 TIFF 预览
//   （Windows 版 .eps 常见形态，pdfjs 与 Ghostscript 都不认这种封装），同样输出 BMP dataUrl。
// - renderPsPreview(absolutePath): 用 Ghostscript 将 PostScript 首页渲染成 PNG dataUrl。
// =====================================================================
import { join, resolve, dirname, isAbsolute, extname } from 'path'
import { closeSync, mkdtempSync, openSync, readSync, statSync } from 'fs'
import {
  readFileSync,
  writeFileSync,
  existsSync,
  ensureDirSync,
  readdirSync,
  removeSync
} from 'fs-extra'
import { execFile } from 'child_process'
import { tmpdir } from 'os'
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFObject,
  PDFRawStream,
  PDFRef,
  decodePDFRawStream
} from 'pdf-lib'
import { XMLParser } from 'fast-xml-parser'
import { CH } from '@shared/types'
import { isAiPlaceholderCheck } from '@shared/aiPlaceholder'
import type { AiPreviewCheck } from '@shared/aiPlaceholder'
import type {
  AiParseResult,
  ColorMode,
  DetectedColor,
  LinkedAsset,
  LinkedAssetType,
  ProjectFile
} from '@shared/types'
import { store } from '@/store'
import { isProjectRegularFile, isUncPath, isValidFileId, resolveProjectFile } from '@/util/security'
import { toPosix } from '@/util/paths'

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'tiff', 'tif', 'psd', 'svg', 'webp', 'bmp', 'pdf'])
const FONT_EXTS = new Set(['ttf', 'otf', 'woff', 'woff2'])

/** AI / PDF 元数据解析的读取上限：超过该大小不再整体读入内存（只按文件头判断兼容性）。 */
export const MAX_AI_PARSE_BYTES = 64 * 1024 * 1024
/** 在线预览 / Ghostscript 渲染的读取上限：超过 128MB 的同步读入会长时间卡死主进程。 */
const MAX_READ_BYTES = 128 * 1024 * 1024
/** 渲染端回传缩略图 dataUrl 解码后的上限，防止一张超大图把主进程内存打满。 */
const MAX_THUMB_BYTES = 20 * 1024 * 1024

const META_KEYS = [
  'dc:title',
  'dc:creator',
  'dc:description',
  'xmp:CreatorTool',
  'xmp:CreateDate',
  'xmp:ModifyDate',
  'pdf:Producer',
  'pdf:Keywords'
] as const

// PS 预览通道（对应 shared/types.ts 的 CH.aiPreviewPs）。
const PS_PREVIEW_CHANNEL = CH.aiPreviewPs

export interface Ingredient {
  filePath: string
  linkForm: string
}

interface Collected {
  ingredients: Ingredient[]
  fonts: string[]
  meta: Record<string, string>
}

const xmlParser = new XMLParser({ ignoreAttributes: false })

/** 任何解析失败 / 无内容时的空结果：色彩模式与色值同样是「未知 / 空」。 */
const emptyResult = (): AiParseResult => ({
  linkedAssets: [],
  fonts: [],
  metadata: {},
  colorMode: 'UNKNOWN',
  colors: []
})

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function extOf(p: string): string {
  return extname(p).replace(/^\./, '').toLowerCase()
}

function detectType(p: string): LinkedAssetType {
  const ext = extOf(p)
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (FONT_EXTS.has(ext)) return 'font'
  return 'other'
}

/** 从 XMP 节点里提取“文本值”，兼容 rdf:Alt / rdf:Bag / rdf:Seq / rdf:li / #text 包裹结构。 */
function xmpText(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number') return String(v)
  if (Array.isArray(v)) {
    for (const item of v) {
      const t = xmpText(item)
      if (t) return t
    }
    return ''
  }
  if (v && typeof v === 'object') {
    const obj = v as Record<string, unknown>
    const text = obj['#text']
    if (typeof text === 'string' && text.trim()) return text.trim()
    for (const key of ['rdf:li', 'rdf:Alt', 'rdf:Bag', 'rdf:Seq']) {
      const val = obj[key]
      if (val !== undefined) {
        const t = xmpText(val)
        if (t) return t
      }
    }
  }
  return ''
}

/** 递归遍历解析后的 XMP 对象，收集 ingredients / fonts / metadata。 */
function walk(node: unknown, out: Collected): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, out)
    return
  }
  if (!node || typeof node !== 'object') return
  const obj = node as Record<string, unknown>

  for (const key of META_KEYS) {
    if (out.meta[key] === undefined) {
      const t = xmpText(obj[key])
      if (t) out.meta[key] = t
    }
  }

  const fp = obj['stRef:filePath']
  const fpList = Array.isArray(fp) ? fp : [fp]
  for (const item of fpList) {
    if (typeof item === 'string' && item.trim()) {
      out.ingredients.push({
        filePath: item.trim(),
        linkForm: str(obj['stRef:linkForm']).trim()
      })
    }
  }

  const fn = obj['stFnt:fontName']
  if (typeof fn === 'string' && fn.trim()) {
    out.fonts.push(fn.trim())
  } else if (Array.isArray(fn)) {
    for (const item of fn) {
      const t = xmpText(item)
      if (t) out.fonts.push(t)
    }
  }

  for (const key of Object.keys(obj)) {
    const val = obj[key]
    if (val && typeof val === 'object') walk(val, out)
  }
}

/** 在原始字节串里定位 XMP 包（<?xpacket ... </x:xmpmeta> / <?xpacket end），并以 UTF-8 解码其内容。 */
function extractXmp(bytes: Buffer, raw: string): string | null {
  const startTag = '<?xpacket'
  const startIdx = raw.indexOf(startTag)
  if (startIdx < 0) return null
  let endIdx = -1
  for (const cand of ['</x:xmpmeta>', '<?xpacket end']) {
    const i = raw.indexOf(cand, startIdx + startTag.length)
    if (i >= 0) {
      endIdx = i + cand.length
      break
    }
  }
  if (endIdx < 0) endIdx = raw.length
  return bytes.subarray(startIdx, endIdx).toString('utf8')
}

/** 去掉 XML 处理指令（<?xpacket ...?>），再交给 fast-xml-parser 解析。 */
function parseXmp(xmp: string): unknown | null {
  try {
    const cleaned = xmp.replace(/<\?[\s\S]*?\?>/g, '')
    return xmlParser.parse(cleaned)
  } catch {
    return null
  }
}

/** 扫描原始字符串中的 PDF BaseFont 名。 */
function scanBaseFonts(raw: string): string[] {
  const names: string[] = []
  const re = /\/BaseFont\s*\/([A-Za-z0-9+\-#]+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    names.push(m[1])
  }
  return names
}

/** 字符串去重（保持首次出现顺序）。链接路径缓存与解析结果共用同一去重口径。 */
export function dedupeStrings(items: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const s of items) {
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

function dedupeAssets(items: LinkedAsset[]): LinkedAsset[] {
  const seen = new Set<string>()
  const out: LinkedAsset[] = []
  for (const a of items) {
    if (seen.has(a.path)) continue
    seen.add(a.path)
    out.push(a)
  }
  return out
}

/**
 * 链接资源候选绝对路径：绝对路径直接用；相对路径先按 .ai 所在目录解析，
 * 再按项目根目录解析（Illustrator 两种写法都会出现）。
 * 解析规则只在这里定义一份，parseAiFile 与项目链接图索引共用，避免两套口径漂移。
 */
export function linkPathCandidates(
  filePath: string,
  fileAbs: string,
  projectRoot: string | null
): string[] {
  if (!projectRoot || isUncPath(filePath) || filePath.includes('\u0000')) return []
  return isAbsolute(filePath)
    ? [resolve(filePath)]
    : [resolve(dirname(fileAbs), filePath), resolve(projectRoot, filePath)]
}

/** 依序尝试：绝对路径、相对文件所在目录、相对项目根目录；仅项目根内的普通文件算 exists。 */
export function resolveAsset(
  filePath: string,
  fileAbs: string,
  projectRoot: string | null
): { exists: boolean; resolvedPath: string } {
  if (!projectRoot) return { exists: false, resolvedPath: filePath }
  for (const candidate of linkPathCandidates(filePath, fileAbs, projectRoot)) {
    if (isProjectRegularFile(projectRoot, candidate)) {
      return { exists: true, resolvedPath: toPosix(candidate) }
    }
  }
  return { exists: false, resolvedPath: filePath }
}

/** XMP 里的 linkForm 是否表示「资源已内嵌」：内嵌资源不是磁盘上的链接，不参与链接图。 */
export function isEmbeddedLinkForm(linkForm: string): boolean {
  return linkForm.trim().toLowerCase() === 'embedded'
}

/** parseAiFile 只有绝对路径，据此反查文件所属项目的根目录（用于相对路径解析）。 */
function inferProjectRoot(absolutePath: string): string | null {
  const norm = toPosix(resolve(absolutePath))
  for (const p of store.data.projects) {
    if (!p.rootPath) continue
    const root = toPosix(resolve(p.rootPath))
    if (norm === root || norm.startsWith(root + '/')) return p.rootPath
  }
  return null
}

// =====================================================================
// 色彩模式 / 色值识别（字符串扫描 + pdf-lib 结构化扫描，best-effort）
// ---------------------------------------------------------------------
// 目的：让文件列表与详情抽屉直接显示「这份稿子是 CMYK 还是 RGB」以及用到的色卡：
//   - PSD：只读 26 字节固定文件头里的 colorMode 字段（1=灰度 3=RGB 4=CMYK 9=Lab），绝不整文件读入；
//   - PostScript（含非 PDF 兼容的 .ai / .eps / .ps）：setrgbcolor / setcmykcolor / setgray 算子，
//     配合 /Device* 颜色空间与 DSC 的 %%DocumentProcessColors 声明判断模式；
//   - PDF（含 PDF 兼容的 .ai）：先用字符串扫描 /Device* 声明与未压缩内容流，
//     再用 pdf-lib 解析对象树、解压内容流，读到压缩流里的 rg / RG、k / K 算子。
// 判定时优先看「实际使用的算子」，其次才看 /Device* 声明：默认资源里的 /DeviceRGB
// 不代表稿子真用 RGB，否则 CMYK 稿会被误判成 MIXED / RGB。
// 全部是只读检测，异常不影响原有元数据 / 字体 / 链接资源解析。
// =====================================================================

/** 色值扫描的原始字符串上限：超过 64MB 的部分不再扫描，避免正则扫超大文件拖死主进程。 */
const MAX_COLOR_SCAN_CHARS = 64 * 1024 * 1024
/** 色卡最多返回的色值数：按出现次数降序取前 24 个。 */
const MAX_COLORS = 24
/** 色值统计表的最大条目数：噪声色再多也不无限增长（只统计前 4096 个不同 hex）。 */
const MAX_COLOR_ENTRIES = 4096
/** PSD 文件标识：文件头固定 26 字节（signature..colorMode），只有这段值得读。 */
const PSD_MAGIC = '8BPS'
const PSD_HEADER_BYTES = 26

type Rgb = [number, number, number]
type Cmyk = [number, number, number, number]

interface ColorStat {
  rgb: Rgb
  cmyk?: Cmyk
  count: number
}

/**
 * 颜色命中位。
 * - cmyk / rgb / gray：资源字典里声明了对应颜色空间（/DeviceCMYK 等）；
 * - cmykUsed / rgbUsed / grayUsed：内容流里真的出现了对应着色算子。
 * 分开记录是必要的：很多 PDF 的默认资源同时声明 /DeviceRGB，但实际只用 k / K 出稿，
 * 只按声明判定会把 CMYK 文件误判成 MIXED。
 */
interface ColorFlags {
  cmyk: boolean
  rgb: boolean
  gray: boolean
  cmykUsed: boolean
  rgbUsed: boolean
  grayUsed: boolean
}

/** 一次颜色扫描的结果：模式、色卡与命中位（命中位用于合并多次扫描）。 */
interface ColorScanResult {
  colorMode: ColorMode
  colors: DetectedColor[]
  flags: ColorFlags
}

function createColorFlags(): ColorFlags {
  return { cmyk: false, rgb: false, gray: false, cmykUsed: false, rgbUsed: false, grayUsed: false }
}

/** 把 from 的命中位并入 into：声明与「实际使用」各自取或。 */
function mergeFlags(into: ColorFlags, from: ColorFlags): void {
  into.cmyk = into.cmyk || from.cmyk
  into.rgb = into.rgb || from.rgb
  into.gray = into.gray || from.gray
  into.cmykUsed = into.cmykUsed || from.cmykUsed
  into.rgbUsed = into.rgbUsed || from.rgbUsed
  into.grayUsed = into.grayUsed || from.grayUsed
}

/** 把 0~1（PostScript / PDF 原生）或 0~100（部分导出器写法）的分量统一成 0~1。 */
function unitOf(v: number): number {
  if (!Number.isFinite(v)) return 0
  const n = v > 1 ? v / 100 : v
  if (n < 0) return 0
  return n > 1 ? 1 : n
}

/** 0~1（或 0~100）单通道 → 0~255 整数。 */
function byteOf(v: number): number {
  return Math.round(unitOf(v) * 255)
}

/** RGB（0~255）→ #rrggbb（与界面里的颜色写法一致，小写）。 */
function rgbToHex(rgb: Rgb): string {
  let hex = '#'
  for (const v of rgb) {
    const n = Number.isFinite(v) ? Math.min(255, Math.max(0, Math.round(v))) : 0
    hex += n.toString(16).padStart(2, '0')
  }
  return hex
}

/** CMYK（0~1 或 0~100 都兼容）→ RGB（0~255）。 */
function cmykToRgb(cmyk: Cmyk): Rgb {
  const c = unitOf(cmyk[0])
  const m = unitOf(cmyk[1])
  const y = unitOf(cmyk[2])
  const k = unitOf(cmyk[3])
  return [
    Math.round(255 * (1 - c) * (1 - k)),
    Math.round(255 * (1 - m) * (1 - k)),
    Math.round(255 * (1 - y) * (1 - k))
  ]
}

/** 原始 CMYK 分量 → 统一的 0~1 存储值（界面按 ×100 显示百分比，0~100 的输入同样兼容）。 */
function normalizeCmyk(v: number[]): Cmyk {
  return [unitOf(v[0] ?? 0), unitOf(v[1] ?? 0), unitOf(v[2] ?? 0), unitOf(v[3] ?? 0)]
}

/** 灰度（0~1 或 0~100）→ RGB 三通道同值。 */
function grayRgb(v: number): Rgb {
  const b = byteOf(v)
  return [b, b, b]
}

/** 统计一个色值：同一 hex 只占一条记录（count 累加），CMYK 缺失时由后续出现补上。 */
function addColor(map: Map<string, ColorStat>, rgb: Rgb, cmyk?: Cmyk): void {
  const hex = rgbToHex(rgb)
  const prev = map.get(hex)
  if (prev) {
    prev.count += 1
    if (!prev.cmyk && cmyk) prev.cmyk = cmyk
    return
  }
  if (map.size >= MAX_COLOR_ENTRIES) return
  map.set(hex, { rgb, cmyk, count: 1 })
}

/** 统计表 → 色卡：按 count 降序取前 24 个（次数相同按 hex 排序，保证输出稳定）。 */
function topColors(map: Map<string, ColorStat>): DetectedColor[] {
  return Array.from(map.entries())
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .slice(0, MAX_COLORS)
    .map(([hex, stat]) => {
      const color: DetectedColor = { hex, rgb: stat.rgb, count: stat.count }
      if (stat.cmyk) color.cmyk = stat.cmyk
      return color
    })
}

/**
 * 模式判定：优先看「实际使用」的着色算子，其次才看颜色空间声明。
 * 灰度不参与 MIXED 判定：黑色文字 / 线条常与彩色混排，出现 g 不代表整份稿子是彩色的。
 * 因此只要有 used 信息：只用 CMYK → CMYK（即使声明过 /DeviceRGB）；只用 RGB → RGB；
 * CMYK 与 RGB 都用 → MIXED；只有灰度 → GRAY；完全没有 used 时才退回声明判定。
 */
function colorModeOf(flags: ColorFlags): ColorMode {
  if (flags.cmykUsed && flags.rgbUsed) return 'MIXED'
  if (flags.cmykUsed) return 'CMYK'
  if (flags.rgbUsed) return 'RGB'
  if (flags.grayUsed) return 'GRAY'
  if (flags.cmyk && flags.rgb) return 'MIXED'
  if (flags.cmyk) return 'CMYK'
  if (flags.rgb) return 'RGB'
  if (flags.gray) return 'GRAY'
  return 'UNKNOWN'
}

/** 合并色卡：同一 hex 只留一份，出现次数取两条扫描路径里的较大值（避免重复计数虚高）。 */
function mergeColors(a: DetectedColor[], b: DetectedColor[]): DetectedColor[] {
  const map = new Map<string, ColorStat>()
  for (const c of [...a, ...b]) {
    const prev = map.get(c.hex)
    if (!prev) {
      map.set(c.hex, { rgb: c.rgb, cmyk: c.cmyk, count: c.count })
      continue
    }
    prev.count = Math.max(prev.count, c.count)
    if (!prev.cmyk && c.cmyk) prev.cmyk = c.cmyk
  }
  return topColors(map)
}

/** 合并两次扫描结果：命中位取或，色卡合并后重新排序。 */
function mergeScan(a: ColorScanResult, b: ColorScanResult): ColorScanResult {
  const flags: ColorFlags = { ...a.flags }
  mergeFlags(flags, b.flags)
  return { colorMode: colorModeOf(flags), colors: mergeColors(a.colors, b.colors), flags }
}

/** 超过 64MB 的 raw 只扫前面一段（防止正则扫超大字符串卡死主进程）。 */
function limitRaw(raw: string): string {
  return raw.length > MAX_COLOR_SCAN_CHARS ? raw.slice(0, MAX_COLOR_SCAN_CHARS) : raw
}

/** 遍历 re 的全部匹配（正则需带 /g；结束后 lastIndex 归零，便于全局正则复用）。 */
function forEachMatch(text: string, re: RegExp, fn: (m: RegExpExecArray) => void): void {
  re.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m[0].length === 0) re.lastIndex += 1 // 防御零宽匹配死循环
    fn(m)
  }
  re.lastIndex = 0
}

/**
 * 颜色算子里的单个数值：整数最多 3 位（兼容 0~1 / 0~100 / 0~255），小数最多 6 位，
 * 同时允许 `.5` 这种省略整数位的写法。
 * 用有界量词替代原来的 [\d.]+：后者在连续数字 / 点号串上会逐位回溯（O(n²)），
 * 畸形或超大文件能把主进程长时间卡死；数值换算逻辑不变。
 */
const NUM_TOKEN = String.raw`(?:\d{1,3}(?:\.\d{1,6})?|\.\d{1,6})`

/** PostScript 的 RGB 着色算子：r g b setrgbcolor */
const PS_RGB_RE = new RegExp(
  String.raw`(${NUM_TOKEN})\s+(${NUM_TOKEN})\s+(${NUM_TOKEN})\s+setrgbcolor`,
  'g'
)
/** PostScript 的 CMYK 着色算子：c m y k setcmykcolor */
const PS_CMYK_RE = new RegExp(
  String.raw`(${NUM_TOKEN})\s+(${NUM_TOKEN})\s+(${NUM_TOKEN})\s+(${NUM_TOKEN})\s+setcmykcolor`,
  'g'
)
/** PostScript 的灰度算子：g setgray */
const PS_GRAY_RE = new RegExp(String.raw`(${NUM_TOKEN})\s+setgray`, 'g')
/** PDF 内容流的 RGB 算子：r g b rg / RG */
const PDF_RGB_RE = new RegExp(
  String.raw`(${NUM_TOKEN})\s+(${NUM_TOKEN})\s+(${NUM_TOKEN})\s+(rg|RG)`,
  'g'
)
/** PDF 内容流的 CMYK 算子：c m y k k / K */
const PDF_CMYK_RE = new RegExp(
  String.raw`(${NUM_TOKEN})\s+(${NUM_TOKEN})\s+(${NUM_TOKEN})\s+(${NUM_TOKEN})\s+(k|K)`,
  'g'
)
/** PDF 内容流的灰度算子：g / G */
const PDF_GRAY_RE = new RegExp(String.raw`(${NUM_TOKEN})\s+[gG]\b`, 'g')
/** 只用来判断模式、不取具体色值的算子探测（不带 /g，可安全重复 test）。 */
const CMYK_OPERATOR_HINT_RE = new RegExp(String.raw`(?:${NUM_TOKEN}\s+){3}${NUM_TOKEN}\s+[kK]\b`)
const RGB_OPERATOR_HINT_RE = new RegExp(String.raw`(?:${NUM_TOKEN}\s+){2}${NUM_TOKEN}\s+(rg|RG)\b`)

/**
 * 扫描一段 PDF 内容流里的着色算子：命中即标记「实际使用」，并统计具体色值。
 * includeGray=false 用于整文件原始字节扫描：图片 / 字体等二进制数据里很容易随机凑出
 * 「0 g」这类字节序列，会把真实颜色模式带偏，所以灰度只在解压后的内容流里统计。
 */
function scanPdfOperators(
  text: string,
  flags: ColorFlags,
  map: Map<string, ColorStat>,
  includeGray = true
): void {
  forEachMatch(text, PDF_RGB_RE, (m) => {
    flags.rgbUsed = true
    addColor(map, [byteOf(Number(m[1])), byteOf(Number(m[2])), byteOf(Number(m[3]))])
  })
  forEachMatch(text, PDF_CMYK_RE, (m) => {
    flags.cmykUsed = true
    const cmyk = normalizeCmyk([Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])])
    addColor(map, cmykToRgb(cmyk), cmyk)
  })
  if (!includeGray) return
  forEachMatch(text, PDF_GRAY_RE, (m) => {
    flags.grayUsed = true
    addColor(map, grayRgb(Number(m[1])))
  })
}

/** PostScript（含非 PDF 兼容的 .ai / .eps / .ps）的色彩模式与色值。 */
function scanPostScriptColors(raw: string): ColorScanResult {
  const text = limitRaw(raw)
  const map = new Map<string, ColorStat>()
  const flags = createColorFlags()

  forEachMatch(text, PS_RGB_RE, (m) => {
    flags.rgbUsed = true
    addColor(map, [byteOf(Number(m[1])), byteOf(Number(m[2])), byteOf(Number(m[3]))])
  })
  forEachMatch(text, PS_CMYK_RE, (m) => {
    flags.cmykUsed = true
    const cmyk = normalizeCmyk([Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])])
    addColor(map, cmykToRgb(cmyk), cmyk)
  })
  forEachMatch(text, PS_GRAY_RE, (m) => {
    flags.grayUsed = true
    addColor(map, grayRgb(Number(m[1])))
  })

  // 资源字典 / 颜色空间声明：即使没有着色算子，也能看出文件声明了哪种色彩模式
  if (/\/DeviceCMYK\b/.test(text)) flags.cmyk = true
  if (/\/DeviceRGB\b/.test(text)) flags.rgb = true
  if (/\/DeviceGray\b/.test(text)) flags.gray = true
  // DSC 声明四色分色（如 %%DocumentProcessColors: Cyan Magenta Yellow Black）
  if (/%%DocumentProcessColors:[^\r\n]*(?:Cyan|Magenta|Yellow|Black)/i.test(text)) flags.cmyk = true

  return { colorMode: colorModeOf(flags), colors: topColors(map), flags }
}

/**
 * PDF（含 PDF 兼容的 .ai）的色彩模式与色值：整文件原始字节的字符串扫描。
 * 只能读到未压缩内容流里的算子，压缩流 / 对象流里的颜色空间要靠 pdfColorInfo。
 */
function scanPdfColors(raw: string): ColorScanResult {
  const text = limitRaw(raw)
  const map = new Map<string, ColorStat>()
  const flags = createColorFlags()

  // 颜色空间声明：压缩内容流读不出算子时，靠它至少能判断 CMYK / RGB / 灰度
  if (/\/DeviceCMYK\b/.test(text)) flags.cmyk = true
  if (/\/DeviceRGB\b/.test(text)) flags.rgb = true
  if (/\/DeviceGray\b/.test(text)) flags.gray = true

  // 内容流未压缩时，rg / RG、k / K 就是实际使用的色值；整文件字节里不统计灰度
  scanPdfOperators(text, flags, map, false)

  return { colorMode: colorModeOf(flags), colors: topColors(map), flags }
}

/** 递归遍历 PDF 对象的最大深度：防止畸形 / 自引用结构把主进程拖死。 */
const MAX_PDF_SCAN_DEPTH = 8
/** 单文件最多遍历的 PDF 对象数：超过即停止，避免超大 PDF 的扫描时间失控。 */
const MAX_PDF_SCAN_OBJECTS = 200_000
/** 单个内容流最多扫描的字符数（解压后）。 */
const MAX_STREAM_SCAN_CHARS = 1024 * 1024
/** 单个流解压前的字节上限：超过就不解压（防压缩炸弹 / 超大图片流）。 */
const MAX_STREAM_DECODE_BYTES = 8 * 1024 * 1024

/** Uint8Array 前 maxChars 字节 → latin1 字符串（内容流里的算子都是 ASCII）。 */
function bytesToLatin1(bytes: Uint8Array, maxChars: number): string {
  const len = Math.min(bytes.length, maxChars)
  if (len <= 0) return ''
  return Buffer.from(bytes.buffer, bytes.byteOffset, len).toString('latin1')
}

/** 判断流是否值得扫算子：图片 / 字体 / 元数据 / 对象流里没有绘图算子，解压纯属浪费内存。 */
function isContentLikeStream(stream: PDFRawStream): boolean {
  try {
    const dict = stream.dict
    const subtype = dict.get(PDFName.of('Subtype'))
    if (subtype instanceof PDFName && subtype.asString() === '/Image') return false
    const type = dict.get(PDFName.of('Type'))
    if (type instanceof PDFName) {
      const t = type.asString()
      if (t === '/ObjStm' || t === '/XRef' || t === '/Metadata' || t === '/EmbeddedFile') {
        return false
      }
      if (t === '/Font' || t === '/FontDescriptor') return false
    }
    // Type1 字体程序（带 /Length1）是字形数据，不是页面内容流
    if (dict.get(PDFName.of('Length1')) !== undefined) return false
    return true
  } catch {
    return false
  }
}

/** 读流的原始内容（未压缩流直接就是内容流文本）；单流最多取 1MB。 */
function rawStreamText(stream: PDFRawStream): string {
  try {
    // getContentsString() 会整段转字符串：超过 1MB 先按字节裁剪，避免无谓的大字符串
    if (stream.getContentsSize() > MAX_STREAM_SCAN_CHARS) {
      return bytesToLatin1(stream.getContents(), MAX_STREAM_SCAN_CHARS)
    }
    return stream.getContentsString()
  } catch {
    return ''
  }
}

/**
 * 扫描一个 PDF 流的颜色算子。
 * FlateDecode 等压缩流的原始字节是二进制，必须先解压才能读到 k / rg 算子；
 * 解压失败（未知滤镜 / 坏数据）时退回原始内容，保证不因单个坏流中断。
 */
function scanPdfContentStream(
  stream: PDFRawStream,
  flags: ColorFlags,
  map: Map<string, ColorStat>
): void {
  try {
    if (!isContentLikeStream(stream)) return
    const filtered = stream.dict.get(PDFName.of('Filter')) !== undefined
    if (filtered && stream.getContentsSize() <= MAX_STREAM_DECODE_BYTES) {
      try {
        const decoded = decodePDFRawStream(stream).decode()
        const text = bytesToLatin1(decoded, MAX_STREAM_SCAN_CHARS)
        if (text) {
          scanPdfOperators(text, flags, map)
          return
        }
      } catch {
        /* 未知滤镜 / 坏流：继续用原始内容兜底 */
      }
    }
    scanPdfOperators(rawStreamText(stream), flags, map)
  } catch {
    /* 单个坏流不影响整体检测 */
  }
}

/**
 * 用 pdf-lib 已解析的对象树做结构化颜色检测：
 * - 递归读取 PDFDict / PDFArray / PDFRawStream.dict，收集 /DeviceCMYK、/DeviceRGB、/DeviceGray 声明
 *   （对象流里的资源字典同样能遍历到）；
 * - 解压内容流后扫描 k / K、rg / RG、g / G 算子，得到「实际使用」的颜色模式。
 * 这样即使内容流被 FlateDecode 压缩，也能识别出真实的 CMYK / RGB。
 * 单个坏对象 / 坏流都会被跳过，不向外抛错。
 */
function pdfColorInfo(doc: PDFDocument): ColorScanResult {
  const flags = createColorFlags()
  const map = new Map<string, ColorStat>()
  // 已访问对象：PDF 对象图允许通过 /Parent 等引用成环，必须去重
  const seen = new Set<PDFObject>()
  let visited = 0

  const checkName = (name: PDFName): void => {
    const value = name.asString()
    if (value === '/DeviceCMYK') flags.cmyk = true
    else if (value === '/DeviceRGB') flags.rgb = true
    else if (value === '/DeviceGray') flags.gray = true
  }

  const visit = (obj: PDFObject, depth: number): void => {
    if (depth > MAX_PDF_SCAN_DEPTH || visited >= MAX_PDF_SCAN_OBJECTS) return
    if (seen.has(obj)) return
    seen.add(obj)
    visited += 1
    try {
      if (obj instanceof PDFName) {
        checkName(obj)
      } else if (obj instanceof PDFRef) {
        const target = doc.context.lookup(obj)
        if (target) visit(target, depth + 1)
      } else if (obj instanceof PDFDict) {
        for (const value of obj.values()) visit(value, depth + 1)
      } else if (obj instanceof PDFArray) {
        for (const value of obj.asArray()) visit(value, depth + 1)
      } else if (obj instanceof PDFRawStream) {
        visit(obj.dict, depth + 1)
        scanPdfContentStream(obj, flags, map)
      }
    } catch {
      /* 单个坏对象不影响整体检测 */
    }
  }

  try {
    for (const [, obj] of doc.context.enumerateIndirectObjects()) visit(obj, 0)
  } catch {
    /* 对象表读取失败：返回已收集到的结果 */
  }

  return { colorMode: colorModeOf(flags), colors: topColors(map), flags }
}

/** 扫描阶段只读文件头这么多字节，用于快速判断 CMYK（不读整文件）。 */
const COLOR_MODE_SCAN_BYTES = 256 * 1024

/** 头扫描：只根据 256KB 文件头里的颜色空间声明 / 着色算子填命中位。 */
function headColorFlags(text: string): ColorFlags {
  const flags = createColorFlags()
  if (/\/DeviceCMYK\b/.test(text)) flags.cmyk = true
  if (/setcmykcolor/.test(text) || CMYK_OPERATOR_HINT_RE.test(text)) flags.cmykUsed = true
  if (/\/DeviceRGB\b/.test(text)) flags.rgb = true
  if (/setrgbcolor/.test(text) || RGB_OPERATOR_HINT_RE.test(text)) flags.rgbUsed = true
  if (/\/DeviceGray\b/.test(text)) flags.gray = true
  if (/setgray/.test(text)) flags.grayUsed = true
  if (/%%DocumentProcessColors:[^\r\n]*(?:Cyan|Magenta|Yellow|Black)/i.test(text)) flags.cmyk = true
  return flags
}

/**
 * 色彩模式探测：先读 256KB 文件头走快速路径，PDF 再整文件用 pdf-lib 做结构化检测。
 * 头扫描读不到 FlateDecode 压缩内容流里的 k / rg 算子，所以只靠它会把 CMYK 判成 UNKNOWN / RGB；
 * 结构化检测会解压内容流、遍历对象流，命中「实际使用」的颜色算子。
 * 详情页仍用 parseAiFile 做完整解析（含具体色值）。
 */
export async function detectColorMode(absolutePath: string): Promise<ColorMode> {
  try {
    const size = statSync(absolutePath).size
    if (size <= 0) return 'UNKNOWN'
    const head = readHead(absolutePath, Math.min(size, COLOR_MODE_SCAN_BYTES))
    if (head.subarray(0, 4).toString('latin1') === PSD_MAGIC) {
      if (head.length < PSD_HEADER_BYTES) return 'UNKNOWN'
      const mode = head.readUInt16BE(24)
      if (mode === 1) return 'GRAY'
      if (mode === 3) return 'RGB'
      if (mode === 4) return 'CMYK'
      return 'UNKNOWN'
    }

    const isPdf = head.subarray(0, 4).toString('latin1') === '%PDF'
    const flags = headColorFlags(head.toString('latin1'))
    // 快速路径：文件头里已经出现 CMYK 着色算子、且没有任何 RGB 线索，不必再整文件解析。
    // 这里只认「算子」不认「声明」：/DeviceCMYK 声明常作为默认资源出现，正文里可能实际用 rg，
    // 声明误判成 CMYK 会让印刷交付校验放过本该拦截的 RGB 稿。
    if (flags.cmykUsed && !flags.rgb && !flags.rgbUsed) return 'CMYK'

    // 超过 64MB 不整文件读入：只保留头扫描结果，避免主进程内存 / 时间失控
    if (size > MAX_AI_PARSE_BYTES) return colorModeOf(flags)

    let bytes: Buffer
    try {
      bytes = readFileSync(absolutePath)
    } catch {
      return colorModeOf(flags)
    }

    if (isPdf) {
      // PDF / PDF 兼容 .ai：结构化解析对象与内容流（压缩流里的算子也能读到）
      try {
        const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
        mergeFlags(flags, pdfColorInfo(doc).flags)
        return colorModeOf(flags)
      } catch {
        /* PDF 结构损坏 / 加密：退回整文件字符串扫描 */
      }
      mergeFlags(flags, scanPdfColors(bytes.toString('latin1')).flags)
      return colorModeOf(flags)
    }

    // PostScript / EPS：着色算子通常在内嵌 PS 代码里，同样整文件扫描
    mergeFlags(flags, scanPostScriptColors(bytes.toString('latin1')).flags)
    return colorModeOf(flags)
  } catch {
    return 'UNKNOWN'
  }
}

/**
 * PSD 只读 26 字节固定文件头：offset 24 的 16 位大端是色彩模式
 * （1=灰度 3=RGB 4=CMYK 9=Lab，Lab 等其它模式统一按未知处理）。
 */
function parsePsdHeader(head: Buffer): AiParseResult {
  let colorMode: ColorMode = 'UNKNOWN'
  try {
    if (head.length >= PSD_HEADER_BYTES) {
      const mode = head.readUInt16BE(24)
      if (mode === 1) colorMode = 'GRAY'
      else if (mode === 3) colorMode = 'RGB'
      else if (mode === 4) colorMode = 'CMYK'
    }
  } catch {
    /* 头部不完整按未知处理 */
  }
  return {
    linkedAssets: [],
    fonts: [],
    metadata: { 格式: 'PSD' },
    colorMode,
    colors: []
  }
}

// =====================================================================
// PostScript 支持
// =====================================================================

function isPostScript(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.subarray(0, 4).toString('latin1') === '%!PS'
}

/** 只读取文件头部 len 字节（用于判断 %PDF / %!PS），避免把整个大文件读入内存。 */
function readHead(absPath: string, len: number): Buffer {
  const fd = openSync(absPath, 'r')
  try {
    const buf = Buffer.alloc(len)
    const read = readSync(fd, buf, 0, len, 0)
    return buf.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

function setMeta(meta: Record<string, string>, key: string, value: string): void {
  const v = value.trim()
  if (v && meta[key] === undefined) meta[key] = v
}

/** 取 DSC 值的第一个 token，并去掉可能的成对圆括号（如 "(file.eps)"）。 */
function firstToken(s: string): string {
  const t = s.trim().split(/\s+/)[0] ?? ''
  return t.replace(/^\(/, '').replace(/\)$/, '')
}

/** 收集 DSC 列表型头（如 %%DocumentFonts）及其 %%+ 续行里的 token。 */
function collectDscList(raw: string, header: string): string[] {
  const out: string[] = []
  const re = new RegExp('%%' + header + ':\\s*([^\\r\\n]*(?:\\r?\\n%%\\+[^\\r\\n]*)*)', 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    const tokens = m[1]
      .replace(/%%\+/g, ' ')
      .split(/\s+/)
      .map((t) => t.replace(/[(),]/g, ''))
      .filter(Boolean)
    for (const t of tokens) out.push(t)
  }
  return out
}

/** 解析 PostScript 的 DSC 注释，得到元数据、字体与文档引用文件名。 */
function parsePostScript(raw: string): { meta: Record<string, string>; fonts: string[]; assets: string[] } {
  const meta: Record<string, string> = {}
  const assets: string[] = []

  const headerRe = /^%%([A-Za-z]+):\s*([^\r\n]*)$/gm
  let m: RegExpExecArray | null
  while ((m = headerRe.exec(raw)) !== null) {
    const key = m[1]
    const value = m[2]
    switch (key) {
      case 'Title':
        setMeta(meta, 'dc:title', value)
        break
      case 'Creator':
        setMeta(meta, 'xmp:CreatorTool', value)
        break
      case 'CreationDate':
        setMeta(meta, 'xmp:CreateDate', value)
        break
      case 'For':
        setMeta(meta, 'For', value)
        break
      case 'Pages':
        if (value && !/\(atend\)/i.test(value)) setMeta(meta, 'Pages', value)
        break
      case 'BoundingBox':
        setMeta(meta, 'BoundingBox', value)
        break
      case 'LanguageLevel':
        setMeta(meta, 'LanguageLevel', value)
        break
      case 'DocumentData':
        setMeta(meta, 'DocumentData', value)
        break
      case 'Orientation':
        setMeta(meta, 'Orientation', value)
        break
      case 'BeginDocument': {
        const f = firstToken(value)
        if (f) assets.push(f)
        break
      }
      default:
        break
    }
  }

  const fonts = new Set<string>()
  for (const t of collectDscList(raw, 'DocumentFonts')) fonts.add(t)
  for (const t of collectDscList(raw, 'DocumentNeededFonts')) fonts.add(t)
  // 补充：/FontName findfont 这类 PS 字体引用
  const findfontRe = /\/([A-Za-z0-9+\-#.]+)\s+findfont/g
  while ((m = findfontRe.exec(raw)) !== null) fonts.add(m[1])

  return { meta, fonts: [...fonts], assets }
}

function parsePostScriptResult(raw: string, absolutePath: string, projectRoot: string | null): AiParseResult {
  const { meta, fonts, assets } = parsePostScript(raw)
  const metadata: Record<string, string> = { 兼容性: 'PostScript 文件（非 PDF 兼容）', ...meta }
  const linkedAssets = dedupeAssets(
    assets.map((p): LinkedAsset => {
      const type = detectType(p)
      const { exists, resolvedPath } = resolveAsset(p, absolutePath, projectRoot)
      return { path: p, type, exists, resolvedPath }
    })
  )
  // 色彩模式 / 色值：与链接资源、字体一起返回，详情抽屉可直接渲染色卡
  const { colorMode, colors } = scanPostScriptColors(raw)
  return { linkedAssets, fonts: dedupeStrings(fonts), metadata, colorMode, colors }
}

// =====================================================================
// 内嵌 %%BeginPreview 位图预览（纯 JS，不依赖 Ghostscript）
// ---------------------------------------------------------------------
// DSC 的 `%%BeginPreview: width height depth lines` 之后跟着 lines 行十六进制像素数据，
// Illustrator 保存的 .ai / .eps 几乎都带这段低分辨率灰度预览。这里直接解出像素并封装成
// 24 位 BMP（Chromium 的 <img> 可直接显示），因此非 PDF 兼容的 PostScript 版 .ai 也能出图。
// =====================================================================

/** 匹配 %%BeginPreview 头行；用行首锚定避免误命中注释里提到该指令的文字。 */
const BEGIN_PREVIEW_RE = /^%%BeginPreview:[ \t]*([^\r\n]*)$/gm
/** 内嵌预览的尺寸上限：真实预览通常 ≤ 1024，超过这个量级基本可判定为坏数据。 */
const PREVIEW_MAX_EDGE = 8192
/** 内嵌预览的像素总数上限，防止构造超大灰度缓冲把主进程内存打爆。 */
const PREVIEW_MAX_PIXELS = 16_000_000

interface EmbeddedPreview {
  dataUrl: string
  width: number
  height: number
}

/** 分配 24 位 BMP 缓冲区并写好 BITMAPFILEHEADER / DIB 头，像素区由调用方按 BGR 填充。 */
function allocBmpBuffer(width: number, height: number): { buf: Buffer; rowStride: number } {
  const rowStride = (width * 3 + 3) & ~3 // 每行补齐到 4 字节
  const pixelBytes = rowStride * height
  const fileSize = 54 + pixelBytes
  const buf = Buffer.alloc(fileSize) // 尾部对齐填充字节保持 0

  buf.write('BM', 0, 'latin1') // 0..1   文件标识
  buf.writeUInt32LE(fileSize, 2) // 2..5   文件总大小
  buf.writeUInt32LE(0, 6) // 6..9   保留
  buf.writeUInt32LE(54, 10) // 10..13 像素数据偏移
  buf.writeUInt32LE(40, 14) // 14..17 DIB 头大小
  buf.writeInt32LE(width, 18) // 18..21 宽
  buf.writeInt32LE(height, 22) // 22..25 高（正数 = 自底向上）
  buf.writeUInt16LE(1, 26) // 26..27 planes
  buf.writeUInt16LE(24, 28) // 28..29 位深
  buf.writeUInt32LE(0, 30) // 30..33 压缩方式 BI_RGB
  buf.writeUInt32LE(pixelBytes, 34) // 34..37 像素数据大小
  buf.writeInt32LE(2835, 38) // 38..41 横向 DPI（72）
  buf.writeInt32LE(2835, 42) // 42..45 纵向 DPI（72）
  buf.writeUInt32LE(0, 46) // 46..49 调色板数
  buf.writeUInt32LE(0, 50) // 50..53 重要颜色数

  return { buf, rowStride }
}

/** 灰度像素 → 24 位 BMP dataUrl（BITMAPFILEHEADER 54 字节 + 自底向上的 BGR 行，行按 4 字节对齐）。 */
function grayToBmpDataUrl(width: number, height: number, gray: Uint8Array): string {
  const { buf, rowStride } = allocBmpBuffer(width, height)
  for (let y = 0; y < height; y++) {
    const srcRow = height - 1 - y // BMP 行序自底向上，灰度缓冲按行自顶向下
    let off = 54 + y * rowStride
    for (let x = 0; x < width; x++) {
      const v = gray[srcRow * width + x]
      buf[off] = v
      buf[off + 1] = v
      buf[off + 2] = v
      off += 3
    }
  }
  return 'data:image/bmp;base64,' + buf.toString('base64')
}

/** RGB 像素（行优先、每像素 3 字节）→ 24 位 BMP dataUrl。 */
function rgbToBmpDataUrl(width: number, height: number, rgb: Uint8Array): string {
  const { buf, rowStride } = allocBmpBuffer(width, height)
  for (let y = 0; y < height; y++) {
    const srcRow = height - 1 - y // BMP 行序自底向上
    let off = 54 + y * rowStride
    for (let x = 0; x < width; x++) {
      const src = (srcRow * width + x) * 3
      // BMP 的 24 位像素按 BGR 存放
      buf[off] = rgb[src + 2]
      buf[off + 1] = rgb[src + 1]
      buf[off + 2] = rgb[src]
      off += 3
    }
  }
  return 'data:image/bmp;base64,' + buf.toString('base64')
}

/**
 * 解析一个 %%BeginPreview 块：header 为头行冒号后的参数，dataStart 为头行结尾（换行符）所在下标。
 * 参数非法 / 十六进制数据不完整时返回 null。
 */
function parsePreviewBlock(raw: string, dataStart: number, header: string): EmbeddedPreview | null {
  const nums = header.trim().split(/\s+/)
  if (nums.length < 4) return null
  const width = Number(nums[0])
  const height = Number(nums[1])
  const depth = Number(nums[2])
  const lines = Number(nums[3])

  if (!Number.isInteger(width) || !Number.isInteger(height)) return null
  if (!Number.isInteger(lines) || !Number.isInteger(depth)) return null
  if (width <= 0 || height <= 0 || lines <= 0) return null
  if (depth !== 1 && depth !== 2 && depth !== 4 && depth !== 8) return null
  if (width > PREVIEW_MAX_EDGE || height > PREVIEW_MAX_EDGE) return null
  if (width * height > PREVIEW_MAX_PIXELS) return null

  // 头行之后紧接 lines 行十六进制数据；遇到 %% 指令（如 %%EndPreview）或行数不够就停。
  const firstNl = raw.indexOf('\n', dataStart)
  if (firstNl < 0) return null
  const hexLines: string[] = []
  let pos = firstNl + 1
  while (hexLines.length < lines && pos < raw.length) {
    const nl = raw.indexOf('\n', pos)
    const lineEndRaw = nl < 0 ? raw.length : nl
    // 去掉行尾的 \r（CRLF 换行）
    const hasCr = lineEndRaw > pos && raw.charCodeAt(lineEndRaw - 1) === 13
    const line = raw.slice(pos, hasCr ? lineEndRaw - 1 : lineEndRaw).trim()
    pos = nl < 0 ? raw.length : nl + 1
    if (!line) continue
    if (line.startsWith('%%')) break // 数据行提前结束（%%EndPreview 等）
    hexLines.push(line)
  }
  if (hexLines.length === 0) return null

  const hex = hexLines.join('').replace(/\s+/g, '')
  if (!hex || hex.length % 2 !== 0) return null
  if (!/^[0-9a-fA-F]+$/.test(hex)) return null
  const data = Buffer.from(hex, 'hex')

  // 每行按字节对齐（padding 位不参与像素），总字节数不足视为预览不完整。
  const bytesPerRow = Math.ceil((width * depth) / 8)
  if (data.length < bytesPerRow * height) return null

  const gray = new Uint8Array(width * height)
  for (let row = 0; row < height; row++) {
    const rowBase = row * bytesPerRow
    for (let col = 0; col < width; col++) {
      const idx = row * width + col
      if (depth === 8) {
        gray[idx] = data[rowBase + col]
        continue
      }
      // 逐像素按行从高位到低位取 depth 个 bit
      const bit = rowBase * 8 + col * depth
      const byte = data[bit >> 3]
      let v: number
      if (depth === 1) v = (byte >> (7 - (bit & 7))) & 1
      else if (depth === 2) v = (byte >> (6 - (bit & 7))) & 3
      else v = (byte >> (4 - (bit & 7))) & 0xf
      // depth=1 → 0/255；depth=2 → ×85；depth=4 → ×17；depth=8 → 原值
      gray[idx] = depth === 1 ? v * 255 : depth === 2 ? v * 85 : v * 17
    }
  }

  return { dataUrl: grayToBmpDataUrl(width, height, gray), width, height }
}

/**
 * 解析 PostScript / AI 文件里内嵌的 DSC %%BeginPreview 位图。
 * 文件可能带多个预览（复合预览 / 每页预览），取第一个能完整解出的。
 * 任何解析失败返回 null（不抛错）。
 */
export function parseBeginPreview(raw: string): EmbeddedPreview | null {
  try {
    BEGIN_PREVIEW_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = BEGIN_PREVIEW_RE.exec(raw)) !== null) {
      const parsed = parsePreviewBlock(raw, m.index + m[0].length, m[1])
      if (parsed) return parsed
    }
    return null
  } catch {
    return null
  }
}

// =====================================================================
// DOS EPS 二进制封装（magic C5 D0 D3 C6）内嵌 TIFF 预览（纯 JS）
// ---------------------------------------------------------------------
// Windows 版 EPS 常被封装成：30 字节二进制头 + PostScript 段 + 可选的 WMF / TIFF 预览。
// 这种文件既不以 %!PS 开头，也不是 PDF，pdfjs 和 Ghostscript 都不认，所以单独解析：
// 从二进制头取出 TIFF 预览段，用最小 TIFF 解码器还原 RGB，再套用上面的 BMP 编码。
// =====================================================================

/**
 * DOS EPS 二进制头 magic。磁盘上的字节顺序是 C5 D0 D3 C6，
 * 按小端读成 32 位整数即 0xC6D3D0C5（Adobe 文档里的 magic 值也是这个）。
 */
const DOS_EPS_MAGIC = 0xc6d3d0c5
/** 头部固定长度：magic(4) + 三个 section 的 offset/length（6×4）+ checksum(2)。 */
const DOS_EPS_HEADER_SIZE = 30
/** TIFF IFD 条目数上限，避免坏数据里的超大 count 拖长循环。 */
const TIFF_MAX_IFD_ENTRIES = 256
/** TIFF 字段类型 → 单值字节数（只支持本场景需要的 BYTE / SHORT / LONG）。 */
const TIFF_TYPE_SIZES: Record<number, number> = { 1: 1, 3: 2, 4: 4 }

interface DosEpsSections {
  psOffset: number
  psLength: number
  tiffOffset: number
  tiffLength: number
}

interface TiffPreview {
  width: number
  height: number
  rgb: Uint8Array
}

/** 读 DOS EPS 二进制头里的 PostScript / TIFF 段位置；不是该格式或段越界返回 null。 */
function readDosEpsSections(bytes: Buffer): DosEpsSections | null {
  try {
    if (bytes.length < DOS_EPS_HEADER_SIZE) return null
    if (bytes.readUInt32LE(0) !== DOS_EPS_MAGIC) return null
    const psOffset = bytes.readUInt32LE(4)
    const psLength = bytes.readUInt32LE(8)
    const tiffOffset = bytes.readUInt32LE(20)
    const tiffLength = bytes.readUInt32LE(24)
    if (psLength > 0 && psOffset + psLength > bytes.length) return null
    if (tiffLength > 0 && tiffOffset + tiffLength > bytes.length) return null
    return { psOffset, psLength, tiffOffset, tiffLength }
  } catch {
    return null
  }
}

/** 读取 IFD 条目里的数值数组（BYTE / SHORT / LONG）；类型不支持或越界返回 null。 */
function readTiffValues(
  tiff: Buffer,
  le: boolean,
  type: number,
  count: number,
  valueFieldOffset: number
): number[] | null {
  const size = TIFF_TYPE_SIZES[type]
  if (!size || count <= 0 || count > 100_000) return null
  const byteLength = size * count
  // 不超过 4 字节的值直接内联在 value 字段里，否则 value 字段是数据偏移
  const base =
    byteLength > 4
      ? le
        ? tiff.readUInt32LE(valueFieldOffset)
        : tiff.readUInt32BE(valueFieldOffset)
      : valueFieldOffset
  if (base < 0 || base + byteLength > tiff.length) return null

  const out: number[] = []
  for (let i = 0; i < count; i++) {
    const o = base + i * size
    if (type === 1) out.push(tiff[o])
    else if (type === 3) out.push(le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o))
    else out.push(le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o))
  }
  return out
}

/**
 * 解出 TIFF 的 RGB 像素。只支持未压缩（compression=1）、单平面、BitsPerSample=8，
 * PhotometricInterpretation 1(灰度) / 2(RGB) / 3(调色板)，spp 1~4。
 * 额外样本（spp=2 时的 alpha）直接忽略：EPS 预览里的透明像素总落在白色调色板项上。
 * 任何不支持 / 坏数据返回 null（不抛错）。
 */
function decodeTiffPreview(tiff: Buffer): TiffPreview | null {
  try {
    if (tiff.length < 8) return null
    const order = tiff.toString('latin1', 0, 2)
    const le = order === 'II'
    if (!le && order !== 'MM') return null
    const u16 = (o: number): number => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o))
    const u32 = (o: number): number => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o))
    if (u16(2) !== 42) return null

    const ifdOffset = u32(4)
    if (ifdOffset + 2 > tiff.length) return null
    const entryCount = u16(ifdOffset)
    if (entryCount <= 0 || entryCount > TIFF_MAX_IFD_ENTRIES) return null
    if (ifdOffset + 2 + entryCount * 12 + 4 > tiff.length) return null

    const tags = new Map<number, number[]>()
    for (let i = 0; i < entryCount; i++) {
      const base = ifdOffset + 2 + i * 12
      const values = readTiffValues(tiff, le, u16(base + 2), u32(base + 4), base + 8)
      if (values) tags.set(u16(base), values)
    }

    const width = tags.get(256)?.[0] ?? 0
    const height = tags.get(257)?.[0] ?? 0
    const compression = tags.get(259)?.[0] ?? 1
    const photometric = tags.get(262)?.[0]
    const samplesPerPixel = tags.get(277)?.[0] ?? 1
    const planar = tags.get(284)?.[0] ?? 1
    const bitsPerSample = tags.get(258) ?? [8]
    const stripOffsets = tags.get(273)
    const stripByteCounts = tags.get(279)
    const colorMap = tags.get(320)

    if (compression !== 1 || planar !== 1) return null
    if (photometric !== 1 && photometric !== 2 && photometric !== 3) return null
    if (samplesPerPixel < 1 || samplesPerPixel > 4) return null
    if (photometric === 2 && samplesPerPixel < 3) return null
    if (!Number.isInteger(width) || !Number.isInteger(height)) return null
    if (width <= 0 || height <= 0) return null
    if (width > PREVIEW_MAX_EDGE || height > PREVIEW_MAX_EDGE) return null
    if (width * height > PREVIEW_MAX_PIXELS) return null
    for (const bits of bitsPerSample) if (bits !== 8) return null
    if (!stripOffsets || stripOffsets.length === 0) return null
    // 调色板 TIFF 必须有 3 × 256 项的 ColorMap（每个通道 16bit）
    if (photometric === 3 && (!colorMap || colorMap.length < 3 * 256)) return null

    const needed = width * height * samplesPerPixel
    const counts =
      stripByteCounts && stripByteCounts.length === stripOffsets.length
        ? stripByteCounts
        : stripOffsets.map(() => needed)
    const data = Buffer.alloc(needed)
    let written = 0
    for (let i = 0; i < stripOffsets.length && written < needed; i++) {
      const off = stripOffsets[i]
      const len = Math.min(counts[i] ?? 0, needed - written)
      if (len <= 0 || off < 0 || off + len > tiff.length) return null
      tiff.copy(data, written, off, off + len)
      written += len
    }
    if (written < needed) return null

    const paletteEntries = 256
    // ColorMap 结构：R[0..255] + G[0..255] + B[0..255]，每项 16bit（取高 8 位）
    const palette = colorMap ?? []
    const rgb = new Uint8Array(width * height * 3)
    for (let i = 0; i < width * height; i++) {
      const src = i * samplesPerPixel
      let r: number
      let g: number
      let b: number
      if (photometric === 3) {
        const idx = Math.min(data[src], paletteEntries - 1)
        r = (palette[idx] ?? 0) >> 8
        g = (palette[paletteEntries + idx] ?? 0) >> 8
        b = (palette[paletteEntries * 2 + idx] ?? 0) >> 8
      } else if (photometric === 1) {
        r = g = b = data[src]
      } else {
        r = data[src]
        g = data[src + 1] ?? 0
        b = data[src + 2] ?? 0
      }
      rgb[i * 3] = r
      rgb[i * 3 + 1] = g
      rgb[i * 3 + 2] = b
    }
    return { width, height, rgb }
  } catch {
    return null
  }
}

/** 从 DOS EPS 文件字节里解出内嵌 TIFF 预览并转成 BMP dataUrl；没有可用预览返回 null。 */
function parseDosEpsTiffPreview(bytes: Buffer, sections: DosEpsSections): EmbeddedPreview | null {
  try {
    if (sections.tiffLength < 8) return null
    const tiff = bytes.subarray(sections.tiffOffset, sections.tiffOffset + sections.tiffLength)
    const decoded = decodeTiffPreview(tiff)
    if (!decoded) return null
    return {
      dataUrl: rgbToBmpDataUrl(decoded.width, decoded.height, decoded.rgb),
      width: decoded.width,
      height: decoded.height
    }
  } catch {
    return null
  }
}

// =====================================================================
// XMP 内嵌缩略图（纯 JS，AI / PDF 都可能带）
// ---------------------------------------------------------------------
// Illustrator 会把作品的低分辨率预览写进 XMP：
//   <xmp:Thumbnails><rdf:Alt><rdf:li>
//     <xmpGImg:width>256</xmpGImg:width> … <xmpGImg:image>/9j/4AAQ…</xmpGImg:image>
// 这段 base64 JPEG 是「真实画面」，与 PDF 页面无关：即使 .ai 保存时没勾选
// 「创建 PDF 兼容文件」、PDF 第 1 页只是占位样板文字，这里仍然是作品预览。
// 解出来只是 base64 解码，不依赖 Ghostscript，是占位页最稳的兜底。
// =====================================================================

/** XMP 缩略图上限：正常 256px JPEG 只有几十 KB，超过 4MB 视为异常数据。 */
const MAX_XMP_THUMB_BYTES = 4 * 1024 * 1024
/** 解析 XMP 时最多扫描的字符数（XMP 通常 < 200KB，防止畸形文件拖慢主进程）。 */
const MAX_XMP_SCAN_CHARS = 4 * 1024 * 1024

interface XmpThumbnail {
  dataUrl: string
  width: number
  height: number
  format: string
}

/** 解 XMP 里的 XML 实体（base64 里的换行主要写成 &#xA;）。 */
function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex: string) => {
      const code = parseInt(hex, 16)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d{1,7});/g, (_, dec: string) => {
      const code = Number(dec)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** 按文件头识别图片格式：XMP 缩略图按规范是 JPEG，个别工具会写 PNG。 */
function sniffImageMime(buf: Buffer): string | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 8 && buf.subarray(0, 8).toString('latin1') === '\x89PNG\r\n\x1a\n') return 'image/png'
  return null
}

/** 从 XMP 的 <xmp:Thumbnails> 里取出面积最大的那张缩略图；没有则返回 null。 */
export function extractXmpThumbnail(bytes: Buffer): XmpThumbnail | null {
  try {
    // 只在缓冲区里定位 XMP 起点再转字符串：超大 .ai（上限 128MB）绝不整体 toString，
    // 否则每次取缩略图都会多占一份等长内存。
    const packetAt = bytes.indexOf('<?xpacket')
    if (packetAt < 0) return null
    const region = bytes.subarray(
      packetAt,
      Math.min(bytes.length, packetAt + MAX_XMP_SCAN_CHARS)
    )
    const raw = region.toString('latin1')
    let end = raw.indexOf('</x:xmpmeta>')
    if (end >= 0) {
      end += '</x:xmpmeta>'.length
    } else {
      const packetEnd = raw.indexOf('<?xpacket end', 10)
      end = packetEnd >= 0 ? packetEnd : raw.length
    }
    const xmp = raw.slice(0, end)

    // 只在 <xmp:Thumbnails> 块里找，避免命中正文其它位置的 base64 数据
    const block = /<xmp:Thumbnails\b[\s\S]*?<\/xmp:Thumbnails>/i.exec(xmp)?.[0]
    if (!block) return null

    let best: XmpThumbnail | null = null
    let bestArea = 0
    // 每个 rdf:li 是一张缩略图（可能有多尺寸），取面积最大的
    for (const li of block.split(/<rdf:li\b/i).slice(1)) {
      const imageM = /<(?:[A-Za-z0-9_]+:)?image>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?image>/i.exec(li)
      if (!imageM) continue
      const base64 = decodeXmlEntities(imageM[1]).replace(/\s+/g, '')
      if (!base64 || base64.length > MAX_XMP_THUMB_BYTES * 2 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
        continue
      }
      const buf = Buffer.from(base64, 'base64')
      if (buf.length === 0 || buf.length > MAX_XMP_THUMB_BYTES) continue
      const mime = sniffImageMime(buf)
      if (!mime) continue
      const width = Number(/<([A-Za-z0-9_]+:)?width>(\d+)</i.exec(li)?.[2] ?? 0)
      const height = Number(/<([A-Za-z0-9_]+:)?height>(\d+)</i.exec(li)?.[2] ?? 0)
      const area = width > 0 && height > 0 ? width * height : buf.length
      if (area <= bestArea) continue
      bestArea = area
      best = {
        dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
        width: width > 0 ? width : 0,
        height: height > 0 ? height : 0,
        format: mime === 'image/png' ? 'PNG' : 'JPEG'
      }
    }
    return best
  } catch {
    return null
  }
}

// =====================================================================
// Ghostscript 渲染
// =====================================================================

let cachedGs: string | null | undefined

function gsCandidates(): string[] {
  const list: string[] = []
  const envGs = process.env['DESIGN_FM_GS'] || process.env['GHOSTSCRIPT']
  if (envGs) list.push(envGs)

  if (process.platform === 'win32') {
    list.push('gswin64c', 'gswin32c', 'gs')
    const roots: string[] = []
    const pf = process.env['ProgramFiles']
    const pfx86 = process.env['ProgramFiles(x86)']
    const la = process.env['LOCALAPPDATA']
    if (pf) roots.push(join(pf, 'gs'))
    if (pfx86) roots.push(join(pfx86, 'gs'))
    if (la) roots.push(join(la, 'Programs', 'gs'))
    for (const root of roots) {
      let subs: string[]
      try {
        subs = readdirSync(root)
      } catch {
        continue
      }
      for (const d of subs) {
        for (const exe of ['gswin64c.exe', 'gswin32c.exe']) {
          const p = join(root, d, 'bin', exe)
          if (existsSync(p)) list.push(p)
        }
      }
    }
  } else {
    list.push('gs')
  }
  return list
}

function runGs(gs: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    execFile(gs, args, { timeout: timeoutMs, windowsHide: true }, (err, _stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message || String(err)).trim()))
      else resolvePromise()
    })
  })
}

async function findGhostscript(): Promise<string | null> {
  if (cachedGs !== undefined) return cachedGs
  for (const c of gsCandidates()) {
    try {
      await runGs(c, ['--version'], 5000)
      cachedGs = c
      return c
    } catch {
      /* 尝试下一个候选 */
    }
  }
  cachedGs = null
  return null
}

/** 从 PNG 字节的 IHDR 里读出宽高。 */
function pngSize(buf: Buffer): { width: number; height: number } {
  try {
    if (buf.length >= 24 && buf.toString('latin1', 1, 4) === 'PNG') {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    }
  } catch {
    /* 忽略 */
  }
  return { width: 0, height: 0 }
}

/** 用 Ghostscript 把 PS/PDF 首页渲染成 PNG dataUrl（不做格式校验，供内部复用）。失败时抛错（中文信息）。 */
async function renderWithGhostscript(
  absolutePath: string,
  bytes: Buffer
): Promise<{ dataUrl: string; width: number; height: number }> {
  const gs = await findGhostscript()
  if (!gs) {
    throw new Error('未检测到 Ghostscript，无法预览 PostScript 文件')
  }

  const head = bytes.subarray(0, Math.min(bytes.length, 256)).toString('latin1')
  const isEps = head.includes('EPSF')
  // 私有临时目录：避免可预测的临时文件名被同机进程预占 / 替换
  const tempDir = mkdtempSync(join(tmpdir(), 'design-fm-ps-'))
  const outFile = join(tempDir, 'preview.png')

  try {
    const args = [
      // 绝不能用 -dNOSAFER：PostScript 是图灵完备语言，恶意 EPS/AI 可直接读写文件、执行命令。
      // SAFER 只允许读取输入文件本身、写入 -sOutputFile 指定的输出文件。
      '-dSAFER',
      '-dBATCH',
      '-dNOPAUSE',
      '-dNOPROMPT',
      '-sDEVICE=png16m',
      '-dTextAlphaBits=4',
      '-dGraphicsAlphaBits=4',
      '-r120',
      '-dFirstPage=1',
      '-dLastPage=1'
    ]
    if (isEps) args.push('-dEPSCrop')
    args.push(`-sOutputFile=${outFile}`, absolutePath)

    await runGs(gs, args, 60000)
    if (!existsSync(outFile)) {
      throw new Error('Ghostscript 未生成预览图')
    }
    const png = readFileSync(outFile)
    const { width, height } = pngSize(png)
    return { dataUrl: 'data:image/png;base64,' + png.toString('base64'), width, height }
  } finally {
    try {
      removeSync(tempDir)
    } catch {
      /* 忽略清理失败 */
    }
  }
}

/** 用 Ghostscript 把 PostScript/EPS 首页渲染成 PNG dataUrl。失败时抛错（中文信息）。 */
export async function renderPsPreview(
  absolutePath: string
): Promise<{ dataUrl: string; width: number; height: number }> {
  // 大文件同步读入会卡死主进程：先 stat 拦截，再读字节
  if (statSync(absolutePath).size > MAX_READ_BYTES) {
    throw new Error('文件超过 128MB，暂不支持预览，请使用「打开文件位置」')
  }
  const bytes = readFileSync(absolutePath)
  if (!isPostScript(bytes)) {
    throw new Error('该文件不是 PostScript 格式')
  }
  return renderWithGhostscript(absolutePath, bytes)
}

/**
 * DOS-EPS 的 PostScript 段藏在二进制头之后，Ghostscript 不认这种封装，
 * 所以先落到临时 .eps 再渲染（渲染完删除临时文件）。
 */
async function renderDosEpsPostScript(
  sections: DosEpsSections,
  bytes: Buffer
): Promise<{ dataUrl: string; width: number; height: number }> {
  if (sections.psLength <= 0) {
    throw new Error('该 EPS 未包含 PostScript 内容')
  }
  const gs = await findGhostscript()
  if (!gs) {
    throw new Error('未检测到 Ghostscript，无法预览 PostScript 文件')
  }
  const segment = bytes.subarray(sections.psOffset, sections.psOffset + sections.psLength)
  const tmpFile = join(
    tmpdir(),
    `design-fm-eps-${Date.now()}-${Math.random().toString(36).slice(2)}.eps`
  )
  try {
    writeFileSync(tmpFile, segment)
    return await renderWithGhostscript(tmpFile, segment)
  } finally {
    try {
      if (existsSync(tmpFile)) removeSync(tmpFile)
    } catch {
      /* 忽略清理失败 */
    }
  }
}

// =====================================================================
// 对外导出
// =====================================================================

/**
 * 只解析 .ai 里记录的链接资源（不做 pdf-lib 结构解析 / 颜色扫描 / 缩略图），
 * 供项目链接图索引复用同一套 XMP / DSC 解析规则。
 * - PDF 兼容 .ai：XMP 的 stRef:filePath（manifest 与 Ingredients 都会命中，按原始路径去重由调用方处理）；
 * - PostScript 版 .ai：DSC 的 %%BeginDocument 引用；
 * - 其它形态返回空数组。不抛错。
 */
export function collectIngredients(bytes: Buffer): Ingredient[] {
  try {
    const head = bytes.subarray(0, 4).toString('latin1')
    if (head === '%PDF') {
      const raw = bytes.toString('latin1')
      const xmpStr = extractXmp(bytes, raw)
      const xmpData = xmpStr ? parseXmp(xmpStr) : null
      if (!xmpData) return []
      const collected: Collected = { ingredients: [], fonts: [], meta: {} }
      walk(xmpData, collected)
      return collected.ingredients
    }
    if (head === '%!PS') {
      return parsePostScript(bytes.toString('latin1')).assets.map((filePath) => ({
        filePath,
        linkForm: ''
      }))
    }
    return []
  } catch {
    return []
  }
}

export async function parseAiFile(
  absolutePath: string,
  resourceContext?: { originalPath: string; projectRoot: string }
): Promise<AiParseResult> {
  const originalPath = resourceContext?.originalPath ?? absolutePath
  const projectRoot = resourceContext?.projectRoot ?? inferProjectRoot(originalPath)
  try {
    // 先按文件头判断兼容性：只有 PDF 兼容内容（%PDF）或 PostScript（%!PS）才值得继续解析
    const size = statSync(absolutePath).size
    const head = readHead(absolutePath, 4).toString('latin1')

    // PSD：只读 26 字节文件头取色彩模式，绝不整文件读入（大 PSD 动辄几百 MB）
    if (head === PSD_MAGIC) {
      return parsePsdHeader(readHead(absolutePath, PSD_HEADER_BYTES))
    }

    const isPdfCompatible = head === '%PDF'
    const isPostScriptFile = head === '%!PS'
    if (!isPdfCompatible && !isPostScriptFile) {
      return { ...emptyResult(), metadata: { 兼容性: '该 .ai 未包含 PDF 兼容内容' } }
    }

    // 大文件绝不整体 readFileSync：直接给空结果，避免主进程卡死 / 内存爆掉
    if (size > MAX_AI_PARSE_BYTES) {
      return { ...emptyResult(), metadata: { 兼容性: '文件过大，已跳过解析' } }
    }

    const bytes = readFileSync(absolutePath)

    // 1. 非 PDF 兼容内容（旧版 .ai 纯 PostScript / .ps / .eps）
    if (!isPdfCompatible) {
      return parsePostScriptResult(bytes.toString('latin1'), originalPath, projectRoot)
    }

    const raw = bytes.toString('latin1')

    // 2. pdf-lib 元数据 + 结构化颜色检测（best-effort，失败不影响后续）
    let pdfProducer = ''
    let pdfCreator = ''
    let pdfColors: ColorScanResult | null = null
    try {
      // updateMetadata: false —— 不让 pdf-lib 覆盖文件里真实的 Producer / ModDate
      const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
      // 先取颜色：Info 字典损坏 / 加密不影响已经解析出来的对象树
      pdfColors = pdfColorInfo(doc)
      try {
        pdfProducer = doc.getProducer() ?? ''
        pdfCreator = doc.getCreator() ?? ''
      } catch {
        /* Info 字典不可读：元数据保持 XMP 结果 */
      }
    } catch {
      /* 忽略，XMP 解析不依赖 pdf-lib */
    }

    // 3. XMP 提取与解析（纯字符串扫描，独立于 pdf-lib）
    const xmpStr = extractXmp(bytes, raw)
    const xmpData = xmpStr ? parseXmp(xmpStr) : null

    const collected: Collected = { ingredients: [], fonts: [], meta: {} }
    if (xmpData) walk(xmpData, collected)

    // 4. linkedAssets（跳过 Embedded 内嵌，按 path 去重）
    const linkedAssets = dedupeAssets(
      collected.ingredients
        .filter((ing) => !isEmbeddedLinkForm(ing.linkForm))
        .map((ing): LinkedAsset => {
          const type = detectType(ing.filePath)
          const { exists, resolvedPath } = resolveAsset(ing.filePath, originalPath, projectRoot)
          return { path: ing.filePath, type, exists, resolvedPath }
        })
    )

    // 5. fonts（XMP 字体 + PDF BaseFont 扫描，去重）
    const fonts = dedupeStrings([...collected.fonts, ...scanBaseFonts(raw)])

    // 6. metadata（XMP + pdf-lib 补全）
    const metadata: Record<string, string> = { ...collected.meta }
    if (pdfProducer && metadata['pdf:Producer'] === undefined) metadata['pdf:Producer'] = pdfProducer
    if (pdfCreator && metadata['xmp:CreatorTool'] === undefined) metadata['xmp:CreatorTool'] = pdfCreator

    // 7. 色彩模式 / 色值：字符串扫描（未压缩内容流）+ pdf-lib 结构化扫描（压缩内容流 / 对象流）合并
    const scanned = scanPdfColors(raw)
    const merged = pdfColors ? mergeScan(scanned, pdfColors) : scanned

    return { linkedAssets, fonts, metadata, colorMode: merged.colorMode, colors: merged.colors }
  } catch {
    return emptyResult()
  }
}

/** 按文件 id 找到项目根内的真实路径；路径越界时返回错误（不读取磁盘）。 */
function findFile(id: string): { file: ProjectFile | null; absolutePath: string; error?: string } {
  const file = store.data.files.find((f) => f.id === id) ?? null
  if (!file) return { file: null, absolutePath: '', error: '未找到该文件' }
  const root = store.getProjectRoot(file.projectId)
  if (!root) return { file: null, absolutePath: '', error: '未找到所属项目' }
  const absolutePath = resolveProjectFile(root, file.relativePath)
  if (!absolutePath) return { file: null, absolutePath: '', error: '文件路径不在项目目录内' }
  return { file, absolutePath }
}

export function registerAiIpc(): void {
  // 解析 AI 文件元数据 / 链接资源 / 字体
  handleIpc(CH.aiParse, async (_e, args: { id: string }) => {
    try {
      const r = findFile(args.id)
      if (!r.file) return { ok: false, error: r.error }
      const data = await parseAiFile(r.absolutePath)
      // 解析成功后把色彩模式回写到文件记录：文件列表 / 卡片不用再解析一次就能显示 CMYK / RGB。
      // store.save() 是防抖落盘，重复解析不会每次都全量写 db.json。
      if (data.colorMode) {
        r.file.colorMode = data.colorMode
        store.save()
      }
      return { ok: true, data }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  // 读取文件原始字节（供渲染进程预览）
  handleIpc(CH.aiReadBytes, async (_e, args: { id: string }) => {
    try {
      const r = findFile(args.id)
      if (!r.file) return { ok: false, error: r.error }
      // 超过上限的文件同步读入会阻塞主进程：直接提示用「打开文件位置」
      if (statSync(r.absolutePath).size > MAX_READ_BYTES) {
        return { ok: false, error: '文件超过 128MB，暂不支持在线预览，请使用「打开文件位置」' }
      }
      const buffer = readFileSync(r.absolutePath)
      return { ok: true, data: { bytes: new Uint8Array(buffer), ext: r.file.ext } }
    } catch (err) {
      return { ok: false, error: '读取文件字节失败：' + (err instanceof Error ? err.message : String(err)) }
    }
  })

  // 保存缩略图（dataUrl → png 文件）
  handleIpc(CH.aiSaveThumbnail, async (_e, args: { id: string; dataUrl: string }) => {
    try {
      const r = findFile(args.id)
      if (!r.file) return { ok: false, error: r.error }
      // 文件 id 直接参与缩略图文件名：先过白名单，避免 db 被篡改后写到数据目录外
      if (!isValidFileId(r.file.id)) return { ok: false, error: '文件 id 不合法' }
      const m = /^data:[^;]*;base64,([\s\S]*)$/.exec(args.dataUrl)
      if (!m) return { ok: false, error: '缩略图数据格式不正确' }
      const buf = Buffer.from(m[1], 'base64')
      // 解码后的体积同样要限制：超大 dataUrl 可能是坏数据 / 恶意输入
      if (buf.length > MAX_THUMB_BYTES) {
        return { ok: false, error: '缩略图数据超过 20MB，已拒绝保存' }
      }
      const thumbsDir = store.getThumbsDir()
      ensureDirSync(thumbsDir)
      const thumbnailAbs = join(thumbsDir, r.file.id + '.png')
      writeFileSync(thumbnailAbs, buf)
      // 索引里存相对数据目录的路径：重启 / 迁移数据目录后仍能命中缩略图。
      // save() 是防抖落盘，缩略图保存很频繁也不会每次都同步全量写 db.json。
      const thumbnailPath = store.toDataRelative(thumbnailAbs)
      r.file.thumbnailPath = thumbnailPath
      store.save()
      return { ok: true, data: { thumbnailPath } }
    } catch (err) {
      return { ok: false, error: '保存缩略图失败：' + (err instanceof Error ? err.message : String(err)) }
    }
  })

  // XMP 内嵌缩略图：占位页（未创建 PDF 兼容文件）与 pdfjs 渲染失败时的兜底。
  // 纯 JS base64 解码，不依赖 Ghostscript；没有缩略图时返回明确错误，由界面显示文件类型图标。
  handleIpc(CH.aiXmpThumbnail, async (_e, args: { id: string }) => {
    try {
      const r = findFile(args.id)
      if (!r.file) return { ok: false, error: r.error }
      if (statSync(r.absolutePath).size > MAX_READ_BYTES) {
        return { ok: false, error: '文件超过 128MB，暂不支持预览，请使用「打开文件位置」' }
      }
      const thumb = extractXmpThumbnail(readFileSync(r.absolutePath))
      if (!thumb) return { ok: false, error: '该文件没有内嵌 XMP 缩略图' }
      return { ok: true, data: thumb }
    } catch (err) {
      return { ok: false, error: '读取内嵌缩略图失败：' + (err instanceof Error ? err.message : String(err)) }
    }
  })

  // 落盘 .ai 第一页的判定结果。判定为占位页时顺带删掉旧版本生成的「假页面」缩略图：
  // 渲染端对 .ai 是「磁盘缩略图只有确认过才可信」，这里把不可信的缓存清掉，
  // 下次滚动直接走兜底，不会再显示占位页。
  handleIpc(
    CH.aiSetPreviewCheck,
    async (_e, args: { id: string; check: AiPreviewCheck; mtime?: number }) => {
      try {
        const r = findFile(args.id)
        if (!r.file) return { ok: false, error: r.error }
        const check = args.check
        if (check !== 'ok' && check !== 'aiNoPdfCompat' && check !== 'aiNoPdfCompatXmp') {
          return { ok: false, error: '判定结果不合法' }
        }
        r.file.aiPreviewCheck = check
        r.file.aiPreviewCheckMtime = Number.isFinite(args.mtime) ? Number(args.mtime) : 0
        if (check === 'aiNoPdfCompat' && isValidFileId(r.file.id)) {
          // 删掉旧版本可能生成的占位页缩略图（含报价单用的 thumbs/<id>@<size>.png 小图），
          // 否则「磁盘优先」会一直命中这张假页面。
          const thumbsDir = store.getThumbsDir()
          const stale = join(thumbsDir, r.file.id + '.png')
          try {
            if (existsSync(stale)) removeSync(stale)
            if (existsSync(thumbsDir)) {
              const smallPrefix = r.file.id + '@'
              for (const entry of readdirSync(thumbsDir)) {
                if (!entry.startsWith(smallPrefix) || !entry.toLowerCase().endsWith('.png')) continue
                try {
                  removeSync(join(thumbsDir, entry))
                } catch {
                  /* 单个小图删不掉不影响主流程 */
                }
              }
            }
          } catch {
            /* 删不掉也不影响判定：渲染端不会信任这张缓存 */
          }
          r.file.thumbnailPath = undefined
        }
        store.save()
        return { ok: true, data: null }
      } catch (err) {
        return { ok: false, error: '保存预览判定失败：' + (err instanceof Error ? err.message : String(err)) }
      }
    }
  )

  // PS / AI 预览，按「纯 JS 方案优先」排列：
  // 1) DOS-EPS 二进制封装（magic C5 D0 D3 C6）：先解内嵌 TIFF 预览，再找 PS 段里的
  //    %%BeginPreview，最后才用 Ghostscript（PS 段落临时文件渲染）；
  // 2) 以 %!PS 开头的 PostScript（含非 PDF 兼容的旧版 .ai / .eps）：%%BeginPreview → Ghostscript；
  // 3) 以 %PDF 开头的（PDF 兼容 .ai / .pdf）：Ghostscript（首页），不可用时明确报错；
  // 4) 其它格式返回不支持。任何一步失败都继续下一策略，不抛错。
  handleIpc(PS_PREVIEW_CHANNEL, async (_e, args: { id: string }) => {
    try {
      const r = findFile(args.id)
      if (!r.file) return { ok: false, error: r.error }
      // 大文件同步读入会卡死主进程：先 stat 拦截
      if (statSync(r.absolutePath).size > MAX_READ_BYTES) {
        return { ok: false, error: '文件超过 128MB，暂不支持预览，请使用「打开文件位置」' }
      }
      const bytes = readFileSync(r.absolutePath)
      const dosEps = readDosEpsSections(bytes)

      // DOS-EPS：内嵌 TIFF 预览（未压缩调色板，纯 JS 解码，不依赖任何外部程序）
      if (dosEps) {
        const tiffPreview = parseDosEpsTiffPreview(bytes, dosEps)
        if (tiffPreview) return { ok: true, data: tiffPreview }
      }

      // PostScript 系（含 DOS-EPS 封装）
      if (isPostScript(bytes) || dosEps) {
        // DOS-EPS 的 DSC 注释在 PostScript 段里，只能解这一段（跳过二进制头与预览段）
        const raw = dosEps
          ? bytes.subarray(dosEps.psOffset, dosEps.psOffset + dosEps.psLength).toString('latin1')
          : bytes.toString('latin1')
        const embedded = parseBeginPreview(raw)
        if (embedded) return { ok: true, data: embedded }
        const data = dosEps
          ? await renderDosEpsPostScript(dosEps, bytes)
          : await renderPsPreview(r.absolutePath)
        return { ok: true, data }
      }

      // PDF：pdfjs 在渲染端已失败才会到这里，只能靠 Ghostscript
      if (bytes.subarray(0, 4).toString('latin1') === '%PDF') {
        // 已判定为 Illustrator 占位页：第 1 页只是样板文字，Ghostscript 渲染出来还是假页面。
        // 这里改返回文件内嵌的 XMP 预览；没有就明确失败，让界面显示文件类型图标，
        // 绝不能再把「Adobe Illustrator PDF」占位页当成缩略图。
        if ((r.file.ext || '').toLowerCase() === '.ai' && isAiPlaceholderCheck(r.file.aiPreviewCheck)) {
          const thumb = extractXmpThumbnail(bytes)
          if (thumb) return { ok: true, data: thumb }
          return { ok: false, error: '该 AI 保存时未勾选「创建 PDF 兼容文件」，没有可渲染的画面' }
        }
        const gs = await findGhostscript()
        if (!gs) {
          return { ok: false, error: '当前环境无 Ghostscript，无法渲染该 PDF 预览' }
        }
        const data = await renderWithGhostscript(r.absolutePath, bytes)
        return { ok: true, data }
      }

      return { ok: false, error: '不支持的格式' }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
}
