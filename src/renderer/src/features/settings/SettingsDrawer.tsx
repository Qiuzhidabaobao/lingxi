import {ModelSettings,call as modelCall} from '../editor/ModelSettings'
// 2026-12-01 · 0.28.2 保护迁移数据与历史备份。
// 2026-12-03 · 1.0.0 新增「通用」页签：默认方向、首启向导、启动检查更新。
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
  Select,
  Slider,
  Space,
  Spin,
  Switch,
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
  InfoCircleOutlined,
  PictureOutlined,
  ReloadOutlined,
  ThunderboltOutlined
} from '@ant-design/icons'
import { contrastTextFor, useAppearanceStore } from '@/appearance/store'
import type { OverlayMode, SidebarTextMode } from '@/appearance/store'
import { api } from '@/api'
import {
  APP_COPYRIGHT,
  APP_LICENSE,
  APP_NAME,
  APP_RELEASE_NOTES,
  APP_REPO_URL,
  APP_USAGE_STEPS
} from '@shared/about'
import type { AppAboutInfo, AppSettings, CacheStats, McpStatus, StorageInfo } from '@shared/types'
import { INDUSTRY_PROFILES, resolveIndustry, type Industry } from '@shared/industry'
import { checkForUpdatesManually } from '@/features/update/UpdateChecker'
import ShortcutSettings from './ShortcutSettings'

interface SettingsDrawerProps {
  open: boolean
  onClose: () => void
  /** 重新查看首启向导（由 App 控制弹窗）。 */
  onReplayOnboarding?: () => void
  /** 设置保存成功后的通知，App 用来刷新默认方向等全局状态。 */
  onSettingsSaved?: () => void
}

type SettingsTab = 'models' | 'general' | 'appearance' | 'shortcuts' | 'storage' | 'logs' | 'about'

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

/** 把 Node 的 process.platform 转成易读的平台名称。 */
function formatPlatform(platform: string | undefined): string {
  switch (platform) {
    case 'win32':
      return 'Windows'
    case 'darwin':
      return 'macOS'
    case 'linux':
      return 'Linux'
    default:
      return platform || '未知'
  }
}

