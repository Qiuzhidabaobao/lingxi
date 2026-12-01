export interface Customer {
  id: string
  name: string
  createdAt: number
}

export type ProductionStatus = 'pending' | 'inProgress' | 'ready'

export interface OrderLine {
  id: string
  quotationRowId: string
  item: string
  material: string
  process: string
  size: string
  unitPriceFen: number
  quantity: number
  totalFen: number
  production: { status: ProductionStatus }
  delivery: { dueOn?: string; deliveredOn?: string; contact: string }
}

export interface OrderReceipt {
  id: string
  amountFen: number
  receivedOn: string
  note: string
  recordedAt: number
  /** 作废作为冲回发生日，既往月份的原始入账仍可追溯。 */
  reversedOn?: string
  reversedAt?: number
}

export interface CustomerOrder {
  id: string
  customerId: string
  quotationId: string
  projectId: string
  projectName: string
  confirmedOn: string
  createdAt: number
  totalFen: number
  lines: OrderLine[]
  receipts: OrderReceipt[]
}

export interface AccountingData {
  customers: Customer[]
  orders: CustomerOrder[]
}

export interface QuoteConfirmation {
  quotationId: string
  quotationUpdatedAt: number
  customerId?: string
  customerName?: string
  confirmedOn: string
  dueOn?: string
  contact?: string
}

export interface OrderLineUpdate {
  orderId: string
  lineId: string
  item: string
  material: string
  process: string
  productionStatus: ProductionStatus
  dueOn?: string
  deliveredOn?: string
  contact: string
}

export interface ReceiptInput {
  id: string
  orderId: string
  amount: string
  receivedOn: string
  note?: string
}

export interface StatementQuery {
  customerId: string
  month: string
}

export interface StatementActivity {
  id: string
  date: string
  type: 'charge' | 'receipt' | 'reversal'
  orderId: string
  projectName: string
  description: string
  chargeFen: number
  receiptFen: number
  balanceFen: number
}

export interface StatementOrder {
  orderId: string
  projectName: string
  confirmedOn: string
  chargeFen: number
  receiptFen: number
  balanceFen: number
  lines: OrderLine[]
}

export interface CustomerStatement {
  customer: Customer
  month: string
  openingFen: number
  chargesFen: number
  receiptsFen: number
  closingFen: number
  activities: StatementActivity[]
  orders: StatementOrder[]
}

export const productionNames: Record<ProductionStatus, string> = {
  pending: '待制作',
  inProgress: '制作中',
  ready: '已制作'
}

const MAX_FEN = 999_999_999_999_999n
const currency = new Intl.NumberFormat('zh-CN', {
  style: 'currency',
  currency: 'CNY',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
})

export function formatFen(fen: number): string {
  return currency.format(fen / 100)
}

export function localDay(date = new Date()): string {
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function validDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const ms = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value
}

export function validMonth(value: unknown): value is string {
  return typeof value === 'string' && /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(value)
}

function fraction(value: number): [bigint, bigint] {
  if (!Number.isFinite(value) || value < 0) throw new Error('金额或数量必须是非负数字')
  const [coefficient, exponent = '0'] = String(value).split('e')
  const [integral, decimals = ''] = coefficient.split('.')
  const magnitude = BigInt(integral + decimals)
  const scale = decimals.length - Number(exponent)
  return scale < 0
    ? [magnitude * 10n ** BigInt(-scale), 1n]
    : [magnitude, 10n ** BigInt(scale)]
}

function roundedFen(numerator: bigint, denominator: bigint): number {
  const fen = (numerator * 100n + denominator / 2n) / denominator
  if (fen > MAX_FEN) throw new Error('金额超过可记账范围')
  return Number(fen)
}

export function quoteAmountFen(value: number): number {
  return roundedFen(...fraction(value))
}

export function quoteLineTotalFen(row: { unitPrice: number; quantity: number; totalPrice?: number }): number {
  if (row.totalPrice !== undefined) return quoteAmountFen(row.totalPrice)
  const [price, priceScale] = fraction(row.unitPrice)
  const [quantity, quantityScale] = fraction(row.quantity)
  return roundedFen(price * quantity, priceScale * quantityScale)
}

export function receiptAmountFen(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{1,13}(?:\.\d{1,2})?$/.test(value.trim())) {
    throw new Error('请输入有效收款金额，最多两位小数')
  }
  const [yuan, cents = ''] = value.trim().split('.')
  const fen = BigInt(yuan) * 100n + BigInt(cents.padEnd(2, '0'))
  if (fen <= 0n || fen > MAX_FEN) throw new Error('收款金额必须大于零且在可记账范围内')
  return Number(fen)
}

export function checkedFen(value: number): number {
  if (!Number.isSafeInteger(value) || BigInt(Math.abs(value)) > MAX_FEN) {
    throw new Error('合计金额超过可记账范围')
  }
  return value
}

export function receivedFen(order: CustomerOrder): number {
  return order.receipts.reduce((sum, receipt) => sum + (receipt.reversedOn ? 0 : receipt.amountFen), 0)
}
