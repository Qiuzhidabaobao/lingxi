// 文件库：三类视图（网格 / 列表 / 文件夹）+ 视口驱动缩略图 + 增量渲染 + 流式扫描消费。
// 预览能力统一来自 @/utils/preview（栅格化缩略图与 docx 渲染），本文件不直接依赖 pdfjs / docx-preview。
//
// 性能要点：
//   1) 把当前视图拍平成「行列表」，只渲染前 visibleCount 行，底部哨兵进入视口后再 +40 行；
//   2) 单个共享 IntersectionObserver 观察每个文件行，行进入 / 临近视口才把文件加入缩略图队列
//      （并发上限 2，缓存为上限 60 条的 LRU）；
//   3) 「重新扫描」时订阅 scan:progress，但**只**把 payload.scanned 写进一个数字状态（用于进度提示），
//      绝不把 payload.files 合并进 files —— 对全量数组重建行 / 排序 / 分组并重渲染正是扫描卡死的根因。
//      扫描期间列表沿用旧数据，最多每 SCAN_REFRESH_MS 静默拉一次列表，扫描结束再强制刷新校准。
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ComponentType, ReactNode } from 'react'
import {
  Alert,
  Button,
  Card,
  ColorPicker,
  Descriptions,
  Divider,
  Drawer,
  Empty,
  Image,
  Input,
  List,
  Modal,
  Popover,
  Segmented,
  Select,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
  message
} from 'antd'
import {
  AppstoreOutlined,
  BarsOutlined,
  BgColorsOutlined,
  BranchesOutlined,
  CaretDownOutlined,
  CaretUpOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownOutlined,
  EditOutlined,
  FileExcelOutlined,
  FileImageOutlined,
  FilePdfOutlined,
  FilePptOutlined,
  FileTextOutlined,
  FileUnknownOutlined,
  FileWordOutlined,
  FileZipOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  HighlightOutlined,
  PlusOutlined,
  ReloadOutlined,
  RightOutlined,
  RollbackOutlined,
  SaveOutlined,
  SyncOutlined,
  TagsOutlined,
  UserAddOutlined
} from '@ant-design/icons'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import { isDocx, isRasterPreviewable, renderDocxPreview } from '@/utils/preview'
import { EVT } from '@shared/types'
import type {
  AiParseResult,
  Category,
  FileCopyMode,
  FileVersion,
  Label,
  LinkedAsset,
  ProjectFile,
  ScanProgress
} from '@shared/types'
import { useViewportThumbnails } from './useViewportThumbnails'

const { Text } = Typography

const ALL = '__all__'
const ROOT_DIR_KEY = '__root__'
const ROOT_DIR_LABEL = '根目录'
// 只有 AI 系（PDF 兼容）文件才有链接资源 / 字体可解析，其它格式调用 parse 只会整文件读入内存。
const PARSE_EXTS = new Set(['.ai', '.pdf', '.eps', '.ps'])

/** 首屏渲染的行数。 */
const INITIAL_VISIBLE = 40
/** 哨兵进入视口后每次追加的行数。 */
const VISIBLE_STEP = 40
/** 哨兵提前多少像素开始追加（与缩略图观察器保持同一量级）。 */
const SENTINEL_MARGIN = 240
/** 扫描进行中列表刷新的最小间隔：进度事件约 200ms 一次，列表最多每 2s 拉一次。 */
const SCAN_REFRESH_MS = 2000
/** 单击打开详情的延迟：为双击判定留窗口（典型双击间隔约 250ms，取其 2 倍 = 500ms，也与系统双击阈值一致）。 */
const DETAIL_CLICK_DELAY_MS = 500
/** 「管理标注」里新增 / 编辑标注时的默认颜色。 */
const DEFAULT_LABEL_COLOR = '#1677ff'

type ViewMode = 'grid' | 'list' | 'folder'
type DocxState = 'idle' | 'loading' | 'ok' | 'error'
type SortKey = 'name' | 'versionCount'
type SortOrder = 'ascend' | 'descend'

interface SelectOption {
  value: string
  label: string
}

// =====================================================================
// 纯函数工具
// =====================================================================

function formatSize(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

function formatTime(ms: number): string {
  if (!ms) return '-'
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return '-'
  return d.toLocaleString('zh-CN', { hour12: false })
}

function normalizePath(p: string): string {
  return (p || '').replace(/\\/g, '/')
}

/** relativePath 的目录部分；无目录（位于项目根）时返回空串。 */
function dirOf(relativePath: string): string {
  const p = normalizePath(relativePath)
  const idx = p.lastIndexOf('/')
  return idx > 0 ? p.slice(0, idx) : ''
}

function dirLabelOf(relativePath: string): string {
  return dirOf(relativePath) || ROOT_DIR_LABEL
}

function extLabel(ext: string): string {
  const e = (ext || '').replace(/^\./, '')
  return e ? e.toUpperCase() : '未知'
}

function assetTypeLabel(type: LinkedAsset['type']): string {
  if (type === 'image') return '链接图'
  if (type === 'font') return '字体'
  return '其它'
}

/**
 * 找到离元素最近的滚动祖先的可见底边。
 * 哨兵自己算不准「是否还在可视区域」时用它做几何判断（应用的内容区是内部滚动容器）。
 */
function scrollViewportBottom(el: HTMLElement | null): number {
  let node: HTMLElement | null = el?.parentElement ?? null
  while (node) {
    const overflowY = window.getComputedStyle(node).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return node.getBoundingClientRect().bottom
    }
    node = node.parentElement
  }
  return window.innerHeight
}

// =====================================================================
// 文件类型 → 中文名 / 颜色 / 图标
// =====================================================================

const IMAGE_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.svg',
  '.tif',
  '.tiff',
  '.heic',
  '.avif'
])
const PSD_EXTS = new Set(['.psd', '.psb'])
const AI_EXTS = new Set(['.ai', '.eps', '.ps'])
const PDF_EXTS = new Set(['.pdf'])
const WORD_EXTS = new Set(['.doc', '.docx', '.rtf'])
const EXCEL_EXTS = new Set(['.xls', '.xlsx', '.csv'])
const PPT_EXTS = new Set(['.ppt', '.pptx'])
const ARCHIVE_EXTS = new Set(['.zip', '.rar', '.7z', '.tar', '.gz', '.tgz'])
const TEXT_EXTS = new Set([
  '.txt',
  '.md',
  '.json',
  '.js',
  '.ts',
  '.tsx',
  '.jsx',
  '.html',
  '.css',
  '.xml',
  '.log',
  '.yml',
  '.yaml'
])

interface FileTypeMeta {
  label: string
  color: string
  Icon: ComponentType<{ style?: CSSProperties; className?: string }>
}

function fileTypeMeta(extRaw: string): FileTypeMeta {
  const ext = (extRaw || '').toLowerCase()
  if (IMAGE_EXTS.has(ext)) return { label: '图片', color: 'cyan', Icon: FileImageOutlined }
  if (PSD_EXTS.has(ext)) return { label: 'PSD', color: 'geekblue', Icon: BgColorsOutlined }
  if (AI_EXTS.has(ext)) return { label: 'AI', color: 'volcano', Icon: HighlightOutlined }
  if (PDF_EXTS.has(ext)) return { label: 'PDF', color: 'red', Icon: FilePdfOutlined }
  if (WORD_EXTS.has(ext)) return { label: 'Word', color: 'blue', Icon: FileWordOutlined }
  if (EXCEL_EXTS.has(ext)) return { label: 'Excel', color: 'green', Icon: FileExcelOutlined }
  if (PPT_EXTS.has(ext)) return { label: 'PPT', color: 'orange', Icon: FilePptOutlined }
  if (ARCHIVE_EXTS.has(ext)) return { label: '压缩包', color: 'gold', Icon: FileZipOutlined }
  if (TEXT_EXTS.has(ext)) return { label: '文本', color: 'default', Icon: FileTextOutlined }
  return { label: '其它', color: 'default', Icon: FileUnknownOutlined }
}

/** 把分类树拍平为下拉选项（按 order / 名称排序，用全角空格缩进表示层级）。 */
function flattenCategories(categories: Category[]): SelectOption[] {
  const byParent = new Map<string, Category[]>()
  for (const c of categories) {
    const key = c.parentId ?? ''
    const arr = byParent.get(key)
    if (arr) arr.push(c)
    else byParent.set(key, [c])
  }
  const out: SelectOption[] = []
  const visited = new Set<string>()
  const walk = (parentId: string | null, depth: number): void => {
    const children = (byParent.get(parentId ?? '') ?? [])
      .slice()
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'zh-CN'))
    for (const child of children) {
      if (visited.has(child.id)) continue
      visited.add(child.id)
      out.push({ value: child.id, label: `${'　'.repeat(depth)}${child.name}` })
      walk(child.id, depth + 1)
    }
  }
  walk(null, 0)
  // 父级缺失等异常数据也要能看到，避免分类“消失”。
  for (const c of categories) {
    if (!visited.has(c.id)) out.push({ value: c.id, label: c.name })
  }
  return out
}

// =====================================================================
// 扁平行模型：网格 / 列表 = 每个文件一行；文件夹 = 文件夹标题行 + 文件行
// =====================================================================

type Row =
  | { kind: 'file'; key: string; file: ProjectFile }
  | {
      kind: 'folder'
      key: string
      dirKey: string
      label: string
      count: number
      collapsed: boolean
    }

// =====================================================================
// 小展示组件
// =====================================================================

interface FileThumbProps {
  dataUrl?: string
  ext: string
  size: number
  radius?: number
}

