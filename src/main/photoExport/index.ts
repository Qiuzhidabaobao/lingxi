// 2026-12-03 · 1.1.0 摄影版一键导出：预览图 / 高清交付图 / xlsx 交付清单。
// 通道 photoExport:chooseDir / photoExport:run 由 registerPhotoExportIpc() 统一注册。
// 安全边界：目标目录必须来自本进程内「选择目录」对话框；源图路径全部经 store + resolveProjectFile 校验，
// 所有写盘只发生在目标目录下新建的 <项目名>-交付-<时间> 文件夹里。
import {
  BrowserWindow,
  dialog,
  nativeImage,
  type IpcMainInvokeEvent,
  type OpenDialogOptions
} from 'electron'
import { copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'fs'
import { basename, extname, isAbsolute, join, resolve } from 'path'
import ExcelJS from 'exceljs'
import {
  CH,
  type IpcResult,
  type PhotoExportResult,
  type PhotoExportScope,
  type PhotoExportSkipped,
  type PhotoExportWatermark,
  type ProjectFile
} from '@shared/types'
import { resolveIndustry } from '@shared/industry'
import { store } from '@/store'
import { EXPORT_MARKER_NAME } from '@/export'
import { collapsePhotoPairs } from '@/photo/pairs'
import { encodeJpeg } from '@/media/encode'
import { roleLabelIds } from '@/industry/roles'
import {
  compareByPath,
  findProject,
  isPhotoFile,
  projectRootOf,
  sessionNameMap,
  statusOrUnmarked
} from '@/pick/repository'
import {
  hasReservedDeviceName,
  isPathInside,
  isProjectRegularFile,
  resolveProjectFile,
  validateOutputDir
} from '@/util/security'
import { handleIpc } from '@/util/ipc'
import { logError, logInfo, logPerf } from '@/util/logger'

/** 命名模板默认值：项目_场次_序号_原文件名。 */
const DEFAULT_NAMING = '{project}_{session}_{seq}_{name}'
/** 预览图固定长边（协议要求 1600）。 */
const PREVIEW_LONG_EDGE = 1600
/** 预览图质量上限：编码器已夹取到 80，这里显式写明便于阅读。 */
const PREVIEW_QUALITY_CAP = 80
/** 编码器允许的最大长边：0 = 原尺寸时用这个上限近似「不缩放」。 */
const ENCODER_MAX_LONG_EDGE = 16_384
/** 原图加水印 / 转 sRGB 后重编码时的长边上限（0 = 原尺寸时使用）。 */
const ORIGINAL_REENCODE_MAX_LONG_EDGE = 12_000
/** 图片编码并发数：与选片包协议一致。 */
const ENCODE_CONCURRENCY = 2
/** 单次导出最多处理的照片数：防止异常数据一次塞进几十万条。 */
const MAX_EXPORT_PHOTOS = 20_000
/** 交付清单文件名。 */
const MANIFEST_NAME = '交付清单.xlsx'

const SCOPES: readonly PhotoExportScope[] = ['all', 'session', 'selected', 'backup', 'final']
const FORMATS: readonly NormalizedOptions['format'][] = ['jpeg', 'png', 'original']
const WATERMARK_POSITIONS: readonly PhotoExportWatermark['position'][] = [
  'center',
  'tile',
  'bottom-right'
]

/** 最近一次由「选择目录」对话框确认的目录：run 只接受与它完全一致的路径。 */
let confirmedTargetDir: string | null = null

/** 归一化后的导出参数：所有字段都已按白名单 / 范围夹取。 */
interface NormalizedOptions {
  projectId: string
  scope: PhotoExportScope
  sessionId?: string
  targetDir: string
  format: 'jpeg' | 'png' | 'original'
  longEdge: number
  quality: number
  watermark: PhotoExportWatermark | null
  includePreview: boolean
  includeDelivery: boolean
  toSrgb: boolean
  naming: string
  includeManifest: boolean
}

/** 单个成功写出的图片文件。 */
interface OutputFile {
  path: string
  bytes: number
  width?: number
  height?: number
}

/** 单张照片的导出记录：预览 / 交付可能只有一项成功。 */
interface PhotoRecord {
  file: ProjectFile
  preview?: OutputFile
  delivery?: OutputFile
  deliveryType: string
  width?: number
  height?: number
}

/** 交付清单的一行。 */
interface ManifestRow {
  no: number
  originalName: string
  exportName: string
  session: string
  takenAt: string
  type: string
  pixels: string
  size: string
}

/** 把异常转成可直接展示的中文文案：已经含中文的原样透出，系统英文错误统一加中文前缀。 */
function cnError(err: unknown, fallback: string): string {
  const text = err instanceof Error ? err.message.trim() : String(err ?? '').trim()
  if (!text) return fallback
  if (/[\u4e00-\u9fff]/.test(text)) return text
  return `${fallback}：${text}`
}

/** 路径比较键：Windows 下大小写不敏感，忽略末尾斜杠。 */
function pathKey(target: string): string {
  const normalized = resolve(target).replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** 清洗文本：去掉控制字符（含换行 / 制表符）、trim、按长度截断。 */
function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLength)
}

