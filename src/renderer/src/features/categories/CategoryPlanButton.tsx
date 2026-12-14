import { useEffect, useState } from 'react'
import { Alert, App, Button, Modal, Radio, Space, Spin, Typography } from 'antd'
import { PartitionOutlined } from '@ant-design/icons'
import { CATEGORY_MODES, type CategoryMode, type CategoryPlan } from '@shared/types'
import { api } from '@/api'

const options: Record<CategoryMode, [string, string]> = {
  folder: ['按一级文件夹', '沿用项目目录，根目录的文件不分类。'],
  mixed: ['文件夹优先', '保留一级文件夹分类，根目录的文件按类型补分。'],
  type: ['按文件类型', '忽略文件夹，自动分成 RAW 原片、图片文件、文档等。'],
  manual: ['暂停自动分类', '保持现有分类，今后扫描到的新文件留空。']
}

interface Props {
  projectId: string
  onApplied: () => void
  disabled?: boolean
}

export default function CategoryPlanButton({ projectId, onApplied, disabled }: Props): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button icon={<PartitionOutlined />} disabled={disabled} onClick={() => setOpen(true)}>
        自动分类
      </Button>
      {open && <PlanDialog key={projectId} projectId={projectId} onApplied={onApplied}
        close={() => setOpen(false)} />}
    </>
  )
}

function PlanDialog({ projectId, close, onApplied }: Props & { close: () => void }): JSX.Element {
  const { message } = App.useApp()
  const [mode, setMode] = useState<CategoryMode>()
  const [plan, setPlan] = useState<CategoryPlan>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const selected = mode ?? plan?.current
  const pending = !plan || selected !== plan.mode

  useEffect(() => {
    let active = true
    setError('')
    void api.categories.plan(projectId, mode).then(result => {
      if (!active) return
      if (result.ok && result.data) setPlan(result.data)
      else setError(result.error || '无法预览分类')
    }).catch(() => { if (active) setError('无法预览分类') })
    return () => { active = false }
  }, [projectId, mode])

  const save = async (): Promise<void> => {
    if (saving || pending || !plan || error) return
    setSaving(true)
    try {
      const result = await api.categories.plan(projectId, plan.mode, true)
      if (!result.ok || !result.data) {
        message.error(result.error || '保存方案失败')
        return
      }
      message.success(plan.mode === 'manual' ? '已暂停自动分类' : `已保存方案，更新了 ${result.data.changed} 个文件的分类`)
      close()
      onApplied()
    } catch {
      message.error('保存方案失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal open title="当前项目的自动分类" width={580}
      okText={selected === 'manual' ? '暂停自动分类' : '应用到当前和新增文件'}
      cancelText="取消" onCancel={close} onOk={() => void save()} confirmLoading={saving}
      closable={!saving} maskClosable={!saving} keyboard={!saving}
      cancelButtonProps={{ disabled: saving }}
      okButtonProps={{ disabled: pending || !!error || (plan?.current === selected && !plan?.changed) }}>
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        <Typography.Text type="secondary">
          只更新软件里的分类，不移动原文件。手动选择或清空的分类都会保留。
        </Typography.Text>
        <Radio.Group value={selected} disabled={saving} onChange={event => setMode(event.target.value)}>
          <Space direction="vertical" size={12}>
            {CATEGORY_MODES.map(key => (
              <Radio key={key} value={key}>
                <strong>{options[key][0]}</strong>
                {plan?.current === key && <Typography.Text type="secondary">（当前）</Typography.Text>}
                <div><Typography.Text type="secondary">{options[key][1]}</Typography.Text></div>
              </Radio>
            ))}
          </Space>
        </Radio.Group>
        {error ? <Alert type="warning" message={error} showIcon /> : pending || !plan ? <Spin /> :
          plan.mode !== 'manual' && (
            <div aria-live="polite" style={{ background: 'rgba(127,127,127,.07)', padding: 14, borderRadius: 8 }}>
              <strong>将更新 {plan.changed} 个文件，新增 {plan.created} 个分类</strong>
              <div style={{ marginBottom: plan.examples.length ? 8 : 0 }}>
                <Typography.Text type="secondary">
                  保留 {plan.manual} 个手动设置，跳过 {plan.offline} 个离线文件
                </Typography.Text>
              </div>
              {plan.examples.map(item => (
                <div key={item.path} style={{ display: 'flex', gap: 12, paddingBlock: 3 }}>
                  <Typography.Text ellipsis={{ tooltip: item.path }} style={{ flex: 1 }}>{item.path}</Typography.Text>
                  <Typography.Text style={{ maxWidth: '54%', overflowWrap: 'anywhere' }}>
                    {item.before} → {item.after}
                  </Typography.Text>
                </div>
              ))}
            </div>
          )}
      </Space>
    </Modal>
  )
}