/** 缩略图：有 dataUrl 显示图，否则显示按类型区分的占位图标。 */
function FileThumb({ dataUrl, ext, size, radius = 4 }: FileThumbProps): JSX.Element {
  const { Icon } = fileTypeMeta(ext)
  return (
    <div
      style={{
        width: size,
        height: size,
        flex: '0 0 auto',
        background: '#f5f5f5',
        borderRadius: radius,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'hidden'
      }}
    >
      {dataUrl ? (
        <img src={dataUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
      ) : (
        <Icon style={{ fontSize: Math.max(16, Math.round(size * 0.42)), color: '#bfbfbf' }} />
      )}
    </div>
  )
}

interface LabelTagsProps {
  ids: string[]
  labelMap: Map<string, Label>
  max?: number
  /** 无标注时的占位内容，传 null 表示什么都不显示。 */
  emptyText?: ReactNode
}

function LabelTags({ ids, labelMap, max, emptyText }: LabelTagsProps): JSX.Element {
  const items = ids.map((id) => labelMap.get(id)).filter((l): l is Label => Boolean(l))
  const shown = typeof max === 'number' ? items.slice(0, max) : items
  const rest = items.length - shown.length
  if (items.length === 0) {
    return <>{emptyText === undefined ? <Text type="secondary">—</Text> : emptyText}</>
  }
  return (
    <>
      {shown.map((l) => (
        <Tag key={l.id} color={l.color}>
          {l.name}
        </Tag>
      ))}
      {rest > 0 && <Tag>+{rest}</Tag>}
    </>
  )
}

/** 标注颜色圆点（选择器 / 管理列表共用）。 */
function labelDotStyle(color: string): CSSProperties {
  return {
    width: 10,
    height: 10,
    borderRadius: '50%',
    background: color || '#d9d9d9',
    flex: '0 0 auto'
  }
}

interface InlineCategorySelectProps {
  value: string | null
  options: SelectOption[]
  loading?: boolean
  onChange: (categoryId: string | null) => void
}

/** 行内分类下拉：直接改分类（调用 api.files.setCategory 由调用方负责）。 */
function InlineCategorySelect({
  value,
  options,
  loading,
  onChange
}: InlineCategorySelectProps): JSX.Element {
  return (
    <Select
      size="small"
      style={{ width: '100%', minWidth: 110 }}
      value={value ?? undefined}
      options={options}
      placeholder="未分类"
      allowClear
      showSearch
      optionFilterProp="label"
      loading={loading}
      onChange={(v?: string) => onChange(v ?? null)}
    />
  )
}

interface ObservedRowProps {
  fileId: string
  observe: (el: Element, fileId: string) => void
  unobserve: (el: Element) => void
  children: ReactNode
  style?: CSSProperties
}

/**
 * 文件行的观察容器：ref 指向自身，挂载时把元素交给共享的 IntersectionObserver，
 * 卸载时解除观察（只有真正渲染出来的行才会被观察，天然与增量渲染配合）。
 */
function ObservedRow({
  fileId,
  observe,
  unobserve,
  children,
  style
}: ObservedRowProps): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return undefined
    observe(el, fileId)
    return () => unobserve(el)
  }, [fileId, observe, unobserve])
  return (
    <div ref={ref} style={style}>
      {children}
    </div>
  )
}

// ---------------------------------------------------------------------
// 网格卡片
// ---------------------------------------------------------------------

interface FileCardProps {
  file: ProjectFile
  thumb?: string
  categoryName: string
  labelMap: Map<string, Label>
  onOpen: (file: ProjectFile) => void
  /** 双击：交给系统默认程序打开（单击仍走 onOpen 打开详情抽屉）。 */
  onOpenExternal: (file: ProjectFile) => void
}

const FileCard = memo(function FileCard({
  file,
  thumb,
  categoryName,
  labelMap,
  onOpen,
  onOpenExternal
}: FileCardProps): JSX.Element {
  const meta = fileTypeMeta(file.ext)
  const TypeIcon = meta.Icon
  return (
    <Card
      hoverable
      size="small"
      onClick={() => onOpen(file)}
      onDoubleClick={(e) => {
        // 落点在交互控件上时不打开文件；双击会先触发一次 click（打开抽屉），这里只拦双击冒泡。
        const el = e.target as HTMLElement
        const hit = el.closest('button, a, .ant-select, .ant-btn, .ant-dropdown-trigger')
        if (hit && !hit.matches('[data-file-name]')) return
        e.stopPropagation()
        onOpenExternal(file)
      }}
      styles={{ body: { padding: 10 } }}
      cover={
        <div
          style={{
            height: 150,
            background: '#fafafa',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden'
          }}
        >
          {thumb ? (
            <img
              src={thumb}
              alt={file.name}
              style={{ width: '100%', height: '100%', objectFit: 'contain' }}
            />
          ) : (
            <TypeIcon style={{ fontSize: 40, color: '#bfbfbf' }} />
          )}
        </div>
      }
    >
      <Text strong ellipsis={{ tooltip: file.name }} style={{ display: 'block', marginBottom: 6 }}>
        {file.name}
      </Text>
      <Space size={2} wrap style={{ marginBottom: 6 }}>
        <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>
          {extLabel(file.ext)}
        </Tag>
        {file.isFinal && <Tag color="success">定稿</Tag>}
        <LabelTags ids={file.labelIds} labelMap={labelMap} max={2} emptyText={null} />
      </Space>
      <div style={{ color: '#8c8c8c', fontSize: 12 }}>
        分类：{categoryName} · 版本 {file.versionCount}
      </div>
    </Card>
  )
})

// ---------------------------------------------------------------------
// 列表视图：自绘行（比 Table 更利于逐行观察视口，且天然支持增量渲染）
// ---------------------------------------------------------------------

const LIST_GRID: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '56px minmax(200px, 1.4fr) 132px 156px 170px 180px 76px 76px 96px',
  alignItems: 'center',
  gap: 8,
  minWidth: 1180
}

interface FileListRowProps {
  file: ProjectFile
  thumb?: string
  labelMap: Map<string, Label>
  categoryOptions: SelectOption[]
  categorySaving: boolean
  onOpen: (file: ProjectFile) => void
  onOpenExternal: (file: ProjectFile) => void
  onCategoryChange: (file: ProjectFile, categoryId: string | null) => void
  onReveal: (file: ProjectFile) => void
}

const FileListRow = memo(function FileListRow({
  file,
  thumb,
  labelMap,
  categoryOptions,
  categorySaving,
  onOpen,
  onOpenExternal,
  onCategoryChange,
  onReveal
}: FileListRowProps): JSX.Element {
  const meta = fileTypeMeta(file.ext)
  const TypeIcon = meta.Icon
  const dirLabel = dirLabelOf(file.relativePath)
  return (
    <div
      onDoubleClick={(e) => {
        // 落点在交互控件上时不打开文件。
        const el = e.target as HTMLElement
        const hit = el.closest('button, a, .ant-select, .ant-btn, .ant-dropdown-trigger')
        if (hit && !hit.matches('[data-file-name]')) return
        e.stopPropagation()
        onOpenExternal(file)
      }}
      style={{
        ...LIST_GRID,
        padding: '8px 4px',
        borderBottom: '1px solid #f5f5f5',
        fontSize: 13
      }}
    >
      <FileThumb dataUrl={thumb} ext={file.ext} size={32} />
      <Typography.Link
        data-file-name={file.name}
        ellipsis
        title={file.name}
        onClick={() => onOpen(file)}
      >
        {file.name}
      </Typography.Link>
      <Space size={4}>
        <TypeIcon style={{ color: '#8c8c8c' }} />
        <span>{meta.label}</span>
        <Text type="secondary" style={{ fontSize: 12 }}>
          {extLabel(file.ext)}
        </Text>
      </Space>
      <Text type="secondary" style={{ minWidth: 0 }} ellipsis={{ tooltip: dirLabel }}>
        {dirLabel}
      </Text>
      <InlineCategorySelect
        value={file.categoryId}
        options={categoryOptions}
        loading={categorySaving}
        onChange={(id) => onCategoryChange(file, id)}
      />
      <Space size={2} wrap>
        <LabelTags ids={file.labelIds} labelMap={labelMap} />
      </Space>
      <Text type="secondary" style={{ fontSize: 12 }}>
        {file.versionCount ? `${file.versionCount} 版` : '—'}
      </Text>
      <div>{file.isFinal ? <Tag color="success">定稿</Tag> : <Text type="secondary">—</Text>}</div>
      <Tooltip title="在资源管理器显示">
        <Button
          size="small"
          type="text"
          icon={<FolderOpenOutlined />}
          onClick={() => onReveal(file)}
        />
      </Tooltip>
    </div>
  )
})

interface ListHeaderProps {
  sortKey: SortKey | null
  sortOrder: SortOrder
  onToggleSort: (key: SortKey) => void
}

const ListHeader = memo(function ListHeader({
  sortKey,
  sortOrder,
  onToggleSort
}: ListHeaderProps): JSX.Element {
  const arrow = (key: SortKey): ReactNode =>
    sortKey === key ? sortOrder === 'descend' ? <CaretDownOutlined /> : <CaretUpOutlined /> : null
  const sortable: CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    cursor: 'pointer',
    userSelect: 'none'
  }
  return (
    <div
      style={{
        ...LIST_GRID,
        padding: '8px 4px',
        background: '#fafafa',
        borderBottom: '1px solid #f0f0f0',
        fontWeight: 600
      }}
    >
      <span>缩略图</span>
      <span style={sortable} onClick={() => onToggleSort('name')}>
        文件名 {arrow('name')}
      </span>
      <span>类型</span>
      <span>所在文件夹</span>
      <span>分类</span>
      <span>标注</span>
      <span style={sortable} onClick={() => onToggleSort('versionCount')}>
        版本 {arrow('versionCount')}
      </span>
      <span>定稿</span>
      <span>操作</span>
    </div>
  )
})

// ---------------------------------------------------------------------
// 文件夹视图：文件夹标题行 + 文件行（点击标题行折叠 / 展开）
// ---------------------------------------------------------------------

interface FolderGroupHeaderProps {
  dirKey: string
  label: string
  count: number
  collapsed: boolean
  onToggle: (dirKey: string) => void
}

