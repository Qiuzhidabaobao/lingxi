// 外部链接面板：展示 .ai 里引用了、但源文件不在项目目录内的文件。
// 默认折叠成一行摘要，展开后是表格；复制只把源文件复制到 <项目根>/链接图，
// 不会（也无法）改写 .ai 里的链接路径，复制后仍需在 Illustrator 里重新链接。
import { useMemo, useState } from 'react'
import { App as AntdApp, Button, Spin, Table, Tag, Tooltip, Typography } from 'antd'
import type { TableColumnsType } from 'antd'
import { CopyOutlined, DownOutlined, ReloadOutlined, RightOutlined } from '@ant-design/icons'
import { api } from '@/api'
import type { ExternalLinkedFile, ProjectLinkIndex } from '@shared/types'

const { Text } = Typography

/** 表格每页行数：外部链接可能有几百条，分页避免展开后占满整屏。 */
const PAGE_SIZE = 10

/** 可复制的前提：源文件仍在，且确实在项目目录之外。 */
function isAvailable(item: ExternalLinkedFile): boolean {
  return item.exists && item.outsideProject
}

/** 取所在目录（兼容 Windows 反斜杠与正斜杠）；完整路径放在 tooltip 里。 */
function dirOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return index > 0 ? trimmed.slice(0, index) : trimmed
}

/** 使用方悬停提示：每行「AI 文件名 ×次数」。 */
function usageTooltip(item: ExternalLinkedFile): JSX.Element {
  return (
    <div>
      {item.usage.map((usage) => (
        <div key={usage.fileId}>
          {usage.fileName}
          {usage.count > 1 ? ` ×${usage.count}` : ''}
        </div>
      ))}
    </div>
  )
}

interface ExternalLinksPanelProps {
  projectId: string
  /** 链接索引；null 表示还没构建完成（或构建失败，见 error）。 */
  index: ProjectLinkIndex | null
  loading: boolean
  error: string | null
  /** 刷新索引（refresh=true 强制主进程重新聚合）。 */
  onRefresh: () => void | Promise<void>
  /** 复制成功后触发项目扫描并刷新索引（复用文件库已有的扫描流程）。 */
  onCopied: () => void | Promise<void>
}

