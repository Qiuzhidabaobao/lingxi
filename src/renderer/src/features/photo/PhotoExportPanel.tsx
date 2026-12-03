// 2026-12-03 · 1.1.0 摄影版一键导出面板：范围、预览 / 交付、水印、命名、sRGB 与交付清单。
import { useEffect, useMemo, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Descriptions,
  Empty,
  Input,
  List,
  Radio,
  Select,
  Skeleton,
  Slider,
  Space,
  Switch,
  Tag,
  Typography,
  message
} from 'antd'
import { ExportOutlined, FolderOpenOutlined } from '@ant-design/icons'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import { resolveIndustry, roleLabelName } from '@shared/industry'
import type {
  PhotoExportOptions,
  PhotoExportResult,
  PhotoExportScope,
  PhotoExportWatermark,
  PickerData,
  ProjectFile
} from '@shared/types'
import './PhotoExportPanel.css'

const { Text } = Typography

type PhotoExportFormat = PhotoExportOptions['format']
type WatermarkPosition = PhotoExportWatermark['position']
type PickStatus = 'selected' | 'backup' | 'rejected' | 'unmarked'

/** 默认命名模板：项目_场次_序号_原文件名。 */
const DEFAULT_NAMING = '{project}_{session}_{seq}_{name}'

const FORMAT_OPTIONS: Array<{ label: string; value: PhotoExportFormat }> = [
  { label: 'JPEG', value: 'jpeg' },
  { label: 'PNG', value: 'png' },
  { label: '原图', value: 'original' }
]

const LONG_EDGE_OPTIONS: Array<{ label: string; value: number }> = [
  { label: '1600 px', value: 1600 },
  { label: '2048 px', value: 2048 },
  { label: '3000 px', value: 3000 },
  { label: '原尺寸', value: 0 }
]

const WATERMARK_POSITION_OPTIONS: Array<{ label: string; value: WatermarkPosition }> = [
  { label: '居中', value: 'center' },
  { label: '平铺', value: 'tile' },
  { label: '右下', value: 'bottom-right' }
]

/** 体积显示：与主进程清单口径一致。 */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

/** 单张照片的选片状态：终选轨优先，本地轨兜底。 */
function pickStatusOf(file: ProjectFile): PickStatus {
  return file.picks?.effective?.status ?? file.picks?.local?.status ?? 'unmarked'
}

export interface PhotoExportPanelProps {
  /** 可选：不传时回退到全局当前项目，方便菜单注册表统一渲染。 */
  projectId?: string | null
}

