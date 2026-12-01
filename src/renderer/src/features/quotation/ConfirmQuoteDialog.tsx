import { useEffect, useState } from 'react'
import { Alert, Form, Input, Modal, Select, Space, Typography, theme } from 'antd'
import { formatFen, localDay, quoteLineTotalFen, type Customer, type CustomerOrder, type QuoteConfirmation } from '@shared/accounting'
import type { Quotation } from '@shared/types'
import { api } from '@/api'

type Fields = Omit<QuoteConfirmation, 'quotationId' | 'quotationUpdatedAt'>

export default function ConfirmQuoteDialog({ quotation, onClose, onConfirmed }: {
  quotation: Quotation
  onClose: () => void
  onConfirmed: (order: CustomerOrder) => void
}): JSX.Element {
  const [form] = Form.useForm<Fields>()
  const { token } = theme.useToken()
  const selected = Form.useWatch('customerId', form)
  const [customers, setCustomers] = useState<Customer[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  let total = 0
  let priceError = ''
  try {
    total = quotation.rows.reduce((sum, row) => sum + quoteLineTotalFen(row), 0)
  } catch {
    priceError = '请核对报价明细的金额与数量'
  }

  useEffect(() => {
    let active = true
    api.accounting.list().then((result) => {
      if (!active) return
      if (result.ok && result.data) {
        setCustomers(result.data.customers)
        if (!result.data.customers.length) form.setFieldValue('customerId', 'new')
      } else setError(result.error || '读取客户失败')
    }).catch(() => { if (active) setError('读取客户失败') })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [form])

  const submit = async (values: Fields): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const result = await api.accounting.confirm({
        ...values,
        customerId: values.customerId === 'new' ? undefined : values.customerId,
        quotationId: quotation.id,
        quotationUpdatedAt: quotation.updatedAt
      })
      if (result.ok && result.data) onConfirmed(result.data)
      else setError(result.error || '报价确认失败')
    } catch {
      setError('报价确认失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal zIndex={token.zIndexPopupBase + 100} title="确认报价并生成制作交付记录" open onCancel={onClose} onOk={() => form.submit()}
      closable={!busy} maskClosable={false} keyboard={!busy} cancelButtonProps={{ disabled: busy }}
      okText="确认并生成" confirmLoading={busy} okButtonProps={{ disabled: loading || !!priceError }}>
      <Space direction="vertical" style={{ width: '100%' }} size={14}>
        <Typography.Text>
          <Typography.Text strong>{quotation.header.projectName || '当前项目'}</Typography.Text>
          {' · '}{quotation.rows.length} 项{' · '}{formatFen(total)}
        </Typography.Text>
        <Alert showIcon type="info" message="确认后锁定本份报价金额，每行自动建立一条制作与待交付记录。" />
        {(error || priceError) && <Alert showIcon type="error" message={error || priceError} />}
        <Form form={form} layout="vertical" initialValues={{ confirmedOn: localDay() }} onFinish={submit}>
          <Form.Item name="customerId" label="客户" rules={[{ required: true, message: '请选择客户' }]}>
            <Select showSearch loading={loading} optionFilterProp="label" placeholder="选择已有客户或新建"
              options={[
                ...customers.map((item) => ({ label: item.name, value: item.id })),
                { label: '新建客户', value: 'new' }
              ]} />
          </Form.Item>
          {selected === 'new' && (
            <Form.Item name="customerName" label="客户名称" preserve={false}
              rules={[{ required: true, whitespace: true, message: '请填写客户名称' }]}>
              <Input maxLength={120} autoComplete="off" />
            </Form.Item>
          )}
          <Form.Item name="confirmedOn" label="报价确认日"
            rules={[{ required: true, message: '请选择报价确认日' }]}>
            <Input type="date" max={localDay()} />
          </Form.Item>
          <Form.Item name="dueOn" label="默认交货日期">
            <Input type="date" />
          </Form.Item>
          <Form.Item name="contact" label="默认对接人" style={{ marginBottom: 0 }}>
            <Input maxLength={120} />
          </Form.Item>
        </Form>
      </Space>
    </Modal>
  )
}
