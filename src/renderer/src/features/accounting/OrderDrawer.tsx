import { useState } from 'react'
import { Alert, App, Button, Col, Descriptions, Drawer, Form, Input, Modal, Popconfirm, Row, Select, Space, Table, Tabs, Tag, Typography, theme, type TableColumnsType } from 'antd'
import { EditOutlined, PlusOutlined } from '@ant-design/icons'
import {
  formatFen, localDay, productionNames, receivedFen,
  type Customer, type CustomerOrder, type OrderLine, type OrderLineUpdate, type OrderReceipt
} from '@shared/accounting'
import { api } from '@/api'

export type OrderTab = 'production' | 'receipts'

type Props = {
  order: CustomerOrder
  customer?: Customer
  initialTab: OrderTab
  onClose: () => void
  onChange: (order: CustomerOrder) => void
}
type LineFields = Omit<OrderLineUpdate, 'orderId' | 'lineId'>
type ReceiptFields = { amount: string; receivedOn: string; note?: string }

const dash = '—'

export default function OrderDrawer({ order, customer, initialTab, onClose, onChange }: Props): JSX.Element {
  const { message } = App.useApp()
  const { token } = theme.useToken()
  const editorLayer = token.zIndexPopupBase + 100
  const [tab, setTab] = useState<OrderTab>(initialTab)
  const [edit, setEdit] = useState<OrderLine>()
  const [receiptId, setReceiptId] = useState<string>()
  const [reversing, setReversing] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [lineForm] = Form.useForm<LineFields>()
  const [receiptForm] = Form.useForm<ReceiptFields>()
  const received = receivedFen(order)
  const balance = order.totalFen - received

  const editLine = (line: OrderLine): void => {
    setError('')
    lineForm.setFieldsValue({
      item: line.item, material: line.material, process: line.process,
      productionStatus: line.production.status, dueOn: line.delivery.dueOn || '',
      deliveredOn: line.delivery.deliveredOn || '', contact: line.delivery.contact
    })
    setEdit(line)
  }

  const saveLine = async (values: LineFields): Promise<void> => {
    if (!edit) return
    setBusy(true)
    setError('')
    try {
      const result = await api.accounting.updateLine({ ...values, orderId: order.id, lineId: edit.id })
      if (!result.ok || !result.data) {
        setError(result.error || '保存制作交付记录失败')
        return
      }
      onChange(result.data)
      setEdit(undefined)
      message.success('制作交付记录已保存')
    } catch {
      setError('保存制作交付记录失败')
    } finally {
      setBusy(false)
    }
  }

  const startReceipt = (): void => {
    setError('')
    receiptForm.resetFields()
    receiptForm.setFieldValue('receivedOn', localDay())
    setReceiptId(crypto.randomUUID())
  }

  const saveReceipt = async (values: ReceiptFields): Promise<void> => {
    if (!receiptId) return
    setBusy(true)
    setError('')
    try {
      const result = await api.accounting.addReceipt({ ...values, id: receiptId, orderId: order.id })
      if (!result.ok || !result.data) {
        setError(result.error || '收款登记失败')
        return
      }
      onChange(result.data)
      setReceiptId(undefined)
      message.success('收款已登记')
    } catch {
      setError('收款登记失败')
    } finally {
      setBusy(false)
    }
  }

  const reverse = async (receipt: OrderReceipt): Promise<void> => {
    setReversing(receipt.id)
    try {
      const result = await api.accounting.reverseReceipt(order.id, receipt.id)
      if (!result.ok || !result.data) {
        message.error(result.error || '收款冲回失败')
        return
      }
      onChange(result.data)
      message.success('已记录收款冲回')
    } catch {
      message.error('收款冲回失败')
    } finally {
      setReversing(undefined)
    }
  }

  const lineColumns: TableColumnsType<OrderLine> = [
    { title: '制作项目', dataIndex: 'item', width: 155, fixed: 'left' },
    { title: '材质', dataIndex: 'material', width: 125, render: (value) => value || dash },
    { title: '工艺', dataIndex: 'process', width: 125, render: (value) => value || dash },
    { title: '单价', dataIndex: 'unitPriceFen', align: 'right', width: 108, render: formatFen },
    { title: '数量', dataIndex: 'quantity', align: 'right', width: 74 },
    { title: '总价', dataIndex: 'totalFen', align: 'right', width: 112, render: formatFen },
    { title: '制作状态', width: 100, render: (_value, line) => (
      <Tag color={line.production.status === 'ready' ? 'success' : line.production.status === 'inProgress' ? 'processing' : 'default'}>
        {productionNames[line.production.status]}
      </Tag>
    ) },
    { title: '交货日期', width: 118, render: (_value, line) => line.delivery.dueOn || dash },
    { title: '实际交付', width: 120, render: (_value, line) => line.delivery.deliveredOn || '待交付' },
    { title: '对接人', width: 105, render: (_value, line) => line.delivery.contact || dash },
    { title: '操作', width: 82, fixed: 'right', render: (_value, line) => (
      <Button type="link" size="small" icon={<EditOutlined />} onClick={() => editLine(line)}>编辑</Button>
    ) }
  ]

  const receiptColumns: TableColumnsType<OrderReceipt> = [
    { title: '收款日期', dataIndex: 'receivedOn', width: 124 },
    { title: '金额', dataIndex: 'amountFen', align: 'right', width: 130, render: formatFen },
    { title: '备注', dataIndex: 'note', render: (value) => value || dash },
    { title: '状态', width: 146, render: (_value, receipt) => receipt.reversedOn
      ? <Tag color="default">{receipt.reversedOn} 已冲回</Tag>
      : <Tag color="success">已入账</Tag> },
    { title: '操作', width: 76, render: (_value, receipt) => receipt.reversedOn ? dash : (
      <Popconfirm title="冲回这笔收款？" description="原收款记录保留，冲回计入今天的对账流水。"
        okText="确认冲回" cancelText="取消" onConfirm={() => reverse(receipt)}>
        <Button type="link" size="small" danger disabled={!!reversing} loading={reversing === receipt.id}>冲回</Button>
      </Popconfirm>
    ) }
  ]

  return (
    <>
      <Drawer open title={order.projectName} width="min(1050px, 96vw)" onClose={onClose}
        extra={<Typography.Text type="secondary">{customer?.name}</Typography.Text>}>
        <Descriptions bordered size="small" column={{ xs: 2, sm: 4 }}>
          <Descriptions.Item label="应收">{formatFen(order.totalFen)}</Descriptions.Item>
          <Descriptions.Item label="已收">{formatFen(received)}</Descriptions.Item>
          <Descriptions.Item label="未收"><Typography.Text strong>{formatFen(balance)}</Typography.Text></Descriptions.Item>
          <Descriptions.Item label="确认日期">{order.confirmedOn}</Descriptions.Item>
        </Descriptions>
        <Tabs activeKey={tab} onChange={(value) => setTab(value as OrderTab)} style={{ marginTop: 12 }}
          items={[
            {
              key: 'production', label: '制作与交付',
              children: <Table size="small" rowKey="id" columns={lineColumns} dataSource={order.lines}
                pagination={false} scroll={{ x: 1250 }} />
            },
            {
              key: 'receipts', label: `收款记录（${order.receipts.length}）`,
              children: (
                <Space direction="vertical" size={16} style={{ width: '100%' }}>
                  <Button type="primary" icon={<PlusOutlined />} disabled={balance <= 0} onClick={startReceipt}>
                    登记收款
                  </Button>
                  <Table size="small" rowKey="id" columns={receiptColumns}
                    dataSource={[...order.receipts].sort((a, b) => b.receivedOn.localeCompare(a.receivedOn) || b.recordedAt - a.recordedAt)}
                    pagination={false} scroll={{ x: 600 }} locale={{ emptyText: '暂无收款记录' }} />
                </Space>
              )
            }
          ]} />
      </Drawer>
      <Modal zIndex={editorLayer} open={!!edit} title="编辑制作与交付" forceRender okText="保存"
        onOk={() => lineForm.submit()} confirmLoading={busy} closable={!busy}
        onCancel={() => { if (!busy) setEdit(undefined) }} cancelButtonProps={{ disabled: busy }} maskClosable={false}>
        {error && edit && <Alert showIcon type="error" message={error} style={{ marginBottom: 12 }} />}
        <Form layout="vertical" form={lineForm} onFinish={saveLine}>
          <Form.Item name="item" label="制作项目" rules={[{ required: true, whitespace: true, message: '请填写制作项目' }]}>
            <Input maxLength={300} />
          </Form.Item>
          <Row gutter={12}>
            <Col span={12}><Form.Item name="material" label="材质"><Input maxLength={500} /></Form.Item></Col>
            <Col span={12}><Form.Item name="process" label="工艺"><Input maxLength={500} /></Form.Item></Col>
            <Col span={12}>
              <Form.Item name="productionStatus" label="制作状态">
                <Select options={Object.entries(productionNames).map(([value, label]) => ({ value, label }))} />
              </Form.Item>
            </Col>
            <Col span={12}><Form.Item name="contact" label="对接人"><Input maxLength={120} /></Form.Item></Col>
            <Col span={12}><Form.Item name="dueOn" label="约定交货日期"><Input type="date" /></Form.Item></Col>
            <Col span={12}><Form.Item name="deliveredOn" label="实际交付日期"><Input type="date" max={localDay()} /></Form.Item></Col>
          </Row>
        </Form>
      </Modal>
      <Modal zIndex={editorLayer} open={!!receiptId} title="登记本次收款" forceRender okText="登记"
        onOk={() => receiptForm.submit()} confirmLoading={busy} closable={!busy} maskClosable={false}
        onCancel={() => { if (!busy) setReceiptId(undefined) }} cancelButtonProps={{ disabled: busy }}>
        <Typography.Paragraph>本单当前未收 {formatFen(balance)}</Typography.Paragraph>
        {error && receiptId && <Alert showIcon type="error" message={error} style={{ marginBottom: 12 }} />}
        <Form layout="vertical" form={receiptForm} onFinish={saveReceipt}>
          <Form.Item name="amount" label="本次实收（元）"
            rules={[{ required: true, message: '请填写实收金额' },
              { pattern: /^\d+(\.\d{1,2})?$/, message: '金额最多保留两位小数' }]}>
            <Input inputMode="decimal" placeholder="0.00" maxLength={16} />
          </Form.Item>
          <Form.Item name="receivedOn" label="实际收款日期" rules={[{ required: true, message: '请选择收款日期' }]}>
            <Input type="date" max={localDay()} />
          </Form.Item>
          <Form.Item name="note" label="备注" style={{ marginBottom: 0 }}>
            <Input.TextArea rows={2} maxLength={500} placeholder="例如订金或尾款" />
          </Form.Item>
        </Form>
      </Modal>
    </>
  )
}
