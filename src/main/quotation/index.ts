// 2026-12-01 · 0.29.0 兼容旧报价并保存工艺、议定总价与确认状态。
// 2026-12-01 · 0.28.2 隔离报价附件并增加发布前确认。
import { handleIpc } from '@/util/ipc'
// 报价单模块 —— 报价单的增删查（持久化到 store）与 Excel 导出。
import { dialog, BrowserWindow, nativeImage } from 'electron'
import { join, extname, basename, dirname, isAbsolute } from 'path'
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs'
import { existsSync, readFileSync } from 'fs-extra'
import { nanoid } from 'nanoid'
import ExcelJS from 'exceljs'
import {
  CH,
  type IpcResult,
  type Quotation,
  type QuotationExportOptions,
  type QuotationExportResult,
  type QuotationFileLink,
  type QuotationLinkKind,
  type QuotationRow
} from '@shared/types'
import { store } from '@/store'
import { resolveIndustry } from '@shared/industry'
import { quoteAmountFen, quoteLineTotalFen } from '@shared/accounting'
import { approvedSnapshot, hasFinalLabel } from '@/files/approvedVersion'
import { sha256File } from '@/util/fileDigest'
import { isPickedPath } from '@/util/pickedPaths'
import { confirmExport } from '@/util/exportConfirmation'
import {
  isDangerousRealFile,
  isPathInside,
  isProjectRegularFile,
  isUnlinkedPath,
  isRealPathInside,
  isUncPath,
  isValidFileId,
  resolveProjectFile,
  validateImportSourceLocation,
  validateOutputDir
} from '@/util/security'

/** 主进程可直接用 nativeImage 读取的图片扩展名。 */
const NATIVE_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp'])

/** 软件级「我的 LOGO」相对数据目录的固定路径（与 common.ts 保持一致）。 */
const MY_LOGO_RELATIVE_PATH = 'branding/my-logo.png'
/** LOGO 文件上限：5MB（上传时也是这个限制）。 */
const MY_LOGO_MAX_BYTES = 5 * 1024 * 1024
/** PNG 文件头：只有真正的 PNG 才允许作为报价单 Logo。 */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47])
/** 报价单内嵌 Logo data URL 的长度上限：5MB 图片对应的 base64 长度。 */
const MAX_LOGO_DATA_URL_LENGTH = Math.ceil((MY_LOGO_MAX_BYTES * 4) / 3) + 64
/** data URL 只接受图片 + base64，避免把任意内容塞进报价单 / Excel。 */
const LOGO_DATA_URL_PATTERN = /^data:image\/[a-z0-9.+-]+;base64,/i

/**
 * exceljs 4.4 的 Image.buffer 在类型声明里被定义成了自定义的 `Buffer extends ArrayBuffer`，
 * 与实际运行时接受的 Node Buffer 不一致；这里统一做一次类型桥接，避免调用处出现假报错。
 */
type ExcelImageBuffer = NonNullable<ExcelJS.Image['buffer']>

/** 表格细边框颜色。 */
const BORDER_COLOR = 'FFBFBFBF'

function borderLine(): ExcelJS.Border {
  return { style: 'thin', color: { argb: BORDER_COLOR } }
}

/** 四边细边框。 */
function fullBorder(): Partial<ExcelJS.Borders> {
  return {
    top: borderLine(),
    left: borderLine(),
    bottom: borderLine(),
    right: borderLine()
  }
}

/** 仅上下边框（用于合计行）。 */
function topBottomBorder(): Partial<ExcelJS.Borders> {
  return { top: borderLine(), bottom: borderLine() }
}

/** 列头行的浅灰底色。 */
function headerFill(): ExcelJS.Fill {
  return { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } }
}

/** 统一的中文错误信息：保留底层细节，便于排查。 */
function failMessage(err: unknown, fallback: string): string {
  const detail = err instanceof Error ? err.message : String(err ?? '')
  return detail ? `${fallback}：${detail}` : fallback
}