/** 清洗文件名 / 目录名片段：去掉 Windows 非法字符、控制首尾点与空格，并避开保留设备名。 */
function cleanSegment(value: unknown, fallback: string): string {
  const raw = typeof value === 'string' ? value : ''
  let text = raw
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 100)
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim()
  if (!text) return fallback
  if (hasReservedDeviceName(text)) text = `_${text}`
  return text || fallback
}

/** 扩展名白名单：只保留常见的「.字母数字」形式，避免异常数据拼出奇怪文件名。 */
function safeFileExt(value: string): string {
  return /^\.[A-Za-z0-9]{1,10}$/.test(value) ? value : ''
}

/** 清洗完整文件名（保留合法扩展名）。 */
function safeFileName(fileName: string): string {
  const ext = extname(fileName)
  if (safeFileExt(ext)) {
    return `${cleanSegment(basename(fileName, ext), '照片')}${ext}`
  }
  return cleanSegment(fileName, '照片')
}

/** 生成不与磁盘 / 本次导出已占用路径冲突的文件名：name.jpg → name(1).jpg → name(2).jpg。 */
function reserveFilePath(dir: string, fileName: string, used: Set<string>): string {
  const safe = safeFileName(fileName)
  const rawExt = extname(safe)
  const ext = safeFileExt(rawExt)
  const stem = ext ? basename(safe, rawExt) : safe
  let candidate = join(dir, safe)
  let index = 1
  while (existsSync(candidate) || used.has(pathKey(candidate))) {
    candidate = join(dir, `${stem}(${index})${ext}`)
    index += 1
  }
  used.add(pathKey(candidate))
  return candidate
}

/** 导出文件夹时间戳：YYYYMMDD-HHmmss（本地时间）。 */
function formatStamp(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours()
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/** 清单时间：YYYY-MM-DD HH:mm:ss。 */
function formatDateTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** 体积显示：清单里用可读单位，避免客户看到一长串字节数。 */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

/** 在目标目录下新建唯一导出目录：<项目名>-交付-<时间>，冲突时追加 -2 / -3。 */
function createUniqueExportDir(targetDir: string, projectName: string): string {
  const base = `${cleanSegment(projectName, '项目')}-交付-${formatStamp(new Date())}`
  for (let index = 1; index <= 999; index += 1) {
    const name = index === 1 ? base : `${base}-${index}`
    const candidate = join(targetDir, name)
    if (!isPathInside(targetDir, candidate)) throw new Error('导出目录路径不合法')
    try {
      mkdirSync(candidate)
      return candidate
    } catch (err) {
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'EEXIST') {
        continue
      }
      throw new Error(`创建导出目录失败：${cnError(err, '磁盘不可写')}`)
    }
  }
  throw new Error('创建导出目录失败：同名目录过多')
}

