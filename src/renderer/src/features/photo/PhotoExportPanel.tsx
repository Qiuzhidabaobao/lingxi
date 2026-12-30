// 2026-12-03 · 1.1.0 摄影版一键导出面板：范围、预览 / 交付、水印、命名与交付清单。
import { formatBytes } from '@/utils/displayFormat'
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
import { fileTypeOf } from '@shared/fileTypes'
import { photoDeliveryKey, effectiveStatus as pickStatusOf, photoDeliveryRows } from '@shared/workflow'
import { resolveIndustry, roleLabelName } from '@shared/industry'
import type {
  PhotoExportOptions,
  PhotoExportResult,
  PhotoExportScope,
  PhotoExportWatermark,
  PickerData
} from '@shared/types'
import './PhotoExportPanel.css'

const { Text } = Typography

type WatermarkPosition = PhotoExportWatermark['position']
/** 默认命名模板：项目_场次_序号_原文件名。 */
const DEFAULT_NAMING = '{project}_{session}_{seq}_{name}'

const WATERMARK_POSITION_OPTIONS: Array<{ label: string; value: WatermarkPosition }> = [
  { label: '居中', value: 'center' },
  { label: '平铺', value: 'tile' },
  { label: '右下', value: 'bottom-right' }
]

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

  const [scope, setScope] = useState<PhotoExportScope>('selected')
  const [sessionId, setSessionId] = useState<string | undefined>(undefined)
  const [includePreview, setIncludePreview] = useState(false)
  const [finishedOnly,setFinishedOnly]=useState(false)
  const [includeDelivery, setIncludeDelivery] = useState(true)
  const [quality, setQuality] = useState(80)
  const [watermarkEnabled, setWatermarkEnabled] = useState(false)
  const [watermarkText, setWatermarkText] = useState('')
  const [watermarkPosition, setWatermarkPosition] = useState<WatermarkPosition>('bottom-right')
  const [naming, setNaming] = useState(DEFAULT_NAMING)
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
    let all = 0
    let selected = 0
    let backup = 0
    let final = 0
    for (const file of files) {
      // 主进程导出时会排除 offline 照片，这里用同一口径计数。
      if (file.offline) continue
      all += 1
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
    return { all, selected, backup, final, bySession }
  }, [data, finalIdSet])

  const plan = useMemo(() => {
    const rows = photoDeliveryRows(data?.files ?? [], scope, sessionId, finalIdSet)
    const online = rows.filter(file => !file.offline)
    const formats = new Map<string, number>()
    let raw = 0
    for (const file of online) {
      const ext = file.ext.replace(/^\./, '').toUpperCase()
      formats.set(ext, (formats.get(ext) ?? 0) + 1)
      if (fileTypeOf(file.ext).key === 'raw') raw++
    }
    return { rows, online, raw, offline: rows.length - online.length,
      formats: Array.from(formats, ([ext, n]) => `${ext} × ${n}`).join('、') }
  }, [scope, sessionId, data, finalIdSet])
  const expectedCount = plan.online.length

  const sessions = data?.sessions ?? []
  // 水印只作用于预览图：不导出预览图时，水印开关不参与校验，也不传给主进程。
  const watermarkActive = includePreview && watermarkEnabled
  const canRun =
    Boolean(projectId) &&
    Boolean(targetDir) &&
    expectedCount > 0 &&
    (includePreview || includeDelivery) &&
    (scope !== 'session' || Boolean(sessionId)) &&
    (!watermarkActive || Boolean(watermarkText.trim())) &&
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
    if (watermarkActive && !watermarkValue) {
      message.warning('请填写水印文字，或关闭水印')
      return
    }

    const options: PhotoExportOptions = {
      projectId,
      expectedDelivery: plan.online.map(file => photoDeliveryKey(file,finishedOnly)),
      scope,
      sessionId: scope === 'session' ? sessionId : undefined,
      targetDir,
      // 旧契约字段照传：交付图恒为原图复制，这三个值主进程已忽略。
      format: 'original',
      longEdge: 0,
      quality,
      watermark:
        watermarkActive && watermarkValue
          ? { text: watermarkValue, position: watermarkPosition }
          : null,
      includePreview,
      includeDelivery,finishedOnly,
      toSrgb: false,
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
    { value: 'selected', label: '终选入选', count: counts.selected },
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
            默认交付全项目终选入选的照片。高清交付直接复制原图并改名，保留原格式。
            可另选生成带水印的预览图和 xlsx 交付清单。
          </Text>
        </Space>
      </Card>

      <Card title="导出范围" size="small" extra={<Button size="small" disabled={running} onClick={() => setReloadKey(key => key + 1)}>刷新清单</Button>}>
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
        {scope === 'selected' && !expectedCount && <Alert type="info" message="没有在线的终选入选照片。请先选片，或手动选择其他范围。" />}
        {!!plan.rows.length && (
          <details>
            <summary>核对来源 · {plan.formats || '无在线照片'} · RAW {plan.raw} 张 · 跳过离线 {plan.offline} 张</summary>
            <List size="small" dataSource={plan.rows} pagination={{ pageSize: 10 }}
              renderItem={file => <List.Item>{file.relativePath} · {file.offline ? '离线，跳过' : file.ext}</List.Item>} />
          </details>
        )}
        {finishedOnly&&plan.online.some(f=>!f.finishId||f.finishStage==='返修')&&<Alert type="warning" message={'有 '+plan.online.filter(f=>!f.finishId||f.finishStage==='返修').length+' 张照片未出片或需复核，请先完成精修。'}/>}
        {!finishedOnly&&plan.online.some(f=>f.retouch)&&<Alert type="warning" message="当前输出原片。如需交付编辑后的照片，请勾选下方「仅用精修成片」。"/>}
        {!finishedOnly && includeDelivery && plan.raw > 0 && <Alert type="warning" message={`高清交付将直接复制 ${plan.raw} 张 RAW 原片，请确认交付范围。`} />}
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
              {finishedOnly?'生成精修交付图（PNG）':'生成高清交付图（原图复制并改名）'}
            </Checkbox>
            <Checkbox checked={finishedOnly} onChange={e=>setFinishedOnly(e.target.checked)}>仅用精修成片生成预览与交付图，缺片时停止</Checkbox>
            {!includePreview && !includeDelivery && (
              <Text type="warning">请至少勾选一种输出（预览图或交付图）</Text>
            )}
          </Space>

          <Space wrap size={12} className="photo-export-row">
            <Text className="photo-export-label">预览图质量</Text>
            <Slider
              className="photo-export-slider"
              min={60}
              max={80}
              value={quality}
              onChange={(value: number) => setQuality(value)}
              marks={{ 60: '60', 70: '70', 80: '80' }}
            />
          </Space>

          <Text type="secondary" className="photo-export-hint">
            预览图长边固定 1600，质量最高 80。
          </Text>
          {includeDelivery && !finishedOnly && (
            <Text type="secondary" className="photo-export-hint">
              高清交付图 = 原图复制并改名，不缩放、不转码、不加水印，扩展名 / EXIF / ICC 原样保留。
            </Text>
          )}
        </Space>
      </Card>

      <Card title="水印" size="small">
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space size={8}>
            <Switch
              checked={watermarkEnabled}
              disabled={!includePreview}
              onChange={(checked) => setWatermarkEnabled(checked)}
            />
            <Text>添加水印</Text>
            {!includePreview && <Text type="secondary">（未勾选预览图，水印不生效）</Text>}
          </Space>

          <Space wrap size={12} className="photo-export-row">
            <Text className="photo-export-label">水印文字</Text>
            <Input
              className="photo-export-input"
              maxLength={80}
              showCount
              disabled={!watermarkActive}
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
              disabled={!watermarkActive}
            />
          </Space>

          <Text type="secondary" className="photo-export-hint">
            只有填写了文字才会加水印；水印只作用于预览图，交付图不加水印。
          </Text>
          {watermarkActive && !watermarkText.trim() && (
            <Text type="warning">请填写水印文字，或关闭水印。</Text>
          )}
        </Space>
      </Card>

      <Card title="命名与交付清单" size="small">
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
              导出时自动追加「_预览」或「_交付」（交付图保留原扩展名）。
            </Text>
          </Space>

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