function toNumber(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function headerOf(quotation: Quotation): Quotation['header'] {
  return quotation.header ?? { projectName: '', companyName: '', date: '' }
}

/** 合法的报价单链接类型。 */
const QUOTATION_LINK_KINDS = new Set<QuotationLinkKind>(['file', 'path', 'url'])

function cleanString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 报价单 Logo：只接受 ≤5MB 的图片 data URL，避免超大 / 非图片内容入库。 */
function isValidLogoDataUrl(value: string): boolean {
  return value.length <= MAX_LOGO_DATA_URL_LENGTH && LOGO_DATA_URL_PATTERN.test(value)
}

/** 保存对话框默认文件名：去掉路径分隔符与 Windows 非法字符，避免影响默认目录。 */
function sanitizeFileNamePart(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : ''
  return text
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 80)
}

/** 链接的默认显示名：文件库文件名 / 本地文件名 / 链接地址。 */
function defaultLinkLabel(link: QuotationFileLink): string {
  if (link.kind === 'file') {
    const file = store.data.files.find((f) => f.id === link.fileId)
    return file?.name || link.fileId || '未命名文件'
  }
  if (link.kind === 'path' && link.value) {
    return basename(link.value) || link.value
  }
  return link.value || '未命名链接'
}

/**
 * 清洗报价行的文件链接：
 * - 只保留 kind 合法、file 有 fileId、path / url 有非空 value 的项；
 * - 补齐 id / label；
 * - 按 fileId（file）或 value（path / url）去重；
 * - 全部无效时返回 undefined，保持数据干净（旧报价单没有 links 时也返回 undefined）。
 */
function sanitizeRowLinks(raw: unknown): QuotationFileLink[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const result: QuotationFileLink[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const input = item as Partial<QuotationFileLink>
    const kind = input.kind
    if (!kind || !QUOTATION_LINK_KINDS.has(kind)) continue
    const fileId = cleanString(input.fileId)
    const value = cleanString(input.value)
    if (kind === 'file' && !fileId) continue
    if (kind !== 'file' && !value) continue

    const link: QuotationFileLink = {
      id: cleanString(input.id) || nanoid(),
      kind
    }
    if (kind === 'file') link.fileId = fileId
    else link.value = value
    link.label = cleanString(input.label) || defaultLinkLabel(link)

    const dedupeKey = kind === 'file' ? `file:${fileId}` : `${kind}:${value.toLowerCase()}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    result.push(link)
  }
  return result.length > 0 ? result : undefined
}

/** 导出第 9 列「附件」所需的上下文。 */
interface QuotationExportContext {
  /** 附件目录（没有本地附件时为 undefined）。 */
  attachmentDir?: string
  /** rowId → 该行附件列的展示文本。 */
  linkTextByRow: Map<string, string>
  /** 成功导出了本地附件的行 id：只有这些行的单元格加超链接。 */
  rowsWithAttachment: Set<string>
}

function quotationFile(quotation: Quotation, fileId: string | undefined) {
  return store.data.files.find((file) => file.id === fileId && file.projectId === quotation.projectId)
}

/** 外部附件必须是普通本地文件，项目内附件始终从报价所属项目解析。 */
function resolveLinkAbsolutePath(quotation: Quotation, link: QuotationFileLink): string | null {
  if (link.kind === 'file') {
    const file = quotationFile(quotation, link.fileId)
    const root = store.getProjectRoot(quotation.projectId)
    if (!file || !root) return null
    if (hasFinalLabel(file)) return approvedSnapshot(file)
    const path = resolveProjectFile(root, file.relativePath)
    return path && isProjectRegularFile(root, path) ? path : null
  }
  if (link.kind === 'path' && link.value && isAbsolute(link.value) && !isUncPath(link.value) &&
      !validateImportSourceLocation(link.value) && isUnlinkedPath(link.value, 'file')) return link.value
  return null
}

/** 附件文件名冲突时按「名称(1).ext」递增（仅针对本次导出的链接之间去重）。 */
function uniqueAttachmentName(fileName: string, used: Set<string>): string {
  const originalExt = extname(fileName)
  const ext = /^\.[\w-]{1,16}$/.test(originalExt) ? originalExt : ''
  const base = sanitizeFileNamePart(basename(fileName, originalExt)) || '未命名文件'
  let candidate = base + ext
  let seq = 1
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base}(${seq})${ext}`
    seq += 1
  }
  used.add(candidate.toLowerCase())
  return candidate
}

/**
 * 读取软件级「我的 LOGO」的 PNG data URL：只认固定位置
 * <数据目录>/branding/my-logo.png，不按 settings.myLogoPath 解析任意路径。
 * 符号链接 / 目录联接、越界真实路径、超过 5MB、非 PNG 一律返回 null。
 */