export default function ExternalLinksPanel({
  projectId,
  index,
  loading,
  error,
  onRefresh,
  onCopied
}: ExternalLinksPanelProps): JSX.Element {
  const { message } = AntdApp.useApp()
  const [expanded, setExpanded] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  // 单条复制中的路径（同一时间只允许复制一条）
  const [copyingPath, setCopyingPath] = useState<string | null>(null)
  // 「全部复制」串行执行中
  const [copyingAll, setCopyingAll] = useState(false)

  // 可用项优先：多数外部链接已丢失，先让能处理的排在前面。
  const rows = useMemo(() => {
    return [...(index?.external ?? [])].sort((a, b) => {
      const diff = Number(isAvailable(b)) - Number(isAvailable(a))
      return diff !== 0 ? diff : a.fileName.localeCompare(b.fileName, 'zh-CN')
    })
  }, [index])

  const available = rows.filter(isAvailable)
  const skipped = index?.skipped ?? 0
  const missingCount = rows.length - available.length
  const summary =
    rows.length === 0
      ? '外部链接：无'
      : `外部链接 ${rows.length} 个（可用 ${available.length} · 已丢失 ${missingCount}）`

  const refresh = async (): Promise<void> => {
    setRefreshing(true)
    try {
      await onRefresh()
    } finally {
      setRefreshing(false)
    }
  }

  const copyItem = async (
    item: ExternalLinkedFile
  ): Promise<{ ok: true; relativePath: string } | { ok: false; error: string }> => {
    try {
      const r = await api.files.copyExternal(projectId, item.path)
      if (r.ok && r.data) return { ok: true, relativePath: r.data.relativePath }
      return { ok: false, error: r.error || '复制失败' }
    } catch {
      return { ok: false, error: '复制失败' }
    }
  }

  const handleCopy = async (item: ExternalLinkedFile): Promise<void> => {
    if (copyingAll || copyingPath !== null) return
    setCopyingPath(item.path)
    try {
      const result = await copyItem(item)
      if (!result.ok) {
        message.error(`${item.fileName}：${result.error}`)
        return
      }
      message.success(
        `已复制到 ${result.relativePath}，请在 Illustrator 的「链接」面板中重新链接到新位置`
      )
      await onCopied()
    } finally {
      setCopyingPath(null)
    }
  }

  // 全部复制：只处理可用的，串行执行，逐个提示失败原因；成功后只扫描一次项目。
  const handleCopyAll = async (): Promise<void> => {
    if (available.length === 0 || copyingAll || copyingPath !== null) return
    setCopyingAll(true)
    let copied = 0
    try {
      for (const item of available) {
        const result = await copyItem(item)
        if (result.ok) copied += 1
        else message.error(`${item.fileName}：${result.error}`)
      }
      if (copied > 0) {
        message.success(
          `已复制 ${copied} 个文件到 链接图，请在 Illustrator 的「链接」面板中重新链接到新位置`
        )
        await onCopied()
      }
    } finally {
      setCopyingAll(false)
    }
  }

  const columns: TableColumnsType<ExternalLinkedFile> = [
    {
      title: '文件名',
      dataIndex: 'fileName',
      width: 180,
      render: (_value, item) => (
        <Text ellipsis={{ tooltip: item.fileName }} style={{ display: 'block', maxWidth: 170 }}>
          {item.fileName}
        </Text>
      )
    },
    {
      title: '位置',
      key: 'location',
      width: 280,
      render: (_value, item) => {
        const fullPath = item.resolvedPath || item.path
        return (
          <Tooltip title={fullPath}>
            <Text type="secondary" ellipsis style={{ display: 'block', maxWidth: 270 }}>
              {dirOf(fullPath) || '—'}
            </Text>
          </Tooltip>
        )
      }
    },
    {
      title: '使用它的 AI',
      key: 'usage',
      width: 110,
      render: (_value, item) => (
        <Tooltip title={usageTooltip(item)}>
          <Text style={{ borderBottom: '1px dashed #d9d9d9', cursor: 'help' }}>
            {item.usage.length} 个
          </Text>
        </Tooltip>
      )
    },
    {
      title: '状态',
      key: 'status',
      width: 90,
      render: (_value, item) =>
        isAvailable(item) ? <Tag color="success">可用</Tag> : <Tag>已丢失</Tag>
    },
    {
      title: '操作',
      key: 'action',
      width: 130,
      render: (_value, item) => {
        const usable = isAvailable(item)
        const reason = usable
          ? undefined
          : item.exists
            ? '文件在项目目录内，无需复制'
            : '源文件已丢失，无法复制'
        return (
          <Tooltip title={reason}>
            <span style={{ display: 'inline-block' }}>
              <Button
                size="small"
                icon={<CopyOutlined />}
                disabled={!usable || copyingAll || (copyingPath !== null && copyingPath !== item.path)}
                loading={copyingPath === item.path}
                onClick={() => void handleCopy(item)}
              >
                复制到链接图
              </Button>
            </span>
          </Tooltip>
        )
      }
    }
  ]

  // 索引还没构建完成：只占一行，不阻塞文件列表首屏。
  if (!index) {
    return (
      <div
        style={{
          marginBottom: 12,
          padding: '6px 10px',
          border: '1px solid #f0f0f0',
          borderRadius: 8,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap'
        }}
      >
        {loading ? (
          <>
            <Spin size="small" />
            <Text type="secondary">索引构建中…</Text>
            <Text type="secondary" style={{ fontSize: 12 }}>
              首次构建需要解析项目里的 .ai，可能较慢
            </Text>
          </>
        ) : (
          <>
            <Text>外部链接：读取失败</Text>
            {error && (
              <Text type="danger" style={{ fontSize: 12 }}>
                {error}
              </Text>
            )}
            <div style={{ flex: 1 }} />
            <Button size="small" icon={<ReloadOutlined />} onClick={() => void refresh()}>
              重试
            </Button>
          </>
        )}
      </div>
    )
  }

  return (
    <div
      style={{
        marginBottom: 12,
        border: '1px solid #f0f0f0',
        borderRadius: 8,
        background: '#fff'
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '4px 10px',
          flexWrap: 'wrap'
        }}
      >
        <Button
          type="text"
          size="small"
          disabled={rows.length === 0}
          icon={expanded ? <DownOutlined /> : <RightOutlined />}
          onClick={() => setExpanded((prev) => !prev)}
          style={{ paddingInline: 0 }}
        >
          <Text strong style={{ fontSize: 13 }}>
            {summary}
          </Text>
        </Button>
        {skipped > 0 && (
          <Text type="secondary" style={{ fontSize: 12 }}>
            另有 {skipped} 份过大/无法解析的 AI 未纳入
          </Text>
        )}
        {error && (
          <Text type="danger" style={{ fontSize: 12 }}>
            刷新失败：{error}
          </Text>
        )}
        <div style={{ flex: 1 }} />
        <Button
          size="small"
          icon={<ReloadOutlined />}
          loading={refreshing || loading}
          disabled={refreshing || loading}
          onClick={() => void refresh()}
        >
          刷新
        </Button>
        <Button
          size="small"
          type="primary"
          ghost
          icon={<CopyOutlined />}
          disabled={available.length === 0 || copyingAll || copyingPath !== null}
          loading={copyingAll}
          onClick={() => void handleCopyAll()}
        >
          全部复制
        </Button>
      </div>

      {expanded && rows.length > 0 && (
        <div style={{ borderTop: '1px solid #f0f0f0', padding: '4px 10px 10px' }}>
          <Table<ExternalLinkedFile>
            size="small"
            scroll={{ x: 860 }}
            rowKey={(item) => `${item.resolvedPath ?? ''}|${item.path}`}
            columns={columns}
            dataSource={rows}
            pagination={
              rows.length > PAGE_SIZE
                ? {
                    pageSize: PAGE_SIZE,
                    size: 'small',
                    showSizeChanger: false,
                    showTotal: (total) => `共 ${total} 个`
                  }
                : false
            }
          />
        </div>
      )}
    </div>
  )
}