export default function PhotoExportPanel({
  projectId: projectIdProp
}: PhotoExportPanelProps): JSX.Element {
  const storeProjectId = useAppStore((state) => state.currentProjectId)
  const projects = useAppStore((state) => state.projects)
  const projectId = projectIdProp || storeProjectId
  const project = useMemo(
    () => projects.find((item) => item.id === projectId),
    [projects, projectId]
  )
  const industry = resolveIndustry(project?.industry)

  const [data, setData] = useState<PickerData | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [finalLabelIds, setFinalLabelIds] = useState<string[]>([])

  const [scope, setScope] = useState<PhotoExportScope>('all')
  const [sessionId, setSessionId] = useState<string | undefined>(undefined)
  const [includePreview, setIncludePreview] = useState(true)
  const [includeDelivery, setIncludeDelivery] = useState(true)
  const [format, setFormat] = useState<PhotoExportFormat>('jpeg')
  const [longEdge, setLongEdge] = useState(1600)
  const [quality, setQuality] = useState(80)
  const [watermarkEnabled, setWatermarkEnabled] = useState(false)
  const [watermarkText, setWatermarkText] = useState('')
  const [watermarkPosition, setWatermarkPosition] = useState<WatermarkPosition>('bottom-right')
  const [naming, setNaming] = useState(DEFAULT_NAMING)
  const [toSrgb, setToSrgb] = useState(false)
  const [includeManifest, setIncludeManifest] = useState(true)
  const [targetDir, setTargetDir] = useState<string | null>(null)
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<PhotoExportResult | null>(null)

  // 项目 / 行业变化时重新读取照片、场次、设置与 final 标注 id。
  useEffect(() => {
    if (!projectId) {
      setData(null)
      setLoading(false)
      setLoadError(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    setData(null)
    setResult(null)
    setFinalLabelIds([])
    void (async () => {
      try {
        const [pickerRes, settingsRes, labelsRes] = await Promise.all([
          api.picker.data(projectId),
          api.settings.get(),
          api.labels.list()
        ])
        if (cancelled) return
        if (pickerRes.ok && pickerRes.data) {
          const picker = pickerRes.data
          setData(picker)
          setSessionId((prev) => {
            if (prev && picker.sessions.some((session) => session.id === prev)) return prev
            return picker.sessions[0]?.id
          })
        } else {
          setLoadError(pickerRes.error || '读取照片与场次失败')
        }
        if (settingsRes.ok && settingsRes.data) {
          const defaultText = settingsRes.data.photoWatermarkText?.trim() ?? ''
          if (defaultText) setWatermarkText((prev) => (prev.trim() ? prev : defaultText))
        }
        if (labelsRes.ok && labelsRes.data) {
          const finalName = roleLabelName('final', 'photo')
          setFinalLabelIds(
            labelsRes.data.filter((label) => label.name === finalName).map((label) => label.id)
          )
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : '读取照片与场次失败')
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [projectId, reloadKey])

  const finalIdSet = useMemo(() => new Set(finalLabelIds), [finalLabelIds])

  // 只做计数：3000 张时不请求缩略图，全部在内存里按字段统计。
  const counts = useMemo(() => {
    const files = data?.files ?? []
    const bySession = new Map<string, number>()
    let selected = 0
    let backup = 0
    let final = 0
    for (const file of files) {
      // 主进程导出时会排除 offline 照片，这里用同一口径计数。
      if (file.offline) continue
      if (file.sessionId) {
        bySession.set(file.sessionId, (bySession.get(file.sessionId) ?? 0) + 1)
      }
      const status = pickStatusOf(file)
      if (status === 'selected') selected += 1
      else if (status === 'backup') backup += 1
      if (file.isFinal || (finalIdSet.size > 0 && file.labelIds.some((id) => finalIdSet.has(id)))) {
        final += 1
      }
    }
    return { all: files.length, selected, backup, final, bySession }
  }, [data, finalIdSet])

  const expectedCount = useMemo(() => {
    if (scope === 'all') return counts.all
    if (scope === 'session') return sessionId ? (counts.bySession.get(sessionId) ?? 0) : 0
    if (scope === 'selected') return counts.selected
    if (scope === 'backup') return counts.backup
    return counts.final
  }, [scope, sessionId, counts])

  const sessions = data?.sessions ?? []
  const canRun =
    Boolean(projectId) &&
    Boolean(targetDir) &&
    expectedCount > 0 &&
    (includePreview || includeDelivery) &&
    (scope !== 'session' || Boolean(sessionId)) &&
    (!watermarkEnabled || Boolean(watermarkText.trim())) &&
    !running

  const changeScope = (next: PhotoExportScope): void => {
    setScope(next)
    if (next === 'session' && !sessionId && sessions[0]) setSessionId(sessions[0].id)
  }

  const chooseDir = async (): Promise<void> => {
    try {
      const response = await api.photoExport.chooseDir()
      if (!response.ok) {
        message.error(response.error || '选择导出目录失败')
        return
      }
      // 取消选择时保留当前目录，不提示错误。
      if (response.data) {
        setTargetDir(response.data)
        setResult(null)
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '选择导出目录失败')
    }
  }

  const runExport = async (): Promise<void> => {
    if (!projectId) return
    if (!targetDir) {
      message.warning('请先选择导出位置')
      return
    }
    if (expectedCount === 0) {
      message.warning('没有符合条件的照片')
      return
    }
    if (scope === 'session' && !sessionId) {
      message.warning('请选择拍摄场次')
      return
    }
    if (!includePreview && !includeDelivery) {
      message.warning('请至少勾选一种输出（预览图或交付图）')
      return
    }
    const watermarkValue = watermarkText.trim()
    if (watermarkEnabled && !watermarkValue) {
      message.warning('请填写水印文字，或关闭水印')
      return
    }

    const options: PhotoExportOptions = {
      projectId,
      scope,
      sessionId: scope === 'session' ? sessionId : undefined,
      targetDir,
      format,
      longEdge,
      quality,
      watermark:
        watermarkEnabled && watermarkValue
          ? { text: watermarkValue, position: watermarkPosition }
          : null,
      includePreview,
      includeDelivery,
      toSrgb,
      naming: naming.trim() || DEFAULT_NAMING,
      includeManifest
    }

    const hide = message.loading('正在导出照片…', 0)
    setRunning(true)
    setResult(null)
    try {
      const response = await api.photoExport.run(options)
      hide()
      if (!response.ok || !response.data) {
        message.error(response.error || '导出照片失败')
        return
      }
      setResult(response.data)
      if (response.data.success) {
        if (response.data.message) message.warning(response.data.message)
        else message.success('导出完成')
      } else {
        message.error(response.data.message || '导出照片失败')
      }
    } catch (err) {
      hide()
      message.error(err instanceof Error ? err.message : '导出照片失败')
    } finally {
      hide()
      setRunning(false)
    }
  }

  const openTarget = async (): Promise<void> => {
    if (!result) return
    try {
      const response = await api.common.openPath(result.targetDir)
      if (!response.ok) message.error(response.error || '打开导出目录失败')
    } catch (err) {
      message.error(err instanceof Error ? err.message : '打开导出目录失败')
    }
  }

  if (!projectId) {
    return <Empty description="请先在左侧选择一个项目" />
  }

  if (project && industry !== 'photo') {
    return (
      <Alert
        type="warning"
        showIcon
        message="当前项目不是摄影项目"
        description="请切换到摄影项目后再使用摄影交付导出。"
      />
    )
  }

  if (loadError) {
    return (
      <Alert
        type="error"
        showIcon
        message="读取照片失败"
        description={loadError}
        action={
          <Button size="small" onClick={() => setReloadKey((key) => key + 1)}>
            重新加载
          </Button>
        }
      />
    )
  }

  if (loading && !data) {
    return <Skeleton active paragraph={{ rows: 8 }} />
  }

  const scopeOptions: Array<{ value: PhotoExportScope; label: string; count: number }> = [
    { value: 'all', label: '全部照片', count: counts.all },
    {
      value: 'session',
      label: '按拍摄场次',
      count: sessionId ? (counts.bySession.get(sessionId) ?? 0) : 0
    },
    { value: 'selected', label: '选中照片', count: counts.selected },
    { value: 'backup', label: '备选照片', count: counts.backup },
    { value: 'final', label: '已交付照片', count: counts.final }
  ]

  return (
    <div className="photo-export">
      <Card size="small">
        <Space direction="vertical" size={4} style={{ width: '100%' }}>
          <Text strong className="photo-export-title">
            摄影交付导出
          </Text>
          <Text type="secondary">
            按拍摄范围导出水印预览图与高清交付图，可转 sRGB 并生成 xlsx 交付清单。
            只读取项目内照片，不会修改原图。
          </Text>
        </Space>
      </Card>

      <Card title="导出范围" size="small">
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Radio.Group value={scope} onChange={(event) => changeScope(event.target.value as PhotoExportScope)}>
            <Space direction="vertical" size={6} className="photo-export-scope-list">
              {scopeOptions.map((item) => (
                <Radio key={item.value} value={item.value}>
                  <Space size={8}>
                    <span>{item.label}</span>
                    <Tag className="photo-export-count-tag">{item.count} 张</Tag>
                  </Space>
                </Radio>
              ))}
            </Space>
          </Radio.Group>

          {scope === 'session' && (
            <Space wrap size={8} className="photo-export-row">
              <Text className="photo-export-label">拍摄场次</Text>
              {sessions.length > 0 ? (
                <Select
                  className="photo-export-select-wide"
                  placeholder="请选择拍摄场次"
                  value={sessionId}
                  onChange={(value: string) => setSessionId(value)}
                  options={sessions.map((session) => ({
                    value: session.id,
                    label: `${session.name}（${counts.bySession.get(session.id) ?? 0} 张）`
                  }))}
                />
              ) : (
                <Text type="secondary">
                  该项目还没有拍摄场次，可在「图片管理」里按目录 / 拍摄时间重建场次。
                </Text>
              )}
            </Space>
          )}

          <Space wrap size={10}>
            <Text>
              预计导出 <Text strong className="photo-export-count">{expectedCount}</Text> 张照片
            </Text>
            {expectedCount > 0 && (
              <Text type="secondary">
                预览图 {includePreview ? expectedCount : 0} 张 · 交付图{' '}
                {includeDelivery ? expectedCount : 0} 张
              </Text>
            )}
          </Space>
        </Space>
      </Card>

      <Card title="输出设置" size="small">
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space direction="vertical" size={6}>
            <Checkbox
              checked={includePreview}
              onChange={(event) => setIncludePreview(event.target.checked)}
            >
              生成水印预览图（长边 1600）
            </Checkbox>
            <Checkbox
              checked={includeDelivery}
              onChange={(event) => setIncludeDelivery(event.target.checked)}
            >
              生成高清交付图
            </Checkbox>
            {!includePreview && !includeDelivery && (
              <Text type="warning">请至少勾选一种输出（预览图或交付图）</Text>
            )}
          </Space>

          <Space wrap size={12} className="photo-export-row">
            <Text className="photo-export-label">交付格式</Text>
            <Select
              className="photo-export-select"
              value={format}
              onChange={(value: PhotoExportFormat) => setFormat(value)}
              options={FORMAT_OPTIONS}
              disabled={!includeDelivery}
            />
            <Text className="photo-export-label">长边</Text>
            <Select
              className="photo-export-select"
              value={longEdge}
              onChange={(value: number) => setLongEdge(value)}
              options={LONG_EDGE_OPTIONS}
              disabled={!includeDelivery}
            />
          </Space>

          <Space wrap size={12} className="photo-export-row">
            <Text className="photo-export-label">质量</Text>
            <Slider
              className="photo-export-slider"
              min={60}
              max={95}
              value={quality}
              onChange={(value: number) => setQuality(value)}
              marks={{ 60: '60', 80: '80', 95: '95' }}
            />
          </Space>

          <Text type="secondary" className="photo-export-hint">
            JPEG 编码器最高 80：滑到 80 以上会按 80 输出；预览图始终不超过 80。
          </Text>
          {format === 'original' && includeDelivery && (
            <Text type="secondary" className="photo-export-hint">
              原图直出：不缩放、不转码；只有开启水印或 sRGB 转换时才会改为 JPEG 重编码。
            </Text>
          )}
        </Space>
      </Card>

      <Card title="水印" size="small">
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space size={8}>
            <Switch checked={watermarkEnabled} onChange={(checked) => setWatermarkEnabled(checked)} />
            <Text>添加水印</Text>
          </Space>

          <Space wrap size={12} className="photo-export-row">
            <Text className="photo-export-label">水印文字</Text>
            <Input
              className="photo-export-input"
              maxLength={80}
              showCount
              disabled={!watermarkEnabled}
              value={watermarkText}
              placeholder="例如：XX 摄影 · 仅供选片"
              onChange={(event) => setWatermarkText(event.target.value)}
            />
          </Space>

          <Space wrap size={12} className="photo-export-row">
            <Text className="photo-export-label">水印位置</Text>
            <Select
              className="photo-export-select"
              value={watermarkPosition}
              onChange={(value: WatermarkPosition) => setWatermarkPosition(value)}
              options={WATERMARK_POSITION_OPTIONS}
              disabled={!watermarkEnabled}
            />
          </Space>

          <Text type="secondary" className="photo-export-hint">
            只有填写了文字才会加水印；预览图与重编码交付图都会加，原图直出不加。
          </Text>
          {watermarkEnabled && !watermarkText.trim() && (
            <Text type="warning">请填写水印文字，或关闭水印。</Text>
          )}
        </Space>
      </Card>

      <Card title="命名与色彩" size="small">
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space direction="vertical" size={6} style={{ width: '100%' }}>
            <Text>文件命名模板</Text>
            <Input
              className="photo-export-naming"
              maxLength={120}
              value={naming}
              placeholder={DEFAULT_NAMING}
              onChange={(event) => setNaming(event.target.value)}
            />
            <Text type="secondary" className="photo-export-hint">
              占位符：<code>{'{project}'}</code> 项目名、<code>{'{session}'}</code> 场次名、
              <code>{'{seq}'}</code> 序号（3 位）、<code>{'{name}'}</code> 原文件名。
              导出时自动追加「_预览」或「_交付」。
            </Text>
          </Space>

          <Space size={8}>
            <Switch checked={toSrgb} onChange={(checked) => setToSrgb(checked)} />
            <Text>转换为 sRGB</Text>
          </Space>
          <Text type="secondary" className="photo-export-hint">
            重编码输出 sRGB 并剥离 ICC / EXIF；原图直出不受影响（保留原始色彩配置）。
          </Text>

          <Space size={8}>
            <Switch checked={includeManifest} onChange={(checked) => setIncludeManifest(checked)} />
            <Text>生成交付清单（xlsx）</Text>
          </Space>
        </Space>
      </Card>

      <Card title="导出位置" size="small">
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space.Compact className="photo-export-target">
            <Input
              readOnly
              value={targetDir ?? ''}
              placeholder="请选择导出位置"
              prefix={<FolderOpenOutlined />}
            />
            <Button onClick={() => void chooseDir()}>选择目录</Button>
          </Space.Compact>

          <Text type="secondary" className="photo-export-hint">
            每次导出会在所选目录下新建「项目名-交付-时间」文件夹；已存在时自动加序号，不会覆盖旧目录。
          </Text>

          <Space wrap size={12}>
            <Button
              type="primary"
              size="large"
              icon={<ExportOutlined />}
              loading={running}
              disabled={!canRun}
              onClick={() => void runExport()}
            >
              开始导出
            </Button>
            {expectedCount > 0 && (
              <Text type="secondary">本次将处理 {expectedCount} 张照片</Text>
            )}
          </Space>
        </Space>
      </Card>

      {result && (
        <Card
          title="导出结果"
          size="small"
          extra={
            <Button icon={<FolderOpenOutlined />} onClick={() => void openTarget()}>
              打开导出目录
            </Button>
          }
        >
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type={result.skipped.length > 0 ? 'warning' : 'success'}
              showIcon
              message={result.message || '导出完成'}
              description={`预览图 ${result.previewCount} 张 · 交付图 ${result.deliveryCount} 张 · 共 ${formatBytes(
                result.totalBytes
              )}`}
            />

            <Descriptions column={2} size="small" bordered>
              <Descriptions.Item label="导出目录" span={2}>
                <Text copyable className="photo-export-path">
                  {result.targetDir}
                </Text>
              </Descriptions.Item>
              <Descriptions.Item label="预览图">{result.previewCount} 张</Descriptions.Item>
              <Descriptions.Item label="交付图">{result.deliveryCount} 张</Descriptions.Item>
              <Descriptions.Item label="总体积">{formatBytes(result.totalBytes)}</Descriptions.Item>
              <Descriptions.Item label="跳过项">{result.skipped.length} 张</Descriptions.Item>
              {result.manifestPath && (
                <Descriptions.Item label="交付清单" span={2}>
                  <Text copyable className="photo-export-path">
                    {result.manifestPath}
                  </Text>
                </Descriptions.Item>
              )}
            </Descriptions>

            {result.skipped.length > 0 && (
              <List
                size="small"
                bordered
                className="photo-export-skipped"
                dataSource={result.skipped}
                rowKey={(item) => `${item.fileId}-${item.reason}`}
                renderItem={(item) => (
                  <List.Item>
                    <Space direction="vertical" size={2} style={{ width: '100%' }}>
                      <Text strong>{item.name}</Text>
                      <Text type="secondary">{item.reason}</Text>
                    </Space>
                  </List.Item>
                )}
              />
            )}
          </Space>
        </Card>
      )}
    </div>
  )
}