/**
 * 按命名模板生成文件名主体。
 * 占位符：{project} {session} {seq} {name}；空场次会把连续分隔符压成一个。
 */
function buildBaseName(
  template: string,
  projectName: string,
  sessionName: string,
  seq: number,
  fileName: string
): string {
  const projectPart = cleanSegment(projectName, '项目')
  const sessionPart = cleanSegment(sessionName, '')
  const namePart = cleanSegment(fileName, '照片')
  const seqPart = String(seq).padStart(3, '0')
  let text = template
    .replace(/\{project\}/g, projectPart)
    .replace(/\{session\}/g, sessionPart)
    .replace(/\{seq\}/g, seqPart)
    .replace(/\{name\}/g, namePart)
  text = text
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '')
    .replace(/_+/g, '_')
    .replace(/-+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[_\-\s.]+|[_\-\s.]+$/g, '')
  return cleanSegment(text, `${projectPart}_${seqPart}_${namePart}`)
}

/** 校验并把不可信入参归一化；非法值一律抛中文错误，不静默写盘。 */
function normalizeOptions(raw: unknown): NormalizedOptions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('导出参数格式不正确')
  }
  const input = raw as Record<string, unknown>
  const projectId = cleanText(input.projectId, 200)
  if (!projectId) throw new Error('项目 id 无效')

  const rawScope = input.scope
  if (typeof rawScope !== 'string' || !(SCOPES as readonly string[]).includes(rawScope)) {
    throw new Error('导出范围不合法')
  }
  const scope = rawScope as PhotoExportScope
  const sessionId = cleanText(input.sessionId, 200) || undefined
  if (scope === 'session' && !sessionId) throw new Error('请选择要导出的拍摄场次')

  const rawFormat = input.format
  if (typeof rawFormat !== 'string' || !(FORMATS as readonly string[]).includes(rawFormat)) {
    throw new Error('导出格式不合法')
  }
  const format = rawFormat as NormalizedOptions['format']

  const longEdgeRaw = input.longEdge
  if (typeof longEdgeRaw !== 'number' || !Number.isFinite(longEdgeRaw) || longEdgeRaw < 0) {
    throw new Error('长边设置不合法')
  }
  const longEdge =
    Math.round(longEdgeRaw) === 0
      ? 0
      : Math.min(ENCODER_MAX_LONG_EDGE, Math.max(1, Math.round(longEdgeRaw)))

  const qualityRaw = input.quality
  if (typeof qualityRaw !== 'number' || !Number.isFinite(qualityRaw)) {
    throw new Error('导出质量不合法')
  }
  const quality = Math.min(95, Math.max(60, Math.round(qualityRaw)))

  const namingRaw = input.naming
  if (namingRaw !== undefined && namingRaw !== null && typeof namingRaw !== 'string') {
    throw new Error('命名模板格式不正确')
  }
  const naming = cleanText(namingRaw, 120) || DEFAULT_NAMING

  const targetRaw = cleanText(input.targetDir, 4096)
  if (!targetRaw) throw new Error('请先选择导出位置')
  if (!isAbsolute(targetRaw)) throw new Error('导出位置必须是绝对路径')
  const targetDir = resolve(targetRaw)
  if (!confirmedTargetDir || pathKey(confirmedTargetDir) !== pathKey(targetDir)) {
    throw new Error('请重新选择导出位置')
  }
  const dirError = validateOutputDir(targetDir)
  if (dirError) throw new Error(dirError)

  const includePreview = input.includePreview === true
  const includeDelivery = input.includeDelivery === true
  if (!includePreview && !includeDelivery) {
    throw new Error('请至少选择一种输出（预览图或交付图）')
  }

  return {
    projectId,
    scope,
    sessionId,
    targetDir,
    format,
    longEdge,
    quality,
    watermark: normalizeWatermark(input.watermark),
    includePreview,
    includeDelivery,
    toSrgb: input.toSrgb === true,
    naming,
    includeManifest: input.includeManifest === true
  }
}

