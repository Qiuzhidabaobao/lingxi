import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import {
  Alert,
  Button,
  Card,
  ColorPicker,
  Descriptions,
  Divider,
  Drawer,
  Empty,
  InputNumber,
  Modal,
  Popconfirm,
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
  ClearOutlined,
  DeleteOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  PictureOutlined,
  ReloadOutlined,
  ThunderboltOutlined
} from '@ant-design/icons'
import { contrastTextFor, useAppearanceStore } from '@/appearance/store'
import type { OverlayMode, SidebarTextMode } from '@/appearance/store'
import { api } from '@/api'
import type { AppSettings, CacheStats, StorageInfo } from '@shared/types'

interface SettingsDrawerProps {
  open: boolean
  onClose: () => void
}

type SettingsTab = 'appearance' | 'storage' | 'logs'

/** 缩略图自动清理的默认天数（与主进程 DEFAULT_SETTINGS 保持一致）。 */
const DEFAULT_AUTO_CLEAN_DAYS = 30
/** 自动清理天数上限，与主进程保持一致。 */
const MAX_AUTO_CLEAN_DAYS = 3650

/** 把字节数格式化成 B / KB / MB / GB。 */
function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value.toFixed(1)} ${units[index]}`
}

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
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [autoDays, setAutoDays] = useState<number>(DEFAULT_AUTO_CLEAN_DAYS)
  const [stats, setStats] = useState<CacheStats | null>(null)
  const [statsLoading, setStatsLoading] = useState(false)
  const [statsError, setStatsError] = useState<string | null>(null)
  const [cleaningCache, setCleaningCache] = useState(false)
  const [savingAutoDays, setSavingAutoDays] = useState(false)
  const [autoCleaning, setAutoCleaning] = useState(false)

  const fileInputRef = useRef<HTMLInputElement>(null)
  // 卸载标记：所有异步回调在 setState 前统一检查，避免组件卸载后更新状态
  const aliveRef = useRef(true)

  const autoTextColor = contrastTextFor(sidebarColor)
  const opacityPercent = Math.round(bgImageOpacity * 100)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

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

  const loadCacheStats = useCallback(async (): Promise<void> => {
    if (!aliveRef.current) return
    setStatsLoading(true)
    try {
      const res = await api.cache.stats()
      if (!aliveRef.current) return
      if (res.ok && res.data) {
        setStats(res.data)
        setStatsError(null)
      } else {
        const error = res.error || '读取缓存占用失败'
        setStatsError(error)
        message.error(error)
      }
    } catch (err) {
      if (!aliveRef.current) return
      const error = err instanceof Error ? err.message : '读取缓存占用失败'
      setStatsError(error)
      message.error(error)
    } finally {
      if (aliveRef.current) setStatsLoading(false)
    }
  }, [])

  const loadSettings = useCallback(async (): Promise<void> => {
    try {
      const res = await api.settings.get()
      if (!aliveRef.current) return
      if (res.ok && res.data) {
        setSettings(res.data)
        setAutoDays(res.data.thumbAutoCleanDays)
      } else {
        message.error(res.error || '读取设置失败')
      }
    } catch (err) {
      if (!aliveRef.current) return
      message.error(err instanceof Error ? err.message : '读取设置失败')
    }
  }, [])

  // 每次切到「存储」页都重新读取，保证展示的是主进程最新状态
  useEffect(() => {
    if (open && activeTab === 'storage') void loadStorage()
  }, [open, activeTab, loadStorage])

  // 打开抽屉或切到「存储」页签时，重新加载缓存占用与自动清理设置
  useEffect(() => {
    if (!open) return
    void loadCacheStats()
    void loadSettings()
  }, [open, activeTab, loadCacheStats, loadSettings])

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

  const handleCleanCache = async (): Promise<void> => {
    setCleaningCache(true)
    try {
      const res = await api.cache.clean({ thumbs: true, logs: true })
      if (!aliveRef.current) return
      if (!res.ok || !res.data) {
        message.error(res.error || '清理缓存失败')
        return
      }
      message.success(
        `已清理 ${res.data.removedThumbs} 个缩略图，释放 ${formatSize(res.data.removedBytes)}`
      )
      await loadCacheStats()
    } catch (err) {
      if (!aliveRef.current) return
      message.error(err instanceof Error ? err.message : '清理缓存失败')
    } finally {
      if (aliveRef.current) setCleaningCache(false)
    }
  }

  const handleSaveAutoDays = async (): Promise<void> => {
    const days = Number.isFinite(autoDays)
      ? Math.min(MAX_AUTO_CLEAN_DAYS, Math.max(0, Math.round(autoDays)))
      : DEFAULT_AUTO_CLEAN_DAYS
    setSavingAutoDays(true)
    try {
      const res = await api.settings.save({ thumbAutoCleanDays: days })
      if (!aliveRef.current) return
      if (!res.ok || !res.data) {
        message.error(res.error || '保存自动清理设置失败')
        return
      }
      setSettings(res.data)
      setAutoDays(res.data.thumbAutoCleanDays)
      message.success(
        res.data.thumbAutoCleanDays > 0
          ? `已设为 ${res.data.thumbAutoCleanDays} 天无操作后自动清理缩略图`
          : '已关闭缩略图自动清理'
      )
    } catch (err) {
      if (!aliveRef.current) return
      message.error(err instanceof Error ? err.message : '保存自动清理设置失败')
    } finally {
      if (aliveRef.current) setSavingAutoDays(false)
    }
  }

  const handleRunAutoClean = async (): Promise<void> => {
    setAutoCleaning(true)
    try {
      const res = await api.cache.autoClean()
      if (!aliveRef.current) return
      if (!res.ok || !res.data) {
        message.error(res.error || '执行自动清理失败')
        return
      }
      const result = res.data
      if (!result.ran) {
        message.info('未到执行间隔或已关闭自动清理')
      } else {
        message.success(
          `已清理 ${result.projects} 个项目的 ${result.files} 个缩略图，释放 ${formatSize(result.bytes)}`
        )
      }
      await loadCacheStats()
    } catch (err) {
      if (!aliveRef.current) return
      message.error(err instanceof Error ? err.message : '执行自动清理失败')
    } finally {
      if (aliveRef.current) setAutoCleaning(false)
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

      <Divider style={{ margin: '2px 0' }} />

      <Card size="small" title="缓存与清理">
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          {/* 缓存占用 */}
          <div>
            <Typography.Text strong>缓存占用</Typography.Text>
            <div style={{ marginTop: 8 }}>
              {statsLoading && !stats ? (
                <div style={{ padding: '12px 0', textAlign: 'center' }}>
                  <Spin size="small" />
                </div>
              ) : stats ? (
                <Descriptions
                  bordered
                  column={1}
                  size="small"
                  items={[
                    {
                      key: 'thumbs',
                      label: '缩略图',
                      children: `${stats.thumbsCount} 个 · ${formatSize(stats.thumbsBytes)}`
                    },
                    {
                      key: 'logs',
                      label: '日志',
                      children: formatSize(stats.logsBytes)
                    },
                    {
                      key: 'versions',
                      label: '版本快照',
                      children: formatSize(stats.versionsBytes)
                    },
                    {
                      key: 'total',
                      label: '合计',
                      children: formatSize(stats.totalBytes)
                    }
                  ]}
                />
              ) : (
                <Typography.Text type="secondary">
                  {statsError ?? '暂无缓存数据'}
                </Typography.Text>
              )}
            </div>
            <div style={{ marginTop: 8 }}>
              <Space wrap>
                <Button
                  icon={<ReloadOutlined />}
                  loading={statsLoading}
                  onClick={() => void loadCacheStats()}
                >
                  刷新占用
                </Button>
                <Popconfirm
                  title="清理缓存"
                  description="将删除全部缩略图与日志文件，不影响项目数据库与版本快照；缩略图会在需要时重新生成。"
                  okText="确认清理"
                  cancelText="取消"
                  onConfirm={() => void handleCleanCache()}
                >
                  <Button danger icon={<ClearOutlined />} loading={cleaningCache}>
                    清理缓存
                  </Button>
                </Popconfirm>
              </Space>
            </div>
            <Typography.Paragraph type="secondary" style={{ margin: '8px 0 0' }}>
              清理只删除缩略图与日志，不动数据库与版本快照。
            </Typography.Paragraph>
          </div>

          <Divider style={{ margin: '2px 0' }} />

          {/* 缩略图自动清理 */}
          <div>
            <Typography.Text strong>缩略图自动清理</Typography.Text>
            <Typography.Paragraph type="secondary" style={{ margin: '4px 0 8px' }}>
              项目超过 N 天没有操作时自动删除它生成的缩略图（需要时会重新生成），默认 30 天，0 表示关闭。
            </Typography.Paragraph>
            <Space wrap>
              <InputNumber
                min={0}
                max={MAX_AUTO_CLEAN_DAYS}
                step={1}
                precision={0}
                addonAfter="天"
                value={autoDays}
                style={{ width: 150 }}
                onChange={(value) => setAutoDays(typeof value === 'number' ? value : 0)}
              />
              <Button
                type="primary"
                loading={savingAutoDays}
                onClick={() => void handleSaveAutoDays()}
              >
                保存
              </Button>
              <Button
                icon={<ThunderboltOutlined />}
                loading={autoCleaning}
                onClick={() => void handleRunAutoClean()}
              >
                立即执行一次
              </Button>
            </Space>
            {settings && settings.lastAutoCleanAt ? (
              <Typography.Paragraph type="secondary" style={{ margin: '8px 0 0' }}>
                上次自动清理：{new Date(settings.lastAutoCleanAt).toLocaleString()}
              </Typography.Paragraph>
            ) : null}
          </div>
        </Space>
      </Card>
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
