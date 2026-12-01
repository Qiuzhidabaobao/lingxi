import { BrowserWindow, dialog } from 'electron'
import { lstatSync, mkdtempSync, renameSync, rmSync } from 'fs'
import { dirname, extname, join } from 'path'
import { nanoid } from 'nanoid'
import { CH, type IpcResult } from '@shared/types'
import {
  checkedFen, localDay, productionNames, quoteAmountFen, quoteLineTotalFen, receiptAmountFen,
  receivedFen, validDay, type AccountingData, type Customer, type CustomerOrder, type OrderLine,
  type OrderLineUpdate, type OrderReceipt, type QuoteConfirmation, type ReceiptInput, type StatementQuery
} from '@shared/accounting'
import { store } from '@/store'
import { handleIpc } from '@/util/ipc'
import { isUnlinkedPath, isValidFileId, validateOutputDir } from '@/util/security'
import { customerStatement, writeStatement } from './statement'

const ok = <T>(data: T): IpcResult<T> => ({ ok: true, data })
const fail = (error: unknown): IpcResult<never> => ({
  ok: false, error: error instanceof Error ? error.message : typeof error === 'string' ? error : '客户对账操作失败'
})

function text(value: unknown, label: string, limit: number): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string' || value.length > limit) throw new Error(`${label}过长或格式无效`)
  return value.trim()
}

function dateOf(value: unknown, label: string, options?: { future: boolean }): string {
  if (!validDay(value)) throw new Error(`请选择有效的${label}`)
  if (!options?.future && value > localDay()) throw new Error(`${label}不能晚于今天`)
  return value
}

function optionalDate(value: unknown, label: string, future = false): string | undefined {
  return value === undefined || value === '' ? undefined : dateOf(value, label, { future })
}

function customerKey(name: string): string {
  return name.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
}

function resolveCustomer(data: AccountingData, args: QuoteConfirmation, now: number): Customer {
  if (args.customerId) {
    const customer = data.customers.find((item) => item.id === args.customerId)
    if (!customer) throw new Error('所选客户不存在，请重新选择')
    return customer
  }
  const name = text(args.customerName, '客户名称', 120)
  if (!name) throw new Error('请选择客户或填写新客户名称')
  const existing = data.customers.find((customer) => customerKey(customer.name) === customerKey(name))
  return existing ?? { id: nanoid(), name, createdAt: now }
}

function confirmQuote(args: QuoteConfirmation): Promise<CustomerOrder> {
  return store.commitAccounting((data) => {
    const existing = data.orders.find((order) => order.quotationId === args?.quotationId)
    if (existing) return { state: data, result: existing }
    const quotation = store.data.quotations.find((quote) => quote.id === args?.quotationId)
    if (!quotation || !quotation.rows.length) throw new Error('请选择至少有一行明细的报价单')
    if (args.quotationUpdatedAt !== quotation.updatedAt) throw new Error('报价已更新，请刷新后再次确认')
    const project = store.data.projects.find((item) => item.id === quotation.projectId)
    if (!project) throw new Error('该报价所属项目已不可用')
    const confirmedOn = dateOf(args.confirmedOn, '确认日期')
    const dueOn = optionalDate(args.dueOn, '交货日期', true)
    const contact = text(args.contact, '对接人', 120)
    const createdAt = Date.now()
    const customer = resolveCustomer(data, args, createdAt)
    const lines = quotation.rows.map((row, index): OrderLine => {
      const item = text(row.name, '制作项目', 300)
      if (!item) throw new Error(`请先填写报价第 ${index + 1} 行的项目名称`)
      if (!Number.isFinite(row.quantity) || row.quantity <= 0) {
        throw new Error(`报价第 ${index + 1} 行的数量必须大于零`)
      }
      return {
        id: nanoid(), quotationRowId: row.id, item,
        material: text(row.material, '材质', 500),
        process: text(row.process, '工艺', 500),
        size: text(row.size, '尺寸', 200),
        unitPriceFen: quoteAmountFen(row.unitPrice),
        quantity: row.quantity,
        totalFen: quoteLineTotalFen(row),
        production: { status: 'pending' },
        delivery: { contact, ...(dueOn ? { dueOn } : {}) }
      }
    })
    const order: CustomerOrder = {
      id: nanoid(), customerId: customer.id, quotationId: quotation.id, projectId: quotation.projectId,
      projectName: text(quotation.header?.projectName, '项目名称', 300) || project.name,
      confirmedOn, createdAt, lines, receipts: [],
      totalFen: lines.reduce((sum, line) => checkedFen(sum + line.totalFen), 0)
    }
    return {
      state: {
        customers: data.customers.includes(customer) ? data.customers : [...data.customers, customer],
        orders: [...data.orders, order]
      },
      result: order
    }
  })
}

function editOrder(orderId: string, update: (order: CustomerOrder) => CustomerOrder): Promise<CustomerOrder> {
  return store.commitAccounting((data) => {
    const index = data.orders.findIndex((order) => order.id === orderId)
    if (index < 0) throw new Error('制作交付记录不存在')
    const order = update(data.orders[index])
    if (order === data.orders[index]) return { state: data, result: order }
    const orders = data.orders.slice()
    orders[index] = order
    return { state: { ...data, orders }, result: order }
  })
}