const FolderGroupHeader = memo(function FolderGroupHeader({
  dirKey,
  label,
  count,
  collapsed,
  onToggle
}: FolderGroupHeaderProps): JSX.Element {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onToggle(dirKey)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onToggle(dirKey)
        }
      }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        marginTop: 8,
        padding: '8px 10px',
        background: '#fafafa',
        border: '1px solid #f0f0f0',
        borderRadius: 6,
        cursor: 'pointer',
        userSelect: 'none'
      }}
    >
      <span style={{ width: 14, color: '#8c8c8c' }}>
        {collapsed ? <RightOutlined /> : <DownOutlined />}
      </span>
      {collapsed ? (
        <FolderOutlined style={{ color: '#faad14' }} />
      ) : (
        <FolderOpenOutlined style={{ color: '#faad14' }} />
      )}
      <Text strong>{label}</Text>
      <Text type="secondary" style={{ fontSize: 12 }}>
        {count} 个文件
      </Text>
    </div>
  )
})

interface FolderFileRowProps {
  file: ProjectFile
  thumb?: string
  labelMap: Map<string, Label>
  categoryOptions: SelectOption[]
  categoryLoading?: boolean
  onOpen: (file: ProjectFile) => void
  onOpenExternal: (file: ProjectFile) => void
  onCategoryChange: (file: ProjectFile, categoryId: string | null) => void
  onReveal: (file: ProjectFile) => void
}

/** 文件夹视图中的一行：缩略图 / 名称 / 行内分类 / 标注 / 定稿 / 操作。 */
const FolderFileRow = memo(function FolderFileRow({
  file,
  thumb,
  labelMap,
  categoryOptions,
  categoryLoading,
  onOpen,
  onOpenExternal,
  onCategoryChange,
  onReveal
}: FolderFileRowProps): JSX.Element {
  const { Icon, label } = fileTypeMeta(file.ext)
  return (
    <div
      onDoubleClick={(e) => {
        // 落点在交互控件上时不打开文件。
        const el = e.target as HTMLElement
        const hit = el.closest('button, a, .ant-select, .ant-btn, .ant-dropdown-trigger')
        if (hit && !hit.matches('[data-file-name]')) return
        e.stopPropagation()
        onOpenExternal(file)
      }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '8px 4px',
        borderBottom: '1px solid #f5f5f5'
      }}
    >
      <FileThumb dataUrl={thumb} ext={file.ext} size={40} />
      <div style={{ flex: '1 1 200px', minWidth: 0 }}>
        <Typography.Link
          data-file-name={file.name}
          ellipsis
          title={file.name}
          onClick={() => onOpen(file)}
        >
          {file.name}
        </Typography.Link>
        <div style={{ color: '#8c8c8c', fontSize: 12 }}>
          <Icon style={{ marginRight: 4, color: '#bfbfbf' }} />
          {label} · {extLabel(file.ext)} · {formatSize(file.size)}
        </div>
      </div>
      <div style={{ flex: '0 0 150px' }}>
        <InlineCategorySelect
          value={file.categoryId}
          options={categoryOptions}
          loading={categoryLoading}
          onChange={(id) => onCategoryChange(file, id)}
        />
      </div>
      <div style={{ flex: '1 1 150px', minWidth: 100 }}>
        <Space size={2} wrap>
          <LabelTags ids={file.labelIds} labelMap={labelMap} max={3} emptyText={null} />
          {file.isFinal && <Tag color="success">定稿</Tag>}
        </Space>
      </div>
      <Text type="secondary" style={{ flex: '0 0 64px', fontSize: 12 }}>
        {file.versionCount ? `${file.versionCount} 版` : '—'}
      </Text>
      <Tooltip title="在资源管理器显示">
        <Button
          size="small"
          type="text"
          icon={<FolderOpenOutlined />}
          onClick={() => onReveal(file)}
        />
      </Tooltip>
    </div>
  )
})

// ---------------------------------------------------------------------
// 悬浮信息浮层：悬浮 1s 后展示预览大图 + 名称 / 修改时间 / 大小 / 版本数
// ---------------------------------------------------------------------

/** 浮层内容宽度（含预览图），保持紧凑卡片形态。 */
const HOVER_CARD_WIDTH = 300

interface FileHoverInfoProps {
  file: ProjectFile
  thumb?: string
  ensureThumb: (file: ProjectFile) => void
}

/**
 * 浮层内容：content 在 Popover 首次打开时才挂载，所以这里补拉缩略图不会
 * 让所有可见行在首屏就排队生成预览；没有图时先显示占位，缓存到位后自动替换。
 * 浮层关闭后内容保持挂载（不设 destroyOnHidden），避免 antd Image 的全屏预览
 * 因为浮层收起而被卸载。
 */
function FileHoverInfo({ file, thumb, ensureThumb }: FileHoverInfoProps): JSX.Element {
  useEffect(() => {
    if (!thumb) ensureThumb(file)
  }, [thumb, file, ensureThumb])

  return (
    <div style={{ width: HOVER_CARD_WIDTH, borderRadius: 8, overflow: 'hidden' }}>
      {thumb ? (
        <Image
          src={thumb}
          alt={file.name}
          width={HOVER_CARD_WIDTH}
          preview={{ mask: '点击查看大图' }}
          style={{
            display: 'block',
            maxHeight: 260,
            objectFit: 'contain',
            background: '#fafafa'
          }}
        />
      ) : (
        <div
          style={{
            width: HOVER_CARD_WIDTH,
            height: 180,
            background: '#f5f5f5',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8
          }}
        >
          <FileThumb ext={file.ext} size={72} />
          <Text type="secondary" style={{ fontSize: 12 }}>
            预览生成中…
          </Text>
        </div>
      )}
      <div style={{ padding: '8px 10px 10px' }}>
        <Text
          strong
          ellipsis={{ tooltip: file.name }}
          style={{ display: 'block', marginBottom: 4 }}
        >
          {file.name}
        </Text>
        <div style={{ color: '#8c8c8c', fontSize: 12, lineHeight: '20px' }}>
          <div>修改时间：{formatTime(file.mtime)}</div>
          <div>文件大小：{formatSize(file.size)}</div>
          <div>版本 {file.versionCount}</div>
        </div>
      </div>
    </div>
  )
}

interface FileHoverPopoverProps {
  file: ProjectFile
  thumb?: string
  ensureThumb: (file: ProjectFile) => void
  children: ReactNode
}

/**
 * 文件项的悬浮浮层：用 Popover 包住卡片 / 行（而不是改写其根节点），
 * 单击打开抽屉、双击打开文件、行内分类下拉与按钮点击的事件流保持不变。
 */
function FileHoverPopover({
  file,
  thumb,
  ensureThumb,
  children
}: FileHoverPopoverProps): JSX.Element {
  return (
    <Popover
      trigger="hover"
      mouseEnterDelay={1}
      mouseLeaveDelay={0.3}
      placement="right"
      styles={{ body: { padding: 0, width: HOVER_CARD_WIDTH } }}
      content={<FileHoverInfo file={file} thumb={thumb} ensureThumb={ensureThumb} />}
    >
      <div style={{ minWidth: 0 }}>{children}</div>
    </Popover>
  )
}

// =====================================================================
// 主组件
// =====================================================================

