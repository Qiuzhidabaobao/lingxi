// 报价单模块 —— 报价单的增删查（持久化到 store）与 Excel 导出。
import { ipcMain, dialog, BrowserWindow, nativeImage } from 'electron'
import { join, extname } from 'path'
import { existsSync, readFileSync } from 'fs-extra'
import { nanoid } from 'nanoid'
import ExcelJS from 'exceljs'
import { CH, type IpcResult, type Quotation, type QuotationRow } from '@shared/types'
import { store } from '@/store'

/** 主进程可直接用 nativeImage 读取的图片扩展名。 */
const NATIVE_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp'])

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

/** 金额 / 小计保留 2 位小数（避免浮点尾数）。 */
function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function headerOf(quotation: Quotation): Quotation['header'] {
  return quotation.header ?? { projectName: '', companyName: '', date: '' }
}

/** 第 1 行右上角浮动公司 logo（data URL）。 */
function addLogo(
  workbook: ExcelJS.Workbook,
  worksheet: ExcelJS.Worksheet,
  logoDataUrl?: string
): void {
  if (!logoDataUrl) return
  const matched = /^data:image\/(png|jpe?g);base64,/i.exec(logoDataUrl)
  if (!matched) return
  try {
    const extension: 'png' | 'jpeg' = matched[1].toLowerCase() === 'png' ? 'png' : 'jpeg'
    const imageId = workbook.addImage({ base64: logoDataUrl, extension })
    worksheet.addImage(imageId, {
      tl: { col: 7, row: 0 },
      ext: { width: 100, height: 40 }
    })
  } catch {
    // logo 只是装饰：数据异常时跳过，不影响整份导出
  }
}

/**
 * 在「备注」列（E）浮动放置缩略图。
 * 优先用缩略图缓存 thumbs/<fileId>.png，其次用 nativeImage 从源图生成。
 * 缩略图属于装饰内容，任何一步失败都静默跳过。
 */