function getMyLogoDataUrl(): string | null {
  const absPath = join(store.getDataDir(), MY_LOGO_RELATIVE_PATH)
  try {
    const stats = lstatSync(absPath)
    if (stats.isSymbolicLink() || !stats.isFile()) return null
    if (!isRealPathInside(store.getDataDir(), absPath)) return null
    if (stats.size > MY_LOGO_MAX_BYTES) return null
    const buffer = readFileSync(absPath)
    if (buffer.length === 0 || buffer.length > MY_LOGO_MAX_BYTES) return null
    if (!buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return null
    // 上传时已统一转成 PNG，这里直接编码成 data URL 即可
    return `data:image/png;base64,${buffer.toString('base64')}`
  } catch {
    return null
  }
}

/** 第 1 行右上角浮动公司 logo（data URL，支持 png / jpeg / webp 等常见图片格式）。 */
function addLogo(
  workbook: ExcelJS.Workbook,
  worksheet: ExcelJS.Worksheet,
  logoDataUrl?: string
): void {
  if (!logoDataUrl) return
  // 超长 / 非图片 data URL 一律不处理，避免把任意内容交给 ExcelJS 解码
  if (logoDataUrl.length > MAX_LOGO_DATA_URL_LENGTH) return
  try {
    const position: ExcelJS.ImagePosition = {
      tl: { col: 7, row: 0 },
      ext: { width: 100, height: 40 }
    }
    const matched = /^data:image\/(png|jpe?g);base64,/i.exec(logoDataUrl)
    if (matched) {
      // png / jpeg：exceljs 原生支持，直接按原格式写入
      const extension: 'png' | 'jpeg' = matched[1].toLowerCase() === 'png' ? 'png' : 'jpeg'
      const imageId = workbook.addImage({ base64: logoDataUrl, extension })
      worksheet.addImage(imageId, position)
      return
    }
    // 其它图片（webp / bmp / gif 等）：exceljs 不认，先用 nativeImage 转成 PNG
    const image = nativeImage.createFromDataURL(logoDataUrl)
    if (image.isEmpty()) return
    const png = image.toPNG()
    if (png.length === 0) return
    const imageId = workbook.addImage({
      buffer: png as unknown as ExcelImageBuffer,
      extension: 'png'
    })
    worksheet.addImage(imageId, position)
  } catch {
    // logo 只是装饰：数据异常时跳过，不影响整份导出
  }
}

/**
 * 在「缩略图」列（E）浮动放置缩略图。
 * 优先用缩略图缓存 thumbs/<fileId>.png，其次用数据里记录的 thumbnailPath（必须仍在缩略图目录内），
 * 最后用 nativeImage 从源图生成。缩略图属于装饰内容，任何一步失败都静默跳过。
 */
function addRowThumbnail(
  workbook: ExcelJS.Workbook,
  worksheet: ExcelJS.Worksheet,
  quotation: Quotation,
  row: QuotationRow,
  rowNumber: number
): void {
  const anchor: ExcelJS.ImagePosition = {
    tl: { col: 4, row: rowNumber - 1 },
    ext: { width: 56, height: 56 }
  }
  try {
    if (!row.fileId) return
    // 报价单 fileId 来自渲染进程：先过白名单，避免拼出 thumbs 目录之外的路径
    if (!isValidFileId(row.fileId)) return

    const file = quotationFile(quotation, row.fileId)
    if (!file) return
    const approval = file.approvedVersion
    // 工作稿更新后，已确认定稿的表格不沿用可能来自新稿的缓存。
    const editedSinceApproval = Boolean(approval &&
      (file.mtime !== approval.sourceMtime || file.size !== approval.size))

    // 1) 应用缓存的缩略图：缓存文件名固定为 thumbs/<fileId>.png
    const thumbsDir = store.getThumbsDir()
    const cachedPaths = [join(thumbsDir, `${row.fileId}.png`)]
    if (!cachedPaths.every((p) => isPathInside(thumbsDir, p))) return
    // 记录里的缩略图路径是相对数据目录的：解析后必须仍在缩略图目录内，避免读到任意文件
    if (file?.thumbnailPath) {
      const resolved = store.resolveDataPath(file.thumbnailPath)
      if (resolved && isPathInside(thumbsDir, resolved)) cachedPaths.push(resolved)
    }
    for (const cachedPath of editedSinceApproval ? [] : cachedPaths) {
      if (!isProjectRegularFile(store.getDataDir(), cachedPath)) continue
      try {
        const buffer = readFileSync(cachedPath)
        if (buffer.length === 0) continue
        const imageId = workbook.addImage({
          buffer: buffer as unknown as ExcelImageBuffer,
          extension: 'png'
        })
        worksheet.addImage(imageId, anchor)
        return
      } catch {
        // 缓存不可读：继续尝试下一个候选 / 源文件
      }
    }

    // 2) 回落到源文件：仅图片类型，用 nativeImage 生成小图
    if (!file || !file.relativePath) return
    if (!NATIVE_IMAGE_EXTENSIONS.has(extname(file.relativePath).toLowerCase())) return

    const root = store.getProjectRoot(quotation.projectId)
    if (!root) return
    // 源图路径同样走安全解析，禁止直接 join(root, relativePath)
    const absPath = editedSinceApproval
      ? approvedSnapshot(file)
      : resolveProjectFile(root, file.relativePath)
    if (!absPath || !isUnlinkedPath(absPath, 'file')) return

    const source = nativeImage.createFromPath(absPath)
    if (source.isEmpty()) return
    const size = source.getSize()
    const resized =
      size.width >= size.height
        ? source.resize({ width: 112, quality: 'good' })
        : source.resize({ height: 112, quality: 'good' })
    const png = (resized.isEmpty() ? source : resized).toPNG()
    if (png.length === 0) return

    const imageId = workbook.addImage({
      buffer: png as unknown as ExcelImageBuffer,
      extension: 'png'
    })
    worksheet.addImage(imageId, anchor)
  } catch {
    // 忽略缩略图失败
  }
}

/** 生成报价单 xlsx 文件。 */
async function writeQuotationXlsx(
  quotation: Quotation,
  filePath: string,
  context?: QuotationExportContext
): Promise<void> {
  const header = headerOf(quotation)
  const workbook = new ExcelJS.Workbook()
  // 总价 / 合计写的是公式：让 Excel 打开文件时立刻重算，避免显示缓存值
  workbook.calcProperties.fullCalcOnLoad = true
  const worksheet = workbook.addWorksheet('报价单')

  // 列宽：A 8、B 30、C 16、D 14、E 16、F 12、G 10、H 14、I 28（附件）
  worksheet.columns = [
    { width: 8 },
    { width: 30 },
    { width: 16 },
    { width: 14 },
    { width: 16 },
    { width: 12 },
    { width: 10 },
    { width: 14 },
    { width: 28 }
  ]

  // 第 1 行：标题（A1:G1 合并），H1 附近留给 logo 浮动
  worksheet.mergeCells('A1:G1')
  const titleCell = worksheet.getCell('A1')
  titleCell.value = `${header.projectName ?? ''}-${header.companyName ?? ''}   ${header.date ?? ''}`
  titleCell.font = { bold: true, size: 14 }
  titleCell.alignment = { horizontal: 'center', vertical: 'middle' }
  worksheet.getRow(1).height = 56
  // 报价单没设置 logo 时，自动使用软件级「我的 LOGO」；只影响本次导出，不回写数据库
  addLogo(workbook, worksheet, header.logoDataUrl || getMyLogoDataUrl() || undefined)

  const rows = Array.isArray(quotation.rows) ? quotation.rows : []
  // 摄影版报价列：套系 / 拍摄时长 / 精修张数 / 服装造型 / 出片量；品牌版保持原布局。
  const isPhoto =
    resolveIndustry(store.data.projects.find((project) => project.id === quotation.projectId)?.industry) ===
    'photo'
  const includeProcess = rows.some((row) => row.process)
  if (isPhoto) {
    worksheet.getColumn(10).width = 24
    worksheet.getColumn(11).width = 16
  } else if (includeProcess) {
    worksheet.getColumn(10).width = 24
  }
  // 工艺仅在使用时追加，原布局和附件列保持兼容。
  const columnLabels = isPhoto
    ? ['编号', '套系', '拍摄时长', '精修张数', '缩略图', '单价', '数量', '总价', '附件', '服装造型', '出片量']
    : ['编号', '项目', '材质', '尺寸', '缩略图', '单价', '数量', '总价', '附件']
  if (!isPhoto && includeProcess) columnLabels.push('工艺')
  const headerRow = worksheet.getRow(2)
  headerRow.height = 24
  columnLabels.forEach((label, index) => {
    const cell = headerRow.getCell(index + 1)
    cell.value = label
    cell.font = { bold: true }
    cell.fill = headerFill()
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }
    cell.border = fullBorder()
  })

  // 第 3 行起：数据行
  // 9 列（A~I）的对齐方式；第 9 列「附件」左对齐
  const horizontal: Array<'left' | 'center' | 'right'> = [
    'center',
    'left',
    'center',
    'center',
    'center',
    'right',
    'center',
    'right',
    'left'
  ]

  let totalFen = 0
  rows.forEach((row, index) => {
    const rowNumber = 3 + index
    const dataRow = worksheet.getRow(rowNumber)
    dataRow.height = 60

    const unitPrice = toNumber(row.unitPrice)
    const quantity = toNumber(row.quantity)
    // 第 5 列是缩略图单元格：不写值，保持空单元格让浮动图片覆盖
    const values: Array<string | number | null> = [
      index + 1,
      row.name ?? '',
      row.material ?? '',
      row.size ?? '',
      null,
      unitPrice,
      quantity
    ]

    values.forEach((value, colIndex) => {
      const cell = dataRow.getCell(colIndex + 1)
      if (value !== null) cell.value = value
      cell.alignment = {
        horizontal: horizontal[colIndex],
        vertical: 'middle',
        wrapText: colIndex >= 1 && colIndex <= 3
      }
      cell.border = fullBorder()
    })

    let lineFen: number
    try { lineFen = quoteLineTotalFen({ ...row, unitPrice, quantity }) }
    catch { lineFen = Math.round(unitPrice * quantity * 100) }
    totalFen += lineFen
    const totalPriceCell = dataRow.getCell(8)
    totalPriceCell.value = row.totalPrice === undefined
      ? { formula: `ROUND(F${rowNumber}*G${rowNumber},2)`, result: lineFen / 100 }
      : lineFen / 100
    totalPriceCell.alignment = { horizontal: horizontal[7], vertical: 'middle' }
    totalPriceCell.border = fullBorder()

    dataRow.getCell(6).numFmt = '0.00'
    totalPriceCell.numFmt = '0.00'

    // 第 9 列「附件」：展示该行所有链接的名称；有本地附件时整格指向附件目录。
    const linkText = context?.linkTextByRow.get(row.id) ?? ''
    const linkCell = dataRow.getCell(9)
    if (linkText) {
      linkCell.value =
        context?.attachmentDir && context.rowsWithAttachment.has(row.id)
          ? { text: linkText, hyperlink: context.attachmentDir }
          : linkText
    } else {
      linkCell.value = ''
    }
    linkCell.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true }
    linkCell.border = fullBorder()

    if (isPhoto) {
      const processCell = dataRow.getCell(10)
      processCell.value = row.process ?? ''
      processCell.border = fullBorder()
      processCell.alignment = { vertical: 'middle', wrapText: true }
      const deliverableCell = dataRow.getCell(11)
      deliverableCell.value = row.deliverable ?? ''
      deliverableCell.border = fullBorder()
      deliverableCell.alignment = { vertical: 'middle', wrapText: true }
    } else if (includeProcess) {
      const cell = dataRow.getCell(10)
      cell.value = row.process ?? ''
      cell.border = fullBorder()
      cell.alignment = { vertical: 'middle', wrapText: true }
    }
    addRowThumbnail(workbook, worksheet, quotation, row, rowNumber)
  })

  // 合计行：数据行下一行
  const totalRowNumber = 3 + rows.length
  const totalRow = worksheet.getRow(totalRowNumber)
  worksheet.mergeCells(totalRowNumber, 1, totalRowNumber, 6)
  totalRow.getCell(1).value = '合计'
  totalRow.getCell(1).alignment = { horizontal: 'right', vertical: 'middle' }
  totalRow.getCell(7).value = '元'

  // 合计行第 8 列同样是公式：对数据行的总价求和；没有数据行时写 0（避免 SUM 空区间）
  const totalValueCell = totalRow.getCell(8)
  totalValueCell.value =
    rows.length > 0 ? { formula: `SUM(H3:H${totalRowNumber - 1})`, result: totalFen / 100 } : 0
  totalValueCell.numFmt = '0.00'

  for (let col = 1; col <= 8; col++) {
    const cell = totalRow.getCell(col)
    cell.font = { bold: true, size: 12 }
    cell.border = topBottomBorder()
    if (col >= 7) {
      cell.alignment = { horizontal: col === 7 ? 'center' : 'right', vertical: 'middle' }
    }
  }

  await workbook.xlsx.writeFile(filePath)
}

