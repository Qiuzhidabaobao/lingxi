// 2026-12-03 · 1.0.0 选片回传核对对话框：展示包信息 / 统计 / 冲突与警告，人工裁决后写入客户轨并支持撤销。
import { useEffect, useRef, useState } from 'react'
import {
  Alert,
  Button,
  Checkbox,
  Col,
  Descriptions,
  Empty,
  Modal,
  Row,
  Select,
  Space,
  Spin,
  Statistic,
  Table,
  Tag,
  Typography,
  message
} from 'antd'
import { FileImageOutlined, UndoOutlined, WarningOutlined } from '@ant-design/icons'
import type { TableColumnsType } from 'antd'
import { api } from '@/api'
import type {
  PickDiffItem,
  PickDiffKind,
  PickImportApplyResult,
  PickImportPreview,
  PickStatus,
  PickVerdict
} from '@shared/types'
import type { PickVerdictStrategy } from '@shared/industry'

const { Text } = Typography

const STATUS_META: Record<PickStatus, { label: string; color: string }> = {
  selected: { label: '选中', color: '#52c41a' },
  backup: { label: '备选', color: '#1677ff' },
  rejected: { label: '淘汰', color: '#ff4d4f' },
  unmarked: { label: '未标', color: '#b6bdc9' }
}

const KIND_META: Record<PickDiffKind, { label: string; color: string }> = {
  'auto-client': { label: '自动采纳客户', color: 'green' },
  same: { label: '状态一致', color: 'default' },
  conflict: { label: '冲突', color: 'red' },
  'local-only': { label: '仅本地', color: 'blue' },
  'missing-in-manifest': { label: '清单缺失', color: 'orange' },
  'missing-in-result': { label: '结果缺失', color: 'orange' },
  'missing-file': { label: '文件缺失', color: 'volcano' },
  'digest-mismatch': { label: '摘要不一致', color: 'magenta' }
}

const STRATEGY_OPTIONS: Array<{
  value: PickVerdictStrategy
  label: string
  description: string
}> = [
  {
    value: 'client-first',
    label: '客户优先（client-first）',
    description: '客户回传的状态覆盖本地意见，冲突按客户结果落库。'
  },
  {
    value: 'studio-first',
    label: '摄影师优先（studio-first）',
    description: '保留本地意见，客户结果只写入客户轨，不改变终选。'
  },
  {
    value: 'take-high',
    label: '取高优先级（take-high）',
    description: '按「选中 > 备选 > 淘汰 > 未标」取优先级更高的一条。'
  },
  {
    value: 'manual',
    label: '逐条手动（manual）',
    description: '只按下方逐条裁决处理，未指定的冲突保留后端默认重裁结果。'
  }
]

const ACTION_OPTIONS: Array<{ value: PickVerdict['action']; label: string }> = [
  { value: 'adopt-client', label: '采纳客户' },
  { value: 'keep-local', label: '保留本地' },
  { value: 'take-high', label: '取高优先级' },
  { value: 'reset', label: '都不要' }
]

const ACTION_PLACEHOLDER: Record<PickVerdictStrategy, string> = {
  'client-first': '按策略：采纳客户',
  'studio-first': '按策略：保留本地',
  'take-high': '按策略：取高优先级',
  manual: '请选择处理方式'
}

function formatTime(ms?: number): string {
  if (!ms) return '—'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  })
}

function StatusTag({ status }: { status?: PickStatus }): JSX.Element {
  if (!status) return <Text type="secondary">—</Text>
  const meta = STATUS_META[status]
  return (
    <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>
      {meta.label}
    </Tag>
  )
}

