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
import { ipcMain } from 'electron'
import { join, resolve, dirname, isAbsolute, extname } from 'path'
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
import { PDFDocument } from 'pdf-lib'
import { XMLParser } from 'fast-xml-parser'
import { CH } from '@shared/types'
import type { AiParseResult, LinkedAsset, LinkedAssetType, ProjectFile } from '@shared/types'
import { store } from '@/store'
import { toPosix } from '@/util/paths'

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'tiff', 'tif', 'psd', 'svg', 'webp', 'bmp', 'pdf'])
const FONT_EXTS = new Set(['ttf', 'otf', 'woff', 'woff2'])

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

interface Ingredient {
  filePath: string
  linkForm: string
}

interface Collected {
  ingredients: Ingredient[]
  fonts: string[]
  meta: Record<string, string>
}

const xmlParser = new XMLParser({ ignoreAttributes: false })

const emptyResult = (): AiParseResult => ({ linkedAssets: [], fonts: [], metadata: {} })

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

function dedupeStrings(items: string[]): string[] {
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

/** 依序尝试：绝对路径、相对文件所在目录、相对项目根目录。 */
function resolveAsset(
  filePath: string,
  fileAbs: string,
  projectRoot: string | null
): { exists: boolean; resolvedPath: string } {
  if (isAbsolute(filePath)) {
    const p = resolve(filePath)
    if (existsSync(p)) return { exists: true, resolvedPath: toPosix(p) }
    return { exists: false, resolvedPath: filePath }
  }
  const candidates: string[] = []
  const baseDir = dirname(fileAbs)
  if (baseDir) candidates.push(resolve(baseDir, filePath))
  if (projectRoot) candidates.push(resolve(projectRoot, filePath))
  for (const c of candidates) {
    if (existsSync(c)) return { exists: true, resolvedPath: toPosix(c) }
  }
  return { exists: false, resolvedPath: filePath }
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
// PostScript 支持
// =====================================================================

function isPostScript(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.subarray(0, 4).toString('latin1') === '%!PS'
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

function parsePostScriptResult(raw: string, absolutePath: string): AiParseResult {
  const { meta, fonts, assets } = parsePostScript(raw)
  const metadata: Record<string, string> = { 兼容性: 'PostScript 文件（非 PDF 兼容）', ...meta }
  const projectRoot = inferProjectRoot(absolutePath)
  const linkedAssets = dedupeAssets(
    assets.map((p): LinkedAsset => {
      const type = detectType(p)
      const { exists, resolvedPath } = resolveAsset(p, absolutePath, projectRoot)
      return { path: p, type, exists, resolvedPath }
    })
  )
  return { linkedAssets, fonts: dedupeStrings(fonts), metadata }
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
  const outFile = join(tmpdir(), `design-fm-ps-${Date.now()}-${Math.random().toString(36).slice(2)}.png`)

  try {
    const args = [
      '-dNOSAFER', // 允许读取 PS 内引用的链接资源（本地预览用户自己的文件）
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
    if (existsSync(outFile)) {
      try {
        removeSync(outFile)
      } catch {
        /* 忽略清理失败 */
      }
    }
  }
}

/** 用 Ghostscript 把 PostScript/EPS 首页渲染成 PNG dataUrl。失败时抛错（中文信息）。 */
export async function renderPsPreview(
  absolutePath: string
): Promise<{ dataUrl: string; width: number; height: number }> {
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

export async function parseAiFile(absolutePath: string): Promise<AiParseResult> {
  try {
    const bytes = readFileSync(absolutePath)

    // 1. 非 PDF 兼容内容（旧版 .ai 纯 PostScript / .ps / .eps）
    if (!(bytes.length >= 4 && bytes.subarray(0, 4).toString('latin1') === '%PDF')) {
      if (isPostScript(bytes)) {
        return parsePostScriptResult(bytes.toString('latin1'), absolutePath)
      }
      return {
        linkedAssets: [],
        fonts: [],
        metadata: { 兼容性: '该 .ai 未包含 PDF 兼容内容' }
      }
    }

    const raw = bytes.toString('latin1')

    // 2. pdf-lib 元数据（best-effort，失败不影响后续）
    let pdfProducer = ''
    let pdfCreator = ''
    try {
      const doc = await PDFDocument.load(bytes)
      pdfProducer = doc.getProducer() ?? ''
      pdfCreator = doc.getCreator() ?? ''
    } catch {
      /* 忽略，XMP 解析不依赖 pdf-lib */
    }

    // 3. XMP 提取与解析（纯字符串扫描，独立于 pdf-lib）
    const xmpStr = extractXmp(bytes, raw)
    const xmpData = xmpStr ? parseXmp(xmpStr) : null

    const collected: Collected = { ingredients: [], fonts: [], meta: {} }
    if (xmpData) walk(xmpData, collected)

    const projectRoot = inferProjectRoot(absolutePath)

    // 4. linkedAssets（跳过 Embedded 内嵌，按 path 去重）
    const linkedAssets = dedupeAssets(
      collected.ingredients
        .filter((ing) => ing.linkForm.toLowerCase() !== 'embedded')
        .map((ing): LinkedAsset => {
          const type = detectType(ing.filePath)
          const { exists, resolvedPath } = resolveAsset(ing.filePath, absolutePath, projectRoot)
          return { path: ing.filePath, type, exists, resolvedPath }
        })
    )

    // 5. fonts（XMP 字体 + PDF BaseFont 扫描，去重）
    const fonts = dedupeStrings([...collected.fonts, ...scanBaseFonts(raw)])

    // 6. metadata（XMP + pdf-lib 补全）
    const metadata: Record<string, string> = { ...collected.meta }
    if (pdfProducer && metadata['pdf:Producer'] === undefined) metadata['pdf:Producer'] = pdfProducer
    if (pdfCreator && metadata['xmp:CreatorTool'] === undefined) metadata['xmp:CreatorTool'] = pdfCreator

    return { linkedAssets, fonts, metadata }
  } catch {
    return emptyResult()
  }
}

function findFile(id: string): { file: ProjectFile | null; absolutePath: string; error?: string } {
  const file = store.data.files.find((f) => f.id === id)
  if (!file) return { file: null, absolutePath: '', error: '未找到该文件' }
  const root = store.getProjectRoot(file.projectId)
  if (!root) return { file: null, absolutePath: '', error: '未找到所属项目' }
  return { file, absolutePath: join(root, file.relativePath) }
}

export function registerAiIpc(): void {
  // 解析 AI 文件元数据 / 链接资源 / 字体
  ipcMain.handle(CH.aiParse, async (_e, args: { id: string }) => {
    try {
      const r = findFile(args.id)
      if (!r.file) return { ok: false, error: r.error }
      const data = await parseAiFile(r.absolutePath)
      return { ok: true, data }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  // 读取文件原始字节（供渲染进程预览）
  ipcMain.handle(CH.aiReadBytes, async (_e, args: { id: string }) => {
    try {
      const r = findFile(args.id)
      if (!r.file) return { ok: false, error: r.error }
      const buffer = readFileSync(r.absolutePath)
      return { ok: true, data: { bytes: new Uint8Array(buffer), ext: r.file.ext } }
    } catch (err) {
      return { ok: false, error: '读取文件字节失败：' + (err instanceof Error ? err.message : String(err)) }
    }
  })

  // 保存缩略图（dataUrl → png 文件）
  ipcMain.handle(CH.aiSaveThumbnail, async (_e, args: { id: string; dataUrl: string }) => {
    try {
      const r = findFile(args.id)
      if (!r.file) return { ok: false, error: r.error }
      const m = /^data:[^;]*;base64,([\s\S]*)$/.exec(args.dataUrl)
      if (!m) return { ok: false, error: '缩略图数据格式不正确' }
      const buf = Buffer.from(m[1], 'base64')
      const thumbsDir = store.getThumbsDir()
      ensureDirSync(thumbsDir)
      const thumbnailPath = join(thumbsDir, r.file.id + '.png')
      writeFileSync(thumbnailPath, buf)
      // 只在内存里更新路径：缩略图落盘很频繁，这里不能每次都全量写 db.json（否则主进程卡顿）。
      // 文件名是稳定约定（thumbs/<fileId>.png），下次启动/扫描时可据此命中磁盘缓存。
      r.file.thumbnailPath = thumbnailPath
      return { ok: true, data: { thumbnailPath } }
    } catch (err) {
      return { ok: false, error: '保存缩略图失败：' + (err instanceof Error ? err.message : String(err)) }
    }
  })

  // PS / AI 预览，按「纯 JS 方案优先」排列：
  // 1) DOS-EPS 二进制封装（magic C5 D0 D3 C6）：先解内嵌 TIFF 预览，再找 PS 段里的
  //    %%BeginPreview，最后才用 Ghostscript（PS 段落临时文件渲染）；
  // 2) 以 %!PS 开头的 PostScript（含非 PDF 兼容的旧版 .ai / .eps）：%%BeginPreview → Ghostscript；
  // 3) 以 %PDF 开头的（PDF 兼容 .ai / .pdf）：Ghostscript（首页），不可用时明确报错；
  // 4) 其它格式返回不支持。任何一步失败都继续下一策略，不抛错。
  ipcMain.handle(PS_PREVIEW_CHANNEL, async (_e, args: { id: string }) => {
    try {
      const r = findFile(args.id)
      if (!r.file) return { ok: false, error: r.error }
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