export function registerQuotationIpc(): void {
  // 报价单列表：按项目过滤，最近更新的排在最前
  handleIpc(
    CH.quotationList,
    async (_e, args: { projectId: string }): Promise<IpcResult<Quotation[]>> => {
      try {
        const confirmed = new Map(store.data.accounting.orders
          .filter((order) => order.projectId === args?.projectId)
          .map((order) => [order.quotationId, { orderId: order.id, confirmedOn: order.confirmedOn }]))
        const list = store.data.quotations
          .filter((q) => q.projectId === args?.projectId)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((q) => ({ ...q, confirmation: confirmed.get(q.id) }))
        return { ok: true, data: list }
      } catch (err) {
        return { ok: false, error: failMessage(err, '读取报价单列表失败') }
      }
    }
  )

  // 新建 / 更新报价单：按 id upsert，缺 id 时生成
  handleIpc(
    CH.quotationSave,
    async (_e, args: { quotation: Quotation }): Promise<IpcResult<Quotation>> => {
      try {
        const incoming = args?.quotation
        if (!incoming) return { ok: false, error: '报价单数据无效' }

        // header.logoDataUrl 来自渲染进程：只接受 ≤5MB 的图片 data URL，
        // 避免超大 / 非图片内容写进 db.json，也避免导出时被 ExcelJS 解码
        const logoDataUrl = incoming.header?.logoDataUrl
        if (logoDataUrl !== undefined && logoDataUrl !== null && logoDataUrl !== '') {
          if (typeof logoDataUrl !== 'string' || !isValidLogoDataUrl(logoDataUrl)) {
            return { ok: false, error: 'Logo 图片数据无效，请重新上传（仅支持不超过 5MB 的图片）' }
          }
        }

        const now = Date.now()
        const id = incoming.id || nanoid()
        const index = store.data.quotations.findIndex((q) => q.id === id)
        const previous = store.data.quotations[index]
        if (store.data.accounting.orders.some((order) => order.quotationId === id)) {
          return { ok: false, error: '已确认的报价已锁定，可继续查看和导出' }
        }
        if (!store.getProjectRoot(incoming.projectId) ||
            (previous && previous.projectId !== incoming.projectId)) {
          return { ok: false, error: '报价单所属项目无效' }
        }
        const oldLinks = new Set(previous?.rows?.flatMap((row) =>
          (row.links ?? []).map((link) => link.kind === 'path' ? link.value : undefined)))
        const rows = Array.isArray(incoming.rows) ? incoming.rows : []
        for (const row of rows) {
          if (!row || typeof row !== 'object') return { ok: false, error: '报价明细无效' }
          if (row.totalPrice !== undefined) quoteAmountFen(row.totalPrice)
          if (row.process !== undefined && (typeof row.process !== 'string' || row.process.length > 500)) {
            return { ok: false, error: '工艺内容过长或格式无效' }
          }
          const oldRow = previous?.rows.find((item) => item.id === row.id)
          if (row.fileId && !quotationFile(incoming, row.fileId) && row.fileId !== oldRow?.fileId) {
            return { ok: false, error: '报价明细仅能关联本项目文件' }
          }
          for (const link of sanitizeRowLinks(row.links) ?? []) {
            if (link.kind === 'file' && !quotationFile(incoming, link.fileId) &&
                !oldRow?.links?.some((item) => item.kind === 'file' && item.fileId === link.fileId)) {
              return { ok: false, error: '报价附件仅能关联本项目文件' }
            }
            if (link.kind === 'path' && link.value && !oldLinks.has(link.value) &&
                !isPickedPath(link.value)) {
              return { ok: false, error: '本地附件请通过系统文件选择器添加' }
            }
          }
        }
        const createdAt =
          index >= 0 ? (store.data.quotations[index].createdAt ?? now) : now

        const saved: Quotation = {
          id,
          projectId: incoming.projectId,
          header: { ...headerOf(incoming) },
          // 保存前清洗每行的文件链接：丢弃非法项、补齐 id / label、去重；
          // 旧报价单没有 links 时保持 undefined，保证向后兼容。
          rows: rows.map((row) => {
                const next: QuotationRow = { ...row }
                const links = sanitizeRowLinks(row?.links)
                if (links) next.links = links
                else delete next.links
                return next
              }),
          createdAt,
          updatedAt: Math.max(now, (previous?.updatedAt ?? 0) + 1)
        }

        if (index >= 0) store.data.quotations[index] = saved
        else store.data.quotations.push(saved)

        store.save()
        return { ok: true, data: saved }
      } catch (err) {
        return { ok: false, error: failMessage(err, '保存报价单失败') }
      }
    }
  )

  // 删除报价单
  handleIpc(
    CH.quotationRemove,
    async (_e, args: { id: string }): Promise<IpcResult<null>> => {
      try {
        if (store.data.accounting.orders.some((order) => order.quotationId === args?.id)) {
          return { ok: false, error: '已确认的报价关联制作交付与收款记录，不能删除' }
        }
        store.data.quotations = store.data.quotations.filter((q) => q.id !== args?.id)
        store.save()
        return { ok: true, data: null }
      } catch (err) {
        return { ok: false, error: failMessage(err, '删除报价单失败') }
      }
    }
  )

  const activeQuotationExports = new Set<string>()

  // 导出报价单为 xlsx（用户取消时 data 为 null）
  // 参数兼容旧版字符串 id；includeLinks 为 true 时把行上的本地文件链接复制到同目录的
  // 「<Excel 名>-附件」文件夹，并在第 9 列「附件」给出可点击的超链接。
  handleIpc(
    CH.quotationExport,
    async (
      e,
      args: QuotationExportOptions | string
    ): Promise<IpcResult<QuotationExportResult | null>> => {
      try {
        // 容错：旧调用传的是字符串 id
        const options: QuotationExportOptions =
          typeof args === 'string' ? { id: args } : (args ?? { id: '' })
        const quotation = store.data.quotations.find((q) => q.id === options.id)
        if (!quotation) return { ok: false, error: '报价单不存在或已被删除' }

        const header = headerOf(quotation)
        const win = BrowserWindow.fromWebContents(e.sender)
        if (!win) return { ok: false, error: '窗口不可用' }
        // projectName 来自渲染进程：清洗掉路径分隔符 / 非法字符，避免影响默认保存目录
        const defaultName = sanitizeFileNamePart(header.projectName) || '报价单'
        const saveOptions: Electron.SaveDialogOptions = {
          defaultPath: `${defaultName}-报价单.xlsx`,
          filters: [{ name: 'Excel', extensions: ['xlsx'] }]
        }
        const result = await dialog.showSaveDialog(win, saveOptions)
        if (result.canceled || !result.filePath) return { ok: true, data: null }
        const xlsxPath = result.filePath
        const parent = dirname(xlsxPath)
        if (extname(xlsxPath).toLowerCase() !== '.xlsx') {
          return { ok: false, error: '请选择 .xlsx 文件名' }
        }
        const dirError = validateOutputDir(parent)
        if (dirError) return { ok: false, error: dirError }
        const existing = lstatSync(xlsxPath, { throwIfNoEntry: false })
        if (existing && !isUnlinkedPath(xlsxPath, 'file')) {
          return { ok: false, error: 'Excel 目标包含链接或不是普通文件' }
        }

        const lockKey = process.platform === 'win32' ? xlsxPath.toLowerCase() : xlsxPath
        if (activeQuotationExports.has(lockKey)) {
          return { ok: false, error: '该文件已有一个导出任务正在进行' }
        }
        activeQuotationExports.add(lockKey)
        let staging: string | undefined
        let publishedAttachments: string | undefined
        try {
          staging = mkdtempSync(join(parent, '.lingxi-quotation-'))
          const stagedXlsx = join(staging, '报价单.xlsx')
          const stagedAttachments = join(staging, '附件')
          const linkTextByRow = new Map<string, string>()
          const rowsWithAttachment = new Set<string>()
          const attachments: string[] = []
          const missing: string[] = []
          const copied = new Map<string, string>()
          const usedNames = new Set<string>()
          const preview: string[] = []
          const rows = Array.isArray(quotation.rows) ? quotation.rows : []

          rows.forEach((row, index) => {
            const links = sanitizeRowLinks(row.links) ?? []
            const labels: string[] = []
            for (const link of links) {
              if (link.kind === 'url') {
                if (link.value) labels.push(link.value)
                continue
              }
              const file = link.kind === 'file' ? quotationFile(quotation, link.fileId) : undefined
              const display = link.kind === 'file'
                ? file?.name || '无效的项目附件'
                : basename(link.value ?? '') || '未命名附件'
              if (!options.includeLinks) {
                labels.push(display)
                continue
              }
              const path = resolveLinkAbsolutePath(quotation, link)
              if (!path || isDangerousRealFile(path)) {
                missing.push(`行 ${index + 1} - 路径、项目归属或定稿版本不可用：${display}`)
                continue
              }
              const key = process.platform === 'win32' ? path.toLowerCase() : path
              const previousName = copied.get(key)
              if (previousName) {
                labels.push(previousName)
                rowsWithAttachment.add(row.id)
                continue
              }

              const name = uniqueAttachmentName(display, usedNames)
              if (!existsSync(stagedAttachments)) mkdirSync(stagedAttachments)
              const stagedFile = join(stagedAttachments, name)
              try {
                copyFileSync(path, stagedFile, constants.COPYFILE_EXCL)
                if (file?.approvedVersion && hasFinalLabel(file) &&
                    sha256File(stagedFile) !== file.approvedVersion.sha256) {
                  throw new Error('定稿内容已变化')
                }
                copied.set(key, name)
                attachments.push(name)
                preview.push(link.kind === 'path' ? `${name}（${path}）` : name)
                labels.push(name)
                rowsWithAttachment.add(row.id)
              } catch {
                rmSync(stagedFile, { force: true })
                missing.push(`行 ${index + 1} - 复制或校验失败：${display}`)
              }
            }
            if (labels.length) linkTextByRow.set(row.id, labels.join('、'))
          })

          if (options.includeLinks && (preview.length || missing.length)) {
            const cleanLine = (line: string): string => line.replace(/[\r\n]/g, ' ')
            const manifest = join(staging, '报价附件预览.txt')
            writeFileSync(manifest, [
              '实际附件', ...preview, '', '未纳入', ...missing
            ].map(cleanLine).join('\n'), 'utf8')
            const detail = [...preview.slice(0, 20), ...missing.slice(0, 5)].map(cleanLine).join('\n')
            if (!await confirmExport(win, '确认报价附件',
              `将导出 ${attachments.length} 个附件，${missing.length} 项未纳入`, detail, manifest)) {
              return { ok: true, data: null }
            }
          }

          const attachmentBase = `${basename(xlsxPath, extname(xlsxPath))}-附件`
          let attachmentDir: string | undefined
          if (attachments.length) {
            attachmentDir = join(parent, attachmentBase)
            for (let suffix = 1; lstatSync(attachmentDir, { throwIfNoEntry: false }); suffix++) {
              attachmentDir = join(parent, `${attachmentBase}(${suffix})`)
            }
          }
          await writeQuotationXlsx(quotation, stagedXlsx, { attachmentDir, linkTextByRow, rowsWithAttachment })

          if (!isUnlinkedPath(parent, 'directory') || !isUnlinkedPath(staging, 'directory') ||
              (lstatSync(xlsxPath, { throwIfNoEntry: false }) && !isUnlinkedPath(xlsxPath, 'file'))) {
            throw new Error('导出目录或 Excel 目标发生变化，请重新选择')
          }
          if (attachmentDir) {
            if (lstatSync(attachmentDir, { throwIfNoEntry: false })) {
              throw new Error('附件目录已出现同名项目，请重试')
            }
            renameSync(stagedAttachments, attachmentDir)
            publishedAttachments = attachmentDir
          }
          renameSync(stagedXlsx, xlsxPath)
          return { ok: true, data: { path: xlsxPath, attachmentDir, attachments, missing } }
        } catch (err) {
          if (publishedAttachments && isUnlinkedPath(publishedAttachments, 'directory')) {
            rmSync(publishedAttachments, { recursive: true, force: true })
          }
          throw err
        } finally {
          activeQuotationExports.delete(lockKey)
          if (staging && isUnlinkedPath(staging, 'directory')) rmSync(staging, { recursive: true, force: true })
        }
      } catch (err) {
        return { ok: false, error: failMessage(err, '导出报价单失败') }
      }
    }
  )
}
