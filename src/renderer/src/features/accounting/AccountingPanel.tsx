import { useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Card, Col, Input, Row, Select, Space, Statistic, Table, Tabs, Tag, Typography, type TableColumnsType } from 'antd'
import { BankOutlined, ReloadOutlined } from '@ant-design/icons'
import { formatFen, receivedFen, type AccountingData, type CustomerOrder } from '@shared/accounting'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import OrderDrawer, { type OrderTab } from './OrderDrawer'
import MonthlyStatement from './MonthlyStatement'

const EMPTY: AccountingData = { customers: [], orders: [] }
type PaymentFilter = 'all' | 'unpaid' | 'paid'

function fulfillment(order: CustomerOrder): { text: string; color: string } {
  const delivered = order.lines.filter((line) => line.delivery.deliveredOn).length
  if (delivered === order.lines.length) return { text: '已全部交付', color: 'success' }
  if (delivered) return { text: `已交付 ${delivered}/${order.lines.length}`, color: 'processing' }
  if (order.lines.every((line) => line.production.status === 'ready')) return { text: '待交付', color: 'warning' }
  if (order.lines.some((line) => line.production.status !== 'pending')) return { text: '制作中', color: 'processing' }
  return { text: '待制作', color: 'default' }
}

export default function AccountingPanel(): JSX.Element {
  const projectId = useAppStore(state => state.currentProjectId)
  const [onlyCurrent, setOnlyCurrent] = useState(false)
  const target = useAppStore((state) => state.accountingOrderId)
  const goToQuotation = useAppStore((state) => state.setFeature)
  const [data, setData] = useState<AccountingData>(EMPTY)
  const [loading, setLoading] = useState(true)
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState('')
  const [customerId, setCustomerId] = useState<string>()
  const [filter, setFilter] = useState<PaymentFilter>('all')
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<{ id: string; tab: OrderTab }>()
  const handledTarget = useRef<string>()

  useEffect(() => {
    let active = true
    setLoading(true)
    setError('')
    api.accounting.list().then((response) => {
      if (!active) return
      if (response.ok && response.data) setData(response.data)
      else setError(response.error || '读取客户对账记录失败')
    }).catch(() => { if (active) setError('读取客户对账记录失败') })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [attempt])

  useEffect(() => {
    if (!target || loading || handledTarget.current === target) return
    const order = data.orders.find((entry) => entry.id === target)
    if (!order) return
    handledTarget.current = target
    setOnlyCurrent(order.projectId === projectId)
    setCustomerId(order.customerId)
    setSelected({ id: target, tab: 'production' })
  }, [target, loading, data.orders, projectId])

  const customerMap = useMemo(() => new Map(data.customers.map((customer) => [customer.id, customer])), [data.customers])
  const searchTerm = search.trim().toLowerCase()
  const orders = useMemo(() => data.orders.filter((order) => {
    if (onlyCurrent && order.projectId !== projectId) return false
    if (customerId && customerId !== order.customerId) return false
    if (filter !== 'all' && (order.totalFen > receivedFen(order)) !== (filter === 'unpaid')) return false
    if (!searchTerm) return true
    return [order.projectName, customerMap.get(order.customerId)?.name ?? '',
      ...order.lines.flatMap((line) => [line.item, line.delivery.contact])]
      .some((value) => value.toLowerCase().includes(searchTerm))
  }).sort((left, right) => right.confirmedOn.localeCompare(left.confirmedOn) || right.createdAt - left.createdAt),
  [data.orders, customerId, filter, searchTerm, customerMap, onlyCurrent, projectId])
  const totals = orders.reduce((sum, order) => ({ charge: sum.charge + order.totalFen, received: sum.received + receivedFen(order) }),
    { charge: 0, received: 0 })
  const activeOrder = selected && data.orders.find((order) => order.id === selected.id)

  const columns: TableColumnsType<CustomerOrder> = [
    { title: '客户 / 项目', width: 175, render: (_, order) => (
      <Space direction="vertical" size={1}>
        <Typography.Text strong>{order.projectName}</Typography.Text>
        <Typography.Text type="secondary">{customerMap.get(order.customerId)?.name}</Typography.Text>
      </Space>
    ) },
    { title: '确认日期', dataIndex: 'confirmedOn', width: 115 },
    { title: '制作与交付', width: 130, render: (_, order) => {
      const state = fulfillment(order)
      return <Tag color={state.color}>{state.text}</Tag>
    } },
    { title: '应收', dataIndex: 'totalFen', width: 115, align: 'right', render: formatFen },
    { title: '已收', width: 115, align: 'right', render: (_, order) => formatFen(receivedFen(order)) },
    { title: '未收', width: 120, align: 'right', render: (_, order) => (
      <Typography.Text strong type={order.totalFen > receivedFen(order) ? 'warning' : 'secondary'}>
        {formatFen(order.totalFen - receivedFen(order))}
      </Typography.Text>
    ) },
    { title: '操作', width: 150, fixed: 'right', render: (_, order) => (
      <Space size={0}>
        <Button type="link" size="small" onClick={() => setSelected({ id: order.id, tab: 'production' })}>查看</Button>
        <Button type="link" size="small" onClick={() => setSelected({ id: order.id, tab: 'receipts' })}>收款记录</Button>
      </Space>
    ) }
  ]

  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <Card size="small">
        <Space style={{ width: '100%', justifyContent: 'space-between' }} wrap>
          <Space size={10}>
            <BankOutlined style={{ fontSize: 22 }} />
            <div>
              <Typography.Title level={4} style={{ margin: 0 }}>客户对账</Typography.Title>
              <Typography.Text type="secondary">跨项目查看制作、交付与收款</Typography.Text>
            </div>
          </Space>
          <Button icon={<ReloadOutlined />} loading={loading} onClick={() => setAttempt((value) => value + 1)}>刷新</Button>
        </Space>
      </Card>
      {error && <Alert type="error" message={error} showIcon />}
      <Tabs defaultActiveKey="orders" items={[
        {
          key: 'orders', label: '制作与交付',
          children: (
            <Space direction="vertical" size={14} style={{ width: '100%' }}>
              <Card size="small">
                <Row gutter={[16, 12]}>
                  <Col xs={24} sm={8}><Statistic title="应收" prefix="¥" precision={2} value={totals.charge / 100} /></Col>
                  <Col xs={24} sm={8}><Statistic title="已收" prefix="¥" precision={2} value={totals.received / 100} /></Col>
                  <Col xs={24} sm={8}><Statistic title="未收" prefix="¥" precision={2} value={(totals.charge - totals.received) / 100} /></Col>
                </Row>
              </Card>
              <Space wrap size={[10, 8]}>
                <Select aria-label="订单项目范围" value={onlyCurrent ? 'current' : 'all'}
                  onChange={v => setOnlyCurrent(v === 'current')} style={{ width: 125 }}
                  options={[{ value: 'all', label: '全部项目' }, { value: 'current', label: '本项目', disabled: !projectId }]} />
                <Select showSearch allowClear optionFilterProp="label" aria-label="客户筛选" placeholder="全部客户"
                  value={customerId} onChange={setCustomerId} style={{ width: 185 }}
                  options={data.customers.map((customer) => ({ value: customer.id, label: customer.name }))} />
                <Select aria-label="收款状态" value={filter} onChange={setFilter} style={{ width: 125 }}
                  options={[{ value: 'all', label: '全部收款状态' }, { value: 'unpaid', label: '有未收款' }, { value: 'paid', label: '已收清' }]} />
                <Input.Search allowClear aria-label="搜索制作交付记录" placeholder="搜索客户、项目或对接人"
                  value={search} onChange={(event) => setSearch(event.target.value)} style={{ width: 230 }} />
              </Space>
              <Table size="middle" rowKey="id" loading={loading} columns={columns} dataSource={orders}
                pagination={{ pageSize: 15, showSizeChanger: true }} scroll={{ x: 920 }}
                locale={{ emptyText: data.orders.length ? '没有符合筛选条件的记录' : '确认报价后自动生成制作与交付记录' }} />
              {!loading && !data.orders.length && <Button onClick={() => goToQuotation('quotation')}>前往报价单</Button>}
            </Space>
          )
        },
        { key: 'statement', label: '月度对账', children: <MonthlyStatement data={data} /> }
      ]} />
      {activeOrder && selected && <OrderDrawer key={activeOrder.id} order={activeOrder}
        customer={customerMap.get(activeOrder.customerId)} initialTab={selected.tab} onClose={() => setSelected(undefined)}
        onChange={(order) => setData((current) => ({
          ...current, orders: current.orders.map((entry) => entry.id === order.id ? order : entry)
        }))} />}
    </Space>
  )
}
