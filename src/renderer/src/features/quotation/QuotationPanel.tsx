// 2026-12-01 · 0.29.0 增加报价确认、工艺与议定总价。
// 报价单 —— 针对当前项目创建报价表：自动收录标注「定稿」的文件，支持在线编辑并导出 Excel。
// 所有主进程调用都经 @/api，并按 IpcResult（ok / data / error）处理结果。
//
// 性能要点（报价行图片很多时曾非常卡）：
// 1. 旧实现 loadThumbs 用 Promise.all 一次性对所有行调 api.files.thumbDataUrl，
//    返回的是 400px 宽 PNG 的 base64（单张几十 ~ 几百 KB），图片一多就是几十 MB 字符串
//    跨 IPC + 一次性全量解码，主线程直接卡死；现在改用 api.files.thumbSmall(fileId, 120)
//    取小图，并交给 useQuotationThumbs 的「并发 4 队列 + 节流刷新」渐进加载。
// 2. 缩略图不再放在组件的长生命周期 state Map 里，而是模块级 LRU 缓存（上限 300），
//    组件卸载 / 关闭再打开编辑器都保留，切项目才清空；已缓存的直接命中，不再发请求。
// 3. 列定义用 useMemo + shouldCellUpdate，所有单元格抽成 React.memo 组件：
//    编辑单价 / 数量时只重渲染当前行，不会让所有行的所有 <img> 一起重渲染。
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode
} from 'react'
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Col,
  ConfigProvider,
  Empty,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Row,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
  type TableColumnsType
} from 'antd'
import {
  AccountBookOutlined,
  DeleteOutlined,
  EditOutlined,
  FileAddOutlined,
  FileExcelOutlined,
  FileImageOutlined,
  FolderOpenOutlined,
  LinkOutlined,
  PlusOutlined,
  UploadOutlined
} from '@ant-design/icons'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import { photoQuota } from '@shared/workflow'
import { resolveIndustry } from '@shared/industry'
import { finalLabelName } from '@/utils/industryLabels'
import { useQuotationThumbs } from './useQuotationThumbs'
import ConfirmQuoteDialog from './ConfirmQuoteDialog'
import { quoteLineTotalFen, type CustomerOrder } from '@shared/accounting'
import type {
  ProjectFile,
  Quotation,
  QuotationFileLink,
  QuotationHeader,
  QuotationLinkKind,
  QuotationRow
} from '@shared/types'

const { Text, Title } = Typography

/** 网页链接只接受 http/https，避免把 file: / javascript: / ms-* 等协议存进报价单。 */
function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value.trim())
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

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

function rowFen(row: QuotationRow): number {
  try { return quoteLineTotalFen(row) }
  catch { return 0 }
}