/** 水印归一化：空文字视为不加水印；位置 / 透明度非法时拒绝。 */
function normalizeWatermark(raw: unknown): PhotoExportWatermark | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('水印参数格式不正确')
  const input = raw as Record<string, unknown>
  if (typeof input.text !== 'string') throw new Error('水印文字格式不正确')
  const text = cleanText(input.text, 80)
  if (!text) return null
  const position = input.position
  if (
    typeof position !== 'string' ||
    !(WATERMARK_POSITIONS as readonly string[]).includes(position)
  ) {
    throw new Error('水印位置不合法')
  }
  let opacity: number | undefined
  if (input.opacity !== undefined && input.opacity !== null) {
    if (typeof input.opacity !== 'number' || !Number.isFinite(input.opacity)) {
      throw new Error('水印透明度不合法')
    }
    opacity = Math.min(1, Math.max(0, input.opacity))
  }
  return opacity === undefined
    ? { text, position: position as PhotoExportWatermark['position'] }
    : { text, position: position as PhotoExportWatermark['position'], opacity }
}

/** 按范围筛照片：selected / backup 认终选轨优先、本地轨兜底；final 认 isFinal 或 final 角色标注。 */
function resolveScopePhotos(
  photos: ProjectFile[],
  scope: PhotoExportScope,
  sessionId: string | undefined,
  industry: 'brand' | 'photo'
): ProjectFile[] {
  if (scope === 'all') return photos
  if (scope === 'session') {
    if (!sessionId) return []
    return photos.filter((file) => file.sessionId === sessionId)
  }
  if (scope === 'selected' || scope === 'backup') {
    return photos.filter(
      (file) =>
        statusOrUnmarked(file.picks?.effective?.status ?? file.picks?.local?.status) === scope
    )
  }
  const finalIds = new Set(roleLabelIds('final', industry))
  return photos.filter(
    (file) => file.isFinal || file.labelIds.some((id) => finalIds.has(id))
  )
}

/** 小并发池：每个 worker 顺序处理自己的文件；单张失败由 worker 自己记 skipped。 */
async function runPool<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  let cursor = 0
  const size = Math.max(1, Math.min(limit, items.length))
  const runners: Promise<void>[] = []
  for (let i = 0; i < size; i += 1) {
    runners.push(
      (async () => {
        for (;;) {
          const index = cursor
          cursor += 1
          if (index >= items.length) return
          await worker(items[index], index)
        }
      })()
    )
  }
  await Promise.all(runners)
}

/** 源图绝对路径：必须来自 store 的相对路径，且 resolveProjectFile / 真实文件校验都通过。 */
function sourcePathOf(file: ProjectFile, projectRoot: string): string {
  const abs = resolveProjectFile(projectRoot, file.relativePath)
  if (!abs) throw new Error('原图路径不在项目目录内')
  if (!isProjectRegularFile(projectRoot, abs)) throw new Error('原图不存在或不是普通文件')
  return abs
}

/** 清单行：只记录至少有一个成功输出的照片。 */
function buildManifestRows(
  records: PhotoRecord[],
  sessionNames: Map<string, string>,
  fallbackSessionId: string | undefined
): ManifestRow[] {
  return records.map((record, index) => {
    const primary = record.delivery ?? record.preview
    if (!primary) throw new Error('内部错误：导出记录缺少文件')
    const file = record.file
    const sessionId = file.sessionId ?? fallbackSessionId
    const takenAtMs =
      typeof file.exif?.takenAt === 'number' && file.exif.takenAt > 0
        ? file.exif.takenAt
        : file.mtime
    const width = record.width
    const height = record.height
    return {
      no: index + 1,
      originalName: file.name,
      exportName: basename(primary.path),
      session: sessionId ? (sessionNames.get(sessionId) ?? sessionId) : '',
      takenAt: formatDateTime(takenAtMs),
      type: record.delivery
        ? `交付图 · ${record.deliveryType || 'JPEG'}`
        : '预览图 · JPEG',
      pixels:
        typeof width === 'number' && width > 0 && typeof height === 'number' && height > 0
          ? `${width} × ${height}`
          : '—',
      size: formatBytes(primary.bytes)
    }
  })
}