/** 右上角「设置」抽屉：通用 / 外观 / 快捷键设置 / 存储位置 / 日志 / 关于 六个页签。 */
export default function SettingsDrawer({
  open,
  onClose,
  onReplayOnboarding,
  onSettingsSaved
}: SettingsDrawerProps): JSX.Element {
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
  const [defaultProject,setDefaultProject]=useState('')
  useEffect(()=>{
    if(open&&activeTab==='storage')void modelCall('projectLocation').then(setDefaultProject).catch(e=>message.error(String(e)))
  },[open,activeTab])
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
  // 「通用」页签：默认方向 / 启动检查更新
  const [savingGeneral, setSavingGeneral] = useState(false)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  // MCP 本机服务状态
  const [mcp, setMcp] = useState<McpStatus | null>(null)
  const [mcpPort, setMcpPort] = useState<number | null>(null)
  const [savingMcpPort, setSavingMcpPort] = useState(false)
  const [rotatingMcpToken, setRotatingMcpToken] = useState(false)
  // 「关于」页运行时信息
  const [about, setAbout] = useState<AppAboutInfo | null>(null)
  const [aboutLoading, setAboutLoading] = useState(false)
  const [aboutError, setAboutError] = useState<string | null>(null)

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
        setMcpPort(res.data.mcpPort ?? 38765)
      } else {
        message.error(res.error || '读取设置失败')
      }
    } catch (err) {
      if (!aliveRef.current) return
      message.error(err instanceof Error ? err.message : '读取设置失败')
    }
  }, [])

  const loadMcp = useCallback(async (): Promise<void> => {
    try {
      const res = await api.mcp.status()
      if (!aliveRef.current) return
      if (res.ok && res.data) setMcp(res.data)
    } catch {
      // 状态轮询失败不打扰用户，设置保存本身会给出错误
    }
  }, [])

  // 每次切到「存储」页都重新读取，保证展示的是主进程最新状态
  useEffect(() => {
    if (open && activeTab === 'storage') void loadStorage()
  }, [open, activeTab, loadStorage])

  // 读取「关于」页运行时信息（版本号、Electron、运行平台等），只从主进程取，不展示本地路径
  const loadAbout = useCallback(async (): Promise<void> => {
    if (!aliveRef.current) return
    setAboutLoading(true)
    setAboutError(null)
    try {
      const res = await api.common.about()
      if (!aliveRef.current) return
      if (res.ok && res.data) {
        setAbout(res.data)
      } else {
        setAboutError(res.error || '读取应用信息失败')
      }
    } catch (err) {
      if (!aliveRef.current) return
      setAboutError(err instanceof Error ? err.message : '读取应用信息失败')
    } finally {
      if (aliveRef.current) setAboutLoading(false)
    }
  }, [])

  // 打开抽屉或切到「关于」页签时重新拉取，保证版本号与主进程一致
  useEffect(() => {
    if (open && activeTab === 'about') void loadAbout()
  }, [open, activeTab, loadAbout])

  // 打开抽屉或切换页签时，重新加载缓存占用与自动清理设置；
  // 「快捷键设置」页签也依赖这里读取 settings。
  useEffect(() => {
    if (!open) return
    void loadCacheStats()
    void loadSettings()
    void loadMcp()
  }, [open, activeTab, loadCacheStats, loadSettings, loadMcp])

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
      message.success('数据迁移完成，原位置已保留供恢复')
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
              请选择空目录。复制完成后会校验新位置的数据，原位置将保留供恢复。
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

  /** 通用设置保存：方向 / 启动检查更新共用，成功后同步本地与 App。 */
  const saveGeneral = async (patch: Partial<AppSettings>): Promise<void> => {
    setSavingGeneral(true)
    try {
      const res = await api.settings.save(patch)
      if (!aliveRef.current) return
      if (!res.ok || !res.data) {
        message.error(res.error || '保存设置失败')
        return
      }
      setSettings(res.data)
      onSettingsSaved?.()
      if (patch.mcpEnabled !== undefined || patch.mcpPort !== undefined) {
        await loadMcp()
      }
      message.success('已保存')
    } catch (err) {
      if (!aliveRef.current) return
      message.error(err instanceof Error ? err.message : '保存设置失败')
    } finally {
      if (aliveRef.current) setSavingGeneral(false)
    }
  }

  const handleSaveMcpPort = async (): Promise<void> => {
    const port = Number(mcpPort)
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      message.error('MCP 端口必须是 1024~65535 之间的整数')
      setMcpPort(settings?.mcpPort ?? 38765)
      return
    }
    if (port === (settings?.mcpPort ?? 38765)) return
    setSavingMcpPort(true)
    try {
      await saveGeneral({ mcpPort: port })
    } finally {
      if (aliveRef.current) setSavingMcpPort(false)
    }
  }

  const handleRotateMcpToken = async (): Promise<void> => {
    setRotatingMcpToken(true)
    try {
      const res = await api.mcp.rotateToken()
      if (!aliveRef.current) return
      if (!res.ok || !res.data) {
        message.error(res.error || '重置 MCP 令牌失败')
        return
      }
      setMcp(res.data)
      message.success('MCP 令牌已更新，旧令牌立即失效')
    } catch (err) {
      if (!aliveRef.current) return
      message.error(err instanceof Error ? err.message : '重置 MCP 令牌失败')
    } finally {
      if (aliveRef.current) setRotatingMcpToken(false)
    }
  }

  const handleCheckUpdate = async (): Promise<void> => {
    setCheckingUpdate(true)
    try {
      await checkForUpdatesManually()
    } finally {
      if (aliveRef.current) setCheckingUpdate(false)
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

  const generalPane = (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card size="small" title="方向">
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <div>
            <Typography.Text strong>新建项目默认方向</Typography.Text>
            <div style={{ marginTop: 8 }}>
              <Select
                style={{ width: 180 }}
                disabled={savingGeneral}
                value={resolveIndustry(settings?.defaultIndustry)}
                onChange={(value: Industry) => void saveGeneral({ defaultIndustry: value })}
                options={(['brand', 'photo'] as Industry[]).map((key) => ({
                  value: key,
                  label: INDUSTRY_PROFILES[key].displayName
                }))}
              />
            </div>
          </div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            只影响以后新建的项目；已有项目在「项目管理 → 编辑 → 所属方向」里转换，数据只隐藏不删除。
          </Typography.Text>
          <Button onClick={onReplayOnboarding} disabled={!onReplayOnboarding}>
            重新查看首启向导
          </Button>
        </Space>
      </Card>

      <Card size="small" title="摄影 · RAW 打开方式">
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <div>
            <Typography.Text strong>打开 RAW 文件时默认使用</Typography.Text>
            <div style={{ marginTop: 8 }}>
              <Select
                style={{ width: 220 }}
                disabled={savingGeneral}
                value={settings?.rawOpenApp ?? 'ask'}
                onChange={(value: NonNullable<AppSettings['rawOpenApp']>) =>
                  void saveGeneral({ rawOpenApp: value })
                }
                options={[
                  { value: 'ask', label: '每次询问（PS / LR / 默认）' },
                  { value: 'photoshop', label: 'Adobe Photoshop' },
                  { value: 'lightroom', label: 'Adobe Lightroom' },
                  { value: 'default', label: '系统默认程序' }
                ]}
              />
            </div>
          </div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            在图片管理右键「打开 RAW 文件」时生效；PS / LR 未安装时会提示改用系统默认程序。
          </Typography.Text>
        </Space>
      </Card>

      <Card size="small" title="更新">
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space>
            <Switch
              checked={settings?.autoCheckUpdates !== false}
              disabled={savingGeneral}
              onChange={(checked) => void saveGeneral({ autoCheckUpdates: checked })}
            />
            <Typography.Text>启动时自动检查 GitHub 新版本</Typography.Text>
          </Space>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            发现新版本后会在后台下载安装包，下载完成后再询问是否更新；检查失败不影响正常使用。
          </Typography.Text>
          <Button loading={checkingUpdate} onClick={() => void handleCheckUpdate()}>
            立即检查更新
          </Button>
        </Space>
      </Card>

      <Card size="small" title="MCP 连接（本机只读）">
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space>
            <Switch
              checked={settings?.mcpEnabled === true}
              disabled={savingGeneral}
              onChange={(checked) => void saveGeneral({ mcpEnabled: checked })}
            />
            <Typography.Text>启用本机 MCP 服务</Typography.Text>
            {mcp?.running ? (
              <Tag color="green">运行中</Tag>
            ) : settings?.mcpEnabled ? (
              <Tag color="orange">未启动</Tag>
            ) : (
              <Tag>已关闭</Tag>
            )}
          </Space>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            仅监听本机 127.0.0.1。持有令牌的客户端可查询项目、文件路径、版本、报价和客户对账信息。请只向可信客户端提供令牌。
          </Typography.Text>
          {mcp?.error && <Alert type="error" showIcon message={mcp.error} />}
          <Space>
            <Typography.Text>端口</Typography.Text>
            <InputNumber
              min={1024}
              max={65535}
              precision={0}
              value={mcpPort ?? undefined}
              disabled={savingGeneral || savingMcpPort}
              onChange={(value) => setMcpPort(typeof value === 'number' ? value : null)}
              style={{ width: 130 }}
            />
            <Button
              loading={savingMcpPort}
              disabled={savingGeneral || savingMcpPort}
              onClick={() => void handleSaveMcpPort()}
            >
              保存端口
            </Button>
          </Space>
          {mcp?.token && (
            <div>
              <Typography.Text strong>访问令牌</Typography.Text>
              <div style={{ marginTop: 6 }}>
                <Typography.Paragraph
                  code
                  copyable={{ text: mcp.token, tooltips: ['复制访问令牌', '已复制'] }}
                  style={{ marginBottom: 0, wordBreak: 'break-all', fontSize: 12 }}
                >
                  ••••••••••••••••
                </Typography.Paragraph>
              </div>
              <Button
                style={{ marginTop: 8 }}
                loading={rotatingMcpToken}
                onClick={() => void handleRotateMcpToken()}
              >
                重新生成令牌
              </Button>
              <Typography.Text type="secondary" style={{ display: 'block', marginTop: 4, fontSize: 12 }}>
                重置后旧令牌立即失效，需要更新 MCP 客户端配置。
              </Typography.Text>
            </div>
          )}
          {mcp?.running && mcp.token && (
            <div>
              <Typography.Text strong>MCP 地址</Typography.Text>
              <div style={{ marginTop: 6 }}>
                <Typography.Text code copyable style={{ wordBreak: 'break-all' }}>
                  {mcp.url}
                </Typography.Text>
              </div>
              <Typography.Text type="secondary" style={{ display: 'block', marginTop: 4, fontSize: 12 }}>
                客户端使用 Streamable HTTP，并在请求头中携带 Authorization: Bearer &lt;令牌&gt;。
              </Typography.Text>
            </div>
          )}
        </Space>
      </Card>
    </Space>
  )

  const shortcutsPane = <ShortcutSettings settings={settings} onSaved={setSettings} />

  const storagePane = (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        message="切换数据位置会迁移现有数据"
        description="迁移需要空的目标目录。校验通过后切换到新位置，旧位置保留供恢复。"
      />

      <Card size="small" title="默认项目位置" extra={<Button type="text" title="更改默认项目位置" aria-label="更改默认项目位置"
        icon={<FolderOpenOutlined/>} onClick={()=>void modelCall('projectLocation',{change:true}).then(setDefaultProject).catch(e=>message.error(String(e)))}/>}>
        <Typography.Text copyable style={{wordBreak:'break-all'}}>{defaultProject}</Typography.Text>
        <p>新项目和编辑器另存文件共用此位置。已有项目保持原位。</p>
      </Card>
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

  // 展示用的合并值：优先取主进程返回的信息，缺失时回退到共享常量
  const aboutVersion = about?.version ?? ''
  const aboutLicense = about?.license || APP_LICENSE
  const aboutRepoUrl = about?.repoUrl || APP_REPO_URL
  const aboutCopyright = about?.copyright || APP_COPYRIGHT
  const aboutName = about?.name || APP_NAME

  const aboutPane = (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      {!about && !aboutError ? (
        <div style={{ padding: '48px 0', textAlign: 'center' }}>
          <Spin />
        </div>
      ) : (
        <>
          {/* 软件名与当前版本 */}
          <div>
            <Space align="center" wrap size={8}>
              <Typography.Title level={4} style={{ margin: 0 }}>
                {aboutName}
              </Typography.Title>
              <Tag color="blue">{aboutVersion ? `v${aboutVersion}` : '版本未知'}</Tag>
            </Space>
            <Typography.Paragraph type="secondary" style={{ margin: '4px 0 0' }}>
              本地优先的设计 / 品牌团队文件管理工具
            </Typography.Paragraph>
          </div>

          {aboutError ? (
            <Alert
              type="warning"
              showIcon
              message={aboutError}
              action={
                <Button size="small" loading={aboutLoading} onClick={() => void loadAbout()}>
                  重试
                </Button>
              }
            />
          ) : null}

          {/* 版本信息 */}
          <Descriptions
            bordered
            column={1}
            size="small"
            items={[
              {
                key: 'version',
                label: '软件版本',
                children: aboutVersion ? `v${aboutVersion}` : '未知'
              },
              {
                key: 'electron',
                label: 'Electron',
                children: about?.electron || '未知'
              },
              {
                key: 'platform',
                label: '运行平台',
                children: formatPlatform(about?.platform)
              },
              {
                key: 'license',
                label: '开源协议',
                children: <Tag color="blue">{aboutLicense}</Tag>
              }
            ]}
          />

          <Divider orientation="left" plain style={{ margin: 0 }}>
            更新说明
          </Divider>

          {/* 更新说明：最新版本在前，当前运行版本打绿色标记 */}
          {APP_RELEASE_NOTES.map((note) => {
            const isCurrent = aboutVersion !== '' && note.version === aboutVersion
            return (
              <div key={note.version}>
                <Space wrap size={8}>
                  <Typography.Text strong>v{note.version}</Typography.Text>
                  <Typography.Text type="secondary">{note.date}</Typography.Text>
                  {isCurrent && <Tag color="green">当前版本</Tag>}
                </Space>
                <ul style={{ margin: '6px 0 0', paddingLeft: 20 }}>
                  {note.items.map((item, index) => (
                    <li key={`${note.version}-${index}`} style={{ marginBottom: 4 }}>
                      <Typography.Text>{item}</Typography.Text>
                    </li>
                  ))}
                </ul>
              </div>
            )
          })}

          <Divider orientation="left" plain style={{ margin: 0 }}>
            操作说明
          </Divider>

          <ol style={{ margin: 0, paddingLeft: 20 }}>
            {APP_USAGE_STEPS.map((step, index) => (
              <li key={`usage-${index}`} style={{ marginBottom: 6 }}>
                <Typography.Text>{step}</Typography.Text>
              </li>
            ))}
          </ol>

          <Divider orientation="left" plain style={{ margin: 0 }}>
            开源协议与版权
          </Divider>

          <div>
            <Typography.Paragraph style={{ marginBottom: 8 }}>
              代码采用 <Typography.Text strong>Apache License 2.0</Typography.Text> 许可。
            </Typography.Paragraph>
            <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
              再分发或修改时需保留 <Typography.Text code>LICENSE</Typography.Text>、
              <Typography.Text code>NOTICE</Typography.Text> 与版权声明；修改过的文件需注明改动与日期；
              软件名称与 Logo 不随代码许可授权。
            </Typography.Paragraph>
            <Typography.Text type="secondary">版权归属：{aboutCopyright}</Typography.Text>
          </div>

          {/* 底部仓库地址：点击由主进程交给系统浏览器打开 */}
          <div
            style={{
              textAlign: 'center',
              marginTop: 24,
              paddingTop: 16,
              borderTop: '1px solid #f0f0f0'
            }}
          >
            <Typography.Link href={aboutRepoUrl} target="_blank" rel="noreferrer">
              {aboutRepoUrl}
            </Typography.Link>
          </div>
        </>
      )}
    </Space>
  )

  return (
    <Drawer title="设置" width={activeTab==='models'?700:460} open={open} onClose={onClose}>
      <Tabs
        activeKey={activeTab}
        onChange={(key) => setActiveTab(key as SettingsTab)}
        items={[
          { key: 'general', label: '通用', children: generalPane },
          { key: 'appearance', label: '外观', children: appearancePane },
          { key: 'models', label: '模型', children: open && activeTab==='models'?<ModelSettings/>:null },
          { key: 'shortcuts', label: '快捷键设置', children: shortcutsPane },
          { key: 'storage', label: '存储', children: storagePane },
          { key: 'logs', label: '日志', children: logsPane },
          {
            key: 'about',
            label: (
              <span>
                <InfoCircleOutlined style={{ marginRight: 4 }} />
                关于
              </span>
            ),
            children: aboutPane
          }
        ]}
      />
    </Drawer>
  )
}