/** 每行金额按分取整，再汇总到报价合计。 */
function quotationTotal(q: Quotation): number {
  return q.rows.reduce((sum, row) => sum + rowFen(row), 0) / 100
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

/** 链接类型的中文名与 Tag 颜色。 */
function linkKindMeta(kind: QuotationLinkKind): { text: string; color: string } {
  if (kind === 'file') return { text: '文件库', color: 'blue' }
  if (kind === 'path') return { text: '本地文件', color: 'green' }
  return { text: '网页链接', color: 'gold' }
}

/** 链接显示名：优先 label，其次文件名 / 链接地址。 */
function linkDisplayName(link: QuotationFileLink): string {
  if (link.label && link.label.trim()) return link.label
  if (link.kind === 'path' && link.value) {
    return link.value.split(/[\\/]/).pop() || link.value
  }
  return link.value || link.fileId || '未命名附件'
}

/**
 * 缩略图格：固定 52×38，懒加载 + 异步解码。
 * 一屏可能有几十张图，loading="lazy" / decoding="async" 能避免同步解码阻塞主线程。
 */
const ThumbCell = memo(function ThumbCell({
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
        loading="lazy"
        decoding="async"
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
})

type EditableField = 'name' | 'material' | 'size' | 'process' | 'deliverable'

/**
 * 可编辑文本格：memo + 原始类型 props，避免编辑任意输入框时所有行一起重渲染。
 * 回调 patchRow 在组件里是稳定引用（useCallback([])），不会破坏 memo。
 */
const EditableTextCell = memo(function EditableTextCell({
  rowId,
  field,
  value,
  placeholder,
  onChange
}: {
  rowId: string
  field: EditableField
  value: string
  placeholder: string
  onChange: (id: string, patch: Partial<QuotationRow>) => void
}): JSX.Element {
  const handleChange = (e: ChangeEvent<HTMLInputElement>): void => {
    const patch: Partial<QuotationRow> = {}
    patch[field] = e.target.value
    onChange(rowId, patch)
  }
  return <Input value={value} placeholder={placeholder} onChange={handleChange} />
})

/** 单价格：memo + 原始 number props。 */
const UnitPriceCell = memo(function UnitPriceCell({
  rowId,
  value,
  onChange
}: {
  rowId: string
  value: number
  onChange: (id: string, patch: Partial<QuotationRow>) => void
}): JSX.Element {
  return (
    <InputNumber
      min={0}
      precision={2}
      prefix="¥"
      style={{ width: '100%' }}
      value={value}
      onChange={(v) => onChange(rowId, { unitPrice: Math.max(0, toNumber(v, 0)) })}
    />
  )
})

/** 数量格：memo + 原始 number props。 */
const QuantityCell = memo(function QuantityCell({
  rowId,
  value,
  onChange
}: {
  rowId: string
  value: number
  onChange: (id: string, patch: Partial<QuotationRow>) => void
}): JSX.Element {
  return (
    <InputNumber
      min={1}
      precision={0}
      style={{ width: '100%' }}
      value={value}
      onChange={(v) => onChange(rowId, { quantity: Math.max(1, Math.round(toNumber(v, 1))) })}
    />
  )
})

/** 留空时使用自动总价。手填值随报价保存并写入 Excel。 */
const TotalCell = memo(function TotalCell({ row, onChange }: {
  row: QuotationRow
  onChange: (rowId: string, patch: Partial<QuotationRow>) => void
}): JSX.Element {
  return (
    <InputNumber aria-label="总价" min={0} precision={2} controls={false} style={{ width: '100%' }}
      value={row.totalPrice ?? null} placeholder={formatMoney(rowFen(row) / 100)}
      onChange={(value) => onChange(row.id, { totalPrice: value ?? undefined })} />
  )
})

/** 序号格：行位置变化时需要更新（记录引用本身没变）。 */
const IndexCell = memo(function IndexCell({ value }: { value: number }): JSX.Element {
  return <>{value}</>
})

/** 附件列按钮：显示「+ 附件」/「附件(N)」。 */
const AttachmentCell = memo(function AttachmentCell({
  rowId,
  count,
  onOpen
}: {
  rowId: string
  count: number
  onOpen: (rowId: string) => void
}): JSX.Element {
  return (
    <Button size="small" onClick={() => onOpen(rowId)}>
      {count > 0 ? `附件(${count})` : '+ 附件'}
    </Button>
  )
})

/** 行操作：删除。 */
const RowActionsCell = memo(function RowActionsCell({
  rowId,
  onRemove
}: {
  rowId: string
  onRemove: (id: string) => void
}): JSX.Element {
  return (
    <Tooltip title="删除此行">
      <Button
        type="text"
        danger
        size="small"
        icon={<DeleteOutlined />}
        onClick={() => onRemove(rowId)}
      />
    </Tooltip>
  )
})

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
  const projects = useAppStore((s) => s.projects)
  const { message, modal } = AntdApp.useApp()
  const showAccountingOrder = useAppStore((s) => s.showAccountingOrder)
  const [confirming, setConfirming] = useState<Quotation | null>(null)
  /** 摄影版报价列：套系 / 拍摄时长 / 服装造型 / 精修张数 / 出片量。 */
  const isPhoto = resolveIndustry(
    projects.find((project) => project.id === currentProjectId)?.industry
  ) === 'photo'

  const [list, setList] = useState<Quotation[]>([])
  const [loading, setLoading] = useState(false)
  const [creating, setCreating] = useState(false)

  const [editorOpen, setEditorOpen] = useState(false)
  const [draft, setDraft] = useState<Quotation | null>(null)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [exportingId, setExportingId] = useState<string | null>(null)
  const [lastExport, setLastExport] = useState<LastExport | null>(null)
  /** 软件级「我的 LOGO」：项目管理里上传，作为新建报价单的默认 LOGO */
  const [appLogoDataUrl, setAppLogoDataUrl] = useState<string | null>(null)

  // 行附件管理：linkRowId 记录当前正在编辑附件的行，linkDraft 是关闭时写回 draft 的临时副本。
  const [linkRowId, setLinkRowId] = useState<string | null>(null)
  const [linkDraft, setLinkDraft] = useState<QuotationFileLink[] | null>(null)
  const [filePickerOpen, setFilePickerOpen] = useState(false)
  const [fileOptions, setFileOptions] = useState<ProjectFile[]>([])
  const [filePickerLoading, setFilePickerLoading] = useState(false)
  const [selectedFileIds, setSelectedFileIds] = useState<string[]>([])
  const [urlFormOpen, setUrlFormOpen] = useState(false)
  const [urlValue, setUrlValue] = useState('')
  const [urlLabel, setUrlLabel] = useState('')

  const logoInputRef = useRef<HTMLInputElement>(null)
  /** 组件是否仍挂载：所有 await 之后的 setState 都要先检查，避免卸载后更新。 */
  const aliveRef = useRef(true)
  /** 附件弹窗在事件回调里需要读取最新的 draft（避免把 draft 放进 useCallback 依赖导致回调频繁变化）。 */
  const draftRef = useRef<Quotation | null>(null)

  /** fileId → 120px 小图；模块级 LRU 缓存 + 并发 4 队列 + 节流刷新。 */
  const {
    version: thumbsVersion,
    getThumb,
    ensureThumbs
  } = useQuotationThumbs(currentProjectId)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  useEffect(() => {
    draftRef.current = draft
  }, [draft])

  // 读取软件级「我的 LOGO」：作为新建报价单与预览的默认 LOGO
  useEffect(() => {
    let cancelled = false
    const load = async (): Promise<void> => {
      try {
        const r = await api.common.getMyLogo()
        if (!cancelled && r.ok) setAppLogoDataUrl(r.data ? r.data.dataUrl : null)
      } catch {
        // 读取失败时按「无默认 LOGO」处理，不打扰用户
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [])

  const loadList = useCallback(async (): Promise<void> => {
    if (!currentProjectId) {
      if (aliveRef.current) setList([])
      return
    }
    if (aliveRef.current) setLoading(true)
    try {
      const r = await api.quotation.list(currentProjectId)
      if (!aliveRef.current) return
      if (r.ok) setList(r.data ?? [])
      else message.error(r.error || '加载报价单失败')
    } catch (e) {
      if (aliveRef.current) message.error(e instanceof Error ? e.message : '加载报价单失败')
    } finally {
      if (aliveRef.current) setLoading(false)
    }
  }, [currentProjectId, message])

  useEffect(() => {
    void loadList()
  }, [loadList])

  // 切换项目时关闭编辑器并清空上下文，避免把上一项目的数据带到新项目。
  // 缩略图缓存由 useQuotationThumbs 按 projectId 自动清空。
  useEffect(() => {
    setEditorOpen(false)
    setDraft(null)
    setConfirming(null)
    setDirty(false)
    setLastExport(null)
    setLinkRowId(null)
    setLinkDraft(null)
    setFilePickerOpen(false)
    setFileOptions([])
    setSelectedFileIds([])
    setUrlFormOpen(false)
    setUrlValue('')
    setUrlLabel('')
  }, [currentProjectId])

  const patchHeader = useCallback((patch: Partial<QuotationHeader>): void => {
    if (!aliveRef.current) return
    setDirty(true)
    setDraft((cur) => (cur ? { ...cur, header: { ...cur.header, ...patch } } : cur))
  }, [])

  const patchRow = useCallback((id: string, patch: Partial<QuotationRow>): void => {
    if (!aliveRef.current) return
    setDirty(true)
    setDraft((cur) =>
      cur ? { ...cur, rows: cur.rows.map((r) => (r.id === id ? { ...r, ...patch } : r)) } : cur
    )
  }, [])

  const addRow = useCallback((): void => {
    if (!aliveRef.current) return
    setDirty(true)
    setDraft((cur) => (cur ? { ...cur, rows: [...cur.rows, emptyRow()] } : cur))
  }, [])

  const removeRow = useCallback((id: string): void => {
    if (!aliveRef.current) return
    setDirty(true)
    setDraft((cur) => (cur ? { ...cur, rows: cur.rows.filter((r) => r.id !== id) } : cur))
  }, [])

  /** 打开行附件管理：复制一份 links，关闭时再统一写回 draft。 */
  const openLinksEditor = useCallback((rowId: string): void => {
    const row = draftRef.current?.rows.find((r) => r.id === rowId)
    if (!row) return
    setLinkRowId(rowId)
    setLinkDraft(row.links ? row.links.map((link) => ({ ...link })) : [])
    setFilePickerOpen(false)
    setSelectedFileIds([])
    setUrlFormOpen(false)
    setUrlValue('')
    setUrlLabel('')
  }, [])

  /** 关闭附件弹窗：把临时 links 写回草稿；空数组置 undefined，保持数据干净。 */
  const closeLinksEditor = useCallback((): void => {
    const rowId = linkRowId
    const links = linkDraft
    if (rowId && links !== null) {
      patchRow(rowId, { links: links.length > 0 ? links : undefined })
    }
    setLinkRowId(null)
    setLinkDraft(null)
    setFilePickerOpen(false)
    setSelectedFileIds([])
    setUrlFormOpen(false)
    setUrlValue('')
    setUrlLabel('')
  }, [linkRowId, linkDraft, patchRow])

  const openEditor = useCallback(
    (q: Quotation): void => {
      const next: Quotation = {
        ...q,
        header: { ...q.header },
        rows: q.rows.map((r) => ({
          ...r,
          links: r.links ? r.links.map((link) => ({ ...link })) : undefined
        }))
      }
      setDraft(next)
      setDirty(false)
      setEditorOpen(true)
      // 已缓存的直接命中；只有没缓存的才入队（并发 4 + 每 100ms 合并刷新）
      ensureThumbs(next.rows)
    },
    [ensureThumbs]
  )

  const closeEditor = useCallback((): void => {
    setEditorOpen(false)
    setDraft(null)
    setDirty(false)
    setLinkRowId(null)
    setLinkDraft(null)
    setFilePickerOpen(false)
    setSelectedFileIds([])
    setUrlFormOpen(false)
    setUrlValue('')
    setUrlLabel('')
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
      else if (r.data) message.error(r.data)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '打开文件失败')
    }
  }

  const createQuotation = async (blank = false): Promise<void> => {
    if (!currentProjectId) return
    setCreating(true)
    try {
      const rows: QuotationRow[] = []
      if (!blank && isPhoto) {
        const result = await api.picker.data(currentProjectId)
        if (!aliveRef.current) return
        if (!result.ok || !result.data) throw new Error(result.error || '读取套系信息失败')
        const { files, config } = result.data
        const { included, selected, extraPrice: price, extra, amount } = photoQuota(files, config)
        rows.push({ ...emptyRow(), name: '摄影套系', size: `${included} 张` })
        if (amount !== null) {
          const add = await modal.confirm({
            title: '将加片费用加入报价？',
            content: `终选入选 ${selected} 张，套系含 ${included} 张。加片 ${extra} 张 × ¥${price}，合计 ¥${amount.toFixed(2)}。`,
            okText: '加入加片费用', cancelText: '仅创建套系', autoFocusButton: 'cancel'
          })
          if (!aliveRef.current) return
          if (add) rows.push({ ...emptyRow(), name: '加片', unitPrice: price, quantity: extra })
        }
      } else if (!blank) {
        const result = await api.files.list({ projectId: currentProjectId })
        if (!aliveRef.current) return
        if (!result.ok || !result.data) throw new Error(result.error || '加载项目文件失败')
        for (const file of result.data) {
          if (file.isFinal) rows.push({ ...emptyRow(), fileId: file.id, name: file.name })
        }
        if (!rows.length) message.info('项目暂无定稿，已改用空白报价表')
      }

      const now = Date.now()
      const quotation: Quotation = {
        id: crypto.randomUUID(),
        projectId: currentProjectId,
        header: {
          projectName: currentProjectName || '',
          companyName: '',
          date: todayLabel(),
          // 默认使用软件级「我的 LOGO」；没有上传时保持 undefined
          logoDataUrl: appLogoDataUrl || undefined
        },
        rows,
        createdAt: now,
        updatedAt: now
      }

      const saved = await api.quotation.save(quotation)
      if (!aliveRef.current) return
      if (!saved.ok || !saved.data) {
        message.error(saved.error || '创建报价表失败')
        return
      }
      if (!isPhoto && rows.length) message.success(`已带入 ${rows.length} 个定稿文件`)
      setDraft(saved.data)
      setDirty(false)
      setEditorOpen(true)
      ensureThumbs(saved.data.rows)
      await loadList()
    } catch (e) {
      if (aliveRef.current) message.error(e instanceof Error ? e.message : '创建报价表失败')
    } finally {
      if (aliveRef.current) setCreating(false)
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
          process: r.process?.trim(),
          unitPrice: Math.max(0, toNumber(r.unitPrice, 0)),
          quantity: Math.max(1, Math.round(toNumber(r.quantity, 1))),
          links: r.links ? r.links.map((link) => ({ ...link })) : undefined
        })),
        updatedAt: Date.now()
      }
      const r = await api.quotation.save(payload)
      if (!r.ok || !r.data) {
        if (aliveRef.current) message.error(r.error || '保存报价单失败')
        return null
      }
      if (!aliveRef.current) return r.data
      setDraft(r.data)
      setDirty(false)
      message.success('报价单已保存')
      await loadList()
      // 保存后不再全量拉缩略图：文件 id 不会变，模块级缓存已命中；
      // 即使有漏网的（例如刚扫描出的文件），ensureThumbs 也只会请求未缓存的那几张。
      ensureThumbs(r.data.rows)
      return r.data
    } catch (e) {
      if (aliveRef.current) message.error(e instanceof Error ? e.message : '保存报价单失败')
      return null
    } finally {
      if (aliveRef.current) setSaving(false)
    }
  }

  const confirmDraft = async (): Promise<void> => {
    if (!draft || draft.confirmation) return
    const quotation = dirty ? await saveDraft() : draft
    if (quotation) setConfirming(quotation)
  }

  const showConfirmed = (order: CustomerOrder): void => {
    message.success('报价已确认，已生成制作与交付记录')
    setConfirming(null)
    closeEditor()
    showAccountingOrder(order.id)
  }

  /** 导出指定报价单（Excel + 行附件）；成功后提供「打开文件」入口。 */
  const exportQuotation = async (q: Quotation): Promise<void> => {
    setExportingId(q.id)
    try {
      const r = await api.quotation.export({ id: q.id, includeLinks: true })
      if (!aliveRef.current) return
      if (!r.ok) {
        message.error(r.error || '导出 Excel 失败')
        return
      }
      if (!r.data) {
        message.info('已取消导出')
        return
      }
      const result = r.data
      setLastExport({
        id: q.id,
        name: q.header.projectName || '报价单',
        path: result.path
      })
      const attachmentCount = result.attachments.length
      message.success(
        attachmentCount > 0
          ? `已导出 Excel 与 ${attachmentCount} 个附件`
          : '已导出 Excel 表格'
      )
      if (result.missing.length > 0) {
        modal.warning({
          title: `有 ${result.missing.length} 个附件未导出`,
          content: (
            <div style={{ maxHeight: 240, overflowY: 'auto' }}>
              {result.missing.slice(0, 10).map((item, index) => (
                <div key={`${index}-${item}`}>{item}</div>
              ))}
              {result.missing.length > 10 ? (
                <div style={{ marginTop: 8 }}>{`…等共 ${result.missing.length} 条`}</div>
              ) : null}
            </div>
          ),
          okText: '知道了'
        })
      }
    } catch (e) {
      if (aliveRef.current) message.error(e instanceof Error ? e.message : '导出 Excel 失败')
    } finally {
      if (aliveRef.current) setExportingId(null)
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
      if (!aliveRef.current) return
      if (!r.ok) {
        message.error(r.error || '删除报价单失败')
        return
      }
      message.success('报价单已删除')
      setLastExport((cur) => (cur && cur.id === q.id ? null : cur))
      if (draftRef.current?.id === q.id) closeEditor()
      await loadList()
    } catch (e) {
      if (aliveRef.current) message.error(e instanceof Error ? e.message : '删除报价单失败')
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

  /** 打开链接：文件库文件走 api.files.open，本地路径走系统默认程序，网页链接交给浏览器。 */
  const openLink = useCallback(
    async (link: QuotationFileLink): Promise<void> => {
      try {
        if (link.kind === 'file') {
          if (!link.fileId) {
            message.error('该附件没有关联文件')
            return
          }
          const r = await api.files.open(link.fileId)
          if (!r.ok) message.error(r.error || '打开文件失败')
          return
        }
        if (link.kind === 'path') {
          if (!link.value) return
          const r = await api.common.openPath(link.value)
          if (!r.ok) message.error(r.error || '打开文件失败')
          else if (r.data) message.error(r.data)
          return
        }
        if (link.value) {
          if (!isHttpUrl(link.value)) {
            message.error('该链接不是有效的网页地址（仅支持 http/https）')
            return
          }
          window.open(link.value, '_blank', 'noopener,noreferrer')
        }
      } catch (e) {
        message.error(e instanceof Error ? e.message : '打开附件失败')
      }
    },
    [message]
  )

  /** 从附件临时列表移除一项（关闭弹窗时才写回 draft）。 */
  const removeLink = useCallback((linkId: string): void => {
    setLinkDraft((prev) => (prev ?? []).filter((link) => link.id !== linkId))
  }, [])

  /** 打开文件库选择器并拉取当前项目的文件列表。 */
  const openFilePicker = useCallback(async (): Promise<void> => {
    if (!currentProjectId) return
    setFilePickerOpen(true)
    setFileOptions([])
    setSelectedFileIds([])
    setFilePickerLoading(true)
    try {
      const r = await api.files.list({ projectId: currentProjectId })
      if (!aliveRef.current) return
      if (!r.ok) {
        message.error(r.error || '加载文件列表失败')
        return
      }
      setFileOptions(r.data ?? [])
    } catch (e) {
      if (aliveRef.current) message.error(e instanceof Error ? e.message : '加载文件列表失败')
    } finally {
      if (aliveRef.current) setFilePickerLoading(false)
    }
  }, [currentProjectId, message])

  /** 把文件库选择结果追加为 kind=file 的链接（same 文件不重复添加）。 */
  const confirmAddFiles = useCallback((): void => {
    if (selectedFileIds.length === 0) {
      message.warning('请先选择文件')
      return
    }
    const existing = new Set(
      (linkDraft ?? [])
        .filter((link) => link.kind === 'file' && link.fileId)
        .map((link) => link.fileId)
    )
    const additions: QuotationFileLink[] = []
    for (const file of fileOptions) {
      if (!selectedFileIds.includes(file.id) || existing.has(file.id)) continue
      additions.push({
        id: crypto.randomUUID(),
        kind: 'file',
        fileId: file.id,
        label: file.name
      })
    }
    if (additions.length === 0) {
      message.info('所选文件已在附件中')
      return
    }
    setLinkDraft((prev) => [...(prev ?? []), ...additions])
    setFilePickerOpen(false)
    setSelectedFileIds([])
  }, [selectedFileIds, fileOptions, linkDraft, message])

  /** 选择任意本地文件，记录绝对路径（kind=path）。 */
  const addLocalFile = useCallback(async (): Promise<void> => {
    try {
      const r = await api.common.openFile()
      if (!aliveRef.current) return
      if (!r.ok) {
        message.error(r.error || '选择文件失败')
        return
      }
      const picked = r.data
      if (!picked) return
      const label = picked.split(/[\\/]/).pop() || picked
      setLinkDraft((prev) => [
        ...(prev ?? []),
        { id: crypto.randomUUID(), kind: 'path', value: picked, label }
      ])
    } catch (e) {
      if (aliveRef.current) message.error(e instanceof Error ? e.message : '选择文件失败')
    }
  }, [message])

  /** 添加网页链接（只记录，不复制文件；label 可自定义）。 */
  const addUrlLink = useCallback((): void => {
    const value = urlValue.trim()
    if (!value) {
      message.warning('请输入网页链接')
      return
    }
    if (!isHttpUrl(value)) {
      message.warning('链接必须以 http:// 或 https:// 开头')
      return
    }
    const label = urlLabel.trim() || value
    setLinkDraft((prev) => [
      ...(prev ?? []),
      { id: crypto.randomUUID(), kind: 'url', value, label }
    ])
    setUrlValue('')
    setUrlLabel('')
    setUrlFormOpen(false)
  }, [urlValue, urlLabel, message])

  if (!currentProjectId) {
    return <Empty description="请先在顶部选择一个项目" />
  }

  const listColumns: TableColumnsType<Quotation> = [
    {
      title: '项目名',
      key: 'projectName',
      render: (_v, q) => {
        // 本报价单未单独上传 Logo 时，展示软件默认 LOGO
        const logoSrc = q.header.logoDataUrl || appLogoDataUrl
        return (
          <Space>
            {logoSrc ? (
              <Tooltip title={q.header.logoDataUrl ? '本报价单 Logo' : '软件默认 LOGO'}>
                <img
                  src={logoSrc}
                  alt="公司 Logo"
                  style={{ height: 24, maxWidth: 56, objectFit: 'contain' }}
                />
              </Tooltip>
            ) : null}
            <Text strong>{q.header.projectName || '未命名项目'}</Text>
            {q.confirmation && <Tag color="success">已确认</Tag>}
          </Space>
        )
      }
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
      title: '附件',
      key: 'linkCount',
      width: 90,
      align: 'center',
      render: (_v, q) => {
        const count = q.rows.reduce((sum, row) => sum + (row.links?.length ?? 0), 0)
        return count > 0 ? <Text>{`${count} 个`}</Text> : <Text type="secondary">无</Text>
      }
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
      width: 295,
      render: (_v, q) => (
        <Space size={4}>
          <Button size="small" type="link" icon={<EditOutlined />} onClick={() => openEditor(q)}>
            {q.confirmation ? '查看' : '编辑'}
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
          {q.confirmation ? (
            <Button size="small" type="link" onClick={() => showAccountingOrder(q.confirmation!.orderId)}>
              制作交付
            </Button>
          ) : (
            <Button size="small" type="link" disabled={!q.rows.length} onClick={() => setConfirming(q)}>
              确认报价
            </Button>
          )}
          {!q.confirmation && (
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
          )}
        </Space>
      )
    }
  ]

  /**
   * 报价行列表：useMemo 保证列定义稳定；依赖 thumbsVersion 让缩略图列在缓存更新后刷新。
   * 每个列都加 shouldCellUpdate：只有 record 引用变化才更新（= 只重渲染被编辑的那一行）。
   * 序号列与缩略图列例外：前者依赖行位置（删除上方行后要更新编号），后者依赖组件外的缓存。
   */
  const rowColumns = useMemo<TableColumnsType<QuotationRow>>(
    () => [
      {
        title: '编号',
        key: 'index',
        width: 60,
        align: 'center',
        shouldCellUpdate: () => true,
        render: (_v, _row, index) => <IndexCell value={index + 1} />
      },
      {
        title: isPhoto ? '套系' : '项目',
        key: 'name',
        width: 180,
        shouldCellUpdate: (record, prev) => record !== prev,
        render: (_v, row) => (
          <EditableTextCell
            rowId={row.id}
            field="name"
            value={row.name}
            placeholder={isPhoto ? '如：婚纱全天套系' : '项目名称'}
            onChange={patchRow}
          />
        )
      },
      {
        title: isPhoto ? '拍摄时长' : '材质',
        key: 'material',
        width: 130,
        shouldCellUpdate: (record, prev) => record !== prev,
        render: (_v, row) => (
          <EditableTextCell
            rowId={row.id}
            field="material"
            value={row.material}
            placeholder={isPhoto ? '如：8 小时' : '如：铜版纸'}
            onChange={patchRow}
          />
        )
      },
      {
        title: isPhoto ? '服装造型' : '工艺',
        key: 'process',
        width: 145,
        shouldCellUpdate: (record, prev) => record !== prev,
        render: (_v, row) => (
          <EditableTextCell rowId={row.id} field="process" value={row.process ?? ''} onChange={patchRow}
            placeholder={isPhoto ? '如：3 套' : '如覆膜、烫金'} />
        )
      },
      {
        title: isPhoto ? '精修张数' : '尺寸',
        key: 'size',
        width: 130,
        shouldCellUpdate: (record, prev) => record !== prev,
        render: (_v, row) => (
          <EditableTextCell
            rowId={row.id}
            field="size"
            value={row.size}
            placeholder={isPhoto ? '如：30 张' : '如：210×297mm'}
            onChange={patchRow}
          />
        )
      },
      ...(isPhoto
        ? [
            {
              title: '出片量',
              key: 'deliverable',
              width: 120,
              shouldCellUpdate: (record: QuotationRow, prev: QuotationRow) => record !== prev,
              render: (_v: unknown, row: QuotationRow) => (
                <EditableTextCell
                  rowId={row.id}
                  field="deliverable"
                  value={row.deliverable ?? ''}
                  placeholder="如：120 张"
                  onChange={patchRow}
                />
              )
            } as TableColumnsType<QuotationRow>[number]
          ]
        : []),
      {
        title: '备注',
        key: 'thumb',
        width: 84,
        align: 'center',
        // 缩略图来自组件外的模块级缓存，缓存更新时 record 不一定会变，必须每次重渲染
        shouldCellUpdate: () => true,
        render: (_v, row) => (
          <><ThumbCell dataUrl={getThumb(row.fileId)} fileId={row.fileId} />
            {row.artwork&&<Button type="text" size="small" icon={<EditOutlined/>}
              title={'打开源工程 · '+row.artwork.label+' · 画板 '+(row.artwork.board+1)} aria-label="在灵析编辑器打开源工程"
              onClick={async()=>{const r=await api.designEditor.launchStudio(row.artwork!.source);if(!r.ok)message.error(r.error||'源工程不可用')}}/>}</>
        )
      },
      {
        title: '单价',
        key: 'unitPrice',
        width: 120,
        shouldCellUpdate: (record, prev) => record !== prev,
        render: (_v, row) => (
          <UnitPriceCell rowId={row.id} value={row.unitPrice} onChange={patchRow} />
        )
      },
      {
        title: '数量',
        key: 'quantity',
        width: 100,
        shouldCellUpdate: (record, prev) => record !== prev,
        render: (_v, row) => (
          <QuantityCell rowId={row.id} value={row.quantity} onChange={patchRow} />
        )
      },
      {
        title: '总价（可手填）',
        key: 'total',
        width: 145,
        align: 'right',
        shouldCellUpdate: (record, prev) => record !== prev,
        render: (_v, row) => <TotalCell row={row} onChange={patchRow} />
      },
      {
        title: '附件',
        key: 'links',
        width: 96,
        align: 'center',
        shouldCellUpdate: (record, prev) => record !== prev,
        render: (_v, row) => (
          <AttachmentCell
            rowId={row.id}
            count={row.links?.length ?? 0}
            onOpen={openLinksEditor}
          />
        )
      },
      {
        title: '操作',
        key: 'actions',
        width: 72,
        align: 'center',
        shouldCellUpdate: (record, prev) => record !== prev,
        render: (_v, row) => <RowActionsCell rowId={row.id} onRemove={removeRow} />
      }
    ],
    // thumbsVersion 变化时重建列，触发表格重新渲染缩略图列（其它列被 shouldCellUpdate 挡住）
    [patchRow, removeRow, getThumb, openLinksEditor, thumbsVersion, isPhoto]
  )

  const linkColumns = useMemo<TableColumnsType<QuotationFileLink>>(
    () => [
      {
        title: '名称',
        key: 'label',
        render: (_v, link) => (
          <Tooltip title={link.value || link.label || link.fileId || ''}>
            <Text style={{ maxWidth: 260 }} ellipsis>
              {linkDisplayName(link)}
            </Text>
          </Tooltip>
        )
      },
      {
        title: '类型',
        key: 'kind',
        width: 100,
        render: (_v, link) => {
          const meta = linkKindMeta(link.kind)
          return <Tag color={meta.color}>{meta.text}</Tag>
        }
      },
      {
        title: '操作',
        key: 'actions',
        width: 130,
        render: (_v, link) => (
          <Space size={4}>
            <Button size="small" type="link" onClick={() => void openLink(link)}>
              打开
            </Button>
            <Button size="small" type="link" danger onClick={() => removeLink(link.id)}>
              移除
            </Button>
          </Space>
        )
      }
    ],
    [openLink, removeLink]
  )

  const draftTotal = draft ? quotationTotal(draft) : 0
  const linkedCount = draft ? draft.rows.filter((r) => Boolean(r.fileId)).length : 0
  /** 当前报价单实际展示的 LOGO：本单优先，未单独上传时用软件默认 LOGO */
  const draftLogoSrc = draft ? draft.header.logoDataUrl || appLogoDataUrl : null
  /** 是否正在使用软件默认 LOGO（本单未单独上传） */
  const usingDefaultLogo = Boolean(draft && !draft.header.logoDataUrl && appLogoDataUrl)
  const linkRow = draft && linkRowId ? draft.rows.find((r) => r.id === linkRowId) : undefined
  const linkRowIndex =
    draft && linkRow ? draft.rows.findIndex((r) => r.id === linkRow.id) : -1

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
      <Button loading={saving} onClick={() => void saveDraft()}>
        保存
      </Button>
      <Button type="primary" disabled={saving || !draft?.rows.length} onClick={() => void confirmDraft()}>
        确认报价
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
          <Space>
            <Button disabled={creating} onClick={() => void createQuotation(true)}>空白报价</Button>
            <Button type="primary" icon={<PlusOutlined />} loading={creating} onClick={() => void createQuotation()}>
              {isPhoto ? '套系报价' : '从定稿新建报价'}
            </Button>
          </Space>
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
          scroll={{ x: 1090 }}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="还没有报价单，可从右上角新建"
              />
            )
          }}
        />
      </Card>

      <Modal
        title={draft?.confirmation ? `已确认报价 · ${draft.confirmation.confirmedOn}` : '编辑报价表'}
        width={1180}
        open={editorOpen}
        onCancel={requestClose}
        maskClosable={false}
        footer={draft?.confirmation ? (
          <Space>
            <Button onClick={closeEditor}>关闭</Button>
            <Button icon={<FileExcelOutlined />} loading={Boolean(exportingId)}
              onClick={() => void exportQuotation(draft)}>导出表格</Button>
            <Button type="primary" onClick={() => showAccountingOrder(draft.confirmation!.orderId)}>查看制作交付</Button>
          </Space>
        ) : editorFooter}
        style={{ top: 24 }}
        styles={{ body: { maxHeight: 'calc(100vh - 200px)', overflowY: 'auto' } }}
      >
        {draft ? (
          <ConfigProvider componentDisabled={!!draft.confirmation}>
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
                      {draftLogoSrc ? (
                        <img
                          src={draftLogoSrc}
                          alt="公司 Logo 预览"
                          style={{
                            maxHeight: 64,
                            maxWidth: 180,
                            objectFit: 'contain',
                            padding: 4,
                            border: usingDefaultLogo ? '1px dashed #d9d9d9' : '1px solid #f0f0f0',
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
                      {usingDefaultLogo ? <Tag color="blue">使用软件默认 LOGO</Tag> : null}
                      <Button
                        icon={<UploadOutlined />}
                        onClick={() => logoInputRef.current?.click()}
                      >
                        上传 Logo
                      </Button>
                      {draft.header.logoDataUrl ? (
                        <Tooltip title="清除后恢复使用软件默认 LOGO">
                          <Button onClick={() => patchHeader({ logoDataUrl: undefined })}>
                            清除
                          </Button>
                        </Tooltip>
                      ) : null}
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        默认使用项目管理中上传的 LOGO；也可为本报价单单独上传图片（仅图片，≤5MB）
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
                      共 {draft.rows.length} 行（{linkedCount} 行来自{finalLabelName()}文件）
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
                  scroll={{ x: 1330 }}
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
          </ConfigProvider>
        ) : null}
      </Modal>

      {confirming && (
        <ConfirmQuoteDialog quotation={confirming} onClose={() => setConfirming(null)} onConfirmed={showConfirmed} />
      )}

      <Modal
        title={linkRowIndex >= 0 ? `第 ${linkRowIndex + 1} 行附件` : '行附件'}
        width={640}
        open={Boolean(linkRowId)}
        onCancel={closeLinksEditor}
        maskClosable={false}
        footer={<Button type="primary" onClick={closeLinksEditor}>完成</Button>}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            附件会随 Excel 一起导出到同目录的「Excel 文件名-附件」文件夹；网页链接只写入表格，不复制文件。
          </Text>
          <Space wrap>
            <Button icon={<FolderOpenOutlined />} onClick={() => void openFilePicker()}>
              从文件库添加
            </Button>
            <Button icon={<FileAddOutlined />} onClick={() => void addLocalFile()}>
              添加本地文件
            </Button>
            <Button icon={<LinkOutlined />} onClick={() => setUrlFormOpen((v) => !v)}>
              添加网页链接
            </Button>
          </Space>

          {urlFormOpen ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Input
                style={{ flex: '1 1 260px' }}
                placeholder="https://example.com"
                value={urlValue}
                autoFocus
                onChange={(e) => setUrlValue(e.target.value)}
                onPressEnter={addUrlLink}
              />
              <Input
                style={{ width: 180 }}
                placeholder="名称（可选）"
                value={urlLabel}
                onChange={(e) => setUrlLabel(e.target.value)}
                onPressEnter={addUrlLink}
              />
              <Button type="primary" onClick={addUrlLink}>
                确定
              </Button>
            </div>
          ) : null}

          <Table<QuotationFileLink>
            rowKey="id"
            size="small"
            bordered
            pagination={false}
            columns={linkColumns}
            dataSource={linkDraft ?? []}
            locale={{
              emptyText: (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="暂无附件，可从文件库、本机或网页链接添加"
                />
              )
            }}
          />
        </Space>
      </Modal>

      <Modal
        title="从文件库添加"
        width={560}
        open={filePickerOpen}
        onCancel={() => {
          setFilePickerOpen(false)
          setSelectedFileIds([])
        }}
        onOk={confirmAddFiles}
        okText="添加"
        confirmLoading={filePickerLoading}
        maskClosable={false}
      >
        <Select<string[]>
          mode="multiple"
          showSearch
          optionFilterProp="label"
          style={{ width: '100%' }}
          placeholder="搜索并选择文件（可多选）"
          loading={filePickerLoading}
          value={selectedFileIds}
          onChange={(values) => setSelectedFileIds(values)}
          options={fileOptions.map((file) => ({ label: file.name, value: file.id }))}
          maxTagCount="responsive"
        />
      </Modal>
    </Space>
  )
}
