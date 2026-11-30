// 报价单模块 —— 报价单的增删查（持久化到 store）与 Excel 导出。
import { ipcMain, dialog, BrowserWindow, nativeImage } from 'electron'
import { join, extname, basename, dirname, isAbsolute } from 'path'
import { lstatSync } from 'fs'
import { copySync, ensureDirSync, existsSync, readFileSync, statSync } from 'fs-extra'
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
import {
  isDangerousRealFile,
  isPathInside,
  isRealPathInside,
  isUncPath,
  isValidFileId,
  resolveProjectFile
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

/** 解析一条本地链接的绝对路径；url 或信息不完整时返回 null。 */
function resolveLinkAbsolutePath(quotation: Quotation, link: QuotationFileLink): string | null {
  if (link.kind === 'file') {
    if (!link.fileId) return null
    const file = store.data.files.find((f) => f.id === link.fileId)
    if (!file || !file.relativePath) return null
    const root = store.getProjectRoot(quotation.projectId)
    if (!root) return null
    // 文件库里的相对路径来自磁盘扫描：必须走安全解析，越界 / 含 .. 时返回 null
    return resolveProjectFile(root, file.relativePath)
  }
  if (link.kind === 'path') {
    // path 链接必须是绝对路径：相对路径会按主进程 cwd 解析，行为不可控
    if (!link.value || !isAbsolute(link.value)) return null
    return link.value
  }
  return null
}

/** 附件文件名冲突时按「名称(1).ext」递增（仅针对本次导出的链接之间去重）。 */
function uniqueAttachmentName(fileName: string, used: Set<string>): string {
  const safeName = fileName || '未命名文件'
  const ext = extname(safeName)
  const base = basename(safeName, ext) || safeName
  let candidate = safeName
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

    const file = store.data.files.find((f) => f.id === row.fileId)

    // 1) 应用缓存的缩略图：缓存文件名固定为 thumbs/<fileId>.png
    const thumbsDir = store.getThumbsDir()
    const cachedPaths = [join(thumbsDir, `${row.fileId}.png`)]
    if (!cachedPaths.every((p) => isPathInside(thumbsDir, p))) return
    // 记录里的缩略图路径是相对数据目录的：解析后必须仍在缩略图目录内，避免读到任意文件
    if (file?.thumbnailPath) {
      const resolved = store.resolveDataPath(file.thumbnailPath)
      if (resolved && isPathInside(thumbsDir, resolved)) cachedPaths.push(resolved)
    }
    for (const cachedPath of cachedPaths) {
      if (!existsSync(cachedPath)) continue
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
    const absPath = resolveProjectFile(root, file.relativePath)
    if (!absPath || !existsSync(absPath)) return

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

  // 第 2 行：列头（8 个旧列 + 新增「附件」）
  const columnLabels = ['编号', '项目', '材质', '尺寸', '缩略图', '单价', '数量', '总价', '附件']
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
  const rows = Array.isArray(quotation.rows) ? quotation.rows : []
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

    // 第 8 列「总价」写公式：改单价 / 数量后由 Excel 重算，不再写死 unitPrice * quantity
    const totalPriceCell = dataRow.getCell(8)
    totalPriceCell.value = { formula: `F${rowNumber}*G${rowNumber}` }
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
    rows.length > 0 ? { formula: `SUM(H3:H${totalRowNumber - 1})` } : 0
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
  ipcMain.handle(
    CH.quotationList,
    async (_e, args: { projectId: string }): Promise<IpcResult<Quotation[]>> => {
      try {
        const list = store.data.quotations
          .filter((q) => q.projectId === args?.projectId)
          .sort((a, b) => b.updatedAt - a.updatedAt)
        return { ok: true, data: list }
      } catch (err) {
        return { ok: false, error: failMessage(err, '读取报价单列表失败') }
      }
    }
  )

  // 新建 / 更新报价单：按 id upsert，缺 id 时生成
  ipcMain.handle(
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
        const createdAt =
          index >= 0 ? (store.data.quotations[index].createdAt ?? now) : now

        const saved: Quotation = {
          ...incoming,
          id,
          header: { ...headerOf(incoming) },
          // 保存前清洗每行的文件链接：丢弃非法项、补齐 id / label、去重；
          // 旧报价单没有 links 时保持 undefined，保证向后兼容。
          rows: Array.isArray(incoming.rows)
            ? incoming.rows.map((row) => {
                const next: QuotationRow = { ...row }
                const links = sanitizeRowLinks(row?.links)
                if (links) next.links = links
                else delete next.links
                return next
              })
            : [],
          createdAt,
          updatedAt: now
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
  ipcMain.handle(
    CH.quotationRemove,
    async (_e, args: { id: string }): Promise<IpcResult<null>> => {
      try {
        store.data.quotations = store.data.quotations.filter((q) => q.id !== args?.id)
        store.save()
        return { ok: true, data: null }
      } catch (err) {
        return { ok: false, error: failMessage(err, '删除报价单失败') }
      }
    }
  )

  // 导出报价单为 xlsx（用户取消时 data 为 null）
  // 参数兼容旧版字符串 id；includeLinks 为 true 时把行上的本地文件链接复制到同目录的
  // 「<Excel 名>-附件」文件夹，并在第 9 列「附件」给出可点击的超链接。
  ipcMain.handle(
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
        // projectName 来自渲染进程：清洗掉路径分隔符 / 非法字符，避免影响默认保存目录
        const defaultName = sanitizeFileNamePart(header.projectName) || '报价单'
        const saveOptions: Electron.SaveDialogOptions = {
          defaultPath: `${defaultName}-报价单.xlsx`,
          filters: [{ name: 'Excel', extensions: ['xlsx'] }]
        }
        const result = win
          ? await dialog.showSaveDialog(win, saveOptions)
          : await dialog.showSaveDialog(saveOptions)
        if (result.canceled || !result.filePath) return { ok: true, data: null }
        const xlsxPath = result.filePath

        const rows = Array.isArray(quotation.rows) ? quotation.rows : []

        // 预清洗每行 links，并生成第 9 列的展示文本：
        // file 用文件库文件名、path 用 basename、url 用链接本身，多选用「、」连接。
        const rowLinks = new Map<string, QuotationFileLink[]>()
        const linkTextByRow = new Map<string, string>()
        for (const row of rows) {
          const links = sanitizeRowLinks(row.links) ?? []
          rowLinks.set(row.id, links)
          if (links.length === 0) continue
          const labels = links.map((link): string => {
            if (link.kind === 'file') {
              const file = store.data.files.find((f) => f.id === link.fileId)
              return file?.name || link.label || '未命名文件'
            }
            if (link.kind === 'path') {
              return (link.value ? basename(link.value) : '') || link.label || '未命名文件'
            }
            return link.value || link.label || '未命名链接'
          })
          linkTextByRow.set(row.id, labels.join('、'))
        }

        const hasLocalLinks = rows.some((row) =>
          (rowLinks.get(row.id) ?? []).some(
            (link) => link.kind === 'file' || link.kind === 'path'
          )
        )

        let attachmentDir: string | undefined
        const attachments: string[] = []
        const missing: string[] = []
        const rowsWithAttachment = new Set<string>()

        // 只有显式要求导出链接、且确实存在本地文件链接时才创建附件目录
        if (options.includeLinks === true && hasLocalLinks) {
          const targetDir = join(dirname(xlsxPath), `${basename(xlsxPath, '.xlsx')}-附件`)
          attachmentDir = targetDir
          ensureDirSync(targetDir)

          const copiedAbsPaths = new Set<string>()
          const usedNames = new Set<string>()
          rows.forEach((row, index) => {
            const links = rowLinks.get(row.id) ?? []
            for (const link of links) {
              // url 只参与 Excel 列展示，不复制、不算 missing
              if (link.kind === 'url') continue

              const file =
                link.kind === 'file'
                  ? store.data.files.find((f) => f.id === link.fileId)
                  : undefined
              const displayName =
                link.kind === 'file'
                  ? file?.name || link.label || link.fileId || '未命名文件'
                  : (link.value ? basename(link.value) : '') || link.label || '未命名文件'

              const absPath = resolveLinkAbsolutePath(quotation, link)
              // path 链接来自历史数据 / 渲染进程：导出前拒绝网络路径，
              // 避免主进程对 UNC 做 stat / copy 时触发 SMB 出站
              if (link.kind === 'path' && absPath && isUncPath(absPath)) {
                missing.push(`行 ${index + 1} - 不支持网络路径：${displayName}`)
                continue
              }
              let isFile = false
              if (absPath) {
                try {
                  isFile = existsSync(absPath) && statSync(absPath).isFile()
                } catch {
                  isFile = false
                }
              }
              if (!absPath || !isFile) {
                missing.push(`行 ${index + 1} - 未找到：${displayName}`)
                continue
              }
              // 本地文件链接不允许导出可执行 / 脚本类型（含符号链接指向的目标）
              if (link.kind === 'path' && isDangerousRealFile(absPath)) {
                missing.push(`行 ${index + 1} - 不能导出可执行文件：${displayName}`)
                continue
              }

              // 同一绝对路径只复制一次（Windows 路径大小写不敏感）
              const dedupeKey =
                process.platform === 'win32' ? absPath.toLowerCase() : absPath
              if (copiedAbsPaths.has(dedupeKey)) {
                rowsWithAttachment.add(row.id)
                continue
              }

              const fileName = uniqueAttachmentName(basename(absPath), usedNames)
              try {
                copySync(absPath, join(targetDir, fileName))
                copiedAbsPaths.add(dedupeKey)
                attachments.push(fileName)
                rowsWithAttachment.add(row.id)
              } catch {
                missing.push(`行 ${index + 1} - 复制失败：${displayName}`)
              }
            }
          })
        }

        await writeQuotationXlsx(quotation, xlsxPath, {
          attachmentDir,
          linkTextByRow,
          rowsWithAttachment
        })

        return {
          ok: true,
          data: {
            path: xlsxPath,
            attachmentDir,
            attachments,
            missing
          }
        }
      } catch (err) {
        return { ok: false, error: failMessage(err, '导出报价单失败') }
      }
    }
  )
}