/** 写 xlsx 交付清单：表头加粗、冻结首行、列宽按内容长度合理设置。 */
async function writeManifest(filePath: string, rows: ManifestRow[]): Promise<void> {
  const workbook = new ExcelJS.Workbook()
  workbook.creator = '灵析管理'
  const sheet = workbook.addWorksheet('交付清单', {
    views: [{ state: 'frozen', ySplit: 1 }]
  })
  sheet.columns = [
    { header: '序号', key: 'no', width: 8 },
    { header: '原文件名', key: 'originalName', width: 34 },
    { header: '导出文件名', key: 'exportName', width: 40 },
    { header: '场次', key: 'session', width: 20 },
    { header: '拍摄时间', key: 'takenAt', width: 20 },
    { header: '类型', key: 'type', width: 18 },
    { header: '像素尺寸', key: 'pixels', width: 14 },
    { header: '体积', key: 'size', width: 12 }
  ]
  for (const row of rows) sheet.addRow(row)
  const header = sheet.getRow(1)
  header.font = { bold: true }
  header.alignment = { vertical: 'middle' }
  header.height = 22
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 8 } }
  await workbook.xlsx.writeFile(filePath)
}

/** 导出主流程：抛出的都是可直接展示的中文错误。 */
async function runPhotoExport(raw: unknown): Promise<PhotoExportResult> {
  const startedAt = Date.now()
  const options = normalizeOptions(raw)
  const project = findProject(options.projectId)
  const industry = resolveIndustry(project.industry)
  if (industry !== 'photo') throw new Error('当前项目不是摄影项目')
  const projectRoot = projectRootOf(project)

  // 只导出项目内、未离线的照片；RAW + 同名 JPG 折叠成一张，顺序按相对路径自然排序。
  const allPhotos = collapsePhotoPairs(
    store.data.files.filter((file) => file.projectId === project.id && !file.offline)
  )
    .filter(isPhotoFile)
    .sort(compareByPath)
  const photos = resolveScopePhotos(allPhotos, options.scope, options.sessionId, industry)
  if (photos.length === 0) throw new Error('没有符合条件的照片')
  if (photos.length > MAX_EXPORT_PHOTOS) {
    throw new Error(`一次最多导出 ${MAX_EXPORT_PHOTOS} 张照片，请先按场次或选片范围筛选`)
  }

  const exportRoot = createUniqueExportDir(options.targetDir, project.name)
  // 与品牌版一键导出一致：写入隐藏标记，项目扫描时整棵导出子树跳过，
  // 避免把交付产物再次索引成项目照片（导出到项目根目录时尤其重要）。
  try {
    writeFileSync(join(exportRoot, EXPORT_MARKER_NAME), `designfm-photo-export ${project.id}\n`, 'utf8')
  } catch (err) {
    throw new Error(`创建导出目录失败：${cnError(err, '磁盘不可写')}`)
  }
  const previewDir = options.includePreview ? join(exportRoot, '预览图') : ''
  const deliveryDir = options.includeDelivery ? join(exportRoot, '交付图') : ''
  try {
    if (previewDir) mkdirSync(previewDir, { recursive: true })
    if (deliveryDir) mkdirSync(deliveryDir, { recursive: true })
  } catch (err) {
    throw new Error(`创建导出子目录失败：${cnError(err, '磁盘不可写')}`)
  }

  const sessionNames = sessionNameMap(project)
  const copyOriginal =
    options.format === 'original' && options.watermark === null && !options.toSrgb
  const usedPaths = new Set<string>()
  const records = new Array<PhotoRecord | null>(photos.length).fill(null)
  const skipRecords = new Array<PhotoExportSkipped | null>(photos.length).fill(null)

  logInfo('摄影一键导出开始', {
    projectId: project.id,
    scope: options.scope,
    photos: photos.length,
    format: options.format,
    includePreview: options.includePreview,
    includeDelivery: options.includeDelivery
  })

  await runPool(photos, ENCODE_CONCURRENCY, async (file, index) => {
    const seq = index + 1
    const sessionId = file.sessionId ?? (options.scope === 'session' ? options.sessionId : undefined)
    const sessionName = sessionId ? (sessionNames.get(sessionId) ?? sessionId) : ''
    const baseName = buildBaseName(
      options.naming,
      project.name,
      sessionName,
      seq,
      basename(file.name, extname(file.name))
    )
    const errors: string[] = []
    let sourcePath: string
    try {
      sourcePath = sourcePathOf(file, projectRoot)
    } catch (err) {
      skipRecords[index] = {
        fileId: file.id,
        name: file.name,
        reason: cnError(err, '读取原图失败')
      }
      return
    }

    let preview: OutputFile | undefined
    let delivery: OutputFile | undefined
    let deliveryType = ''

    if (options.includePreview) {
      try {
        const encoded = await encodeJpeg({
          srcPath: sourcePath,
          longEdge: PREVIEW_LONG_EDGE,
          quality: Math.min(options.quality, PREVIEW_QUALITY_CAP),
          watermark: options.watermark ?? undefined
        })
        const dest = reserveFilePath(previewDir, `${baseName}_预览.jpg`, usedPaths)
        writeFileSync(dest, encoded.buffer)
        preview = {
          path: dest,
          bytes: encoded.buffer.length,
          width: encoded.width,
          height: encoded.height
        }
      } catch (err) {
        errors.push(`预览图：${cnError(err, '生成预览图失败')}`)
      }
    }

    if (options.includeDelivery) {
      try {
        if (copyOriginal) {
          // 原图直出：保留扩展名直接复制，最忠实；不缩放、不剥 EXIF、不转 sRGB。
          const ext = safeFileExt(extname(sourcePath))
          const dest = reserveFilePath(deliveryDir, `${baseName}_交付${ext}`, usedPaths)
          const bytes = statSync(sourcePath).size
          copyFileSync(sourcePath, dest)
          delivery = {
            path: dest,
            bytes,
            width: file.exif?.width,
            height: file.exif?.height
          }
          deliveryType = '原图'
        } else {
          const deliveryLongEdge =
            options.longEdge === 0
              ? options.format === 'original'
                ? ORIGINAL_REENCODE_MAX_LONG_EDGE
                : ENCODER_MAX_LONG_EDGE
              : options.longEdge
          const encoded = await encodeJpeg({
            srcPath: sourcePath,
            longEdge: deliveryLongEdge,
            quality: options.quality,
            watermark: options.watermark ?? undefined
          })
          if (options.format === 'png') {
            const image = nativeImage.createFromBuffer(encoded.buffer)
            if (image.isEmpty()) throw new Error('PNG 编码失败')
            const png = image.toPNG()
            if (!png || png.length === 0) throw new Error('PNG 编码失败')
            const dest = reserveFilePath(deliveryDir, `${baseName}_交付.png`, usedPaths)
            writeFileSync(dest, png)
            delivery = {
              path: dest,
              bytes: png.length,
              width: encoded.width,
              height: encoded.height
            }
            deliveryType = 'PNG'
          } else {
            const dest = reserveFilePath(deliveryDir, `${baseName}_交付.jpg`, usedPaths)
            writeFileSync(dest, encoded.buffer)
            delivery = {
              path: dest,
              bytes: encoded.buffer.length,
              width: encoded.width,
              height: encoded.height
            }
            deliveryType = 'JPEG'
          }
        }
      } catch (err) {
        errors.push(`交付图：${cnError(err, '生成交付图失败')}`)
      }
    }

    const width =
      delivery?.width ??
      preview?.width ??
      (typeof file.exif?.width === 'number' ? file.exif.width : undefined)
    const height =
      delivery?.height ??
      preview?.height ??
      (typeof file.exif?.height === 'number' ? file.exif.height : undefined)

    if (preview || delivery) {
      records[index] = {
        file,
        ...(preview ? { preview } : {}),
        ...(delivery ? { delivery } : {}),
        deliveryType,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {})
      }
    }
    if (errors.length > 0) {
      skipRecords[index] = {
        fileId: file.id,
        name: file.name,
        reason: errors.join('；')
      }
    }
  })

  const ready = records.filter((record): record is PhotoRecord => record !== null)
  const skipped = skipRecords.filter(
    (item): item is PhotoExportSkipped => item !== null
  )
  const files: string[] = []
  let previewCount = 0
  let deliveryCount = 0
  let totalBytes = 0
  for (const record of ready) {
    if (record.preview) {
      files.push(record.preview.path)
      previewCount += 1
      totalBytes += record.preview.bytes
    }
    if (record.delivery) {
      files.push(record.delivery.path)
      deliveryCount += 1
      totalBytes += record.delivery.bytes
    }
  }

  let manifestPath: string | undefined
  let manifestError = ''
  if (options.includeManifest && ready.length > 0) {
    const target = join(exportRoot, MANIFEST_NAME)
    try {
      await writeManifest(
        target,
        buildManifestRows(ready, sessionNames, options.scope === 'session' ? options.sessionId : undefined)
      )
      totalBytes += statSync(target).size
      manifestPath = target
    } catch (err) {
      manifestError = cnError(err, '写入交付清单失败')
      logError('摄影交付清单生成失败', { projectId: project.id, error: manifestError })
    }
  }

  const messages: string[] = []
  if (ready.length === 0) {
    messages.push('所有照片均导出失败，请查看跳过项')
  } else if (skipped.length > 0) {
    messages.push(`已导出 ${ready.length} 张照片，${skipped.length} 张有跳过项`)
  }
  if (manifestError) messages.push(`交付清单生成失败：${manifestError}`)

  logPerf('photoExport.run', Date.now() - startedAt, {
    projectId: project.id,
    photos: photos.length,
    previews: previewCount,
    deliveries: deliveryCount,
    skipped: skipped.length,
    bytes: totalBytes
  })

  return {
    success: true,
    targetDir: exportRoot,
    files,
    previewCount,
    deliveryCount,
    ...(manifestPath ? { manifestPath } : {}),
    skipped,
    totalBytes,
    ...(messages.length > 0 ? { message: messages.join('；') } : {})
  }
}

