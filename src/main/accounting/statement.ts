import ExcelJS from 'exceljs'
import {
  checkedFen, productionNames, validMonth, type AccountingData, type CustomerStatement,
  type StatementActivity, type StatementOrder, type StatementQuery
} from '@shared/accounting'

export function customerStatement(data: AccountingData, query: StatementQuery): CustomerStatement {
  if (!validMonth(query?.month)) throw new Error('请选择有效的对账月份')
  const customer = data.customers.find((entry) => entry.id === query.customerId)
  if (!customer) throw new Error('客户不存在')
  const { month } = query
  const start = `${month}-01`
  const activities: Array<Omit<StatementActivity, 'balanceFen'>> = []
  const orders: StatementOrder[] = []
  let openingFen = 0

  for (const order of data.orders) {
    if (order.customerId !== customer.id) continue
    const opening = activities.length
    const base = { orderId: order.id, projectName: order.projectName }
    const records: typeof activities = [{
      ...base, id: `${order.id}:charge`, date: order.confirmedOn, type: 'charge', description: '报价确认',
      chargeFen: order.totalFen, receiptFen: 0
    }]
    for (const receipt of order.receipts) {
      records.push({
        ...base, id: `${order.id}:${receipt.id}:receipt`, date: receipt.receivedOn, type: 'receipt', description: receipt.note || '收款',
        chargeFen: 0, receiptFen: receipt.amountFen
      })
      if (receipt.reversedOn) {
        records.push({
          ...base, id: `${order.id}:${receipt.id}:reversal`, date: receipt.reversedOn, type: 'reversal',
          description: receipt.note ? `收款冲回 · ${receipt.note}` : '收款冲回',
          chargeFen: 0, receiptFen: -receipt.amountFen
        })
      }
    }

    let orderCharges = 0
    let orderReceipts = 0
    for (const event of records) {
      if (event.date.slice(0, 7) > month) continue
      orderCharges += event.chargeFen
      orderReceipts += event.receiptFen
      if (event.date < start) {
        openingFen = checkedFen(openingFen + event.chargeFen - event.receiptFen)
      } else {
        activities.push(event)
      }
    }

    if (orderCharges !== orderReceipts || activities.length !== opening) {
      orders.push({
        orderId: order.id,
        projectName: order.projectName,
        confirmedOn: order.confirmedOn,
        chargeFen: orderCharges,
        receiptFen: orderReceipts,
        balanceFen: orderCharges - orderReceipts,
        lines: order.lines
      })
    }
  }

  const eventOrder = { charge: 0, receipt: 1, reversal: 2 }
  activities.sort((a, b) => a.date.localeCompare(b.date) || eventOrder[a.type] - eventOrder[b.type] ||
    a.orderId.localeCompare(b.orderId))
  orders.sort((a, b) => a.confirmedOn.localeCompare(b.confirmedOn) || a.orderId.localeCompare(b.orderId))
  let chargesFen = 0
  let receiptsFen = 0
  let closingFen = openingFen
  const withBalances = activities.map((activity) => {
    chargesFen = checkedFen(chargesFen + activity.chargeFen)
    receiptsFen = checkedFen(receiptsFen + activity.receiptFen)
    closingFen = checkedFen(closingFen + activity.chargeFen - activity.receiptFen)
    return { ...activity, balanceFen: closingFen }
  })
  return { customer, month, openingFen, chargesFen, receiptsFen, closingFen, activities: withBalances, orders }
}

const types = { charge: '新增应收', receipt: '收款', reversal: '收款冲回' }
const currency = '#,##0.00;[Red]-#,##0.00;0.00'

export async function writeStatement(statement: CustomerStatement, file: string): Promise<void> {
  const book = new ExcelJS.Workbook()
  book.creator = '灵析管理'
  const summary = book.addWorksheet('对账汇总')
  summary.columns = [{ width: 24 }, { width: 42 }]
  summary.addRows([
    ['客户月度对账单', statement.month],
    ['客户', statement.customer.name],
    ['期初未收（元）', statement.openingFen / 100],
    ['本月新增应收（元）', statement.chargesFen / 100],
    ['本月净收款（元）', statement.receiptsFen / 100],
    ['期末未收（元）', statement.closingFen / 100],
    ['对账口径', '应收以报价确认日入账。收款和冲回按实际日期入账。负余额表示预收。']
  ])
  for (let row = 3; row <= 6; row++) summary.getCell(row, 2).numFmt = currency

  function table(name: string, headers: string[], widths: number[], money: number[]): ExcelJS.Worksheet {
    const sheet = book.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] })
    sheet.columns = widths.map((width) => ({ width }))
    sheet.addRow(headers)
    for (const column of money) sheet.getColumn(column).numFmt = currency
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: headers.length } }
    return sheet
  }
  const activities = table('本月流水', ['日期', '类型', '项目', '说明', '应收（元）', '净收款（元）', '余额（元）'],
    [14, 15, 30, 36, 17, 17, 17], [5, 6, 7])
  for (const event of statement.activities) {
    activities.addRow([event.date, types[event.type], event.projectName, event.description,
      event.chargeFen / 100, event.receiptFen / 100, event.balanceFen / 100])
  }
  const orders = table('截至月末的订单余额', ['项目', '确认日期', '累计应收（元）', '累计净收款（元）', '月末余额（元）'],
    [36, 16, 21, 21, 20], [3, 4, 5])
  const lines = table('当前制作交付明细',
    ['项目', '制作项目', '材质', '工艺', '尺寸', '单价（元）', '数量', '总价（元）', '制作状态', '交货日期', '实际交付', '对接人'],
    [28, 28, 22, 22, 15, 15, 12, 17, 14, 15, 15, 18], [6, 8])
  for (const order of statement.orders) {
    orders.addRow([order.projectName, order.confirmedOn,
      order.chargeFen / 100, order.receiptFen / 100, order.balanceFen / 100])
    if (order.confirmedOn.slice(0, 7) > statement.month) continue
    for (const line of order.lines) {
      lines.addRow([order.projectName, line.item, line.material, line.process, line.size,
        line.unitPriceFen / 100, line.quantity, line.totalFen / 100,
        productionNames[line.production.status], line.delivery.dueOn ?? '',
        line.delivery.deliveredOn ?? '', line.delivery.contact])
    }
  }
  for (const sheet of book.worksheets) {
    const heading = sheet.getRow(1)
    heading.height = 26
    heading.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF234056' } }
      cell.alignment = { vertical: 'middle' }
    })
  }
  await book.xlsx.writeFile(file)
}
