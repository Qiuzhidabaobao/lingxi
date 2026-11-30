import { useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import {
  Button,
  ColorPicker,
  Divider,
  Modal,
  Radio,
  Slider,
  Space,
  Typography,
  message
} from 'antd'
import { DeleteOutlined, FolderOpenOutlined, PictureOutlined, ReloadOutlined } from '@ant-design/icons'
import { contrastTextFor, useAppearanceStore } from './store'
import type { OverlayMode, SidebarTextMode } from './store'

interface AppearanceModalProps {
  open: boolean
  onClose: () => void
}

/** 外观自定义弹窗：所有改动实时写入 store */
export default function AppearanceModal({ open, onClose }: AppearanceModalProps): JSX.Element {
  const {
    bgImage,
    bgImageOpacity,
    overlay,
    overlayColor,
    sidebarColor,
    sidebarTextMode,
    sidebarTextColor,
    selectBorderColor,
    contentBgColor,
    setBgImage,
    setBgImageOpacity,
    setOverlay,
    setOverlayColor,
    setSidebarColor,
    setSidebarTextMode,
    setSidebarTextColor,
    setSelectBorderColor,
    setContentBgColor,
    reset
  } = useAppearanceStore()

  const fileInputRef = useRef<HTMLInputElement>(null)
  const [reading, setReading] = useState(false)

  const autoTextColor = contrastTextFor(sidebarColor)
  const opacityPercent = Math.round(bgImageOpacity * 100)

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0]
    // 清空 value，保证连续选择同一张图片也能触发 change
    event.target.value = ''
    if (!file) return
    if (!file.type.startsWith('image/')) {
      message.error('请选择图片文件')
      return
    }
    setReading(true)
    const reader = new FileReader()
    reader.onload = () => {
      setReading(false)
      if (typeof reader.result === 'string') {
        setBgImage(reader.result)
        message.success('背景图已更新')
      } else {
        message.error('读取背景图失败')
      }
    }
    reader.onerror = () => {
      setReading(false)
      message.error('读取背景图失败')
    }
    reader.readAsDataURL(file)
  }

  const handleReset = (): void => {
    reset()
    message.success('已恢复默认外观设置')
  }

  return (
    <Modal
      title="外观自定义"
      open={open}
      onCancel={onClose}
      width={600}
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <Button icon={<ReloadOutlined />} onClick={handleReset}>
            恢复默认
          </Button>
          <Button type="primary" onClick={onClose}>
            完成
          </Button>
        </div>
      }
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        {/* 背景图 */}
        <div>
          <Typography.Text strong>背景图</Typography.Text>
          <div style={{ marginTop: 8 }}>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              style={{ display: 'none' }}
              onChange={handleFileChange}
            />
            <Space wrap>
              <Button
                icon={<PictureOutlined />}
                loading={reading}
                onClick={() => fileInputRef.current?.click()}
              >
                选择图片
              </Button>
              <Button
                icon={<DeleteOutlined />}
                danger
                disabled={!bgImage}
                onClick={() => {
                  setBgImage(null)
                  message.success('已清除背景图')
                }}
              >
                清除背景
              </Button>
              <Typography.Text type="secondary">
                {bgImage ? '已设置自定义背景图' : '当前未设置背景图'}
              </Typography.Text>
            </Space>
          </div>
          <div style={{ marginTop: 12 }}>
            <Typography.Text>背景透明度：{opacityPercent}%</Typography.Text>
            <Slider
              min={0}
              max={100}
              value={opacityPercent}
              tooltip={{ formatter: (value) => `${value ?? 0}%` }}
              onChange={(value) => setBgImageOpacity(value / 100)}
            />
          </div>
        </div>

        <Divider style={{ margin: '4px 0' }} />

        {/* 叠加层 */}
        <div>
          <Typography.Text strong>透明度不足 100% 时</Typography.Text>
          <div style={{ marginTop: 8 }}>
            <Radio.Group
              value={overlay}
              onChange={(event) => setOverlay(event.target.value as OverlayMode)}
            >
              <Radio value="none">保持半透明</Radio>
              <Radio value="color">叠一层颜色</Radio>
            </Radio.Group>
          </div>
          {overlay === 'color' && (
            <div style={{ marginTop: 8 }}>
              <Space wrap>
                <Typography.Text type="secondary">叠加颜色</Typography.Text>
                <ColorPicker
                  value={overlayColor}
                  disabledAlpha
                  showText
                  onChange={(color) => setOverlayColor(color.toHexString())}
                />
                <Typography.Text type="secondary">
                  叠加层不透明度：{100 - opacityPercent}%（随背景透明度自动联动）
                </Typography.Text>
              </Space>
            </div>
          )}
        </div>

        <Divider style={{ margin: '4px 0' }} />

        {/* 主界面背景色 */}
        <div>
          <Typography.Text strong>主界面背景色</Typography.Text>
          <div style={{ marginTop: 8 }}>
            <Space wrap>
              <ColorPicker
                value={contentBgColor}
                disabledAlpha
                showText
                onChange={(color) => setContentBgColor(color.toHexString())}
              />
              <Typography.Text type="secondary">
                默认纯白色 #ffffff，仅在没有设置背景图时生效
              </Typography.Text>
            </Space>
          </div>
        </div>

        <Divider style={{ margin: '4px 0' }} />

        {/* 左侧栏颜色 */}
        <div>
          <Typography.Text strong>左侧栏颜色</Typography.Text>
          <div style={{ marginTop: 8 }}>
            <Space wrap>
              <ColorPicker
                value={sidebarColor}
                disabledAlpha
                showText
                onChange={(color) => setSidebarColor(color.toHexString())}
              />
              <Typography.Text type="secondary">
                自动对比文字色：
                <Typography.Text code>{autoTextColor}</Typography.Text>
              </Typography.Text>
            </Space>
          </div>
          <div
            style={{
              marginTop: 8,
              padding: '10px 12px',
              borderRadius: 6,
              background: sidebarColor,
              display: 'flex',
              alignItems: 'center',
              gap: 8
            }}
          >
            <FolderOpenOutlined style={{ color: autoTextColor }} />
            <span style={{ color: autoTextColor, fontWeight: 600 }}>
              设计文件管理 · 自动对比文字预览
            </span>
          </div>
        </div>

        {/* 左侧栏文字 */}
        <div>
          <Typography.Text strong>左侧栏文字</Typography.Text>
          <div style={{ marginTop: 8 }}>
            <Radio.Group
              value={sidebarTextMode}
              onChange={(event) => setSidebarTextMode(event.target.value as SidebarTextMode)}
            >
              <Radio value="auto">自动对比</Radio>
              <Radio value="custom">自定义</Radio>
            </Radio.Group>
          </div>
          {sidebarTextMode === 'custom' && (
            <div style={{ marginTop: 8 }}>
              <Space wrap>
                <Typography.Text type="secondary">文字颜色</Typography.Text>
                <ColorPicker
                  value={sidebarTextColor}
                  disabledAlpha
                  showText
                  onChange={(color) => setSidebarTextColor(color.toHexString())}
                />
              </Space>
            </div>
          )}
        </div>

        <Divider style={{ margin: '4px 0' }} />

        {/* 项目选择框边框 */}
        <div>
          <Typography.Text strong>项目选择框边框</Typography.Text>
          <div style={{ marginTop: 8 }}>
            <Space wrap>
              <ColorPicker
                value={selectBorderColor}
                disabledAlpha
                showText
                onChange={(color) => setSelectBorderColor(color.toHexString())}
              />
              <Typography.Text type="secondary">
                选择框背景保持白色，仅边框使用该颜色
              </Typography.Text>
            </Space>
          </div>
        </div>
      </Space>
    </Modal>
  )
}
