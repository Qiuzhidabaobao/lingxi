// 2026-12-03 · 1.0.0 首启向导：选择默认方向（品牌设计 / 摄影），写入设置后引导建项目。
import { useState } from 'react'
import { Modal, Radio, Space, Typography, Alert, Button } from 'antd'
import { BgColorsOutlined, CameraOutlined } from '@ant-design/icons'
import { api } from '@/api'
import type { Industry } from '@shared/industry'

interface FirstRunWizardProps {
  open: boolean
  /** 关闭 / 完成后调用；由 App 控制显隐。 */
  onClose: () => void
  /** 保存成功后回调（App 用来刷新设置与项目列表）。 */
  onDone?: (industry: Industry) => void
}

const OPTIONS: {
  value: Industry
  title: string
  desc: string
  icon: JSX.Element
}[] = [
  {
    value: 'brand',
    title: '品牌设计',
    desc: 'LOGO / VI / 画册 / 包装：品牌资产、链接图、印刷交付 CMYK 检查。',
    icon: <BgColorsOutlined style={{ fontSize: 28, color: '#1677ff' }} />
  },
  {
    value: 'photo',
    title: '摄影',
    desc: '写真 / 婚礼 / 儿童：拍摄场次、选片台、选片包往返、水印交付。',
    icon: <CameraOutlined style={{ fontSize: 28, color: '#13c2c2' }} />
  }
]

export default function FirstRunWizard({
  open,
  onClose,
  onDone
}: FirstRunWizardProps): JSX.Element {
  const [industry, setIndustry] = useState<Industry>('brand')
  const [saving, setSaving] = useState(false)

  const finish = async (): Promise<void> => {
    setSaving(true)
    try {
      const r = await api.settings.save({ defaultIndustry: industry, onboardingDone: true })
      if (!r.ok) {
        Modal.error({ title: '保存失败', content: r.error || '请稍后重试' })
        return
      }
      onDone?.(industry)
      onClose()
    } catch (e) {
      Modal.error({
        title: '保存失败',
        content: e instanceof Error ? e.message : '请稍后重试'
      })
    } finally {
      setSaving(false)
    }
  }

  const skip = async (): Promise<void> => {
    // 直接跳过也记录 onboardingDone，避免每次启动都弹；默认方向保持 brand。
    setSaving(true)
    try {
      await api.settings.save({ onboardingDone: true })
      onClose()
    } catch {
      onClose()
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      title="欢迎使用灵析管理"
      width={640}
      closable={false}
      maskClosable={false}
      keyboard={false}
      footer={
        <Space>
          <Button onClick={() => void skip()} disabled={saving}>
            跳过，先看看
          </Button>
          <Button type="primary" loading={saving} onClick={() => void finish()}>
            开始使用
          </Button>
        </Space>
      }
    >
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        <Typography.Text type="secondary">
          你主要做哪个方向？这会决定新建项目的默认行业；之后可在「设置 → 新建项目默认方向」
          或项目编辑里随时调整，两个方向的项目可以并存。
        </Typography.Text>

        <Radio.Group
          value={industry}
          onChange={(e) => setIndustry(e.target.value as Industry)}
          style={{ width: '100%' }}
        >
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            {OPTIONS.map((option) => (
              <Radio.Button
                key={option.value}
                value={option.value}
                style={{
                  width: '100%',
                  height: 'auto',
                  padding: '14px 16px',
                  textAlign: 'left',
                  lineHeight: 1.6
                }}
              >
                <Space align="start" size={14}>
                  {option.icon}
                  <Space direction="vertical" size={2}>
                    <Typography.Text strong>{option.title}</Typography.Text>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {option.desc}
                    </Typography.Text>
                  </Space>
                </Space>
              </Radio.Button>
            ))}
          </Space>
        </Radio.Group>

        <Alert
          type="info"
          showIcon
          message="两个都做？"
          description="选任意一个默认方向即可；新建项目时仍可单独选择，另一个方向的项目会出现在同一个项目列表里。"
        />
      </Space>
    </Modal>
  )
}
