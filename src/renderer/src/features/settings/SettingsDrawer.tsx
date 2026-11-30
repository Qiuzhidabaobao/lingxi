import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import {
  Alert,
  Button,
  ColorPicker,
  Descriptions,
  Divider,
  Drawer,
  Empty,
  Modal,
  Radio,
  Slider,
  Space,
  Spin,
  Tabs,
  Tag,
  Typography,
  message
} from 'antd'
import {
  DeleteOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  PictureOutlined,
  ReloadOutlined
} from '@ant-design/icons'
import { contrastTextFor, useAppearanceStore } from '@/appearance/store'
import type { OverlayMode, SidebarTextMode } from '@/appearance/store'
import { api } from '@/api'
import type { StorageInfo } from '@shared/types'

interface SettingsDrawerProps {
  open: boolean
  onClose: () => void
}

type SettingsTab = 'appearance' | 'storage' | 'logs'

/** 右上角「设置」抽屉：外观 / 存储位置 / 日志 三个页签。 */
export default function SettingsDrawer({ open, onClose }: SettingsDrawerProps): JSX.Element {
  const {
    bgImage,
    bgImageOpacity,
    overlay,
    overlayColor,
    sidebarColor,
    sidebarTextMode,
    sidebarTextColor,
    selectBorderColor,
    setBgImage,
    setBgImageOpacity,
    setOverlay,
    setOverlayColor,
    setSidebarColor,
    setSidebarTextMode,
    setSidebarTextColor,
    setSelectBorderColor,
    reset
  } = useAppearanceStore()

  const [activeTab, setActiveTab] = useState<SettingsTab>('appearance')
  const [storage, setStorage] = useState<StorageInfo | null>(null)
  const [storageLoading, setStorageLoading] = useState(false)
  const [storageError, setStorageError] = useState<string | null>(null)
  const [choosing, setChoosing] = useState(false)
  const [migrating, setMigrating] = useState(false)
  const [openingLogs, setOpeningLogs] = useState(false)
  const [readingImage, setReadingImage] = useState(false)

  const fileInputRef = useRef<HTMLInputElement>(null)

  const autoTextColor = contrastTextFor(sidebarColor)
  const opacityPercent = Math.round(bgImageOpacity * 100)

  const loadStorage = useCallback(async (): Promise<void> => {
    setStorageLoading(true)
    setStorageError(null)
    try {
      const res = await api.storage.get()
      if (res.ok && res.data) {
        setStorage(res.data)
      } else {
        const error = res.error || '读取存储位置失败'
        setStorageError(error)
        message.error(error)
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : '读取存储位置失败'
      setStorageError(error)
      message.error(error)
    } finally {
      setStorageLoading(false)
    }
  }, [])

  // 每次切到「存储」页都重新读取，保证展示的是主进程最新状态
  useEffect(() => {
    if (open && activeTab === 'storage') void loadStorage()
  }, [open, activeTab, loadStorage])

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0]
    // 清空 value，保证连续选择同一张图片也能触发 change
    event.target.value = ''
    if (!file) return
    if (!file.type.startsWith('image/')) {
      message.error('请选择图片文件')
      return
    }
    setReadingImage(true)
    const reader = new FileReader()
    reader.onload = () => {
      setReadingImage(false)
      if (typeof reader.result === 'string') {
        setBgImage(reader.result)
        message.success('背景图已更新')
      } else {
        message.error('读取背景图失败')
      }
    }
    reader.onerror = () => {
      setReadingImage(false)
      message.error('读取背景图失败')
    }
    reader.readAsDataURL(file)
  }

  const handleResetAppearance = (): void => {
    reset()
    message.success('已恢复默认外观设置')
  }

  const migrateTo = async (dir: string): Promise<void> => {
    setMigrating(true)
    try {
      const res = await api.storage.set(dir)
      if (!res.ok) {
        message.error(res.error || '迁移数据失败')
        return
      }
      message.success('数据迁移完成，建议重启应用后继续使用')
      // 迁移成功后重新读取，展示主进程返回的最新目录状态
      await loadStorage()
    } catch (err) {
      message.error(err instanceof Error ? err.message : '迁移数据失败')
    } finally {
      setMigrating(false)
    }
  }

  const handleChooseStorage = async (): Promise<void> => {
    setChoosing(true)
    try {
      const res = await api.storage.choose()
      if (!res.ok) {
        message.error(res.error || '选择目录失败')
        return
      }
      const dir = res.data
      if (!dir) return
      if (storage && dir.trim().toLowerCase() === storage.dataDir.trim().toLowerCase()) {
        message.info('该目录已经是当前数据目录')
        return
      }
      Modal.confirm({
        title: '迁移到新位置',
        content: (
          <div>
            <p style={{ marginTop: 0 }}>
              将把现有数据迁移到新位置，可能需要几秒。迁移期间请勿关闭应用。
            </p>
            <Typography.Text type="secondary" style={{ wordBreak: 'break-all' }}>
              {dir}
            </Typography.Text>
          </div>
        ),
        okText: '开始迁移',
        cancelText: '取消',
        onOk: () => migrateTo(dir)
      })
    } catch (err) {
      message.error(err instanceof Error ? err.message : '选择目录失败')
    } finally {
      setChoosing(false)
    }
  }

  const handleOpenLogs = async (): Promise<void> => {
    setOpeningLogs(true)
    try {
      const res = await api.common.openLogs()
      if (res.ok) {
        message.success('已打开日志目录')
      } else {
        message.error(res.error || '打开日志目录失败')
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '打开日志目录失败')
    } finally {
      setOpeningLogs(false)
    }
  }

  const appearancePane = (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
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
              loading={readingImage}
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

      <Divider style={{ margin: '2px 0' }} />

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

      <Divider style={{ margin: '2px 0' }} />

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
          <span style={{ color: autoTextColor, fontWeight: 600 }}>菜单文字 · 自动对比预览</span>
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

      <Divider style={{ margin: '2px 0' }} />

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

      <Divider style={{ margin: '2px 0' }} />

      <div>
        <Button icon={<ReloadOutlined />} onClick={handleResetAppearance}>
          恢复默认
        </Button>
      </div>
    </Space>
  )

  const storagePane = (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        message="切换位置会迁移现有数据"
        description="迁移耗时取决于数据量，期间请勿关闭应用；迁移完成后建议重启应用。"
      />

      {storageLoading && !storage ? (
        <div style={{ padding: '32px 0', textAlign: 'center' }}>
          <Spin />
        </div>
      ) : storage ? (
        <Descriptions
          bordered
          column={1}
          size="small"
          items={[
            {
              key: 'current',
              label: '当前数据目录',
              children: (
                <Typography.Text copyable style={{ wordBreak: 'break-all' }}>
                  {storage.dataDir}
                </Typography.Text>
              )
            },
            {
              key: 'default',
              label: '默认目录',
              children: (
                <Typography.Text type="secondary" style={{ wordBreak: 'break-all' }}>
                  {storage.defaultDir}
                </Typography.Text>
              )
            },
            {
              key: 'custom',
              label: '是否自定义',
              children: storage.isCustom ? (
                <Tag color="blue">已自定义</Tag>
              ) : (
                <Tag>默认位置</Tag>
              )
            }
          ]}
        />
      ) : storageError ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={storageError}>
          <Button loading={storageLoading} onClick={() => void loadStorage()}>
            重试
          </Button>
        </Empty>
      ) : (
        <div style={{ padding: '32px 0', textAlign: 'center' }}>
          <Spin />
        </div>
      )}

      <div>
        <Button
          type="primary"
          icon={<FolderOpenOutlined />}
          loading={choosing || migrating}
          disabled={storageLoading}
          onClick={() => void handleChooseStorage()}
        >
          选择新位置
        </Button>
        {migrating && (
          <Typography.Text type="secondary" style={{ marginLeft: 8 }}>
            正在迁移数据…
          </Typography.Text>
        )}
      </div>
    </Space>
  )

  const logsPane = (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
        日志记录应用的运行与错误信息，排查问题时可打开日志目录查看，或将日志文件提供给技术支持。
      </Typography.Paragraph>
      <Button
        icon={<FileTextOutlined />}
        loading={openingLogs}
        onClick={() => void handleOpenLogs()}
      >
        打开日志目录
      </Button>
    </Space>
  )

  return (
    <Drawer title="设置" width={460} open={open} onClose={onClose}>
      <Tabs
        activeKey={activeTab}
        onChange={(key) => setActiveTab(key as SettingsTab)}
        items={[
          { key: 'appearance', label: '外观', children: appearancePane },
          { key: 'storage', label: '存储', children: storagePane },
          { key: 'logs', label: '日志', children: logsPane }
        ]}
      />
    </Drawer>
  )
}