/** 冲突行缩略图：每行独立请求 96px 小图，卸载后丢弃迟到的结果。 */
function ConflictThumb({ fileId }: { fileId: string }): JSX.Element {
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    setUrl(null)
    setFailed(false)
    void api.files
      .thumbSmall(fileId, 96)
      .then((result) => {
        if (!alive) return
        if (result.ok && result.data && result.data.dataUrl) setUrl(result.data.dataUrl)
        else setFailed(true)
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [fileId])

  if (url) return <img className="import-thumb" src={url} alt="" draggable={false} />
  return (
    <div className="import-thumb import-thumb-empty">
      {failed ? <FileImageOutlined /> : <Spin size="small" />}
    </div>
  )
}

export interface ImportPreviewDialogProps {
  open: boolean
  preview: PickImportPreview | null
  onClose: () => void
  /** 写入成功后调用；参数包含 applied / conflictsResolved / skipped 与可撤销标记。 */
  onApplied?: (result: PickImportApplyResult) => void
  /** 项目默认裁决策略（来自 PickerData.verdictPolicy）；缺省 client-first。 */
  defaultStrategy?: PickVerdictStrategy
}

export default function ImportPreviewDialog({
  open,
  preview,
  onClose,
  onApplied,
  defaultStrategy
}: ImportPreviewDialogProps): JSX.Element {
  const [strategy, setStrategy] = useState<PickVerdictStrategy>('client-first')
  const [verdicts, setVerdicts] = useState<Record<string, PickVerdict['action']>>({})
  const [markDone, setMarkDone] = useState(false)
  const [applying, setApplying] = useState(false)
  const [result, setResult] = useState<PickImportApplyResult | null>(null)

  const aliveRef = useRef(true)
  const previewToken = preview?.token ?? ''

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  // 每次打开 / 换一份预览都重置裁决，避免把上一包的勾选带到新包。
  useEffect(() => {
    if (!open) return
    setStrategy(defaultStrategy ?? 'client-first')
    setVerdicts({})
    setMarkDone(false)
    setResult(null)
    setApplying(false)
    // defaultStrategy 只在打开时取快照，避免写库期间父组件刷新把用户选择重置。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, previewToken])

  const applyPreview = async (): Promise<void> => {
    if (!preview || applying) return
    setApplying(true)
    try {
      const verdictList: PickVerdict[] = Object.entries(verdicts).map(([fileId, action]) => ({
        fileId,
        action
      }))
      const applied = await api.picker.importApply({
        token: preview.token,
        strategy,
        verdicts: verdictList.length > 0 ? verdictList : undefined,
        markDone
      })
      if (!aliveRef.current) return
      if (!applied.ok || !applied.data) {
        message.error(applied.error || '应用回传结果失败')
        return
      }
      setResult(applied.data)
      onApplied?.(applied.data)
      message.success(
        `已应用 ${applied.data.applied} 张，处理冲突 ${applied.data.conflictsResolved} 条`
      )
    } catch (error) {
      if (aliveRef.current) {
        message.error(error instanceof Error ? error.message : '应用回传结果失败')
      }
    } finally {
      if (aliveRef.current) setApplying(false)
    }
  }

  const strategyMeta = STRATEGY_OPTIONS.find((item) => item.value === strategy)

  const columns: TableColumnsType<PickDiffItem> = [
    {
      title: '缩略图',
      dataIndex: 'fileId',
      width: 78,
      render: (_value, row) => <ConflictThumb fileId={row.fileId} />
    },
    {
      title: '文件',
      dataIndex: 'name',
      width: 210,
      render: (_value, row) => (
        <div className="import-file-cell">
          <Text strong ellipsis={{ tooltip: row.name }} style={{ display: 'block' }}>
            {row.name || row.fileId}
          </Text>
          <Tag color={KIND_META[row.kind]?.color} style={{ marginInlineEnd: 0 }}>
            {KIND_META[row.kind]?.label ?? row.kind}
          </Tag>
        </div>
      )
    },
    {
      title: '本地状态',
      dataIndex: 'localStatus',
      width: 92,
      render: (_value, row) => <StatusTag status={row.localStatus} />
    },
    {
      title: '客户状态',
      dataIndex: 'clientStatus',
      width: 92,
      render: (_value, row) => <StatusTag status={row.clientStatus} />
    },
    {
      title: '备注',
      dataIndex: 'localNote',
      render: (_value, row) => (
        <div className="import-notes">
          <div className="import-note-line">
            <span className="import-note-label">本地</span>
            {row.localNote || '—'}
          </div>
          <div className="import-note-line">
            <span className="import-note-label">客户</span>
            {row.clientNote || '—'}
          </div>
          {row.message && <div className="import-note-line import-note-message">{row.message}</div>}
        </div>
      )
    },
    {
      title: '处理方式',
      dataIndex: 'fileId',
      width: 150,
      render: (_value, row) => (
        <Select<PickVerdict['action']>
          size="small"
          style={{ width: '100%' }}
          allowClear
          placeholder={ACTION_PLACEHOLDER[strategy]}
          value={verdicts[row.fileId]}
          options={ACTION_OPTIONS}
          onChange={(value) =>
            setVerdicts((previous) => {
              const next = { ...previous }
              if (value) next[row.fileId] = value
              else delete next[row.fileId]
              return next
            })
          }
        />
      )
    }
  ]

  const footer = result ? (
    <Button type="primary" onClick={onClose}>
      完成
    </Button>
  ) : (
    <Space>
      <Button disabled={applying} onClick={onClose}>
        取消
      </Button>
      <Button type="primary" loading={applying} onClick={() => void applyPreview()}>
        应用回传结果
      </Button>
    </Space>
  )

  return (
    <Modal
      open={open}
      title="导入选片回传"
      width={980}
      onCancel={() => {
        if (!applying) onClose()
      }}
      maskClosable={!applying}
      keyboard={!applying}
      destroyOnHidden
      footer={footer}
    >
      {!preview ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有可应用的选片回传" />
      ) : result ? (
        <div className="import-result">
          <Alert
            type="success"
            showIcon
            message="回传结果已写入"
            description={`共应用 ${result.applied} 张，处理冲突 ${result.conflictsResolved} 条，跳过 ${result.skipped} 条。`}
          />
          <Row gutter={12} className="import-result-stats">
            <Col span={8}>
              <Statistic title="已应用" value={result.applied} />
            </Col>
            <Col span={8}>
              <Statistic title="冲突已处理" value={result.conflictsResolved} />
            </Col>
            <Col span={8}>
              <Statistic title="跳过" value={result.skipped} />
            </Col>
          </Row>
          {result.undoable && (
            <Alert
              type="info"
              showIcon
              icon={<UndoOutlined />}
              message="本次导入可撤销"
              description={`导入前的三轨快照已保留（第 ${result.round.round} 轮，选片包 ${result.round.packageId}）。可在「选片台 → 批次记录」中撤销导入，恢复导入前的本地 / 客户 / 终选数据。`}
            />
          )}
        </div>
      ) : (
        <div className="import-body">
          <Descriptions size="small" column={2} bordered>
            <Descriptions.Item label="场次">
              {preview.sessionName || preview.sessionId || '全部照片'}
            </Descriptions.Item>
            <Descriptions.Item label="轮次">第 {preview.round} 轮</Descriptions.Item>
            <Descriptions.Item label="客户">{preview.clientName || '未填写'}</Descriptions.Item>
            <Descriptions.Item label="导出时间">
              {formatTime(preview.exportedAt)}
            </Descriptions.Item>
            <Descriptions.Item label="选片包" span={2}>
              <Text copyable={{ text: preview.packageId }}>{preview.packageId}</Text>
            </Descriptions.Item>
            <Descriptions.Item label="来源" span={2}>
              <Text ellipsis={{ tooltip: preview.sourcePath }}>{preview.sourcePath}</Text>
            </Descriptions.Item>
            {preview.clientNote && (
              <Descriptions.Item label="客户留言" span={2}>
                {preview.clientNote}
              </Descriptions.Item>
            )}
          </Descriptions>

          <Row gutter={12} className="import-stats">
            <Col xs={12} md={6}>
              <Statistic title="总数" value={preview.total} />
            </Col>
            <Col xs={12} md={6}>
              <Statistic title="自动采纳" value={preview.autoCount} />
            </Col>
            <Col xs={12} md={6}>
              <Statistic
                title="冲突"
                value={preview.conflicts.length}
                valueStyle={preview.conflicts.length > 0 ? { color: '#cf1322' } : undefined}
              />
            </Col>
            <Col xs={12} md={6}>
              <Statistic
                title="警告"
                value={preview.warnings.length}
                valueStyle={preview.warnings.length > 0 ? { color: '#d46b08' } : undefined}
              />
            </Col>
          </Row>

          <Space wrap size={8} className="import-summary">
            <Text type="secondary">回传汇总：</Text>
            <Tag color={STATUS_META.selected.color}>选中 {preview.summary.selected}</Tag>
            <Tag color={STATUS_META.backup.color}>备选 {preview.summary.backup}</Tag>
            <Tag color={STATUS_META.rejected.color}>淘汰 {preview.summary.rejected}</Tag>
            <Tag>未标 {preview.summary.unmarked}</Tag>
          </Space>

          <div className="import-strategy">
            <div className="import-strategy-row">
              <Text strong>批量裁决策略</Text>
              <Select<PickVerdictStrategy>
                style={{ width: 240 }}
                value={strategy}
                options={STRATEGY_OPTIONS.map((item) => ({
                  label: item.label,
                  value: item.value
                }))}
                onChange={(value) => setStrategy(value)}
                disabled={applying}
              />
            </div>
            <Text type="secondary" className="import-strategy-hint">
              {strategyMeta?.description}
              下方逐条 Select 会覆盖批量策略。
            </Text>
            <Checkbox
              checked={markDone}
              disabled={applying}
              onChange={(event) => setMarkDone(event.target.checked)}
            >
              客户已在选片工具中标记「完成」
            </Checkbox>
          </div>

          {preview.warnings.length > 0 && (
            <Alert
              type="warning"
              showIcon
              icon={<WarningOutlined />}
              message={`警告 ${preview.warnings.length} 项：默认不写入，仅作提示`}
              description={
                <div className="import-warnings">
                  <Text type="secondary" className="import-warning-tip">
                    摘要不一致 / 清单缺失 / 文件缺失等问题不会写入客户轨，请核对源文件后决定是否继续。
                  </Text>
                  {preview.warnings.slice(0, 30).map((warning, index) => (
                    <div className="import-warning-row" key={`${warning.fileId}-${index}`}>
                      <Tag color={KIND_META[warning.kind]?.color}>
                        {KIND_META[warning.kind]?.label ?? warning.kind}
                      </Tag>
                      <span className="import-warning-name" title={warning.name}>
                        {warning.name || warning.fileId}
                      </span>
                      <span className="import-warning-message">
                        {warning.message || warning.kind}
                      </span>
                    </div>
                  ))}
                  {preview.warnings.length > 30 && (
                    <Text type="secondary">仅显示前 30 条，剩余 {preview.warnings.length - 30} 条略。</Text>
                  )}
                </div>
              }
            />
          )}

          <div className="import-conflicts">
            <Text strong>
              冲突 {preview.conflicts.length} 项
              {preview.conflicts.length > 0 ? '（逐条确认后应用）' : ''}
            </Text>
            <Table<PickDiffItem>
              rowKey="fileId"
              size="small"
              columns={columns}
              dataSource={preview.conflicts}
              pagination={false}
              scroll={{ x: 820, y: 340 }}
              locale={{
                emptyText: (
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description="本次没有需要人工裁决的冲突"
                  />
                )
              }}
            />
          </div>
        </div>
      )}
    </Modal>
  )
}