export default function FileLibrary(): JSX.Element {
  const currentProjectId = useAppStore((s) => s.currentProjectId)

  const [files, setFiles] = useState<ProjectFile[]>([])
  const [categories, setCategories] = useState<Category[]>([])
  const [labels, setLabels] = useState<Label[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [scanning, setScanning] = useState(false)
  const [scanScanned, setScanScanned] = useState(0)

  // 筛选
  const [categoryId, setCategoryId] = useState<string | undefined>(undefined)
  const [labelId, setLabelId] = useState<string | undefined>(undefined)
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  const [view, setView] = useState<ViewMode>('grid')
  const [collapsedDirs, setCollapsedDirs] = useState<string[]>([])
  // 排序（默认按文件名升序，与主进程 files:list 的顺序一致）
  const [sortKey, setSortKey] = useState<SortKey | null>(null)
  const [sortOrder, setSortOrder] = useState<SortOrder>('ascend')
  // 当前筛选条件所属的项目：项目切换时在渲染期同步重置，避免带着旧筛选多发一次请求。
  const [filtersProjectId, setFiltersProjectId] = useState<string | null>(currentProjectId)

  // 增量渲染：当前视图只渲染前 visibleCount 行
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE)

  // 详情抽屉
  const [selected, setSelected] = useState<ProjectFile | null>(null)
  const [versions, setVersions] = useState<FileVersion[]>([])
  const [versionsLoading, setVersionsLoading] = useState(false)
  const [parseResult, setParseResult] = useState<AiParseResult | null>(null)
  const [parseLoading, setParseLoading] = useState(false)
  const [versionNote, setVersionNote] = useState('')
  const [creatingVersion, setCreatingVersion] = useState(false)
  const [categorySavingIds, setCategorySavingIds] = useState<string[]>([])
  const [docxHost, setDocxHost] = useState<HTMLDivElement | null>(null)
  const [docxState, setDocxState] = useState<DocxState>('idle')
  const [docxError, setDocxError] = useState('')

  // 详情抽屉右侧操作栏：标注 / 负责人弹窗与复制中的模式
  const [labelModalOpen, setLabelModalOpen] = useState(false)
  const [labelDraft, setLabelDraft] = useState<string[]>([])
  const [labelSaving, setLabelSaving] = useState(false)
  // 标注弹窗下半部分「管理标注」：新增 / 编辑 / 删除
  const [labelNewName, setLabelNewName] = useState('')
  const [labelNewColor, setLabelNewColor] = useState(DEFAULT_LABEL_COLOR)
  const [labelCreating, setLabelCreating] = useState(false)
  const [editingLabelId, setEditingLabelId] = useState<string | null>(null)
  const [editingLabelName, setEditingLabelName] = useState('')
  const [editingLabelColor, setEditingLabelColor] = useState(DEFAULT_LABEL_COLOR)
  const [labelBusyId, setLabelBusyId] = useState<string | null>(null)
  const [ownersModalOpen, setOwnersModalOpen] = useState(false)
  const [ownersDraft, setOwnersDraft] = useState<string[]>([])
  const [ownersSaving, setOwnersSaving] = useState(false)
  const [copyingMode, setCopyingMode] = useState<FileCopyMode | null>(null)

  // 列表底部的哨兵元素（只在还有未渲染的行时存在）
  const [sentinelEl, setSentinelEl] = useState<HTMLDivElement | null>(null)

  // 单击详情延迟定时器（给双击判定留出时间窗口）
  const detailClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 点击「非详情区域」时关闭详情抽屉，回到文件列表。
  // 忽略抽屉内部、弹窗、下拉、浮层等，避免误关。
  useEffect(() => {
    if (!selected) return
    const onMouseDown = (e: MouseEvent): void => {
      const t = e.target as HTMLElement | null
      if (!t || typeof t.closest !== 'function') return
      if (t.closest('.ant-drawer-content')) return
      if (t.closest('.ant-modal, .ant-modal-root, .ant-modal-mask, .ant-modal-wrap')) return
      if (t.closest('.ant-select-dropdown, .ant-picker-dropdown, .ant-popover, .ant-tooltip, .ant-dropdown, .ant-image-preview, .ant-color-picker')) return
      setSelected(null)
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [selected])

  // 卸载时清理待触发的单击详情定时器
  useEffect(() => {
    return () => {
      if (detailClickTimerRef.current) {
        clearTimeout(detailClickTimerRef.current)
        detailClickTimerRef.current = null
      }
    }
  }, [])

  // 项目切换时同步重置筛选 / 选中 / 错误（在渲染期调整状态，避免多跑一轮请求）。
  if (filtersProjectId !== currentProjectId) {
    setFiltersProjectId(currentProjectId)
    setCategoryId(undefined)
    setLabelId(undefined)
    setSearchInput('')
    setSearch('')
    setCollapsedDirs([])
    setLoadError(null)
    setSelected(null)
    setLabelModalOpen(false)
    setOwnersModalOpen(false)
    setCopyingMode(null)
    // 旧项目的文件不能继续显示（也不该继续占着缩略图缓存与观察器）
    setFiles([])
    setVisibleCount(INITIAL_VISIBLE)
  }

  // 视图 / 筛选 / 排序 / 折叠变化时**在渲染期**重置增量渲染进度：
  // 若等到 effect 里重置，切换视图的那一帧会先把上个视图累积的行全部挂载一次（几百上千 DOM），
  // 正好抵消增量渲染的意义。
  const viewKey = JSON.stringify([
    currentProjectId,
    view,
    sortKey,
    sortOrder,
    categoryId ?? null,
    labelId ?? null,
    search,
    collapsedDirs
  ])
  const [lastViewKey, setLastViewKey] = useState(viewKey)
  if (lastViewKey !== viewKey) {
    setLastViewKey(viewKey)
    setVisibleCount(INITIAL_VISIBLE)
  }

  // 文件列表请求序号，丢弃过期响应（搜索/筛选快速切换时）。
  const filesReqRef = useRef(0)
  // 当前项目 id，供异步回调判断是否已切换项目
  const projectRef = useRef<string | null>(currentProjectId)
  // 扫描进度订阅的取消函数
  const scanOffRef = useRef<(() => void) | null>(null)
  // 扫描期间列表节流刷新用的「上次刷新时间」（毫秒时间戳），0 表示本轮还没刷过
  const scanRefreshAtRef = useRef(0)

  // 视口驱动缩略图：LRU 缓存 + 并发 2 + 单个共享观察器
  const {
    thumbOf,
    ensureThumb,
    hasFailed,
    invalidate,
    clear,
    observeRow,
    unobserveRow,
    cacheVersion
  } = useViewportThumbnails(files, currentProjectId)

  const labelMap = useMemo(() => new Map(labels.map((l) => [l.id, l])), [labels])
  const categoryMap = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories])
  const categoryOptions = useMemo(() => flattenCategories(categories), [categories])

  const selectedId = selected?.id ?? null
  const selectedExt = (selected?.ext ?? '').toLowerCase()

  // 供异步回调（扫描进度）判断是否已切换项目
  useEffect(() => {
    projectRef.current = currentProjectId
  }, [currentProjectId])

  // -------------------------------------------------------------------
  // 派生数据（必须在 effect 之前：哨兵效果会读取行数）
  // -------------------------------------------------------------------

  const sortedFiles = useMemo(() => {
    const list = files.slice()
    const key: SortKey = sortKey ?? 'name'
    const dir = sortOrder === 'descend' ? -1 : 1
    list.sort((a, b) => {
      let cmp = key === 'versionCount' ? a.versionCount - b.versionCount : 0
      if (cmp === 0) cmp = a.name.localeCompare(b.name, 'zh-CN')
      return cmp * dir
    })
    return list
  }, [files, sortKey, sortOrder])

  const folderGroups = useMemo(() => {
    const map = new Map<string, ProjectFile[]>()
    for (const f of sortedFiles) {
      const dir = dirOf(f.relativePath)
      const key = dir || ROOT_DIR_KEY
      const arr = map.get(key)
      if (arr) arr.push(f)
      else map.set(key, [f])
    }
    const groups = Array.from(map.entries()).map(([key, list]) => ({
      key,
      label: key === ROOT_DIR_KEY ? ROOT_DIR_LABEL : key,
      files: list
    }))
    groups.sort((a, b) => {
      if (a.key === ROOT_DIR_KEY) return 1
      if (b.key === ROOT_DIR_KEY) return -1
      return a.key.localeCompare(b.key, 'zh-CN')
    })
    return groups
  }, [sortedFiles])

  // 当前视图的扁平行列表：网格 / 列表 = 每个文件一行；文件夹 = 标题行 + 文件行
  const rows = useMemo<Row[]>(() => {
    if (view !== 'folder') {
      return sortedFiles.map((f) => ({ kind: 'file', key: f.id, file: f }))
    }
    const out: Row[] = []
    for (const group of folderGroups) {
      const collapsed = collapsedDirs.includes(group.key)
      out.push({
        kind: 'folder',
        key: `dir:${group.key}`,
        dirKey: group.key,
        label: group.label,
        count: group.files.length,
        collapsed
      })
      if (collapsed) continue
      for (const f of group.files) out.push({ kind: 'file', key: f.id, file: f })
    }
    return out
  }, [view, sortedFiles, folderGroups, collapsedDirs])

  const rowsLength = rows.length
  const visibleRows = useMemo(() => rows.slice(0, visibleCount), [rows, visibleCount])
  const hasMore = visibleCount < rowsLength
  // 哨兵观察器 / 补齐逻辑读取的最新行数（避免闭包过期）
  const rowsLenRef = useRef(rowsLength)
  useEffect(() => {
    rowsLenRef.current = rowsLength
  }, [rowsLength])

  const categoryNameOf = useCallback(
    (file: ProjectFile): string => {
      const c = file.categoryId ? categoryMap.get(file.categoryId) : undefined
      return c ? c.name : '未分类'
    },
    [categoryMap]
  )

  const categoryFilterOptions = useMemo<SelectOption[]>(
    () => [{ value: ALL, label: '全部分类' }, ...categoryOptions],
    [categoryOptions]
  )

  const labelFilterOptions = useMemo<SelectOption[]>(
    () => [{ value: ALL, label: '全部标注' }, ...labels.map((l) => ({ value: l.id, label: l.name }))],
    [labels]
  )

  const hasFilter = Boolean(categoryId || labelId || search)

  // -------------------------------------------------------------------
  // 数据加载
  // -------------------------------------------------------------------

  const loadCategories = useCallback(async (): Promise<void> => {
    if (!currentProjectId) {
      setCategories([])
      return
    }
    const r = await api.categories.list(currentProjectId)
    if (r.ok && Array.isArray(r.data)) setCategories(r.data)
    else if (!r.ok) message.error(r.error || '加载分类失败')
  }, [currentProjectId])

  const loadLabels = useCallback(async (): Promise<Label[] | null> => {
    const r = await api.labels.list()
    if (r.ok && Array.isArray(r.data)) {
      setLabels(r.data)
      return r.data
    }
    if (!r.ok) message.error(r.error || '加载标注失败')
    return null
  }, [])

  /**
   * 拉取文件列表。
   * `silent` 用于扫描期间的节流刷新：只换数据，不切 loading（否则「刷新」按钮和空态大 Spin 会每 2s 闪一下）。
   */
  const loadFiles = useCallback(async (opts?: { silent?: boolean }): Promise<void> => {
    if (!currentProjectId) {
      setFiles([])
      setLoading(false)
      return
    }
    const silent = opts?.silent === true
    const reqId = filesReqRef.current + 1
    filesReqRef.current = reqId
    if (!silent) setLoading(true)
    try {
      const r = await api.files.list({
        projectId: currentProjectId,
        categoryId: categoryId ?? undefined,
        labelId: labelId ?? undefined,
        search: search || undefined
      })
      if (filesReqRef.current !== reqId) return // 已有更新的请求，忽略本次结果
      if (r.ok && Array.isArray(r.data)) {
        const list = r.data
        setFiles(list)
        setLoadError(null)
        // 用最新列表校准抽屉里的文件（分类 / 标注 / 版本数可能已变）
        setSelected((prev) => (prev ? list.find((f) => f.id === prev.id) ?? prev : prev))
      } else {
        const msg = r.error || '加载文件失败'
        setLoadError(msg)
        message.error(msg)
      }
    } catch {
      if (filesReqRef.current === reqId) {
        setLoadError('加载文件失败')
        message.error('加载文件失败')
      }
    } finally {
      // 本次仍是最新请求（无论是否 silent）就收掉 loading，避免 silent 请求把非 silent 的 loading 卡住。
      if (filesReqRef.current === reqId) setLoading(false)
    }
  }, [currentProjectId, categoryId, labelId, search])

  // 扫描进度回调里用的最新 loadFiles：用 ref 取最新闭包，避免用旧的筛选条件覆盖列表。
  const loadFilesRef = useRef(loadFiles)
  useEffect(() => {
    loadFilesRef.current = loadFiles
  }, [loadFiles])

  const reloadVersions = useCallback(async (fileId: string): Promise<void> => {
    setVersionsLoading(true)
    try {
      const r = await api.files.listVersions(fileId)
      if (r.ok && Array.isArray(r.data)) setVersions(r.data)
      else if (!r.ok) message.error(r.error || '加载版本失败')
    } finally {
      setVersionsLoading(false)
    }
  }, [])

  const patchFile = useCallback((file: ProjectFile): void => {
    setFiles((prev) => prev.map((f) => (f.id === file.id ? file : f)))
    setSelected((prev) => (prev && prev.id === file.id ? file : prev))
  }, [])

  // -------------------------------------------------------------------
  // effects
  // -------------------------------------------------------------------

  // 项目切换：清空缩略图缓存并重新加载分类 / 标注（筛选条件已在上面的渲染期重置）。
  useEffect(() => {
    clear()
    void loadCategories()
    void loadLabels()
  }, [currentProjectId, clear, loadCategories, loadLabels])

  // 搜索输入防抖。
  useEffect(() => {
    const t = window.setTimeout(() => setSearch(searchInput.trim()), 250)
    return () => window.clearTimeout(t)
  }, [searchInput])

  // 项目 / 筛选 / 搜索变化后加载文件列表。
  useEffect(() => {
    void loadFiles()
  }, [loadFiles])

  // 视图 / 筛选 / 排序 / 折叠变化后的增量渲染重置已在上面的渲染期完成（见 viewKey）。

  // 抽屉里打开栅格文件时确保有缩略图可展示（复用同一份缓存；
  // 依赖 cacheVersion 是为了在缓存被淘汰 / 清空后重新取图，避免抽屉一直转圈）。
  useEffect(() => {
    if (selected && isRasterPreviewable((selected.ext || '').toLowerCase())) {
      ensureThumb(selected)
    }
  }, [selected, ensureThumb, cacheVersion])

  // 组件卸载：取消扫描订阅（观察器与 docx 容器由各自的 effect 清理）。
  useEffect(() => {
    return () => {
      scanOffRef.current?.()
      scanOffRef.current = null
    }
  }, [])

  // 打开抽屉：加载版本；AI 系文件额外解析链接资源与字体。
  useEffect(() => {
    if (!selectedId) {
      setVersions([])
      setVersionsLoading(false)
      setParseResult(null)
      setParseLoading(false)
      return
    }
    let cancelled = false
    setVersions([])
    setVersionsLoading(true)
    setParseResult(null)
    const parseable = PARSE_EXTS.has(selectedExt)
    setParseLoading(parseable)
    void api.files.listVersions(selectedId).then((r) => {
      if (cancelled) return
      setVersionsLoading(false)
      if (r.ok && Array.isArray(r.data)) setVersions(r.data)
      else if (!r.ok) message.error(r.error || '加载版本失败')
    })
    if (parseable) {
      void api.ai.parse(selectedId).then((r) => {
        if (cancelled) return
        setParseLoading(false)
        if (r.ok && r.data) setParseResult(r.data)
        else if (!r.ok) message.error(r.error || '解析链接资源失败')
      })
    }
    return () => {
      cancelled = true
    }
  }, [selectedId, selectedExt])

  // docx 预览：用 ref 容器 + docx-preview 渲染；切换文件或关闭抽屉时清空容器。
  useEffect(() => {
    if (!selectedId || !isDocx(selectedExt) || !docxHost) return undefined
    const host = docxHost
    let cancelled = false
    host.innerHTML = ''
    setDocxState('loading')
    setDocxError('')
    void (async () => {
      try {
        const rb = await api.ai.readBytes(selectedId)
        if (cancelled) return
        if (!rb.ok || !rb.data) {
          setDocxState('error')
          setDocxError(rb.error || '读取文档内容失败')
          return
        }
        const ok = await renderDocxPreview(rb.data.bytes, host)
        if (cancelled) return
        if (ok) {
          setDocxState('ok')
        } else {
          host.innerHTML = ''
          setDocxState('error')
          setDocxError('该文档暂不支持预览')
        }
      } catch {
        if (cancelled) return
        host.innerHTML = ''
        setDocxState('error')
        setDocxError('渲染文档预览失败')
      }
    })()
    return () => {
      cancelled = true
      host.innerHTML = ''
    }
  }, [selectedId, selectedExt, docxHost])

  // 哨兵进入视口 → 再渲染一屏（IntersectionObserver 只在状态变化时回调）。
  useEffect(() => {
    if (!sentinelEl) return undefined
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return
        setVisibleCount((c) => Math.min(rowsLenRef.current, c + VISIBLE_STEP))
      },
      { rootMargin: `${SENTINEL_MARGIN}px` }
    )
    io.observe(sentinelEl)
    return () => io.disconnect()
  }, [sentinelEl])

  // 补齐首屏：行数太少时哨兵一开始就在视口内，观察器不会再回调，这里按几何位置继续追加，
  // 直到哨兵离开可视区域（或者所有行都渲染完）。
  useEffect(() => {
    if (!sentinelEl) return
    const bottom = scrollViewportBottom(sentinelEl)
    if (sentinelEl.getBoundingClientRect().top <= bottom + SENTINEL_MARGIN) {
      setVisibleCount((c) => Math.min(rowsLenRef.current, c + VISIBLE_STEP))
    }
  }, [sentinelEl, visibleCount, hasMore, rowsLength])

  // -------------------------------------------------------------------
  // 操作
  // -------------------------------------------------------------------

  const handleSetCategory = useCallback(
    async (file: ProjectFile, nextCategoryId: string | null): Promise<void> => {
      setCategorySavingIds((prev) => (prev.includes(file.id) ? prev : [...prev, file.id]))
      try {
        const r = await api.files.setCategory(file.id, nextCategoryId)
        if (r.ok && r.data) {
          patchFile(r.data)
          message.success('已更新分类')
        } else {
          message.error(r.error || '设置分类失败')
        }
      } finally {
        setCategorySavingIds((prev) => prev.filter((id) => id !== file.id))
      }
    },
    [patchFile]
  )

  // 操作栏 ②：修改标注（弹窗上半部分为多选，下半部分为标注管理）
  const openLabelModal = useCallback((): void => {
    if (!selected) return
    setLabelDraft([...selected.labelIds])
    // 每次打开都重置「管理标注」的新增 / 编辑状态
    setLabelNewName('')
    setLabelNewColor(DEFAULT_LABEL_COLOR)
    setEditingLabelId(null)
    setEditingLabelName('')
    setEditingLabelColor(DEFAULT_LABEL_COLOR)
    setLabelModalOpen(true)
  }, [selected])

  const handleSaveLabelsFromModal = useCallback(async (): Promise<void> => {
    if (!selected) return
    setLabelSaving(true)
    try {
      const r = await api.files.setLabels(selected.id, labelDraft)
      if (r.ok && r.data) {
        patchFile(r.data)
        setLabelModalOpen(false)
        message.success('已更新标注')
      } else {
        message.error(r.error || '设置标注失败')
      }
    } finally {
      setLabelSaving(false)
    }
  }, [selected, labelDraft, patchFile])

  // 标注管理：编辑态
  const startEditLabel = useCallback((label: Label): void => {
    setEditingLabelId(label.id)
    setEditingLabelName(label.name)
    setEditingLabelColor(label.color || DEFAULT_LABEL_COLOR)
  }, [])

  const cancelEditLabel = useCallback((): void => {
    setEditingLabelId(null)
    setEditingLabelName('')
  }, [])

  // 标注管理：新增（成功后刷新列表，多选选项随 labels 自动同步）
  const handleCreateLabel = useCallback(async (): Promise<void> => {
    const name = labelNewName.trim()
    if (!name) {
      message.warning('请输入标注名称')
      return
    }
    setLabelCreating(true)
    try {
      const r = await api.labels.create({ name, color: labelNewColor })
      if (r.ok) {
        message.success('已新增标注')
        setLabelNewName('')
        setLabelNewColor(DEFAULT_LABEL_COLOR)
        await loadLabels()
      } else {
        message.error(r.error || '新增标注失败')
      }
    } finally {
      setLabelCreating(false)
    }
  }, [labelNewName, labelNewColor, loadLabels])

  // 标注管理：改名 / 改色
  const handleUpdateLabel = useCallback(async (): Promise<void> => {
    const id = editingLabelId
    if (!id) return
    const name = editingLabelName.trim()
    if (!name) {
      message.warning('请输入标注名称')
      return
    }
    setLabelBusyId(id)
    try {
      const r = await api.labels.update(id, { name, color: editingLabelColor })
      if (r.ok) {
        message.success('已更新标注')
        cancelEditLabel()
        await loadLabels()
      } else {
        message.error(r.error || '更新标注失败')
      }
    } finally {
      setLabelBusyId(null)
    }
  }, [editingLabelId, editingLabelName, editingLabelColor, cancelEditLabel, loadLabels])

  // 标注管理：删除（仅自定义标注；系统标注（尤其「定稿」）不可删）
  const handleDeleteLabel = useCallback(
    (label: Label): void => {
      if (label.kind !== 'custom') {
        message.warning('系统标注不可删除')
        return
      }
      Modal.confirm({
        title: '删除标注',
        content: `确定删除标注「${label.name}」吗？文件上已使用的该标注也会一并移除。`,
        okText: '删除',
        cancelText: '取消',
        okButtonProps: { danger: true },
        onOk: async () => {
          setLabelBusyId(label.id)
          try {
            const r = await api.labels.remove(label.id)
            if (r.ok) {
              message.success('已删除标注')
              if (editingLabelId === label.id) cancelEditLabel()
              // 刷新列表并剔除草稿中已不存在的标注，保证多选与列表一致
              const list = await loadLabels()
              if (list) {
                setLabelDraft((prev) => prev.filter((id) => list.some((l) => l.id === id)))
              }
            } else {
              message.error(r.error || '删除标注失败')
            }
          } finally {
            setLabelBusyId(null)
          }
        }
      })
    },
    [editingLabelId, cancelEditLabel, loadLabels]
  )

  // 操作栏 ③：新增负责人（tags 输入，保存后同样用返回的文件刷新 selected 与列表）
  const openOwnersModal = useCallback((): void => {
    if (!selected) return
    setOwnersDraft([...(selected.owners ?? [])])
    setOwnersModalOpen(true)
  }, [selected])

  const handleSaveOwners = useCallback(async (): Promise<void> => {
    if (!selected) return
    const owners = Array.from(
      new Set(ownersDraft.map((name) => name.trim()).filter((name) => name.length > 0))
    )
    setOwnersSaving(true)
    try {
      const r = await api.files.update(selected.id, { owners })
      if (r.ok && r.data) {
        patchFile(r.data)
        setOwnersModalOpen(false)
        message.success('已更新负责人')
      } else {
        message.error(r.error || '设置负责人失败')
      }
    } finally {
      setOwnersSaving(false)
    }
  }, [selected, ownersDraft, patchFile])

  // 操作栏 ④ / ⑤：原位置复制（增加版本号 / 增加分支），成功后重新拉列表
  const handleCopy = useCallback(
    async (mode: FileCopyMode): Promise<void> => {
      if (!selected) return
      setCopyingMode(mode)
      try {
        const r = await api.files.copy(selected.id, mode)
        if (r.ok) {
          message.success(mode === 'version' ? '已复制并增加版本号' : '已复制并增加分支')
          await loadFiles()
        } else {
          message.error(r.error || '复制文件失败')
        }
      } finally {
        setCopyingMode(null)
      }
    },
    [selected, loadFiles]
  )

  const handleReveal = useCallback(async (file: ProjectFile): Promise<void> => {
    const r = await api.files.reveal(file.id)
    if (!r.ok) message.error(r.error || '定位文件失败')
  }, [])

  // 单击：延迟打开详情，为双击判定留出窗口；若期间触发双击会被取消
  const handleOpen = useCallback((file: ProjectFile): void => {
    if (detailClickTimerRef.current) clearTimeout(detailClickTimerRef.current)
    detailClickTimerRef.current = setTimeout(() => {
      detailClickTimerRef.current = null
      setSelected(file)
    }, DETAIL_CLICK_DELAY_MS)
  }, [])

  // 双击用系统默认程序打开：成功不提示，失败才弹错。
  const handleOpenExternal = useCallback(async (file: ProjectFile): Promise<void> => {
    const r = await api.files.open(file.id)
    if (!r.ok) message.error(r.error || '打开文件失败')
  }, [])

  const handleOpenExternalFile = useCallback(
    (file: ProjectFile): void => {
      // 双击：取消待触发的单击详情，改为打开文件
      if (detailClickTimerRef.current) {
        clearTimeout(detailClickTimerRef.current)
        detailClickTimerRef.current = null
      }
      void handleOpenExternal(file)
    },
    [handleOpenExternal]
  )

  const handleCategoryChange = useCallback(
    (file: ProjectFile, nextCategoryId: string | null): void => {
      void handleSetCategory(file, nextCategoryId)
    },
    [handleSetCategory]
  )

  const handleRevealFile = useCallback(
    (file: ProjectFile): void => {
      void handleReveal(file)
    },
    [handleReveal]
  )

  const handleToggleDir = useCallback((dirKey: string): void => {
    setCollapsedDirs((prev) =>
      prev.includes(dirKey) ? prev.filter((k) => k !== dirKey) : [...prev, dirKey]
    )
  }, [])

  const handleToggleSort = useCallback(
    (key: SortKey): void => {
      if (sortKey === key) setSortOrder(sortOrder === 'ascend' ? 'descend' : 'ascend')
      else {
        setSortKey(key)
        setSortOrder('ascend')
      }
    },
    [sortKey, sortOrder]
  )

  const handleRefresh = useCallback(async (): Promise<void> => {
    clear()
    setVisibleCount(INITIAL_VISIBLE)
    await Promise.all([loadFiles(), loadCategories(), loadLabels()])
  }, [clear, loadFiles, loadCategories, loadLabels])

  // 重新扫描：进度事件只更新计数（O(1)），列表沿用旧数据并节流刷新，结束再强制校准一次。
  const handleScan = useCallback(async (): Promise<void> => {
    const projectId = currentProjectId
    if (!projectId) return

    // 上一次未结束的订阅先取消，避免重复消费
    scanOffRef.current?.()
    scanOffRef.current = null

    setScanning(true)
    setScanScanned(0)
    // 重置节流计时：本轮第一次进度事件就可以刷新一次列表（避免等满 2s 才看到数据）。
    scanRefreshAtRef.current = 0
    clear()
    setVisibleCount(INITIAL_VISIBLE)

    const off = window.api.on(EVT.scanProgress, (raw) => {
      const payload = raw as ScanProgress | undefined
      if (!payload || payload.projectId !== projectId) return
      // 扫描期间切换了项目：丢弃旧项目的进度
      if (projectRef.current !== projectId) return
      // 关键性能约束：这里只改「数字 / 布尔」两个状态，全部是 O(1)。
      // payload.files 一律不并入 files —— 合并大数组会让列表全量重排 / 分组 / 重渲染，正是卡死根因。
      if (typeof payload.scanned === 'number') setScanScanned(payload.scanned)
      setScanning(true) // 已是 true 时 React 会跳过更新，这里只是兜底
      // 扫描期间列表可以短暂落后；最多每 SCAN_REFRESH_MS 静默拉一次，让用户看到阶段性真实结果。
      const now = Date.now()
      if (now - scanRefreshAtRef.current < SCAN_REFRESH_MS) return
      scanRefreshAtRef.current = now
      void loadFilesRef.current({ silent: true })
    })
    scanOffRef.current = off

    try {
      const r = await api.projects.scan(projectId)
      // 扫描已结束：先取消订阅，避免残留进度事件在本轮强制刷新之后又改状态
      off()
      if (scanOffRef.current === off) scanOffRef.current = null
      if (projectRef.current !== projectId) return
      if (r.ok) {
        message.success(
          r.data ? `扫描完成，共 ${r.data.fileCount} 个文件` : '已完成重新扫描'
        )
      } else {
        message.error(r.error || '扫描失败')
      }
    } catch {
      if (projectRef.current === projectId) message.error('扫描失败')
    } finally {
      off()
      if (scanOffRef.current === off) scanOffRef.current = null
      // 进度条立刻消失（成功 / 失败都一样），再强制刷新一次列表与分类，保证与服务端状态一致。
      setScanning(false)
      setScanScanned(0)
      if (projectRef.current === projectId) {
        await Promise.all([loadFilesRef.current(), loadCategories()])
      }
    }
  }, [currentProjectId, clear, loadCategories])

  const handleCreateVersion = useCallback(async (): Promise<void> => {
    if (!selected) return
    setCreatingVersion(true)
    try {
      const r = await api.files.createVersion(selected.id, versionNote.trim() || undefined)
      if (r.ok && r.data) {
        message.success(`已另存为版本 v${r.data.versionNo}`)
        setVersionNote('')
        await reloadVersions(selected.id)
        const fresh = await api.files.get(selected.id)
        if (fresh.ok && fresh.data) patchFile(fresh.data)
      } else {
        message.error(r.error || '创建版本失败')
      }
    } finally {
      setCreatingVersion(false)
    }
  }, [selected, versionNote, reloadVersions, patchFile])

  const handleRestoreVersion = useCallback(
    (version: FileVersion): void => {
      if (!selected) return
      const target = selected
      Modal.confirm({
        title: '还原此版本',
        content: `将把「${target.name}」还原到 v${version.versionNo}${
          version.note ? `（${version.note}）` : ''
        }，当前工作文件会被覆盖。`,
        okText: '还原',
        cancelText: '取消',
        okButtonProps: { danger: true },
        onOk: async () => {
          const r = await api.files.restoreVersion(target.id, version.id)
          if (r.ok && r.data) {
            message.success('已还原版本')
            patchFile(r.data)
            // 文件内容变了，缩略图需要重新生成。
            invalidate(target.id)
            ensureThumb(r.data)
            await reloadVersions(target.id)
          } else {
            message.error(r.error || '还原版本失败')
          }
        }
      })
    },
    [selected, patchFile, invalidate, ensureThumb, reloadVersions]
  )

  const handleSearchNow = useCallback((value: string): void => {
    setSearchInput(value)
    setSearch(value.trim())
  }, [])

  // -------------------------------------------------------------------
  // 渲染
  // -------------------------------------------------------------------

  if (!currentProjectId) {
    return <Empty style={{ marginTop: 80 }} description="请先在左侧选择一个项目" />
  }

  const thumbProps = (file: ProjectFile): string | undefined => thumbOf(file.id)

  const renderGrid = (): JSX.Element => (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))',
        gap: 12,
        alignItems: 'start'
      }}
    >
      {visibleRows.map((row) =>
        row.kind === 'file' ? (
          <ObservedRow
            key={row.key}
            fileId={row.file.id}
            observe={observeRow}
            unobserve={unobserveRow}
            style={{ minWidth: 0 }}
          >
            <FileHoverPopover
              file={row.file}
              thumb={thumbProps(row.file)}
              ensureThumb={ensureThumb}
            >
              <FileCard
                file={row.file}
                thumb={thumbProps(row.file)}
                categoryName={categoryNameOf(row.file)}
                labelMap={labelMap}
                onOpen={handleOpen}
                onOpenExternal={handleOpenExternalFile}
              />
            </FileHoverPopover>
          </ObservedRow>
        ) : null
      )}
    </div>
  )

  const renderList = (): JSX.Element => (
    <div style={{ overflowX: 'auto' }}>
      <ListHeader sortKey={sortKey} sortOrder={sortOrder} onToggleSort={handleToggleSort} />
      {visibleRows.map((row) =>
        row.kind === 'file' ? (
          <ObservedRow
            key={row.key}
            fileId={row.file.id}
            observe={observeRow}
            unobserve={unobserveRow}
          >
            <FileHoverPopover
              file={row.file}
              thumb={thumbProps(row.file)}
              ensureThumb={ensureThumb}
            >
              <FileListRow
                file={row.file}
                thumb={thumbProps(row.file)}
                labelMap={labelMap}
                categoryOptions={categoryOptions}
                categorySaving={categorySavingIds.includes(row.file.id)}
                onOpen={handleOpen}
                onOpenExternal={handleOpenExternalFile}
                onCategoryChange={handleCategoryChange}
                onReveal={handleRevealFile}
              />
            </FileHoverPopover>
          </ObservedRow>
        ) : null
      )}
    </div>
  )

  const renderFolders = (): JSX.Element => (
    <div>
      {visibleRows.map((row) =>
        row.kind === 'folder' ? (
          <FolderGroupHeader
            key={row.key}
            dirKey={row.dirKey}
            label={row.label}
            count={row.count}
            collapsed={row.collapsed}
            onToggle={handleToggleDir}
          />
        ) : (
          <ObservedRow
            key={row.key}
            fileId={row.file.id}
            observe={observeRow}
            unobserve={unobserveRow}
          >
            <FileHoverPopover
              file={row.file}
              thumb={thumbProps(row.file)}
              ensureThumb={ensureThumb}
            >
              <FolderFileRow
                file={row.file}
                thumb={thumbProps(row.file)}
                labelMap={labelMap}
                categoryOptions={categoryOptions}
                categoryLoading={categorySavingIds.includes(row.file.id)}
                onOpen={handleOpen}
                onOpenExternal={handleOpenExternalFile}
                onCategoryChange={handleCategoryChange}
                onReveal={handleRevealFile}
              />
            </FileHoverPopover>
          </ObservedRow>
        )
      )}
    </div>
  )

  const renderPreview = (): JSX.Element => {
    if (!selected) return <span />
    if (isDocx(selected.ext)) {
      return (
        <div style={{ width: '100%' }}>
          {docxState === 'loading' && (
            <div style={{ textAlign: 'center', padding: 16, color: '#8c8c8c' }}>
              <Spin size="small" /> <span style={{ marginLeft: 8 }}>正在渲染文档预览…</span>
            </div>
          )}
          {docxState === 'error' && (
            <Alert type="warning" showIcon message={docxError || '该文档暂不支持预览'} />
          )}
          <div
            ref={setDocxHost}
            style={{
              width: '100%',
              maxHeight: 380,
              overflow: 'auto',
              background: '#fff',
              padding: docxState === 'ok' ? 8 : 0
            }}
          />
        </div>
      )
    }
    if (isRasterPreviewable(selected.ext)) {
      const dataUrl = thumbOf(selected.id)
      if (dataUrl) {
        return (
          <img
            src={dataUrl}
            alt={selected.name}
            style={{ maxWidth: '100%', maxHeight: 360, objectFit: 'contain' }}
          />
        )
      }
      const failed = hasFailed(selected.id)
      return (
        <div style={{ textAlign: 'center', color: '#8c8c8c' }}>
          {failed ? (
            <FileThumb ext={selected.ext} size={64} />
          ) : (
            <>
              <Spin />
              <div style={{ marginTop: 8 }}>正在生成预览…</div>
            </>
          )}
        </div>
      )
    }
    return (
      <div style={{ textAlign: 'center', color: '#8c8c8c' }}>
        <FileThumb ext={selected.ext} size={64} />
        <div style={{ marginTop: 8 }}>该格式暂不支持预览</div>
      </div>
    )
  }

  const parseable = PARSE_EXTS.has(selectedExt)

  return (
    <div>
      <Space
        wrap
        style={{
          position: 'sticky',
          top: 0,
          zIndex: 10,
          marginBottom: 16,
          display: 'flex',
          background: 'rgba(255, 255, 255, 0.92)',
          backdropFilter: 'blur(6px)',
          padding: '10px 12px',
          borderRadius: 10,
          boxShadow: '0 2px 8px rgba(0, 0, 0, 0.05)'
        }}
      >
        <Select
          style={{ width: 170 }}
          value={categoryId ?? ALL}
          options={categoryFilterOptions}
          onChange={(v: string) => setCategoryId(v === ALL ? undefined : v)}
        />
        <Select
          style={{ width: 160 }}
          value={labelId ?? ALL}
          options={labelFilterOptions}
          onChange={(v: string) => setLabelId(v === ALL ? undefined : v)}
        />
        <Input.Search
          allowClear
          style={{ width: 240 }}
          placeholder="搜索文件名"
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          onSearch={handleSearchNow}
        />
        <Segmented
          value={view}
          onChange={(v) => setView(v as ViewMode)}
          options={[
            { value: 'grid', label: '网格', icon: <AppstoreOutlined /> },
            { value: 'list', label: '列表', icon: <BarsOutlined /> },
            { value: 'folder', label: '文件夹', icon: <FolderOutlined /> }
          ]}
        />
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void handleRefresh()}>
          刷新
        </Button>
        <Button icon={<SyncOutlined />} loading={scanning} onClick={() => void handleScan()}>
          重新扫描
        </Button>
        <Text type="secondary">共 {files.length} 个文件</Text>
        {scanning && (
          <Text type="secondary">
            <Spin size="small" style={{ marginInlineEnd: 6 }} />
            正在扫描… 已扫描 {scanScanned} 个文件
          </Text>
        )}
      </Space>

      {loadError && files.length === 0 ? (
        <Alert
          type="error"
          showIcon
          message={loadError}
          action={
            <Button size="small" onClick={() => void handleRefresh()}>
              重试
            </Button>
          }
        />
      ) : loading && files.length === 0 ? (
        <div style={{ textAlign: 'center', padding: 48 }}>
          <Spin />
        </div>
      ) : files.length === 0 ? (
        <Empty
          description={hasFilter ? '没有匹配的文件' : '暂无文件，点击「重新扫描」导入项目文件'}
        />
      ) : (
        <>
          {view === 'grid' ? renderGrid() : view === 'list' ? renderList() : renderFolders()}
          {/* 增量渲染哨兵：进入视口后再追加一屏 */}
          {hasMore ? (
            <div
              ref={setSentinelEl}
              style={{ textAlign: 'center', padding: '16px 0', color: '#8c8c8c' }}
            >
              <Spin size="small" /> <span style={{ marginLeft: 8 }}>正在加载更多…</span>
            </div>
          ) : (
            <div style={{ textAlign: 'center', padding: '16px 0', color: '#bfbfbf', fontSize: 12 }}>
              已加载全部 {files.length} 个文件
            </div>
          )}
        </>
      )}

      <Drawer
        title={selected?.name ?? '文件详情'}
        width={680}
        open={Boolean(selected)}
        onClose={() => setSelected(null)}
        mask
        maskClosable
        destroyOnClose
        styles={{ body: { padding: 0, display: 'flex', overflow: 'hidden' } }}
      >
        {selected && (
          <div
            style={{ display: 'flex', flex: 1, width: '100%', minWidth: 0, minHeight: 0 }}
          >
            <div style={{ flex: 1, minWidth: 0, overflowY: 'auto', padding: 24 }}>
              <div
                style={{
                  marginBottom: 16,
                  minHeight: 160,
                  padding: 8,
                  background: '#fafafa',
                  borderRadius: 6,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center'
                }}
              >
                {renderPreview()}
              </div>

              <Descriptions column={1} size="small" bordered>
                <Descriptions.Item label="名称">{selected.name}</Descriptions.Item>
                <Descriptions.Item label="类型">
                  {fileTypeMeta(selected.ext).label}（{extLabel(selected.ext)}）
                </Descriptions.Item>
                <Descriptions.Item label="大小">{formatSize(selected.size)}</Descriptions.Item>
                <Descriptions.Item label="修改时间">{formatTime(selected.mtime)}</Descriptions.Item>
                <Descriptions.Item label="所在文件夹">
                  {dirLabelOf(selected.relativePath)}
                </Descriptions.Item>
                <Descriptions.Item label="相对路径">
                  <Text copyable style={{ wordBreak: 'break-all' }}>
                    {normalizePath(selected.relativePath)}
                  </Text>
                </Descriptions.Item>
              </Descriptions>

              <Divider orientation="left" style={{ margin: '16px 0 12px' }}>
                分类
              </Divider>
              <Select
                allowClear
                style={{ width: '100%' }}
                placeholder="选择分类（可清除）"
                value={selected.categoryId ?? undefined}
                options={categoryOptions}
                showSearch
                optionFilterProp="label"
                loading={categorySavingIds.includes(selected.id)}
                onChange={(v?: string) => void handleSetCategory(selected, v ?? null)}
              />

              <Divider orientation="left" style={{ margin: '16px 0 12px' }}>
                版本
              </Divider>
              <div style={{ display: 'flex', gap: 8 }}>
                <Input
                  style={{ flex: 1 }}
                  placeholder="版本备注（可选）"
                  value={versionNote}
                  onChange={(e) => setVersionNote(e.target.value)}
                />
                <Button
                  type="primary"
                  icon={<SaveOutlined />}
                  loading={creatingVersion}
                  onClick={() => void handleCreateVersion()}
                >
                  另存为版本
                </Button>
              </div>

              <List
                style={{ marginTop: 12 }}
                size="small"
                loading={versionsLoading}
                dataSource={versions}
                locale={{ emptyText: '暂无版本' }}
                renderItem={(v) => (
                  <List.Item
                    actions={[
                      <Button
                        key="restore"
                        size="small"
                        icon={<RollbackOutlined />}
                        onClick={() => handleRestoreVersion(v)}
                      >
                        还原此版本
                      </Button>
                    ]}
                  >
                    <List.Item.Meta
                      title={
                        <Space size={6}>
                          <Text strong>v{v.versionNo}</Text>
                          <Text type="secondary" style={{ fontSize: 12 }}>
                            {formatTime(v.createdAt)}
                          </Text>
                        </Space>
                      }
                      description={
                        <>
                          <div>
                            {v.note || '（无备注）'} · {formatSize(v.size)}
                          </div>
                          {v.labelIds.length > 0 && (
                            <Space size={2} wrap style={{ marginTop: 4 }}>
                              <LabelTags ids={v.labelIds} labelMap={labelMap} />
                            </Space>
                          )}
                        </>
                      }
                    />
                  </List.Item>
                )}
              />

              {parseable && (
                <>
                  <Divider orientation="left" style={{ margin: '16px 0 12px' }}>
                    链接资源
                  </Divider>
                  {parseLoading && !parseResult ? (
                    <div style={{ textAlign: 'center', padding: 16 }}>
                      <Spin size="small" />
                    </div>
                  ) : parseResult ? (
                    <>
                      <Text strong>链接资源（{parseResult.linkedAssets.length}）</Text>
                      {parseResult.linkedAssets.length === 0 ? (
                        <div>
                          <Text type="secondary">未发现链接资源</Text>
                        </div>
                      ) : (
                        <List
                          size="small"
                          dataSource={parseResult.linkedAssets}
                          renderItem={(a) => (
                            <List.Item>
                              <Space size={6} wrap>
                                <Tag
                                  color={
                                    a.type === 'image'
                                      ? 'blue'
                                      : a.type === 'font'
                                        ? 'purple'
                                        : 'default'
                                  }
                                >
                                  {assetTypeLabel(a.type)}
                                </Tag>
                                <Text
                                  style={{
                                    wordBreak: 'break-all',
                                    color: a.exists ? undefined : '#ff4d4f'
                                  }}
                                >
                                  {a.path}
                                </Text>
                                {!a.exists && <Text type="danger">（缺失）</Text>}
                              </Space>
                            </List.Item>
                          )}
                        />
                      )}
                      <Text strong style={{ display: 'block', marginTop: 12 }}>
                        字体（{parseResult.fonts.length}）
                      </Text>
                      {parseResult.fonts.length === 0 ? (
                        <Text type="secondary">未发现字体</Text>
                      ) : (
                        <List
                          size="small"
                          dataSource={parseResult.fonts}
                          renderItem={(font) => <List.Item>{font}</List.Item>}
                        />
                      )}
                    </>
                  ) : (
                    <Text type="secondary">未解析到链接资源</Text>
                  )}
                </>
              )}
            </div>
            {/* 右侧竖向操作栏：打开位置 / 修改标注 / 新增负责人 / 复制版本 / 复制分支 */}
            <div
              style={{
                flex: '0 0 56px',
                width: 56,
                borderLeft: '1px solid #f0f0f0',
                background: '#fafafa',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 10,
                padding: '12px 0'
              }}
            >
              <Tooltip title="打开文件位置" placement="left">
                <Button
                  type="text"
                  aria-label="打开文件位置"
                  icon={<FolderOpenOutlined />}
                  onClick={() => void handleReveal(selected)}
                />
              </Tooltip>
              <Tooltip title="修改文件标注" placement="left">
                <Button
                  type="text"
                  aria-label="修改文件标注"
                  icon={<TagsOutlined />}
                  onClick={openLabelModal}
                />
              </Tooltip>
              <Tooltip title="新增负责人" placement="left">
                <Button
                  type="text"
                  aria-label="新增负责人"
                  icon={<UserAddOutlined />}
                  onClick={openOwnersModal}
                />
              </Tooltip>
              <Tooltip title="原位置复制并增加版本号" placement="left">
                <Button
                  type="text"
                  aria-label="原位置复制并增加版本号"
                  icon={<CopyOutlined />}
                  loading={copyingMode === 'version'}
                  disabled={copyingMode !== null && copyingMode !== 'version'}
                  onClick={() => void handleCopy('version')}
                />
              </Tooltip>
              <Tooltip title="原位置复制并增加分支" placement="left">
                <Button
                  type="text"
                  aria-label="原位置复制并增加分支"
                  icon={<BranchesOutlined />}
                  loading={copyingMode === 'branch'}
                  disabled={copyingMode !== null && copyingMode !== 'branch'}
                  onClick={() => void handleCopy('branch')}
                />
              </Tooltip>
            </div>
          </div>
        )}
      </Drawer>

      {/* 操作栏 ②：修改标注（选择 + 管理二合一） */}
      <Modal
        title="修改文件标注"
        open={labelModalOpen}
        onOk={() => void handleSaveLabelsFromModal()}
        onCancel={() => setLabelModalOpen(false)}
        okText="保存"
        cancelText="取消"
        confirmLoading={labelSaving}
        maskClosable={!labelSaving}
        width={560}
        destroyOnHidden
      >
        <Text type="secondary" style={{ display: 'block', marginBottom: 6 }}>
          为当前文件选择标注
        </Text>
        <Select
          mode="multiple"
          allowClear
          style={{ width: '100%' }}
          placeholder="选择标注"
          optionFilterProp="label"
          value={labelDraft}
          options={labels.map((l) => ({ value: l.id, label: l.name }))}
          onChange={(ids: string[]) => setLabelDraft(ids)}
          labelRender={(p) => {
            const l = labelMap.get(String(p.value))
            return (
              <Space size={4}>
                <span style={labelDotStyle(l?.color ?? '')} />
                <span>{p.label}</span>
              </Space>
            )
          }}
        />

        <Divider orientation="left" style={{ margin: '16px 0 8px' }}>
          管理标注
        </Divider>

        <div style={{ maxHeight: 240, overflowY: 'auto' }}>
          {labels.length === 0 ? (
            <Text type="secondary">暂无标注，可在下方新增</Text>
          ) : (
            labels.map((l) => (
              <div
                key={l.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  minHeight: 36,
                  padding: '4px 0',
                  borderBottom: '1px solid #f5f5f5'
                }}
              >
                {editingLabelId === l.id ? (
                  <>
                    <span style={labelDotStyle(editingLabelColor)} />
                    <Input
                      size="small"
                      style={{ flex: 1, minWidth: 0 }}
                      maxLength={30}
                      value={editingLabelName}
                      onChange={(e) => setEditingLabelName(e.target.value)}
                      onPressEnter={() => void handleUpdateLabel()}
                    />
                    <ColorPicker
                      size="small"
                      value={editingLabelColor}
                      onChange={(c) => setEditingLabelColor(c.toHexString())}
                    />
                    <Button
                      size="small"
                      type="primary"
                      loading={labelBusyId === l.id}
                      onClick={() => void handleUpdateLabel()}
                    >
                      保存
                    </Button>
                    <Button size="small" disabled={labelBusyId === l.id} onClick={cancelEditLabel}>
                      取消
                    </Button>
                  </>
                ) : (
                  <>
                    <span style={labelDotStyle(l.color)} />
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap'
                      }}
                      title={l.name}
                    >
                      {l.name}
                    </span>
                    <Tag
                      color={l.kind === 'custom' ? 'blue' : 'default'}
                      style={{ marginInlineEnd: 0 }}
                    >
                      {l.kind === 'custom' ? '自定义' : '系统'}
                    </Tag>
                    <Button
                      size="small"
                      type="link"
                      icon={<EditOutlined />}
                      disabled={labelBusyId !== null}
                      onClick={() => startEditLabel(l)}
                    >
                      编辑
                    </Button>
                    <Button
                      size="small"
                      type="link"
                      danger
                      icon={<DeleteOutlined />}
                      disabled={l.kind !== 'custom' || labelBusyId !== null}
                      title={l.kind === 'custom' ? undefined : '系统标注不可删除'}
                      onClick={() => handleDeleteLabel(l)}
                    >
                      删除
                    </Button>
                  </>
                )}
              </div>
            ))
          )}
        </div>

        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <Input
            size="small"
            style={{ flex: 1, minWidth: 0 }}
            placeholder="新增自定义标注名称"
            maxLength={30}
            value={labelNewName}
            onChange={(e) => setLabelNewName(e.target.value)}
            onPressEnter={() => void handleCreateLabel()}
          />
          <ColorPicker
            size="small"
            value={labelNewColor}
            onChange={(c) => setLabelNewColor(c.toHexString())}
          />
          <Button
            size="small"
            type="primary"
            icon={<PlusOutlined />}
            loading={labelCreating}
            onClick={() => void handleCreateLabel()}
          >
            添加
          </Button>
        </div>
        <Text type="secondary" style={{ display: 'block', marginTop: 8, fontSize: 12 }}>
          系统标注（如「定稿」）不可删除；自定义标注删除后，文件上的该标注也会被移除。
        </Text>
      </Modal>

      {/* 操作栏 ③：新增负责人 */}
      <Modal
        title="新增负责人"
        open={ownersModalOpen}
        onOk={() => void handleSaveOwners()}
        onCancel={() => setOwnersModalOpen(false)}
        okText="保存"
        cancelText="取消"
        confirmLoading={ownersSaving}
        maskClosable={!ownersSaving}
        destroyOnHidden
      >
        <Select
          mode="tags"
          style={{ width: '100%' }}
          placeholder="输入姓名后回车"
          value={ownersDraft}
          onChange={(values: string[]) => setOwnersDraft(values)}
          tokenSeparators={[',', '，']}
        />
      </Modal>
    </div>
  )
}
