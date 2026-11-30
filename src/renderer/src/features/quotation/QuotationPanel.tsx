// 报价单 —— 针对当前项目创建报价表：自动收录标注「定稿」的文件，支持在线编辑并导出 Excel。
// 所有主进程调用都经 @/api，并按 IpcResult（ok / data / error）处理结果。
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Col,
  Empty,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Row,
  Space,
  Table,
  Tooltip,
  Typography,
  type TableColumnsType
} from 'antd'
import {
  AccountBookOutlined,
  DeleteOutlined,
  EditOutlined,
  FileExcelOutlined,
  FileImageOutlined,
  FolderOpenOutlined,
  PlusOutlined,
  UploadOutlined
} from '@ant-design/icons'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import type { Quotation, QuotationHeader, QuotationRow } from '@shared/types'

const { Text, Title } = Typography

/** 最近一次导出结果，用于展示「打开文件」入口。 */
interface LastExport {
  id: string
  name: string
  path: string
}

/** 当天日期，格式：2025年06月01日。 */
function todayLabel(): string {
  const d = new Date()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}年${mm}月${dd}日`
}

/** 金额显示：千分位 + 两位小数。 */
function formatMoney(n: number): string {
  const v = Number.isFinite(n) ? n : 0
  return v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function toNumber(value: number | string | null | undefined, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 单行总价 = 单价 × 数量。 */
function rowTotal(row: QuotationRow): number {
  return Math.max(0, toNumber(row.unitPrice, 0)) * Math.max(0, toNumber(row.quantity, 0))
}

/** 整张报价表合计金额。 */
function quotationTotal(q: Quotation): number {
  return q.rows.reduce((sum, row) => sum + rowTotal(row), 0)
}

/** 手动添加的行（无关联文件）。 */
function emptyRow(): QuotationRow {
  return {
    id: crypto.randomUUID(),
    name: '',
    material: '',
    size: '',
    unitPrice: 0,
    quantity: 1
  }
}

/** 缩略图列：有 dataUrl 显示小图，否则显示占位图标。 */
function ThumbCell({
  dataUrl,
  fileId
}: {
  dataUrl?: string
  fileId?: string
}): JSX.Element {
  if (dataUrl) {
    return (
      <img
        src={dataUrl}
        alt="定稿文件缩略图"
        style={{
          width: 52,
          height: 38,
          objectFit: 'cover',
          borderRadius: 4,
          border: '1px solid #f0f0f0',
          background: '#fafafa'
        }}
      />
    )
  }
  return (
    <Tooltip title={fileId ? '暂无缩略图' : '手动添加的行'}>
      <div
        style={{
          width: 52,
          height: 38,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          border: '1px dashed #d9d9d9',
          borderRadius: 4,
          color: '#bfbfbf',
          background: '#fafafa'
        }}
      >
        <FileImageOutlined />
      </div>
    </Tooltip>
  )
}

/** 编辑器里的带标签输入项。 */
function Field({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <Space direction="vertical" size={4} style={{ width: '100%' }}>
      <Text type="secondary">{label}</Text>
      {children}
    </Space>
  )
}

export default function QuotationPanel(): JSX.Element {
  const currentProjectId = useAppStore((s) => s.currentProjectId)
  const currentProjectName = useAppStore((s) => s.currentProjectName)
  const { message, modal } = AntdApp.useApp()

  const [list, setList] = useState<Quotation[]>([])
  const [loading, setLoading] = useState(false)
  const [creating, setCreating] = useState(false)

  const [editorOpen, setEditorOpen] = useState(false)
  const [draft, setDraft] = useState<Quotation | null>(null)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [exportingId, setExportingId] = useState<string | null>(null)
  const [lastExport, setLastExport] = useState<LastExport | null>(null)

  /** fileId → 缩略图 dataUrl。 */
  const [thumbs, setThumbs] = useState<Map<string, string>>(() => new Map())

  const logoInputRef = useRef<HTMLInputElement>(null)

  const loadList = useCallback(async (): Promise<void> => {
    if (!currentProjectId) {
      setList([])
      return
    }
    setLoading(true)
    try {
      const r = await api.quotation.list(currentProjectId)
      if (r.ok) setList(r.data ?? [])
      else message.error(r.error || '加载报价单失败')
    } catch (e) {
      message.error(e instanceof Error ? e.message : '加载报价单失败')
    } finally {
      setLoading(false)
    }
  }, [currentProjectId, message])

  /** 批量取缩略图并缓存；失败或空结果不写入，界面显示占位。 */
  const loadThumbs = useCallback(async (rows: QuotationRow[]): Promise<void> => {
    const ids = Array.from(
      new Set(rows.map((r) => r.fileId).filter((id): id is string => Boolean(id)))
    )
    if (ids.length === 0) return
    const entries = await Promise.all(
      ids.map(async (fileId): Promise<[string, string]> => {
        try {
          const r = await api.files.thumbDataUrl(fileId)
          return [fileId, r.ok ? (r.data?.dataUrl ?? '') : '']
        } catch {
          return [fileId, '']
        }
      })
    )
    setThumbs((prev) => {
      const next = new Map(prev)
      for (const [fileId, dataUrl] of entries) {
        if (dataUrl) next.set(fileId, dataUrl)
      }
      return next
    })
  }, [])

  useEffect(() => {
    void loadList()
  }, [loadList])

  // 切换项目时关闭编辑器并清空上下文，避免把上一项目的数据带到新项目。
  useEffect(() => {
    setEditorOpen(false)
    setDraft(null)
    setDirty(false)
    setThumbs(new Map())
    setLastExport(null)
  }, [currentProjectId])

  const patchHeader = useCallback((patch: Partial<QuotationHeader>): void => {
    setDirty(true)
    setDraft((cur) => (cur ? { ...cur, header: { ...cur.header, ...patch } } : cur))
  }, [])

  const patchRow = useCallback((id: string, patch: Partial<QuotationRow>): void => {
    setDirty(true)
    setDraft((cur) =>
      cur ? { ...cur, rows: cur.rows.map((r) => (r.id === id ? { ...r, ...patch } : r)) } : cur
    )
  }, [])

  const addRow = useCallback((): void => {
    setDirty(true)
    setDraft((cur) => (cur ? { ...cur, rows: [...cur.rows, emptyRow()] } : cur))
  }, [])

  const removeRow = useCallback((id: string): void => {
    setDirty(true)
    setDraft((cur) => (cur ? { ...cur, rows: cur.rows.filter((r) => r.id !== id) } : cur))
  }, [])

  const openEditor = useCallback(
    (q: Quotation): void => {
      setDraft({ ...q, header: { ...q.header }, rows: q.rows.map((r) => ({ ...r })) })
      setDirty(false)
      setEditorOpen(true)
      void loadThumbs(q.rows)
    },
    [loadThumbs]
  )

  const closeEditor = useCallback((): void => {
    setEditorOpen(false)
    setDraft(null)
    setDirty(false)
  }, [])

  const requestClose = useCallback((): void => {
    if (!dirty) {
      closeEditor()
      return
    }
    modal.confirm({
      title: '放弃未保存的修改？',
      content: '关闭后本次编辑内容不会保留。',
      okText: '放弃并关闭',
      okButtonProps: { danger: true },
      cancelText: '继续编辑',
      onOk: closeEditor
    })
  }, [dirty, closeEditor, modal])

  const openExportFile = async (path: string): Promise<void> => {
    try {
      const r = await api.common.openPath(path)
      if (!r.ok) message.error(r.error || '打开文件失败')
    } catch (e) {
      message.error(e instanceof Error ? e.message : '打开文件失败')
    }
  }

  /** 新建报价表：自动把当前项目的「定稿」文件写进表格，落库后立即进入编辑。 */
  const createQuotation = async (): Promise<void> => {
    if (!currentProjectId) return
    setCreating(true)
    try {
      const filesResult = await api.files.list({ projectId: currentProjectId })
      if (!filesResult.ok || !filesResult.data) {
        message.error(filesResult.error || '加载项目文件失败')
        return
      }
      const finals = filesResult.data.filter((f) => f.isFinal)
      if (finals.length === 0) {
        message.warning('当前项目暂无「定稿」文件，将创建空白报价表')
      }

      const now = Date.now()
      const quotation: Quotation = {
        id: crypto.randomUUID(),
        projectId: currentProjectId,
        header: {
          projectName: currentProjectName || '',
          companyName: '',
          date: todayLabel(),
          logoDataUrl: undefined
        },
        rows: finals.map((f) => ({
          id: crypto.randomUUID(),
          fileId: f.id,
          name: f.name,
          material: '',
          size: '',
          unitPrice: 0,
          quantity: 1
        })),
        createdAt: now,
        updatedAt: now
      }

      const saved = await api.quotation.save(quotation)
      if (!saved.ok || !saved.data) {
        message.error(saved.error || '创建报价表失败')
        return
      }
      if (finals.length > 0) {
        message.success(`已把 ${finals.length} 个「定稿」文件写入报价表`)
      }
      setDraft(saved.data)
      setDirty(false)
      setEditorOpen(true)
      void loadThumbs(saved.data.rows)
      await loadList()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '创建报价表失败')
    } finally {
      setCreating(false)
    }
  }

  /** 保存当前草稿，返回落库后的报价单（失败返回 null）。 */
  const saveDraft = async (): Promise<Quotation | null> => {
    if (!draft) return null
    setSaving(true)
    try {
      const payload: Quotation = {
        ...draft,
        header: { ...draft.header },
        rows: draft.rows.map((r) => ({
          ...r,
          name: r.name.trim(),
          material: r.material.trim(),
          size: r.size.trim(),
          unitPrice: Math.max(0, toNumber(r.unitPrice, 0)),
          quantity: Math.max(1, Math.round(toNumber(r.quantity, 1)))
        })),
        updatedAt: Date.now()
      }
      const r = await api.quotation.save(payload)
      if (!r.ok || !r.data) {
        message.error(r.error || '保存报价单失败')
        return null
      }
      setDraft(r.data)
      setDirty(false)
      message.success('报价单已保存')
      await loadList()
      void loadThumbs(r.data.rows)
      return r.data
    } catch (e) {
      message.error(e instanceof Error ? e.message : '保存报价单失败')
      return null
    } finally {
      setSaving(false)
    }
  }

  /** 导出指定报价单；成功后提供「打开文件」入口。 */
  const exportQuotation = async (q: Quotation): Promise<void> => {
    setExportingId(q.id)
    try {
      const r = await api.quotation.export(q.id)
      if (!r.ok) {
        message.error(r.error || '导出 Excel 失败')
        return
      }
      if (!r.data?.path) {
        message.info('已取消导出')
        return
      }
      setLastExport({ id: q.id, name: q.header.projectName || '报价单', path: r.data.path })
      message.success('已导出 Excel 表格')
    } catch (e) {
      message.error(e instanceof Error ? e.message : '导出 Excel 失败')
    } finally {
      setExportingId(null)
    }
  }

  /** 先保存再导出，保证导出的表格与当前编辑内容一致。 */
  const saveAndExport = async (): Promise<void> => {
    const saved = await saveDraft()
    if (saved) await exportQuotation(saved)
  }

  const removeQuotation = async (q: Quotation): Promise<void> => {
    try {
      const r = await api.quotation.remove(q.id)
      if (!r.ok) {
        message.error(r.error || '删除报价单失败')
        return
      }
      message.success('报价单已删除')
      setLastExport((cur) => (cur && cur.id === q.id ? null : cur))
      if (draft?.id === q.id) closeEditor()
      await loadList()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '删除报价单失败')
    }
  }

  /** 读取 logo 图片为 dataURL，存入 header.logoDataUrl。 */
  const onLogoChange = (e: ChangeEvent<HTMLInputElement>): void => {
    const file = e.target.files?.[0]
    // 允许再次选择同一文件。
    e.target.value = ''
    if (!file) return
    if (!file.type.startsWith('image/')) {
      message.error('请选择图片文件')
      return
    }
    if (file.size > 5 * 1024 * 1024) {
      message.error('Logo 图片不能超过 5MB')
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result) {
        patchHeader({ logoDataUrl: reader.result })
      } else {
        message.error('读取 Logo 图片失败')
      }
    }
    reader.onerror = () => message.error('读取 Logo 图片失败')
    reader.readAsDataURL(file)
  }

  if (!currentProjectId) {
    return <Empty description="请先在顶部选择一个项目" />
  }

  const listColumns: TableColumnsType<Quotation> = [
    {
      title: '项目名',
      key: 'projectName',
      render: (_v, q) => (
        <Space>
          {q.header.logoDataUrl ? (
            <img
              src={q.header.logoDataUrl}
              alt="公司 Logo"
              style={{ height: 24, maxWidth: 56, objectFit: 'contain' }}
            />
          ) : null}
          <Text strong>{q.header.projectName || '未命名项目'}</Text>
        </Space>
      )
    },
    {
      title: '公司',
      key: 'companyName',
      width: 170,
      render: (_v, q) =>
        q.header.companyName ? (
          <Text>{q.header.companyName}</Text>
        ) : (
          <Text type="secondary">未填写</Text>
        )
    },
    {
      title: '日期',
      key: 'date',
      width: 150,
      render: (_v, q) => q.header.date || <Text type="secondary">未填写</Text>
    },
    {
      title: '行数',
      key: 'rowCount',
      width: 90,
      align: 'center',
      render: (_v, q) => `${q.rows.length} 行`
    },
    {
      title: '合计',
      key: 'total',
      width: 140,
      align: 'right',
      render: (_v, q) => <Text strong>{`¥ ${formatMoney(quotationTotal(q))}`}</Text>
    },
    {
      title: '操作',
      key: 'actions',
      width: 210,
      render: (_v, q) => (
        <Space size={4}>
          <Button size="small" type="link" icon={<EditOutlined />} onClick={() => openEditor(q)}>
            编辑
          </Button>
          <Button
            size="small"
            type="link"
            icon={<FileExcelOutlined />}
            loading={exportingId === q.id}
            onClick={() => void exportQuotation(q)}
          >
            导出
          </Button>
          <Popconfirm
            title="删除这份报价单？"
            description="删除后无法恢复。"
            okText="删除"
            cancelText="取消"
            okButtonProps={{ danger: true }}
            onConfirm={() => void removeQuotation(q)}
          >
            <Button size="small" type="link" danger icon={<DeleteOutlined />}>
              删除
            </Button>
          </Popconfirm>
        </Space>
      )
    }
  ]

  const rowColumns: TableColumnsType<QuotationRow> = [
    {
      title: '编号',
      key: 'index',
      width: 60,
      align: 'center',
      render: (_v, _row, index) => index + 1
    },
    {
      title: '项目',
      key: 'name',
      width: 180,
      render: (_v, row) => (
        <Input
          value={row.name}
          placeholder="项目名称"
          onChange={(e) => patchRow(row.id, { name: e.target.value })}
        />
      )
    },
    {
      title: '材质',
      key: 'material',
      width: 130,
      render: (_v, row) => (
        <Input
          value={row.material}
          placeholder="如：铜版纸"
          onChange={(e) => patchRow(row.id, { material: e.target.value })}
        />
      )
    },
    {
      title: '尺寸',
      key: 'size',
      width: 130,
      render: (_v, row) => (
        <Input
          value={row.size}
          placeholder="如：210×297mm"
          onChange={(e) => patchRow(row.id, { size: e.target.value })}
        />
      )
    },
    {
      title: '备注',
      key: 'thumb',
      width: 84,
      align: 'center',
      render: (_v, row) => (
        <ThumbCell dataUrl={row.fileId ? thumbs.get(row.fileId) : undefined} fileId={row.fileId} />
      )
    },
    {
      title: '单价',
      key: 'unitPrice',
      width: 120,
      render: (_v, row) => (
        <InputNumber
          min={0}
          precision={2}
          prefix="¥"
          style={{ width: '100%' }}
          value={row.unitPrice}
          onChange={(v) => patchRow(row.id, { unitPrice: Math.max(0, toNumber(v, 0)) })}
        />
      )
    },
    {
      title: '数量',
      key: 'quantity',
      width: 100,
      render: (_v, row) => (
        <InputNumber
          min={1}
          precision={0}
          style={{ width: '100%' }}
          value={row.quantity}
          onChange={(v) => patchRow(row.id, { quantity: Math.max(1, Math.round(toNumber(v, 1))) })}
        />
      )
    },
    {
      title: '总价',
      key: 'total',
      width: 110,
      align: 'right',
      render: (_v, row) => <Text strong>{`¥ ${formatMoney(rowTotal(row))}`}</Text>
    },
    {
      title: '操作',
      key: 'actions',
      width: 72,
      align: 'center',
      render: (_v, row) => (
        <Tooltip title="删除此行">
          <Button
            type="text"
            danger
            size="small"
            icon={<DeleteOutlined />}
            onClick={() => removeRow(row.id)}
          />
        </Tooltip>
      )
    }
  ]

  const draftTotal = draft ? quotationTotal(draft) : 0
  const linkedCount = draft ? draft.rows.filter((r) => Boolean(r.fileId)).length : 0

  const editorFooter = draft ? (
    <div
      style={{
        display: 'flex',
        justifyContent: 'flex-end',
        alignItems: 'center',
        gap: 8,
        flexWrap: 'wrap'
      }}
    >
      {lastExport && lastExport.id === draft.id ? (
        <Button
          style={{ marginRight: 'auto' }}
          icon={<FolderOpenOutlined />}
          onClick={() => void openExportFile(lastExport.path)}
        >
          打开文件
        </Button>
      ) : null}
      <Button onClick={requestClose}>关闭</Button>
      <Button
        icon={<FileExcelOutlined />}
        loading={Boolean(exportingId)}
        onClick={() => void saveAndExport()}
      >
        导出表格
      </Button>
      <Button type="primary" loading={saving} onClick={() => void saveDraft()}>
        保存
      </Button>
    </div>
  ) : null

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card size="small">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap'
          }}
        >
          <Space size={8}>
            <AccountBookOutlined />
            <Title level={4} style={{ margin: 0 }}>
              报价单
            </Title>
            {currentProjectName ? (
              <Text type="secondary">{currentProjectName}</Text>
            ) : null}
          </Space>
          <Button
            type="primary"
            icon={<PlusOutlined />}
            loading={creating}
            onClick={() => void createQuotation()}
          >
            新建报价表
          </Button>
        </div>
      </Card>

      {lastExport ? (
        <Alert
          type="success"
          showIcon
          closable
          onClose={() => setLastExport(null)}
          message={`已导出「${lastExport.name}」`}
          description={
            <Space wrap>
              <Text type="secondary">{lastExport.path}</Text>
              <Button
                size="small"
                icon={<FolderOpenOutlined />}
                onClick={() => void openExportFile(lastExport.path)}
              >
                打开文件
              </Button>
            </Space>
          }
        />
      ) : null}

      <Card
        title="当前项目的报价单"
        extra={<Text type="secondary">共 {list.length} 份</Text>}
      >
        <Table<Quotation>
          rowKey="id"
          size="middle"
          loading={loading}
          columns={listColumns}
          dataSource={list}
          pagination={false}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="还没有报价单，点击右上角「新建报价表」"
              />
            )
          }}
        />
      </Card>

      <Modal
        title="编辑报价表"
        width={1180}
        open={editorOpen}
        onCancel={requestClose}
        maskClosable={false}
        footer={editorFooter}
        style={{ top: 24 }}
        styles={{ body: { maxHeight: 'calc(100vh - 200px)', overflowY: 'auto' } }}
      >
        {draft ? (
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <Row gutter={[16, 12]}>
              <Col xs={24} md={8}>
                <Field label="项目名">
                  <Input
                    value={draft.header.projectName}
                    placeholder="请输入项目名称"
                    onChange={(e) => patchHeader({ projectName: e.target.value })}
                  />
                </Field>
              </Col>
              <Col xs={24} md={8}>
                <Field label="公司">
                  <Input
                    value={draft.header.companyName}
                    placeholder="请输入公司名称"
                    onChange={(e) => patchHeader({ companyName: e.target.value })}
                  />
                </Field>
              </Col>
              <Col xs={24} md={8}>
                <Field label="日期">
                  <Input
                    value={draft.header.date}
                    placeholder="如：2025年06月01日"
                    onChange={(e) => patchHeader({ date: e.target.value })}
                  />
                </Field>
              </Col>
              <Col span={24}>
                <Field label="公司 Logo">
                  <Space align="center" wrap size={12}>
                    {draft.header.logoDataUrl ? (
                      <img
                        src={draft.header.logoDataUrl}
                        alt="公司 Logo 预览"
                        style={{
                          maxHeight: 64,
                          maxWidth: 180,
                          objectFit: 'contain',
                          padding: 4,
                          border: '1px solid #f0f0f0',
                          borderRadius: 4,
                          background: '#fff'
                        }}
                      />
                    ) : (
                      <div
                        style={{
                          width: 140,
                          height: 56,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          border: '1px dashed #d9d9d9',
                          borderRadius: 4,
                          color: '#bfbfbf',
                          background: '#fafafa',
                          fontSize: 12
                        }}
                      >
                        暂无 Logo
                      </div>
                    )}
                    <Button
                      icon={<UploadOutlined />}
                      onClick={() => logoInputRef.current?.click()}
                    >
                      上传 Logo
                    </Button>
                    {draft.header.logoDataUrl ? (
                      <Button onClick={() => patchHeader({ logoDataUrl: undefined })}>清除</Button>
                    ) : null}
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      支持 PNG / JPG，建议小于 5MB
                    </Text>
                  </Space>
                  <input
                    ref={logoInputRef}
                    type="file"
                    accept="image/*"
                    style={{ display: 'none' }}
                    onChange={onLogoChange}
                  />
                </Field>
              </Col>
            </Row>

            <div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: 8,
                  gap: 8,
                  flexWrap: 'wrap'
                }}
              >
                <Space size={8}>
                  <Text strong>报价明细</Text>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    共 {draft.rows.length} 行（{linkedCount} 行来自定稿文件）
                  </Text>
                </Space>
                <Button icon={<PlusOutlined />} onClick={addRow}>
                  添加行
                </Button>
              </div>

              <Table<QuotationRow>
                rowKey="id"
                size="small"
                bordered
                columns={rowColumns}
                dataSource={draft.rows}
                pagination={false}
                scroll={{ x: 980 }}
                locale={{
                  emptyText: (
                    <Empty
                      image={Empty.PRESENTED_IMAGE_SIMPLE}
                      description="暂无报价行，点击「添加行」手动补充"
                    />
                  )
                }}
              />

              <div
                style={{
                  marginTop: 12,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'flex-end',
                  gap: 8,
                  flexWrap: 'wrap'
                }}
              >
                <Text type="secondary">合计金额：</Text>
                <Text strong style={{ fontSize: 16, color: '#cf1322' }}>
                  {`¥ ${formatMoney(draftTotal)}`}
                </Text>
              </div>
            </div>
          </Space>
        ) : null}
      </Modal>
    </Space>
  )
}