function addRowThumbnail(
  workbook: ExcelJS.Workbook,
  worksheet: ExcelJS.Worksheet,
  quotation: Quotation,
  row: QuotationRow,
  rowNumber: number
): void {
  const anchor = {
    tl: { col: 4, row: rowNumber - 1 },
    ext: { width: 56, height: 56 }
  }
  try {
    if (!row.fileId) return

    // 1) 应用缓存的缩略图
    const thumbPath = join(store.getThumbsDir(), `${row.fileId}.png`)
    if (existsSync(thumbPath)) {
      try {
        const buffer = readFileSync(thumbPath)
        if (buffer.length > 0) {
          const imageId = workbook.addImage({
            buffer: buffer as unknown as ExcelImageBuffer,
            extension: 'png'
          })
          worksheet.addImage(imageId, anchor)
          return
        }
      } catch {
        // 缓存不可读：继续尝试源文件
      }
    }

    // 2) 回落到源文件：仅图片类型，用 nativeImage 生成小图
    const file = store.data.files.find((f) => f.id === row.fileId)
    if (!file || !file.relativePath) return
    if (!NATIVE_IMAGE_EXTENSIONS.has(extname(file.relativePath).toLowerCase())) return

    const root = store.getProjectRoot(quotation.projectId)
    if (!root) return
    const absPath = join(root, file.relativePath)
    if (!existsSync(absPath)) return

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
async function writeQuotationXlsx(quotation: Quotation, filePath: string): Promise<void> {
  const header = headerOf(quotation)
  const workbook = new ExcelJS.Workbook()
  const worksheet = workbook.addWorksheet('报价单')

  // 列宽：A 8、B 30、C 16、D 14、E 16、F 12、G 10、H 14
  worksheet.columns = [
    { width: 8 },
    { width: 30 },
    { width: 16 },
    { width: 14 },
    { width: 16 },
    { width: 12 },
    { width: 10 },
    { width: 14 }
  ]

  // 第 1 行：标题（A1:G1 合并），H1 附近留给 logo 浮动
  worksheet.mergeCells('A1:G1')
  const titleCell = worksheet.getCell('A1')
  titleCell.value = `${header.projectName ?? ''}-${header.companyName ?? ''}   ${header.date ?? ''}`
  titleCell.font = { bold: true, size: 14 }
  titleCell.alignment = { horizontal: 'center', vertical: 'middle' }
  worksheet.getRow(1).height = 56
  addLogo(workbook, worksheet, header.logoDataUrl)

  // 第 2 行：列头
  const columnLabels = ['编号', '项目', '材质', '尺寸', '备注', '单价', '数量', '总价']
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
  const horizontal: Array<'left' | 'center' | 'right'> = [
    'center',
    'left',
    'center',
    'center',
    'center',
    'right',
    'center',
    'right'
  ]

  rows.forEach((row, index) => {
    const rowNumber = 3 + index
    const dataRow = worksheet.getRow(rowNumber)
    dataRow.height = 60

    const unitPrice = toNumber(row.unitPrice)
    const quantity = toNumber(row.quantity)
    const values: Array<string | number> = [
      index + 1,
      row.name ?? '',
      row.material ?? '',
      row.size ?? '',
      '',
      unitPrice,
      quantity,
      unitPrice * quantity
    ]

    values.forEach((value, colIndex) => {
      const cell = dataRow.getCell(colIndex + 1)
      cell.value = value
      cell.alignment = {
        horizontal: horizontal[colIndex],
        vertical: 'middle',
        wrapText: colIndex >= 1 && colIndex <= 3
      }
      cell.border = fullBorder()
    })
    dataRow.getCell(6).numFmt = '0.00'
    dataRow.getCell(8).numFmt = '0.00'

    addRowThumbnail(workbook, worksheet, quotation, row, rowNumber)
  })

  // 合计行：数据行下一行
  const totalRowNumber = 3 + rows.length
  const totalRow = worksheet.getRow(totalRowNumber)
  worksheet.mergeCells(totalRowNumber, 1, totalRowNumber, 6)
  totalRow.getCell(1).value = '合计'
  totalRow.getCell(1).alignment = { horizontal: 'right', vertical: 'middle' }
  totalRow.getCell(7).value = '元'

  const total = round2(
    rows.reduce((sum, row) => sum + toNumber(row.unitPrice) * toNumber(row.quantity), 0)
  )
  const totalValueCell = totalRow.getCell(8)
  totalValueCell.value = total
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

        const now = Date.now()
        const id = incoming.id || nanoid()
        const index = store.data.quotations.findIndex((q) => q.id === id)
        const createdAt =
          index >= 0 ? (store.data.quotations[index].createdAt ?? now) : now

        const saved: Quotation = {
          ...incoming,
          id,
          header: { ...headerOf(incoming) },
          rows: Array.isArray(incoming.rows) ? incoming.rows.map((row) => ({ ...row })) : [],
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
  ipcMain.handle(
    CH.quotationExport,
    async (e, args: { id: string }): Promise<IpcResult<{ path: string } | null>> => {
      try {
        const quotation = store.data.quotations.find((q) => q.id === args?.id)
        if (!quotation) return { ok: false, error: '报价单不存在或已被删除' }

        const header = headerOf(quotation)
        const win = BrowserWindow.fromWebContents(e.sender)
        const saveOptions: Electron.SaveDialogOptions = {
          defaultPath: `${header.projectName || '报价单'}-报价单.xlsx`,
          filters: [{ name: 'Excel', extensions: ['xlsx'] }]
        }
        const result = win
          ? await dialog.showSaveDialog(win, saveOptions)
          : await dialog.showSaveDialog(saveOptions)
        if (result.canceled || !result.filePath) return { ok: true, data: null }

        await writeQuotationXlsx(quotation, result.filePath)
        return { ok: true, data: { path: result.filePath } }
      } catch (err) {
        return { ok: false, error: failMessage(err, '导出报价单失败') }
      }
    }
  )
}