/** 选择导出目录：只记录对话框真实返回且通过安全校验的路径。 */
async function chooseTargetDir(event: IpcMainInvokeEvent): Promise<string | null> {
  const win = BrowserWindow.fromWebContents(event.sender)
  const options: OpenDialogOptions = {
    title: '选择摄影交付导出位置',
    properties: ['openDirectory', 'createDirectory']
  }
  const result = win
    ? await dialog.showOpenDialog(win, options)
    : await dialog.showOpenDialog(options)
  if (result.canceled || result.filePaths.length === 0) return null
  const picked = resolve(result.filePaths[0])
  const dirError = validateOutputDir(picked)
  if (dirError) throw new Error(dirError)
  confirmedTargetDir = picked
  logInfo('摄影导出目录已确认', { dir: picked })
  return picked
}

/** 统一包装 IpcResult：业务层已写中文，系统异常补中文前缀。 */
async function wrap<T>(
  fallback: string,
  task: () => Promise<T> | T
): Promise<IpcResult<T>> {
  try {
    return { ok: true, data: await task() }
  } catch (err) {
    const error = cnError(err, fallback)
    logError(fallback, { error })
    return { ok: false, error }
  }
}

/** 注册摄影一键导出的两个 IPC 通道（由 features.ts 统一接线）。 */
export function registerPhotoExportIpc(): void {
  handleIpc(
    CH.photoExportChooseDir,
    async (event): Promise<IpcResult<string | null>> =>
      wrap('选择导出目录失败', () => chooseTargetDir(event))
  )
  handleIpc(
    CH.photoExportRun,
    async (_event, raw): Promise<IpcResult<PhotoExportResult>> =>
      wrap('导出照片失败', () => runPhotoExport(raw))
  )
}