function updateLine(args: OrderLineUpdate): Promise<CustomerOrder> {
  return editOrder(args?.orderId, (order) => {
    const index = order.lines.findIndex((line) => line.id === args.lineId)
    if (index < 0) throw new Error('制作明细不存在')
    const item = text(args.item, '制作项目', 300)
    if (!item) throw new Error('请填写制作项目名称')
    if (!Object.hasOwn(productionNames, args.productionStatus)) throw new Error('制作状态无效')
    const deliveredOn = optionalDate(args.deliveredOn, '实际交付日期')
    const dueOn = optionalDate(args.dueOn, '交货日期', true)
    const lines = order.lines.slice()
    lines[index] = {
      ...lines[index], item,
      material: text(args.material, '材质', 500),
      process: text(args.process, '工艺', 500),
      production: { status: deliveredOn ? 'ready' : args.productionStatus },
      delivery: {
        contact: text(args.contact, '对接人', 120),
        ...(dueOn ? { dueOn } : {}),
        ...(deliveredOn ? { deliveredOn } : {})
      }
    }
    return { ...order, lines }
  })
}

function addReceipt(args: ReceiptInput): Promise<CustomerOrder> {
  return editOrder(args?.orderId, (order) => {
    if (!isValidFileId(args.id)) throw new Error('收款记录编号无效')
    const amountFen = receiptAmountFen(args.amount)
    const receivedOn = dateOf(args.receivedOn, '收款日期')
    const note = text(args.note, '备注', 500)
    const previous = order.receipts.find((receipt) => receipt.id === args.id)
    if (previous) {
      if (previous.amountFen === amountFen && previous.receivedOn === receivedOn && previous.note === note) return order
      throw new Error('该收款编号已使用，请刷新后再登记')
    }
    if (amountFen > order.totalFen - receivedFen(order)) throw new Error('收款金额超过本单未收金额')
    const receipt: OrderReceipt = { id: args.id, amountFen, receivedOn, note, recordedAt: Date.now() }
    return { ...order, receipts: [...order.receipts, receipt] }
  })
}

function reverseReceipt(args: { orderId: string; receiptId: string }): Promise<CustomerOrder> {
  return editOrder(args?.orderId, (order) => {
    const target = order.receipts.find((receipt) => receipt.id === args.receiptId)
    if (!target) throw new Error('收款记录不存在')
    if (target.reversedOn) return order
    const reversedOn = localDay()
    if (reversedOn < target.receivedOn) throw new Error('冲回日期不能早于原收款日期')
    const receipts = order.receipts.map((receipt) => receipt.id === target.id
      ? { ...receipt, reversedOn, reversedAt: Date.now() }
      : receipt)
    return { ...order, receipts }
  })
}

export function registerAccountingIpc(): void {
  handleIpc(CH.accountingList, () => ok(store.data.accounting))

  handleIpc(CH.accountingConfirm, async (_event, args: QuoteConfirmation) => {
    try { return ok(await confirmQuote(args)) } catch (err) { return fail(err) }
  })

  handleIpc(CH.accountingUpdateLine, async (_event, args: OrderLineUpdate) => {
    try { return ok(await updateLine(args)) } catch (err) { return fail(err) }
  })

  handleIpc(CH.accountingAddReceipt, async (_event, args: ReceiptInput) => {
    try { return ok(await addReceipt(args)) } catch (err) { return fail(err) }
  })

  handleIpc(CH.accountingReverseReceipt, async (_event, args: { orderId: string; receiptId: string }) => {
    try { return ok(await reverseReceipt(args)) } catch (err) { return fail(err) }
  })

  handleIpc(CH.accountingStatement, (_event, args: StatementQuery) => {
    try { return ok(customerStatement(store.data.accounting, args)) } catch (err) { return fail(err) }
  })

  const activeFiles = new Set<string>()
  handleIpc(CH.accountingExportStatement, async (event, args: StatementQuery) => {
    try {
      const statement = customerStatement(store.data.accounting, args)
      const win = BrowserWindow.fromWebContents(event.sender)
      if (!win) return fail('窗口不可用')
      const name = statement.customer.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 80)
      const selection = await dialog.showSaveDialog(win, {
        defaultPath: `${name}-${statement.month}-对账单.xlsx`,
        filters: [{ name: 'Excel', extensions: ['xlsx'] }]
      })
      if (selection.canceled || !selection.filePath) return ok(null)
      const target = selection.filePath
      const parent = dirname(target)
      const key = process.platform === 'win32' ? target.toLowerCase() : target
      if (extname(target).toLowerCase() !== '.xlsx') return fail('请选择 .xlsx 文件名')
      const dirError = validateOutputDir(parent)
      if (dirError) return fail(dirError)
      if (activeFiles.has(key)) return fail('该文件正在导出，请稍后重试')
      if (lstatSync(target, { throwIfNoEntry: false }) && !isUnlinkedPath(target, 'file')) {
        return fail('目标不是普通文件，请重新选择')
      }
      activeFiles.add(key)
      let staging: string | undefined
      try {
        staging = mkdtempSync(join(parent, '.lingxi-statement-'))
        const file = join(staging, 'statement.xlsx')
        await writeStatement(statement, file)
        if (!isUnlinkedPath(parent, 'directory') || !isUnlinkedPath(staging, 'directory') ||
            (lstatSync(target, { throwIfNoEntry: false }) && !isUnlinkedPath(target, 'file'))) {
          return fail('导出位置已变化，请重新选择')
        }
        renameSync(file, target)
        return ok(target)
      } finally {
        activeFiles.delete(key)
        if (staging && isUnlinkedPath(staging, 'directory')) rmSync(staging, { recursive: true, force: true })
      }
    } catch (err) {
      return fail(err)
    }
  })
}
