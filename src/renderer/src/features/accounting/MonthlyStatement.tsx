import { useEffect, useState } from 'react'
import { App, Alert, Button, Card, Descriptions, Empty, Input, Select, Space, Table, Tabs, Typography, type TableColumnsType } from 'antd'
import { FileExcelOutlined, FolderOpenOutlined } from '@ant-design/icons'
import { formatFen, localDay, validMonth, type AccountingData, type CustomerStatement, type StatementActivity, type StatementOrder } from '@shared/accounting'
import { api } from '@/api'

const activityNames = { charge: '新增应收', receipt: '收款', reversal: '收款冲回' }
const currencyColumn = (title: string, dataIndex: string) => ({
  title, dataIndex, width: 132, align: 'right' as const, render: formatFen
})
const activityColumns: TableColumnsType<StatementActivity> = [
  { title: '日期', dataIndex: 'date', width: 120 },
  { title: '类型', dataIndex: 'type', width: 110, render: (_, row) => activityNames[row.type] },
  { title: '项目', dataIndex: 'projectName', width: 170 },
  { title: '说明', dataIndex: 'description' },
  currencyColumn('新增应收', 'chargeFen'), currencyColumn('净收款', 'receiptFen'), currencyColumn('余额', 'balanceFen')
]
const orderColumns: TableColumnsType<StatementOrder> = [
  { title: '项目', dataIndex: 'projectName', width: 165 },
  { title: '确认日', dataIndex: 'confirmedOn', width: 125 },
  currencyColumn('累计应收', 'chargeFen'), currencyColumn('累计净收款', 'receiptFen'), currencyColumn('月末余额', 'balanceFen')
]

export default function MonthlyStatement({ data }: { data: AccountingData }): JSX.Element {
  const { message } = App.useApp()
  const [customerId, setCustomerId] = useState<string>()
  const [month, setMonth] = useState(() => localDay().slice(0, 7))
  const [result, setResult] = useState<CustomerStatement>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [exporting, setExporting] = useState(false)
  const [lastPath, setLastPath] = useState<string>()
  const customer = customerId ?? (data.customers.length === 1 ? data.customers[0].id : undefined)

  useEffect(() => {
    let active = true
    setResult(undefined)
    setError('')
    setLastPath(undefined)
    if (!customer || !validMonth(month)) {
      setLoading(false)
      return
    }
    setLoading(true)
    api.accounting.statement({ customerId: customer, month }).then((response) => {
      if (!active) return
      if (response.ok && response.data) setResult(response.data)
      else setError(response.error || '计算对账单失败')
    }).catch(() => { if (active) setError('计算对账单失败') })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [customer, month, data])

  const exportExcel = async (): Promise<void> => {
    if (!customer || !validMonth(month)) return
    setExporting(true)
    try {
      const response = await api.accounting.exportStatement({ customerId: customer, month })
      if (!response.ok) message.error(response.error || '导出对账单失败')
      else if (response.data) {
        setLastPath(response.data)
        message.success('已导出 Excel 对账单')
      }
    } catch {
      message.error('导出对账单失败')
    } finally {
      setExporting(false)
    }
  }

  const openExcel = async (path: string): Promise<void> => {
    try {
      const response = await api.common.openPath(path)
      if (!response.ok) message.error(response.error || '打开对账单失败')
      else if (response.data) message.error(response.data)
    } catch {
      message.error('打开对账单失败')
    }
  }

  const shown = result?.customer.id === customer && result?.month === month ? result : undefined
  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <Card size="small">
        <Space wrap size={[16, 10]}>
          <Space>
            <Typography.Text>客户</Typography.Text>
            <Select showSearch optionFilterProp="label" aria-label="对账客户" placeholder="选择客户" value={customer}
              disabled={exporting} style={{ width: 205 }} onChange={setCustomerId}
              options={data.customers.map((entry) => ({ value: entry.id, label: entry.name }))} />
          </Space>
          <Space>
            <Typography.Text>账期</Typography.Text>
            <Input aria-label="对账月份" type="month" value={month} disabled={exporting} style={{ width: 165 }}
              onChange={(event) => setMonth(event.target.value)} />
          </Space>
          <Button type="primary" icon={<FileExcelOutlined />} loading={exporting}
            disabled={!shown || loading} onClick={() => void exportExcel()}>
            导出 Excel 对账单
          </Button>
        </Space>
      </Card>
      {lastPath && (
        <Alert closable onClose={() => setLastPath(undefined)} type="success" showIcon
          message="对账单已导出" description={<Typography.Text copyable>{lastPath}</Typography.Text>}
          action={<Button icon={<FolderOpenOutlined />} onClick={() => void openExcel(lastPath)}>打开 Excel</Button>} />
      )}
      {error && <Alert type="error" message={error} showIcon />}
      {loading && <Typography.Text type="secondary">正在计算对账数据…</Typography.Text>}
      {!shown && !loading && !error && (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={data.customers.length ? '选择客户和月份查看对账单' : '确认首份报价后可按客户对账'} />
      )}
      {shown && (
        <Card size="small" title={`${shown.customer.name} · ${shown.month}`}>
          <Descriptions bordered size="small" column={{ xs: 2, sm: 4 }}>
            <Descriptions.Item label="期初未收">{formatFen(shown.openingFen)}</Descriptions.Item>
            <Descriptions.Item label="本月新增应收">{formatFen(shown.chargesFen)}</Descriptions.Item>
            <Descriptions.Item label="本月净收款">{formatFen(shown.receiptsFen)}</Descriptions.Item>
            <Descriptions.Item label="期末未收"><Typography.Text strong>{formatFen(shown.closingFen)}</Typography.Text></Descriptions.Item>
          </Descriptions>
          <Typography.Paragraph type="secondary" style={{ margin: '12px 0 0' }}>
            应收按确认日入账，收款按实际到账日入账。净收款扣除本月冲回，负余额表示预收。
          </Typography.Paragraph>
          <Tabs defaultActiveKey="activity" items={[
            { key: 'activity', label: '本月流水', children: <Table size="small" columns={activityColumns}
              rowKey="id" dataSource={shown.activities} pagination={{ pageSize: 15 }}
              scroll={{ x: 925 }} locale={{ emptyText: '本月没有应收或收款记录' }} /> },
            { key: 'orders', label: '月末订单余额', children: <Table size="small" columns={orderColumns}
              rowKey="orderId" dataSource={shown.orders} pagination={{ pageSize: 15 }}
              scroll={{ x: 685 }} locale={{ emptyText: '没有需要列示的订单' }} /> }
          ]} />
        </Card>
      )}
    </Space>
  )
}
