// 2026-12-03 · 1.0.0 选片批次记录抽屉：查看每轮导出 / 导入留痕，并对已导入批次撤销（恢复三轨快照）。
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Alert,
  Button,
  Drawer,
  Empty,
  Popconfirm,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
  message
} from 'antd'
import { ReloadOutlined, UndoOutlined } from '@ant-design/icons'
import type { TableColumnsType } from 'antd'
import { api } from '@/api'
import type { PickRoundRecord } from '@shared/types'

const { Text } = Typography

const ROUND_STATUS: Record<
  PickRoundRecord['status'],
  { label: string; color: string }
> = {
  exported: { label: '已导出', color: 'blue' },
  imported: { label: '已导入', color: 'green' },
  done: { label: '已完成', color: 'cyan' }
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

export interface PickRoundDrawerProps {
  open: boolean
  projectId: string
  onClose: () => void
  /** 撤销导入成功后调用，供选片台刷新照片状态。 */
  onChanged?: () => void
}

export default function PickRoundDrawer({
  open,
  projectId,
  onClose,
  onChanged
}: PickRoundDrawerProps): JSX.Element {
  const [rounds, setRounds] = useState<PickRoundRecord[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [undoingId, setUndoingId] = useState<string | null>(null)

  const aliveRef = useRef(true)
  const loadSeqRef = useRef(0)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const loadRounds = useCallback(async (): Promise<void> => {
    if (!projectId) return
    const seq = loadSeqRef.current + 1
    loadSeqRef.current = seq
    setLoading(true)
    setLoadError(null)
    try {
      const result = await api.picker.rounds(projectId)
      if (!aliveRef.current || seq !== loadSeqRef.current) return
      if (result.ok && result.data) {
        setRounds(result.data)
      } else {
        const error = result.error || '加载批次记录失败'
        setLoadError(error)
        message.error(error)
      }
    } catch (error) {
      if (!aliveRef.current || seq !== loadSeqRef.current) return
      const text = error instanceof Error ? error.message : '加载批次记录失败'
      setLoadError(text)
      message.error(text)
    } finally {
      if (aliveRef.current && seq === loadSeqRef.current) setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    if (!open) return
    void loadRounds()
  }, [open, loadRounds])

  const handleUndo = async (round: PickRoundRecord): Promise<void> => {
    if (undoingId) return
    setUndoingId(round.id)
    try {
      const result = await api.picker.undoImport(round.id)
      if (!aliveRef.current) return
      if (!result.ok) {
        message.error(result.error || '撤销导入失败')
        return
      }
      message.success(`已撤销第 ${round.round} 轮导入，照片状态已恢复到导入前`)
      await loadRounds()
      onChanged?.()
    } catch (error) {
      if (aliveRef.current) {
        message.error(error instanceof Error ? error.message : '撤销导入失败')
      }
    } finally {
      if (aliveRef.current) setUndoingId(null)
    }
  }

  const columns: TableColumnsType<PickRoundRecord> = [
    {
      title: '轮次',
      dataIndex: 'round',
      width: 70,
      render: (_value, record) => <Text strong>第 {record.round} 轮</Text>
    },
    {
      title: '选片包',
      dataIndex: 'packageId',
      width: 150,
      render: (_value, record) => (
        <Tooltip title={record.packageId}>
          <Text copyable={{ text: record.packageId }} style={{ fontSize: 12 }}>
            {record.packageId.slice(0, 12)}
            {record.packageId.length > 12 ? '…' : ''}
          </Text>
        </Tooltip>
      )
    },
    {
      title: '场次',
      dataIndex: 'sessionId',
      width: 90,
      render: (_value, record) =>
        record.sessionId ? (
          <Text type="secondary" style={{ fontSize: 12 }} ellipsis={{ tooltip: record.sessionId }}>
            {record.sessionId}
          </Text>
        ) : (
          <Text type="secondary">全部</Text>
        )
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 84,
      render: (_value, record) => {
        const meta = ROUND_STATUS[record.status]
        return (
          <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>
            {meta.label}
          </Tag>
        )
      }
    },
    {
      title: '客户',
      dataIndex: 'clientName',
      width: 90,
      render: (_value, record) =>
        record.clientName ? (
          <Text ellipsis={{ tooltip: record.clientName }}>{record.clientName}</Text>
        ) : (
          <Text type="secondary">—</Text>
        )
    },
    {
      title: '导出时间',
      dataIndex: 'exportedAt',
      width: 140,
      render: (_value, record) => (
        <Text style={{ fontSize: 12 }}>{formatTime(record.exportedAt)}</Text>
      )
    },
    {
      title: '导入时间',
      dataIndex: 'importedAt',
      width: 140,
      render: (_value, record) => (
        <Text type="secondary" style={{ fontSize: 12 }}>
          {formatTime(record.importedAt)}
        </Text>
      )
    },
    {
      title: '统计',
      dataIndex: 'summary',
      width: 170,
      render: (_value, record) =>
        record.summary ? (
          <Space size={2} wrap>
            <Tag color="#52c41a">选 {record.summary.selected}</Tag>
            <Tag color="#1677ff">备 {record.summary.backup}</Tag>
            <Tag color="#ff4d4f">淘 {record.summary.rejected}</Tag>
            <Tag>未 {record.summary.unmarked}</Tag>
          </Space>
        ) : (
          <Text type="secondary">—</Text>
        )
    },
    {
      title: '操作',
      dataIndex: 'id',
      width: 104,
      fixed: 'right',
      render: (_value, record) => {
        if (!record.importedAt) return <Text type="secondary">—</Text>
        const undoable = Boolean(record.undo)
        return (
          <Tooltip
            title={undoable ? '' : '该批次没有可撤销快照（可能是旧版本数据）'}
            placement="left"
          >
            <Popconfirm
              title={`撤销第 ${record.round} 轮导入？`}
              description="将恢复导入前的本地 / 客户 / 终选三轨数据，客户回传结果会被移除。"
              okText="撤销导入"
              cancelText="取消"
              disabled={!undoable || undoingId === record.id}
              onConfirm={() => void handleUndo(record)}
            >
              <Button
                type="link"
                size="small"
                danger
                icon={<UndoOutlined />}
                disabled={!undoable}
                loading={undoingId === record.id}
              >
                撤销导入
              </Button>
            </Popconfirm>
          </Tooltip>
        )
      }
    }
  ]

  return (
    <Drawer
      title="选片批次记录"
      open={open}
      width={900}
      onClose={onClose}
      extra={
        <Button
          size="small"
          icon={<ReloadOutlined />}
          loading={loading}
          onClick={() => void loadRounds()}
        >
          刷新
        </Button>
      }
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Alert
          type="info"
          showIcon
          message="每导出一次选片包生成一条批次；客户回传导入后可在此撤销。"
          description="撤销会恢复导入前的三轨快照（本地 / 客户 / 终选），不会改动磁盘上的原片。"
        />

        {loadError && rounds.length === 0 ? (
          <Alert
            type="error"
            showIcon
            message="加载批次记录失败"
            description={loadError}
            action={
              <Button size="small" onClick={() => void loadRounds()}>
                重试
              </Button>
            }
          />
        ) : null}

        <Table<PickRoundRecord>
          rowKey="id"
          size="small"
          loading={loading}
          columns={columns}
          dataSource={rounds}
          pagination={false}
          scroll={{ x: 1080 }}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="还没有批次记录；导出选片包后会自动生成"
              />
            )
          }}
        />
      </Space>
    </Drawer>
  )
}
