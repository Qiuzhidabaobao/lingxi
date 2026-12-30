import { formatFileTime as formatTime } from '@/utils/displayFormat'
import { canRetouch, visibleSelection } from '@shared/workflow'
import { FullscreenPicker } from '../picker/PickerStage'
import { brandReviewIds, canPickBrandImage, photoMime, photoUrl } from '@shared/photoSource'
import { supported as editableImage } from '../editor/model'
import StudioButton, { openInStudio } from '../editor/StudioButton'
import { ADOBE_DESIGN_EXTENSIONS, isEditableSource } from '@shared/designDocuments'
import CategoryPlanButton from '@/features/categories/CategoryPlanButton'
import FileCategoryPicker from './FileCategoryPicker'
// 2026-12-01 · 0.28.2 保护项目路径、定稿与历史版本。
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
//   4) 「汇总文件夹」是只记录 fileId 的虚拟文件夹（不移动磁盘文件）：文件夹筛选在客户端按
//      groups.fileIds 完成，切换文件夹不重新请求列表；批量选择状态单独存 Set<string>，不写进
//      ProjectFile，行组件只多 selectable / selected / onToggleSelect 三个 props，memo 仍然有效。
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ComponentType, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import {
  Alert,
  Button,
  Card,
  Checkbox,
  ColorPicker,
  Descriptions,
  Divider,
  Drawer,
  Dropdown,
  Empty,
  Image,
  Input,
  List,
  Modal,
  Popconfirm,
  Popover,
  Segmented,
  Select,
  Space,
  Spin,
  Tag,
  Tooltip,
  Tree,
  Typography,
  message
} from 'antd'
import type { MenuProps, TreeDataNode } from 'antd'
import {
  AppstoreOutlined,
  BarsOutlined,
  BgColorsOutlined,
  BranchesOutlined,
  CameraOutlined,
  CaretDownOutlined,
  CaretUpOutlined,
  CheckSquareOutlined,
  CopyOutlined,
  CustomerServiceOutlined,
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
  FontSizeOutlined,
  HighlightOutlined,
  MinusCircleOutlined,
  PlusOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  RightOutlined,
  RollbackOutlined,
  SaveOutlined,
  SyncOutlined,
  TagsOutlined,
  UserAddOutlined
} from '@ant-design/icons'
import { api } from '@/api'
import { ImportButton } from './ImportButton'
import { useProjectWatch } from './useProjectWatch'
import { useAppStore } from '@/store/appStore'
import { isDocx, isRasterPreviewable, renderDocxPreview } from '@/utils/preview'
import { finalLabelName } from '@/utils/industryLabels'
import { FILE_TYPE_GROUPS, fileTypeOf } from '@shared/fileTypes'
import { isAiPlaceholderCheck } from '@shared/aiPlaceholder'
import { EVT } from '@shared/types'
import type {
  AiLinkUsage,
  AiParseResult,
  Category,
  ColorMode,
  DetectedColor,
  FileCopyMode,
  FileGroup,
  FileVersion,
  Label,
  LinkedAsset,
  ProjectDirectory,
  ProjectFile,
  ProjectLinkIndex,
  ScanProgress
} from '@shared/types'
import { useViewportThumbnails } from './useViewportThumbnails'
import { buildFileFamily, type FileFamilyBranch } from './fileFamily'
import ExternalLinksPanel from '@/features/links/ExternalLinksPanel'
import {
  FileActionsDialogs,
  FileActionsMenu,
  type FileDialogAction,
  type FileMenuAction
} from './FileActions'

const { Text } = Typography

const ALL = '__all__'
/** 「未汇总」筛选值：不属于任何汇总文件夹的文件。 */
const UNGROUPED = '__ungrouped__'
const ROOT_DIR_KEY = '__root__'
const ROOT_DIR_LABEL = '根目录'
// 只有 AI 系（PDF 兼容）/ PDF / PSD 才有链接资源 / 字体 / 色值可解析，其它格式调用 parse 只会整文件读入内存。
const PARSE_EXTS = new Set(['.ai', '.pdf', '.eps', '.ps', '.psd'])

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

/** 色彩模式 → 中文文案；UNKNOWN / 未解析统一显示「未知」。 */
function colorModeLabel(mode: ColorMode | undefined): string {
  if (mode === 'CMYK') return 'CMYK'
  if (mode === 'RGB') return 'RGB'
  if (mode === 'GRAY') return '灰度'
  if (mode === 'MIXED') return '混合'
  return '未知'
}

/** CMYK 分量 → 「C0 M0 Y0 K100」文本（按 0~1 存储，同时兼容 0~100 的写法）。 */
function cmykText(cmyk: [number, number, number, number]): string {
  const pct = (v: number): number => {
    if (!Number.isFinite(v)) return 0
    return Math.round(v > 1 ? v : v * 100)
  }
  return `C${pct(cmyk[0])} M${pct(cmyk[1])} Y${pct(cmyk[2])} K${pct(cmyk[3])}`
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
// 扩展名 → 类型分组统一由 @shared/fileTypes 提供（仅用于筛选 / 分组展示，不写项目分类），
// 这里只维护「分组 key → 颜色 / 图标」的展示样式。
// =====================================================================

interface FileTypeStyle {
  color: string
  Icon: ComponentType<{ style?: CSSProperties; className?: string }>
}

const FILE_TYPE_STYLE: Record<string, FileTypeStyle> = {
  ai: { color: 'volcano', Icon: HighlightOutlined },
  psd: { color: 'geekblue', Icon: BgColorsOutlined },
  image: { color: 'cyan', Icon: FileImageOutlined },
  doc: { color: 'blue', Icon: FileWordOutlined },
  pdf: { color: 'red', Icon: FilePdfOutlined },
  ppt: { color: 'orange', Icon: FilePptOutlined },
  excel: { color: 'green', Icon: FileExcelOutlined },
  archive: { color: 'gold', Icon: FileZipOutlined },
  design: { color: 'purple', Icon: HighlightOutlined },
  font: { color: 'default', Icon: FontSizeOutlined },
  audio: { color: 'default', Icon: CustomerServiceOutlined },
  video: { color: 'default', Icon: PlayCircleOutlined },
  text: { color: 'default', Icon: FileTextOutlined },
  other: { color: 'default', Icon: FileUnknownOutlined }
}

interface FileTypeMeta extends FileTypeStyle {
  key: string
  label: string
}

function fileTypeMeta(ext: string): FileTypeMeta {
  const group = fileTypeOf(ext)
  const style = FILE_TYPE_STYLE[group.key] ?? FILE_TYPE_STYLE.other
  return { key: group.key, label: group.label, color: style.color, Icon: style.Icon }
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
// 扁平行模型：网格 / 列表 = 每个文件一行；文件夹 = 分组标题行 + 文件行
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

/** 已知色彩模式对应的标签文案 / 颜色（UNKNOWN 不在表里，因此不会占位）。 */
const COLOR_MODE_TAGS: Record<string, { text: string; color?: string }> = {
  CMYK: { text: 'CMYK', color: 'magenta' },
  RGB: { text: 'RGB', color: 'blue' },
  GRAY: { text: '灰度' },
  MIXED: { text: '混合', color: 'purple' }
}

/** 文件卡片 / 行标签区的色彩模式小标签：未解析或 UNKNOWN 时不显示。 */
function ColorModeTag({ mode }: { mode?: ColorMode }): JSX.Element | null {
  const meta = mode ? COLOR_MODE_TAGS[mode] : undefined
  if (!meta) return null
  return (
    <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>
      {meta.text}
    </Tag>
  )
}

/**
 * 色卡：按出现次数展示前 24 个色值（色块 + hex + CMYK），
 * 点击任意色块把 hex 写进剪贴板并提示，失败只提示不抛错。
 */
function ColorSwatchGrid({ colors }: { colors: DetectedColor[] }): JSX.Element {
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fill, minmax(104px, 1fr))',
        gap: 8
      }}
    >
      {colors.map((c) => (
        <div
          key={c.hex}
          title={`${c.hex}（点击复制）`}
          onClick={() => {
            const clip = navigator.clipboard
            if (!clip) {
              message.error('当前环境不支持复制')
              return
            }
            void clip.writeText(c.hex).then(
              () => message.success('已复制 ' + c.hex),
              () => message.error('复制失败')
            )
          }}
          style={{
            border: '1px solid #f0f0f0',
            borderRadius: 6,
            overflow: 'hidden',
            cursor: 'pointer',
            background: '#fff'
          }}
        >
          <div style={{ height: 34, background: c.hex }} />
          <div style={{ padding: '4px 6px', fontSize: 12, lineHeight: '18px' }}>
            <div style={{ fontFamily: 'monospace' }}>{c.hex}</div>
            {c.cmyk && <div style={{ color: '#8c8c8c' }}>{cmykText(c.cmyk)}</div>}
          </div>
        </div>
      ))}
    </div>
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
  onCreate: (name: string, parentId: string | null) => Promise<string>
  value: string[]
  options: SelectOption[]
  loading?: boolean
  onChange: (categoryIds: string[]) => void
}

/** 行内分类下拉（多选）：一个文件可属于多个分类，保存由调用方负责。 */
function InlineCategorySelect({
  value,
  options,
  loading,
  onChange,
  onCreate
}: InlineCategorySelectProps): JSX.Element {
  return (
    <FileCategoryPicker
      size="small"
      style={{ minWidth: 110 }}
      value={value}
      options={options}
      loading={loading}
      onChange={onChange}
      onCreate={onCreate}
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

/**
 * 双击时判断落点是否在卡片 / 行「内部的交互控件」上。
 * 注意：文件卡片和文件行外层都包了一层上下文菜单（.ant-dropdown-trigger），
 * 它是卡片外层而不是内部控件；如果把它也算进去，整个卡片的双击都会被吞掉。
 */
function isInteractiveDoubleClick(e: ReactMouseEvent<HTMLElement>): boolean {
  const target = e.target as HTMLElement
  const hit = target.closest(
    'button, a, .ant-select, .ant-btn, .ant-dropdown-trigger, .ant-checkbox-wrapper'
  )
  if (!hit) return false
  // 只拦卡片 / 行内部的控件；外层上下文菜单包裹层放过
  const current = e.currentTarget
  if (current instanceof HTMLElement && !current.contains(hit)) return false
  return !hit.matches('[data-file-name]')
}

interface FileCardProps {
  file: ProjectFile
  thumb?: string
  categoryName: string
  labelMap: Map<string, Label>
  /** 批量选择：开启后卡片封面左上角显示 Checkbox。 */
  selectable: boolean
  selected: boolean
  onToggleSelect: (fileId: string) => void
  onOpen: (file: ProjectFile) => void
  /** 双击：交给系统默认程序打开（单击仍走 onOpen 打开详情抽屉）。 */
  onOpenExternal: (file: ProjectFile) => void
}

const FileCard = memo(function FileCard({
  file,
  thumb,
  categoryName,
  labelMap,
  selectable,
  selected,
  onToggleSelect,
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
        // 落点在卡片内部的交互控件上时不打开文件；双击会先触发一次 click（打开抽屉），这里只拦双击冒泡。
        if (isInteractiveDoubleClick(e)) return
        e.stopPropagation()
        onOpenExternal(file)
      }}
      style={selected ? { borderColor: '#1677ff' } : undefined}
      styles={{ body: { padding: 10 } }}
      cover={
        <div
          style={{
            position: 'relative',
            height: 150,
            background: '#fafafa',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden'
          }}
        >
          {selectable && (
            <div
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              style={{
                position: 'absolute',
                top: 6,
                left: 6,
                zIndex: 2,
                lineHeight: 0,
                padding: '2px 4px',
                borderRadius: 4,
                background: 'rgba(255, 255, 255, 0.9)'
              }}
            >
              <Checkbox
                checked={selected}
                onChange={() => onToggleSelect(file.id)}
              />
            </div>
          )}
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
      {!selectable && !file.offline && canRetouch(file.ext) && (
        <div style={{ float: 'right', marginLeft: 6 }}><StudioButton id={file.id} small compact /></div>
      )}
      <Text strong ellipsis={{ tooltip: file.name }} style={{ display: 'block', width: 'auto', marginBottom: 6 }}>
        {file.name}
      </Text>
      <Space size={2} wrap style={{ marginBottom: 6 }}>
        <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>
          {extLabel(file.ext)}
        </Tag>
        <ColorModeTag mode={file.colorMode} />
        {file.companionFileId && (
          <Tooltip title={`与 RAW 原片（${file.companionExt || '.raw'}）配对，列表只显示一次`}>
            <Tag color="gold">RAW+JPG</Tag>
          </Tooltip>
        )}
        {file.isFinal && <Tag color="success">{finalLabelName()}</Tag>}
        {file.offline && <Tag color="error">离线</Tag>}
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
  gridTemplateColumns: '76px minmax(200px, 1.4fr) 132px 156px 170px 180px 76px 76px 96px',
  alignItems: 'center',
  gap: 8,
  minWidth: 1200
}

interface FileListRowProps {
  onCreateCategory: (projectId: string, name: string, parentId: string | null) => Promise<string>
  file: ProjectFile
  thumb?: string
  labelMap: Map<string, Label>
  categoryOptions: SelectOption[]
  categorySaving: boolean
  /** 批量选择：行首缩略图左侧显示 Checkbox。 */
  selectable: boolean
  selected: boolean
  onToggleSelect: (fileId: string) => void
  onOpen: (file: ProjectFile) => void
  onOpenExternal: (file: ProjectFile) => void
  onCategoryChange: (file: ProjectFile, categoryIds: string[]) => void
  onReveal: (file: ProjectFile) => void
}

const FileListRow = memo(function FileListRow({
  onCreateCategory,
  file,
  thumb,
  labelMap,
  categoryOptions,
  categorySaving,
  selectable,
  selected,
  onToggleSelect,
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
        // 落点在行内部的交互控件上时不打开文件。
        if (isInteractiveDoubleClick(e)) return
        e.stopPropagation()
        onOpenExternal(file)
      }}
      style={{
        ...LIST_GRID,
        padding: '8px 4px',
        borderBottom: '1px solid #f5f5f5',
        fontSize: 13,
        background: selected ? '#e6f4ff' : undefined
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
        {selectable && (
          <span
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            style={{ lineHeight: 0, flex: '0 0 auto' }}
          >
            <Checkbox
              checked={selected}
              onChange={() => onToggleSelect(file.id)}
            />
          </span>
        )}
        <FileThumb dataUrl={thumb} ext={file.ext} size={32} />
      </div>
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
        onCreate={(name, parentId) => onCreateCategory(file.projectId, name, parentId)}
        value={file.categoryIds ?? []}
        options={categoryOptions}
        loading={categorySaving}
        onChange={(ids) => onCategoryChange(file, ids)}
      />
      <Space size={2} wrap>
        <ColorModeTag mode={file.colorMode} />
        <LabelTags ids={file.labelIds} labelMap={labelMap} />
        {file.offline && <Tag color="error">离线</Tag>}
      </Space>
      <Text type="secondary" style={{ fontSize: 12 }}>
        {file.versionCount ? `${file.versionCount} 版` : '—'}
      </Text>
      <div>
        {file.companionFileId && <Tag color="gold">RAW+JPG</Tag>}
        {file.isFinal ? <Tag color="success">{finalLabelName()}</Tag> : <Text type="secondary">—</Text>}
      </div>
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
      <span>流程标注</span>
      <span style={sortable} onClick={() => onToggleSort('versionCount')}>
        版本 {arrow('versionCount')}
      </span>
      <span>{finalLabelName()}</span>
      <span>操作</span>
    </div>
  )
})

// ---------------------------------------------------------------------
// 列表视图中的文件夹行：只展示（含空文件夹），不响应打开动作
// ---------------------------------------------------------------------

interface FolderListRowProps {
  label: string
  /** 该目录下直接包含的文件数。 */
  count: number
}

/** 与文件行同样的内边距 / 底部分隔线；点击不做打开动作，避免影响原有文件行交互。 */
const FolderListRow = memo(function FolderListRow({
  label,
  count
}: FolderListRowProps): JSX.Element {
  return (
    <div
      style={{
        ...LIST_GRID,
        padding: '8px 4px',
        borderBottom: '1px solid #f5f5f5',
        fontSize: 13
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', color: '#faad14' }}>
        <FolderOutlined style={{ fontSize: 18 }} />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <Text ellipsis={{ tooltip: label }} style={{ minWidth: 0 }}>
          {label}
        </Text>
        <Tag style={{ marginInlineEnd: 0, flex: '0 0 auto' }}>{count} 个文件</Tag>
      </div>
    </div>
  )
})

// ---------------------------------------------------------------------
// 分组视图：分组标题行 + 文件行（点击标题行折叠 / 展开）
// 文件夹视图按目录分组：标题行 + 文件行复用同一套行组件。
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
  onCreateCategory: (projectId: string, name: string, parentId: string | null) => Promise<string>
  file: ProjectFile
  thumb?: string
  labelMap: Map<string, Label>
  categoryOptions: SelectOption[]
  categoryLoading?: boolean
  /** 批量选择：行首缩略图左侧显示 Checkbox。 */
  selectable: boolean
  selected: boolean
  onToggleSelect: (fileId: string) => void
  onOpen: (file: ProjectFile) => void
  onOpenExternal: (file: ProjectFile) => void
  onCategoryChange: (file: ProjectFile, categoryIds: string[]) => void
  onReveal: (file: ProjectFile) => void
}

/** 分组视图中的一行：缩略图 / 名称 / 行内分类 / 标注 / 定稿 / 操作。 */
const FolderFileRow = memo(function FolderFileRow({
  onCreateCategory,
  file,
  thumb,
  labelMap,
  categoryOptions,
  categoryLoading,
  selectable,
  selected,
  onToggleSelect,
  onOpen,
  onOpenExternal,
  onCategoryChange,
  onReveal
}: FolderFileRowProps): JSX.Element {
  const { Icon, label } = fileTypeMeta(file.ext)
  return (
    <div
      onDoubleClick={(e) => {
        // 落点在行内部的交互控件上时不打开文件。
        if (isInteractiveDoubleClick(e)) return
        e.stopPropagation()
        onOpenExternal(file)
      }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '8px 4px',
        borderBottom: '1px solid #f5f5f5',
        background: selected ? '#e6f4ff' : undefined
      }}
    >
      {selectable && (
        <span
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          style={{ lineHeight: 0, flex: '0 0 auto' }}
        >
          <Checkbox
            checked={selected}
            onChange={() => onToggleSelect(file.id)}
          />
        </span>
      )}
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
          onCreate={(name, parentId) => onCreateCategory(file.projectId, name, parentId)}
          value={file.categoryIds ?? []}
          options={categoryOptions}
          loading={categoryLoading}
          onChange={(ids) => onCategoryChange(file, ids)}
        />
      </div>
      <div style={{ flex: '1 1 150px', minWidth: 100 }}>
        <Space size={2} wrap>
          <ColorModeTag mode={file.colorMode} />
          <LabelTags ids={file.labelIds} labelMap={labelMap} max={3} emptyText={null} />
          {file.companionFileId && (
            <Tooltip title={`与 RAW 原片（${file.companionExt || '.raw'}）配对，列表只显示一次`}>
              <Tag color="gold">RAW+JPG</Tag>
            </Tooltip>
          )}
          {file.isFinal && <Tag color="success">{finalLabelName()}</Tag>}
          {file.offline && <Tag color="error">离线</Tag>}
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
/** 没有链接使用方时的稳定空数组：避免每次渲染都新建数组导致浮层内容重复渲染。 */
const NO_USAGES: AiLinkUsage[] = []

interface FileHoverInfoProps {
  file: ProjectFile
  thumb?: string
  ensureThumb: (file: ProjectFile) => void
  /** 引用该文件的 AI 文件（来自项目链接索引）；为空时不显示使用方区块。 */
  usages: AiLinkUsage[]
  /** 点击使用方：打开该 AI 文件的详情抽屉。 */
  onOpenUsage: (fileId: string) => void
  /** 使用方下拉是否展开（受控，展开时让外层浮层保持打开）。 */
  usageOpen: boolean
  onUsageOpenChange: (open: boolean) => void
}

/**
 * 浮层内容：content 在 Popover 首次打开时才挂载，所以这里补拉缩略图不会
 * 让所有可见行在首屏就排队生成预览；没有图时先显示占位，缓存到位后自动替换。
 * 浮层关闭后内容保持挂载（不设 destroyOnHidden），避免 antd Image 的全屏预览
 * 因为浮层收起而被卸载。
 */
function FileHoverInfo({
  file,
  thumb,
  ensureThumb,
  usages,
  onOpenUsage,
  usageOpen,
  onUsageOpenChange
}: FileHoverInfoProps): JSX.Element {
  useEffect(() => {
    if (!thumb) ensureThumb(file)
  }, [thumb, file, ensureThumb])

  const usageItems: MenuProps['items'] = usages.map((usage) => ({
    key: usage.fileId,
    label: (
      <div style={{ maxWidth: 280 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap'
            }}
          >
            {usage.fileName}
          </span>
          {usage.count > 1 && (
            <span style={{ color: '#8c8c8c', fontSize: 12 }}>×{usage.count}</span>
          )}
        </div>
        <div
          style={{
            color: '#8c8c8c',
            fontSize: 12,
            maxWidth: 280,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap'
          }}
        >
          {usage.relativePath}
        </div>
      </div>
    )
  }))

  return (
    <div style={{ width: HOVER_CARD_WIDTH, borderRadius: 8, overflow: 'hidden' }}>
      {thumb ? (
        <Image
          src={thumb}
          alt={file.name}
          width={HOVER_CARD_WIDTH}
          preview={{ mask: '点击查看大图', src: photoMime(file.ext) ? photoUrl(file) : thumb }}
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
        {usages.length > 0 && (
          <div style={{ marginTop: 6, paddingTop: 6, borderTop: '1px solid #f0f0f0' }}>
            <Dropdown
              trigger={['click']}
              open={usageOpen}
              onOpenChange={onUsageOpenChange}
              menu={{
                items: usageItems,
                onClick: ({ key }) => {
                  onUsageOpenChange(false)
                  onOpenUsage(key)
                }
              }}
            >
              <a
                style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                onClick={(e) => e.stopPropagation()}
              >
                被 {usages.length} 个 AI 文件使用
                <DownOutlined style={{ fontSize: 10 }} />
              </a>
            </Dropdown>
          </div>
        )}
      </div>
    </div>
  )
}

interface FileHoverPopoverProps {
  file: ProjectFile
  thumb?: string
  ensureThumb: (file: ProjectFile) => void
  usages: AiLinkUsage[]
  onOpenUsage: (fileId: string) => void
  children: ReactNode
}

/**
 * 文件项的悬浮浮层：用 Popover 包住卡片 / 行（而不是改写其根节点），
 * 单击打开抽屉、双击打开文件、行内分类下拉与按钮点击的事件流保持不变。
 * 使用方列表用点击触发，避免和浮层本身的 hover 抢事件。
 */
function FileHoverPopover({
  file,
  thumb,
  ensureThumb,
  usages,
  onOpenUsage,
  children
}: FileHoverPopoverProps): JSX.Element {
  // 使用方下拉展开时强制保持浮层打开：下拉菜单位于独立 portal，
  // 鼠标移过去会触发浮层的 mouseleave，不锁住就会先关掉卡片。
  const [hoverOpen, setHoverOpen] = useState(false)
  const [usageOpen, setUsageOpen] = useState(false)

  return (
    <Popover
      trigger="hover"
      mouseEnterDelay={1}
      mouseLeaveDelay={0.3}
      placement="right"
      open={hoverOpen || usageOpen}
      onOpenChange={setHoverOpen}
      styles={{ body: { padding: 0, width: HOVER_CARD_WIDTH } }}
      content={
        <FileHoverInfo
          file={file}
          thumb={thumb}
          ensureThumb={ensureThumb}
          usages={usages}
          onOpenUsage={onOpenUsage}
          usageOpen={usageOpen}
          onUsageOpenChange={setUsageOpen}
        />
      }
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
  useProjectWatch(currentProjectId)

  const [files, setFiles] = useState<ProjectFile[]>([])
  const [categories, setCategories] = useState<Category[]>([])
  const [labels, setLabels] = useState<Label[]>([])
  const [loading, setLoading] = useState(false)
  // 已加载完成的项目 id：空项目自动切文件夹视图只在「首次加载完成后」判断一次
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [scanning, setScanning] = useState(false)
  const [scanScanned, setScanScanned] = useState(0)

  // 项目目录索引（含空文件夹）：文件夹视图 / 列表视图展示文件夹用
  const [directories, setDirectories] = useState<ProjectDirectory[]>([])

  // 项目链接索引：外部链接面板与悬浮使用方列表共用。
  // 首屏渲染后异步构建（首次可能十几秒），构建完成前面板显示「索引构建中…」；
  // 删除拦截仍以主进程 files:remove 的返回为准，这里只用于展示。
  const [linkIndex, setLinkIndex] = useState<ProjectLinkIndex | null>(null)
  const [linkIndexLoading, setLinkIndexLoading] = useState(true)
  const [linkIndexError, setLinkIndexError] = useState<string | null>(null)
  // 链接索引请求序号：切换项目 / 连续刷新时丢弃过期响应
  const linkIndexReqRef = useRef(0)

  // 筛选
  const [categoryId, setCategoryId] = useState<string | undefined>(undefined)
  const [labelId, setLabelId] = useState<string | undefined>(undefined)
  // 文件类型筛选（按扩展名分组，仅用于筛选 / 分组展示，不写项目分类）
  const [fileTypeKey, setFileTypeKey] = useState<string>(ALL)
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  const [view, setView] = useState<ViewMode>('grid')
  const [collapsedDirs, setCollapsedDirs] = useState<string[]>([])
  // 排序（默认按文件名升序，与主进程 files:list 的顺序一致）
  const [sortKey, setSortKey] = useState<SortKey | null>(null)
  const [sortOrder, setSortOrder] = useState<SortOrder>('ascend')
  // 当前筛选条件所属的项目：项目切换时在渲染期同步重置，避免带着旧筛选多发一次请求。
  const [filtersProjectId, setFiltersProjectId] = useState<string | null>(currentProjectId)

  // 汇总文件夹（虚拟文件夹）：groups 只记录文件 id，不移动 / 不复制磁盘文件。
  const [groups, setGroups] = useState<FileGroup[]>([])
  // 汇总文件夹筛选：ALL = 全部文件，UNGROUPED = 未汇总，其余为文件夹 id。
  const [groupFilter, setGroupFilter] = useState<string>(ALL)
  // 批量选择：开启后卡片 / 行左侧显示 Checkbox；选择结果单独存 Set<string>，不写进 ProjectFile。
  const [review, setReview] = useState<{ ids: string[]; start: string } | null>(null)
  const [selectMode, setSelectMode] = useState(false)
  const [allSelectedIds, setSelectedIds] = useState<Set<string>>(() => new Set<string>())
  // 新建 / 重命名汇总文件夹弹窗
  const [createGroupOpen, setCreateGroupOpen] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')
  const [newGroupNote, setNewGroupNote] = useState('')
  const [includeSelectedOnCreate, setIncludeSelectedOnCreate] = useState(true)
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [renameGroupOpen, setRenameGroupOpen] = useState(false)
  const [renameGroupName, setRenameGroupName] = useState('')
  const [renamingGroup, setRenamingGroup] = useState(false)
  // 汇总文件夹列表请求序号：切换项目时 +1，丢弃过期响应
  const groupsReqRef = useRef(0)
  // 目录索引请求序号：切换项目时 +1，丢弃过期响应
  const dirsReqRef = useRef(0)
  // 已为哪个项目自动切过「文件夹」视图：只自动切换一次，不覆盖用户之后手动切换的视图
  const autoFolderViewRef = useRef<string | null>(null)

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

  // 右键菜单触发的弹窗动作（同一时间只处理一个文件）
  const [fileAction, setFileAction] = useState<{
    file: ProjectFile
    action: FileDialogAction
  } | null>(null)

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
    setReview(null)
    setCategoryId(undefined)
    setLabelId(undefined)
    setFileTypeKey(ALL)
    setSearchInput('')
    setSearch('')
    setCollapsedDirs([])
    setLoadError(null)
    setSelected(null)
    setLabelModalOpen(false)
    setOwnersModalOpen(false)
    setCopyingMode(null)
    setFileAction(null)
    // 旧项目的文件不能继续显示（也不该继续占着缩略图缓存与观察器）
    setFiles([])
    setVisibleCount(INITIAL_VISIBLE)
    // 目录索引属于旧项目，先清空；请求序号 +1 丢弃旧项目的迟到响应。
    setDirectories([])
    setLoadedProjectId(null)
    dirsReqRef.current += 1
    // 链接索引属于旧项目：清空并让面板回到「索引构建中」，旧请求的响应会被序号丢弃。
    setLinkIndex(null)
    setLinkIndexLoading(true)
    setLinkIndexError(null)
    linkIndexReqRef.current += 1
    // 汇总文件夹与批量选择都属于旧项目，一并清空；请求序号 +1 丢弃旧项目的迟到响应。
    setGroups([])
    setGroupFilter(ALL)
    setSelectMode(false)
    setSelectedIds(new Set<string>())
    setCreateGroupOpen(false)
    setRenameGroupOpen(false)
    groupsReqRef.current += 1
  }

  // 视图 / 筛选 / 排序 / 折叠 / 汇总文件夹筛选变化时**在渲染期**重置增量渲染进度：
  // 若等到 effect 里重置，切换视图的那一帧会先把上个视图累积的行全部挂载一次（几百上千 DOM），
  // 正好抵消增量渲染的意义。
  const viewKey = JSON.stringify([
    currentProjectId,
    view,
    sortKey,
    sortOrder,
    categoryId ?? null,
    labelId ?? null,
    fileTypeKey,
    search,
    groupFilter,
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
    aiCheckOf,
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

  // 当前选中的汇总文件夹（groupFilter 可能是 ALL / UNGROUPED，此时为 null）。
  const activeGroup = useMemo(
    () => groups.find((g) => g.id === groupFilter) ?? null,
    [groups, groupFilter]
  )

  // 汇总文件夹筛选在客户端完成：主进程 files:list 只负责分类 / 标注 / 搜索，
  // 这样切换文件夹不需要重新请求列表，也不会因为多次 IPC 造成列表闪烁。
  const groupFilteredFiles = useMemo(() => {
    if (groupFilter === ALL) return files
    if (groupFilter === UNGROUPED) {
      const inAnyGroup = new Set<string>()
      for (const g of groups) {
        for (const id of g.fileIds) inAnyGroup.add(id)
      }
      return files.filter((f) => !inAnyGroup.has(f.id))
    }
    const group = groups.find((g) => g.id === groupFilter)
    if (!group) return files
    const inGroup = new Set(group.fileIds)
    return files.filter((f) => inGroup.has(f.id))
  }, [files, groups, groupFilter])

  // 文件类型筛选在客户端完成（按扩展名分组，仅用于筛选 / 分组展示，不写项目分类）。
  const typeFilteredFiles = useMemo(
    () =>
      fileTypeKey === ALL
        ? groupFilteredFiles
        : groupFilteredFiles.filter((f) => fileTypeOf(f.ext).key === fileTypeKey),
    [groupFilteredFiles, fileTypeKey]
  )

  const filteredCount = typeFilteredFiles.length

  const sortedFiles = useMemo(() => {
    const list = typeFilteredFiles.slice()
    const key: SortKey = sortKey ?? 'name'
    const dir = sortOrder === 'descend' ? -1 : 1
    list.sort((a, b) => {
      let cmp = key === 'versionCount' ? a.versionCount - b.versionCount : 0
      if (cmp === 0) cmp = a.name.localeCompare(b.name, 'zh-CN')
      return cmp * dir
    })
    return list
  }, [typeFilteredFiles, sortKey, sortOrder])
  const selectedIds = useMemo(() => visibleSelection(sortedFiles, allSelectedIds), [sortedFiles, allSelectedIds])

  const editIds = useMemo(() => selectMode && selectedIds.size
    ? sortedFiles.filter(file => selectedIds.has(file.id) && !file.offline && canRetouch(file.ext)).map(file => file.id)
    : [], [selectMode, sortedFiles, selectedIds])
  const reviewIds = useMemo(
    () => brandReviewIds(sortedFiles, selectMode ? selectedIds : undefined),
    [sortedFiles, selectMode, selectedIds]
  )
  const openReview = useCallback((ids: string[], start = ids[0]): void => {
    if (!start || !ids.includes(start)) return
    if (detailClickTimerRef.current) clearTimeout(detailClickTimerRef.current)
    setSelected(null)
    setReview({ ids, start })
  }, [])
  const reviewImage = useCallback((file: ProjectFile) => {
    if (!canPickBrandImage(file)) return
    // 从图片详情或右键进入时定位到该图，未包含在当前勾选范围的图片单独查看。
    openReview(reviewIds.includes(file.id) ? reviewIds : [file.id], file.id)
  }, [reviewIds, openReview])
  const closeReview = useCallback(() => setReview(null), [])

  // 版本副本 / 分支的家族关系：用当前项目文件列表在渲染端计算，不新增 IPC。
  // 关系字段由主进程复制文件时写入（originFileId / relationKind）。
  const family = useMemo(
    () => (selectedId ? buildFileFamily(files, selectedId) : null),
    [files, selectedId]
  )

  // 当前选中文件被哪些 AI 引用（链接图详情里展示引用表；索引未就绪时为空）。
  const selectedUsages = useMemo<AiLinkUsage[]>(
    () => (selectedId ? (linkIndex?.usages[selectedId] ?? []) : []),
    [linkIndex, selectedId]
  )

  // 分支树的 antd Tree 数据：根是家族根文件，子节点按 originFileId 归属递归。
  const familyTreeData = useMemo<TreeDataNode[]>(() => {
    if (!family) return []
    const toNode = (node: FileFamilyBranch): TreeDataNode => ({
      key: node.file.id,
      title: (
        <span>
          {node.file.name}
          {node.file.id === selectedId && (
            <Text type="secondary" style={{ fontSize: 12 }}>
              （当前）
            </Text>
          )}
        </span>
      ),
      children: node.children.map(toNode)
    })
    return [toNode(family.branches)]
  }, [family, selectedId])

  // 文件夹视图分组：目录索引（含空文件夹）∪ 文件所在目录。
  // 数据不一致（文件所在目录不在索引里）时仍要建组，保证任何文件都不会丢。
  const folderGroups = useMemo(() => {
    const map = new Map<string, ProjectFile[]>()
    // 先按目录索引铺一遍分组，空文件夹也要显示（count 为 0）
    for (const d of directories) {
      const key = normalizePath(d.relativePath)
      if (!key || map.has(key)) continue
      map.set(key, [])
    }
    // 根目录不在目录索引里，文件直接位于项目根时单独收集，保证根目录分组排最后
    const rootFiles: ProjectFile[] = []
    for (const f of sortedFiles) {
      const dir = dirOf(f.relativePath)
      if (!dir) {
        rootFiles.push(f)
        continue
      }
      const arr = map.get(dir)
      if (arr) arr.push(f)
      else map.set(dir, [f])
    }
    const groups = Array.from(map.entries()).map(([key, list]) => ({
      key,
      label: key,
      files: list
    }))
    // 有搜索词时只保留有文件的目录（保持原有行为）；分类 / 标注筛选时仍然展示空文件夹分组。
    const visible = search ? groups.filter((g) => g.files.length > 0) : groups
    visible.sort((a, b) => a.key.localeCompare(b.key, 'zh-CN'))
    if (rootFiles.length > 0) {
      visible.push({ key: ROOT_DIR_KEY, label: ROOT_DIR_LABEL, files: rootFiles })
    }
    return visible
  }, [directories, sortedFiles, search])

  // 文件夹视图下即使 0 个文件，只要目录索引里有可展示的文件夹，就渲染文件夹分组（不被空态挡住）。
  const showGroupedTree = view === 'folder' && folderGroups.length > 0

  // 当前视图的扁平行列表：网格 / 列表 = 每个文件一行；文件夹 = 标题行 + 文件行
  const rows = useMemo<Row[]>(() => {
    if (view === 'grid' || view === 'list') {
      return sortedFiles.map((f) => ({ kind: 'file', key: f.id, file: f }))
    }
    const source = folderGroups
    const out: Row[] = []
    for (const group of source) {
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

  /** 文件所属分类名称（一个文件可属于多个分类）：取名称、过滤空值、去重。 */
  const categoryNamesOf = useCallback(
    (file: ProjectFile): string[] => {
      const names = (file.categoryIds ?? [])
        .map((id) => categoryMap.get(id)?.name)
        .filter((name): name is string => Boolean(name))
      return Array.from(new Set(names))
    },
    [categoryMap]
  )

  const categoryFilterOptions = useMemo<SelectOption[]>(
    () => [{ value: ALL, label: '全部分类' }, ...categoryOptions],
    [categoryOptions]
  )

  const typeFilterOptions = useMemo<SelectOption[]>(
    () => [
      { value: ALL, label: '全部类型' },
      ...FILE_TYPE_GROUPS.map((g) => ({ value: g.key, label: g.label }))
    ],
    []
  )

  const labelFilterOptions = useMemo<SelectOption[]>(
    () => [{ value: ALL, label: '全部流程标注' }, ...labels.map((l) => ({ value: l.id, label: l.name }))],
    [labels]
  )

  // 汇总文件夹筛选：全部文件 / 未汇总 / 每个文件夹（label 带文件数量）。
  const groupFilterOptions = useMemo<SelectOption[]>(
    () => [
      { value: ALL, label: '全部文件' },
      { value: UNGROUPED, label: '未汇总' },
      ...groups.map((g) => ({ value: g.id, label: `${g.name}(${g.fileIds.length})` }))
    ],
    [groups]
  )

  const hasFilter =
    Boolean(categoryId || labelId || search) || groupFilter !== ALL || fileTypeKey !== ALL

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

  /** 加载当前项目的汇总文件夹（只读列表；主进程会顺手清洗已删除文件的 id）。 */
  const loadGroups = useCallback(async (): Promise<void> => {
    if (!currentProjectId) {
      setGroups([])
      return
    }
    const reqId = groupsReqRef.current + 1
    groupsReqRef.current = reqId
    try {
      const r = await api.groups.list(currentProjectId)
      if (groupsReqRef.current !== reqId) return // 已切换项目 / 有更新的请求，丢弃本次结果
      if (r.ok && Array.isArray(r.data)) setGroups(r.data)
      else if (!r.ok) message.error(r.error || '加载汇总文件夹失败')
    } catch {
      if (groupsReqRef.current === reqId) message.error('加载汇总文件夹失败')
    }
  }, [currentProjectId])

  /** 加载当前项目的目录索引（含空文件夹）：文件夹视图 / 列表视图靠它展示没有文件的目录。 */
  const loadDirs = useCallback(async (): Promise<void> => {
    if (!currentProjectId) {
      setDirectories([])
      return
    }
    const reqId = dirsReqRef.current + 1
    dirsReqRef.current = reqId
    try {
      const r = await api.files.dirs(currentProjectId)
      if (dirsReqRef.current !== reqId) return // 已切换项目 / 有更新的请求，丢弃本次结果
      if (r.ok && Array.isArray(r.data)) setDirectories(r.data)
      else if (!r.ok) message.error(r.error || '加载文件夹失败')
    } catch {
      if (dirsReqRef.current === reqId) message.error('加载文件夹失败')
    }
  }, [currentProjectId])

  /**
   * 拉取项目链接索引（异步、不阻塞首屏）。首次建索引要在主进程解析项目里所有 .ai，
   * 可能十几秒；这里只显示「索引构建中…」，不做轮询（主进程有整表缓存）。
   * refresh=true 跳过整表缓存重新聚合，供面板「刷新」与复制成功后的校准使用。
   */
  const loadLinkIndex = useCallback(
    async (refresh = false): Promise<void> => {
      if (!currentProjectId) {
        setLinkIndex(null)
        setLinkIndexLoading(false)
        setLinkIndexError(null)
        return
      }
      // 复制成功后的异步回调可能在切换项目之后才执行：旧项目的请求直接丢弃，
      // 避免把旧项目的外部链接写到新项目上。
      if (projectRef.current !== currentProjectId) return
      const reqId = linkIndexReqRef.current + 1
      linkIndexReqRef.current = reqId
      setLinkIndexLoading(true)
      setLinkIndexError(null)
      try {
        const r = await api.ai.linkIndex(currentProjectId, refresh)
        if (linkIndexReqRef.current !== reqId) return // 已切换项目 / 有更新的请求
        if (projectRef.current !== currentProjectId) return
        if (r.ok && r.data) setLinkIndex(r.data)
        else setLinkIndexError(r.error || '读取外部链接失败')
      } catch {
        if (linkIndexReqRef.current === reqId && projectRef.current === currentProjectId) {
          setLinkIndexError('读取外部链接失败')
        }
      } finally {
        if (linkIndexReqRef.current === reqId) setLinkIndexLoading(false)
      }
    },
    [currentProjectId]
  )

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
    if (!silent) {
      setLoading(true)
      // 新一轮（非静默）加载：先标记「未完成」，自动切换只在加载完成后判断
      setLoadedProjectId(null)
    }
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
      if (filesReqRef.current === reqId) {
        setLoading(false)
        // 记录「哪个项目的列表已经加载完成」，空项目自动切文件夹视图只认本项目的结果
        setLoadedProjectId(currentProjectId)
      }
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

  // 项目切换：清空缩略图缓存并重新加载分类 / 标注 / 汇总文件夹 / 目录索引（筛选条件已在上面的渲染期重置）。
  useEffect(() => {
    clear()
    void loadCategories()
    void loadLabels()
    void loadGroups()
    void loadDirs()
  }, [currentProjectId, clear, loadCategories, loadLabels, loadGroups, loadDirs])

  // 链接索引在首屏渲染后异步构建，不阻塞文件列表；项目切换时重新拉取。
  useEffect(() => {
    void loadLinkIndex()
  }, [loadLinkIndex])

  // 搜索输入防抖。
  useEffect(() => {
    const t = window.setTimeout(() => setSearch(searchInput.trim()), 250)
    return () => window.clearTimeout(t)
  }, [searchInput])

  // 项目 / 筛选 / 搜索变化后加载文件列表。
  useEffect(() => {
    void loadFiles()
  }, [loadFiles])

  // 空项目（扫描为空 / 新建空项目）首次加载完成后自动切到「文件夹」视图，让用户看到已有的空文件夹。
  // 只在首次加载完成时判断一次：用 ref 记录已自动切换过的项目，不覆盖用户之后手动切换的视图；
  // 切换项目后 ref 记录的 id 与当前项目不同，自动切换重新允许。
  useEffect(() => {
    if (!currentProjectId || loading) return
    if (loadedProjectId !== currentProjectId) return
    if (autoFolderViewRef.current === currentProjectId) return
    autoFolderViewRef.current = currentProjectId
    if (files.length === 0) setView('folder')
  }, [currentProjectId, loading, loadedProjectId, files.length])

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
        if (r.ok && r.data) {
          setParseResult(r.data)
          // 主进程已把色彩模式写回文件索引，这里同步到本地列表：卡片 / 行上的标签立刻可见，
          // 不用等下一次刷新列表。
          const mode = r.data.colorMode
          if (mode) {
            setFiles((prev) =>
              prev.map((f) =>
                f.id === selectedId && f.colorMode !== mode ? { ...f, colorMode: mode } : f
              )
            )
            setSelected((prev) =>
              prev && prev.id === selectedId ? { ...prev, colorMode: mode } : prev
            )
          }
        } else if (!r.ok) message.error(r.error || '解析链接资源失败')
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

  const activeCategoryProject = useRef(currentProjectId)
  activeCategoryProject.current = currentProjectId
  const handleCreateCategory = useCallback(async (
    projectId: string, name: string, parentId: string | null
  ): Promise<string> => {
    const result = await api.categories.create({ projectId, name, parentId })
    const category = result.data
    if (!result.ok || !category) throw new Error(result.error || '创建分类失败')
    if (activeCategoryProject.current === projectId) {
      setCategories(previous => previous.some(item => item.id === category.id) ? previous : [...previous, category])
    }
    return category.id
  }, [])

  const handleSetCategory = useCallback(
    async (file: ProjectFile, nextCategoryIds: string[]): Promise<void> => {
      setCategorySavingIds((prev) => (prev.includes(file.id) ? prev : [...prev, file.id]))
      try {
        const r = await api.files.setCategories(file.id, nextCategoryIds)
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
        if (r.data.versionCount !== selected.versionCount) await reloadVersions(selected.id)
        message.success('已更新标注')
      } else {
        message.error(r.error || '设置标注失败')
      }
    } finally {
      setLabelSaving(false)
    }
  }, [selected, labelDraft, patchFile, reloadVersions])

  const confirmFinalVersion = useCallback((): void => {
    if (!selected) return
    Modal.confirm({
      title: selected.approvedVersion ? '重新确认当前工作稿？' : `确认${finalLabelName()}版本？`,
      content: `将当前文件保存为${finalLabelName()}快照，此后交付使用这个快照。现有历史版本仍可查看。`,
      okText: `确认${finalLabelName()}`,
      cancelText: '取消',
      onOk: async () => {
        const result = await api.files.setLabels(selected.id, selected.labelIds, true)
        if (!result.ok || !result.data) {
          message.error(result.error || `确认${finalLabelName()}失败`)
          return
        }
        patchFile(result.data)
        await reloadVersions(selected.id)
        message.success(`已确认${finalLabelName()}版本`)
      }
    })
  }, [selected, patchFile, reloadVersions])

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

  /** 在资源管理器中打开当前项目根目录：成功不提示，失败才弹错。 */
  const handleOpenProjectDir = useCallback(async (): Promise<void> => {
    if (!currentProjectId) return
    const r = await api.files.openProjectDir(currentProjectId)
    if (!r.ok) message.error(r.error || '打开文件位置失败')
  }, [currentProjectId])

  /**
   * 按 id 打开详情抽屉：悬浮使用方列表 / 家族列表点击时复用。
   * 优先用当前列表里的对象（无需请求）；被筛选条件挡掉时再按 id 取一次。
   */
  const openFileById = useCallback(
    (fileId: string): void => {
      const local = files.find((f) => f.id === fileId)
      if (local) {
        setSelected(local)
        return
      }
      void api.files.get(fileId).then((r) => {
        if (r.ok && r.data) setSelected(r.data)
        else message.error(r.error || '打开文件失败')
      })
    },
    [files]
  )

  // 单击：延迟打开详情，为双击判定留出窗口；若期间触发双击会被取消
  const handleOpen = useCallback((file: ProjectFile): void => {
    if (detailClickTimerRef.current) clearTimeout(detailClickTimerRef.current)
    detailClickTimerRef.current = setTimeout(() => {
      detailClickTimerRef.current = null
      setSelected(file)
    }, DETAIL_CLICK_DELAY_MS)
  }, [])

  // 设计源稿走内置编辑器，其他文件沿用系统默认程序。
  const handleOpenExternal = useCallback(async (file: ProjectFile): Promise<void> => {
    const r = await api.files.open(file.id)
    if (!r.ok) message.error(r.error || '打开文件失败')
  }, [])

  const [adobeImporting, setAdobeImporting] = useState(false)

  const handleImportAdobe = useCallback(async (file: ProjectFile): Promise<void> => {
    setAdobeImporting(true)
    try {
      const result = await api.files.importAdobe(file.id)
      if (!result.ok) {
        Modal.error({ title: '无法导入可编辑源稿', content: <div style={{ whiteSpace: 'pre-wrap' }}>{result.error}</div> })
      } else if (result.data) {
        message.success('已保存可编辑源稿')
      }
    } catch {
      message.error('导入 Adobe 源稿失败')
    } finally {
      setAdobeImporting(false)
    }
  }, [])

  const handleOpenExternalFile = useCallback(
    (file: ProjectFile): void => {
      // 双击：取消待触发的单击详情，改为打开文件
      if (detailClickTimerRef.current) {
        clearTimeout(detailClickTimerRef.current)
        detailClickTimerRef.current = null
      }
      if (isEditableSource(file.ext)) {
        window.dispatchEvent(new CustomEvent('lingxi:open-editor',{detail:file}))
        return
      }
      void handleOpenExternal(file)
    },
    [handleOpenExternal]
  )

  const handleCategoryChange = useCallback(
    (file: ProjectFile, nextCategoryIds: string[]): void => {
      void handleSetCategory(file, nextCategoryIds)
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
    await Promise.all([loadFiles(), loadCategories(), loadLabels(), loadGroups(), loadDirs()])
  }, [clear, loadFiles, loadCategories, loadLabels, loadGroups, loadDirs])

  /** 右键操作（标签 / 分类 / 版本 / 重命名 / 移动 / 复制）成功后刷新列表与文件夹计数。 */
  const refreshAfterFileAction = useCallback((): void => {
    void loadFiles({ silent: true })
    void loadGroups()
    void loadDirs()
  }, [loadFiles, loadGroups, loadDirs])

  // 从软件外部拖入文件后：全局拖放组件已完成导入并重新扫描项目，这里只刷新列表 / 分类 /
  // 汇总文件夹 / 目录索引让文件立即出现（不重复扫描）。detail.projectId 与当前项目不一致时忽略。
  useEffect(() => {
    const handler = (event: Event): void => {
      if (!currentProjectId) return
      const projectId = (event as CustomEvent<{ projectId?: string }>).detail?.projectId
      if (projectId && projectId !== currentProjectId) return
      void Promise.all([
        loadFiles({ silent: true }),
        loadCategories(),
        loadGroups(),
        loadDirs()
      ]).catch(() => {
        // 各加载函数内部已有错误提示，这里只兜底，避免刷新失败冒泡成未捕获异常
      })
    }
    window.addEventListener('dfm:files-imported', handler)
    return () => window.removeEventListener('dfm:files-imported', handler)
  }, [currentProjectId, loadFiles, loadCategories, loadGroups, loadDirs])

  /**
   * 右键菜单分发：复制 / 移动直接执行（移动会弹系统目录选择），
   * 其余动作交给 FileActionsDialogs 里的弹窗处理。
   */
  const handleFileAction = useCallback(
    (file: ProjectFile, action: FileMenuAction): void => {
      if (action === 'studio') {
        void openInStudio(file.id)
        return
      }
      if (action === 'picker') {
        reviewImage(file)
        return
      }
      if (action === 'copy-version' || action === 'copy-branch') {
        const mode: FileCopyMode = action === 'copy-branch' ? 'branch' : 'version'
        void (async () => {
          const r = await api.files.copy(file.id, mode)
          if (!r.ok) {
            message.error(r.error || '复制文件失败')
            return
          }
          message.success(mode === 'branch' ? '已复制并增加分支' : '已复制并增加版本号')
          refreshAfterFileAction()
        })()
        return
      }
      if (action === 'move') {
        void (async () => {
          const r = await api.files.move(file.id)
          if (!r.ok) {
            message.error(r.error || '移动文件失败')
            return
          }
          if (!r.data) return // 用户取消了目录选择
          message.success(`已移动到「${dirLabelOf(r.data.relativePath)}」`)
          refreshAfterFileAction()
        })()
        return
      }
      setFileAction({ file, action })
    },
    [refreshAfterFileAction, reviewImage]
  )

  /** 删除成功后把文件从列表移除并清掉详情抽屉。 */
  const handleFileRemoved = useCallback(
    (fileId: string): void => {
      setFiles((prev) => prev.filter((f) => f.id !== fileId))
      setSelected((prev) => (prev && prev.id === fileId ? null : prev))
      setFileAction(null)
      void loadGroups()
      void loadDirs()
    },
    [loadGroups, loadDirs]
  )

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
      // 进度条立刻消失（成功 / 失败都一样），再强制刷新一次列表 / 分类 / 汇总文件夹，保证与服务端状态一致。
      setScanning(false)
      setScanScanned(0)
      if (projectRef.current === projectId) {
        await Promise.all([loadFilesRef.current(), loadCategories(), loadGroups(), loadDirs()])
      }
    }
  }, [currentProjectId, clear, loadCategories, loadGroups, loadDirs])

  /**
   * 外部链接复制成功：复用现有的「重新扫描」流程让复制体入库并刷新列表，
   * 再强制刷新链接索引（.ai 里的路径没变，条目仍会显示为外部链接，等待用户重新链接）。
   */
  const handleExternalCopied = useCallback(async (): Promise<void> => {
    await handleScan()
    await loadLinkIndex(true)
  }, [handleScan, loadLinkIndex])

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
  // 汇总文件夹 + 批量选择
  // -------------------------------------------------------------------

  const toggleSelect = useCallback((fileId: string): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(fileId)) next.delete(fileId)
      else next.add(fileId)
      return next
    })
  }, [])

  const clearSelection = useCallback((): void => {
    setSelectedIds(new Set<string>())
  }, [])

  // 批量选择开关：打开 / 关闭都清空选择，避免隐藏的选择被误汇总。
  const handleToggleSelectMode = useCallback((): void => {
    setSelectMode((prev) => !prev)
    setSelectedIds(new Set<string>())
  }, [])

  // 全选当前筛选后的列表（包括尚未渲染的增量行，不只是可见行）。
  const handleSelectAll = useCallback((): void => {
    setSelectedIds(new Set(sortedFiles.map((f) => f.id)))
  }, [sortedFiles])

  const openCreateGroup = useCallback((): void => {
    setNewGroupName('')
    setNewGroupNote('')
    // 当前有勾选文件时默认把它们一起加入
    setIncludeSelectedOnCreate(selectedIds.size > 0)
    setCreateGroupOpen(true)
  }, [selectedIds.size])

  const handleCreateGroup = useCallback(async (): Promise<void> => {
    if (!currentProjectId) return
    const name = newGroupName.trim()
    if (!name) {
      message.warning('请输入文件夹名称')
      return
    }
    if (name.length > 60) {
      message.warning('文件夹名称不能超过 60 字')
      return
    }
    const fileIds = includeSelectedOnCreate ? Array.from(selectedIds) : []
    setCreatingGroup(true)
    try {
      const r = await api.groups.create({
        projectId: currentProjectId,
        name,
        note: newGroupNote.trim() || undefined,
        fileIds
      })
      if (r.ok && r.data) {
        const created = r.data
        message.success(`已创建文件夹「${created.name}」`)
        setCreateGroupOpen(false)
        setNewGroupName('')
        setNewGroupNote('')
        setSelectedIds(new Set<string>())
        await loadGroups()
        // 创建成功后直接把筛选切到新文件夹
        setGroupFilter(created.id)
      } else {
        message.error(r.error || '创建文件夹失败')
      }
    } finally {
      setCreatingGroup(false)
    }
  }, [
    currentProjectId,
    newGroupName,
    newGroupNote,
    includeSelectedOnCreate,
    selectedIds,
    loadGroups
  ])

  const openRenameGroup = useCallback((): void => {
    if (!activeGroup) return
    setRenameGroupName(activeGroup.name)
    setRenameGroupOpen(true)
  }, [activeGroup])

  const handleRenameGroup = useCallback(async (): Promise<void> => {
    if (!activeGroup) return
    const name = renameGroupName.trim()
    if (!name) {
      message.warning('请输入文件夹名称')
      return
    }
    if (name.length > 60) {
      message.warning('文件夹名称不能超过 60 字')
      return
    }
    setRenamingGroup(true)
    try {
      const r = await api.groups.update(activeGroup.id, { name })
      if (r.ok && r.data) {
        message.success('已重命名文件夹')
        setRenameGroupOpen(false)
        await loadGroups()
      } else {
        message.error(r.error || '重命名文件夹失败')
      }
    } finally {
      setRenamingGroup(false)
    }
  }, [activeGroup, renameGroupName, loadGroups])

  // 删除只删文件夹本身，不动文件记录与磁盘文件。
  const handleDeleteGroup = useCallback(async (): Promise<void> => {
    if (!activeGroup) return
    const target = activeGroup
    const r = await api.groups.remove(target.id)
    if (r.ok) {
      message.success(`已删除文件夹「${target.name}」`)
      setGroupFilter(ALL)
      setSelectedIds(new Set<string>())
      await loadGroups()
    } else {
      message.error(r.error || '删除文件夹失败')
    }
  }, [activeGroup, loadGroups])

  // 把已勾选文件汇总到目标文件夹（append，不动文件夹里原有文件）。
  const handleAddSelectedToGroup = useCallback(
    async (group: FileGroup): Promise<void> => {
      const ids = Array.from(selectedIds)
      if (ids.length === 0) {
        message.warning('请先勾选要汇总的文件')
        return
      }
      const r = await api.groups.addFiles(group.id, ids)
      if (r.ok) {
        message.success(`已汇总 ${ids.length} 个文件到「${group.name}」`)
        setSelectedIds(new Set<string>())
        await loadGroups()
        // 当前筛选是「未汇总」时这些文件已被归类，重新拉一次列表校准显示。
        if (groupFilter === UNGROUPED) await loadFiles()
      } else {
        message.error(r.error || '汇总文件失败')
      }
    },
    [selectedIds, loadGroups, groupFilter, loadFiles]
  )

  // 把已勾选文件从当前文件夹移出（只改 group.fileIds，不动磁盘文件）。
  const handleRemoveSelectedFromGroup = useCallback(async (): Promise<void> => {
    if (!activeGroup) return
    const inGroup = new Set(activeGroup.fileIds)
    const ids = Array.from(selectedIds).filter((id) => inGroup.has(id))
    if (ids.length === 0) {
      message.warning('请先勾选该文件夹内的文件')
      return
    }
    const rest = activeGroup.fileIds.filter((id) => !selectedIds.has(id))
    const r = await api.groups.setFiles(activeGroup.id, rest)
    if (r.ok) {
      message.success(`已从「${activeGroup.name}」移出 ${ids.length} 个文件`)
      setSelectedIds(new Set<string>())
      await loadGroups()
    } else {
      message.error(r.error || '移出文件失败')
    }
  }, [activeGroup, selectedIds, loadGroups])

  // 「汇总到文件夹」下拉菜单：已有文件夹 + 新建文件夹并汇总。
  const mergeMenuItems = useMemo<NonNullable<MenuProps['items']>>(
    () => [
      ...groups.map((g) => ({
        key: `g:${g.id}`,
        label: `${g.name}(${g.fileIds.length})`
      })),
      ...(groups.length > 0 ? [{ type: 'divider' as const }] : []),
      { key: 'new', label: '新建文件夹并汇总', icon: <PlusOutlined /> }
    ],
    [groups]
  )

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
            <FileActionsMenu file={row.file} onAction={handleFileAction}>
              <FileHoverPopover
                file={row.file}
                thumb={thumbProps(row.file)}
                ensureThumb={ensureThumb}
                usages={linkIndex?.usages[row.file.id] ?? NO_USAGES}
                onOpenUsage={openFileById}
              >
                <FileCard
                  file={row.file}
                  thumb={thumbProps(row.file)}
                  categoryName={categoryNamesOf(row.file).join('、') || '未分类'}
                  labelMap={labelMap}
                  selectable={selectMode}
                  selected={selectedIds.has(row.file.id)}
                  onToggleSelect={toggleSelect}
                  onOpen={handleOpen}
                  onOpenExternal={handleOpenExternalFile}
                />
              </FileHoverPopover>
            </FileActionsMenu>
          </ObservedRow>
        ) : null
      )}
    </div>
  )

  const renderList = (): JSX.Element => (
    <div style={{ overflowX: 'auto' }}>
      <ListHeader sortKey={sortKey} sortOrder={sortOrder} onToggleSort={handleToggleSort} />
      {/* 文件夹行：表头之后、文件行之前；目录索引里的空文件夹也会显示（点击不做打开动作） */}
      {folderGroups.map((group) => (
        <FolderListRow key={`dir:${group.key}`} label={group.label} count={group.files.length} />
      ))}
      {visibleRows.map((row) =>
        row.kind === 'file' ? (
          <ObservedRow
            key={row.key}
            fileId={row.file.id}
            observe={observeRow}
            unobserve={unobserveRow}
          >
            <FileActionsMenu file={row.file} onAction={handleFileAction}>
              <FileHoverPopover
                file={row.file}
                thumb={thumbProps(row.file)}
                ensureThumb={ensureThumb}
                usages={linkIndex?.usages[row.file.id] ?? NO_USAGES}
                onOpenUsage={openFileById}
              >
                <FileListRow
                  file={row.file}
                  thumb={thumbProps(row.file)}
                  labelMap={labelMap}
                  categoryOptions={categoryOptions}
                  categorySaving={categorySavingIds.includes(row.file.id)}
                  selectable={selectMode}
                  selected={selectedIds.has(row.file.id)}
                  onToggleSelect={toggleSelect}
                  onOpen={handleOpen}
                  onOpenExternal={handleOpenExternalFile}
                  onCategoryChange={handleCategoryChange}
                  onCreateCategory={handleCreateCategory}
                  onReveal={handleRevealFile}
                />
              </FileHoverPopover>
            </FileActionsMenu>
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
            <FileActionsMenu file={row.file} onAction={handleFileAction}>
              <FileHoverPopover
                file={row.file}
                thumb={thumbProps(row.file)}
                ensureThumb={ensureThumb}
                usages={linkIndex?.usages[row.file.id] ?? NO_USAGES}
                onOpenUsage={openFileById}
              >
                <FolderFileRow
                  file={row.file}
                  thumb={thumbProps(row.file)}
                  labelMap={labelMap}
                  categoryOptions={categoryOptions}
                  categoryLoading={categorySavingIds.includes(row.file.id)}
                  selectable={selectMode}
                  selected={selectedIds.has(row.file.id)}
                  onToggleSelect={toggleSelect}
                  onOpen={handleOpen}
                  onOpenExternal={handleOpenExternalFile}
                  onCategoryChange={handleCategoryChange}
                  onCreateCategory={handleCreateCategory}
                  onReveal={handleRevealFile}
                />
              </FileHoverPopover>
            </FileActionsMenu>
          </ObservedRow>
        )
      )}
    </div>
  )

  const renderPreview = (): JSX.Element => {
    if (!selected) return <span />
    if (photoMime(selected.ext)) {
      return (
        <div style={{ textAlign: 'center' }}>
          <Image key={selected.id} src={photoUrl(selected)} alt={selected.name}
            style={{ maxWidth: '100%', maxHeight: 360, objectFit: 'contain' }} />
          <div><Button type="link" onClick={() => handleOpenExternalFile(selected)}>打开原图</Button>
            {!selected.offline && canRetouch(selected.ext) && <StudioButton id={selected.id} small/>}
            {editableImage(selected.ext) && <Button type="link" onClick={()=>window.dispatchEvent(new CustomEvent('lingxi:open-editor',{detail:selected}))}>快速编辑</Button>}
          </div>
        </div>
      )
    }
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
      // .ai 占位页判定：保存时没勾选「创建 PDF 兼容文件」时，PDF 第 1 页只是样板文字，
      // 不能拿它当缩略图；这里给出可理解的说明，而不是让人以为软件坏了。
      const aiPlaceholder = isAiPlaceholderCheck(aiCheckOf(selected.id))
      if (dataUrl) {
        return (
          <div style={{ width: '100%', textAlign: 'center' }}>
            <img
              src={dataUrl}
              alt={selected.name}
              style={{ maxWidth: '100%', maxHeight: 360, objectFit: 'contain' }}
            />
            {aiPlaceholder && (
              <div style={{ marginTop: 8, fontSize: 12, color: '#ad6800' }}>
                该 AI 保存时未勾选「创建 PDF 兼容文件」，当前显示的是文件内嵌的低分辨率预览。
              </div>
            )}
          </div>
        )
      }
      const failed = hasFailed(selected.id)
      return (
        <div style={{ width: '100%', maxWidth: 440, textAlign: 'center', color: '#8c8c8c' }}>
          {failed ? (
            <>
              <FileThumb ext={selected.ext} size={64} />
              {aiPlaceholder ? (
                <Alert
                  style={{ marginTop: 12, textAlign: 'left' }}
                  type="warning"
                  showIcon
                  message="该 AI 保存时未勾选「创建 PDF 兼容文件」，无法生成预览"
                  description="文件里只有 Illustrator 的占位页，没有可渲染的画面，因此这里显示文件类型图标。在 Illustrator 里重新保存并勾选「创建 PDF 兼容文件」后，重新扫描项目即可恢复缩略图。"
                />
              ) : null}
            </>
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
        <CategoryPlanButton key={currentProjectId} projectId={currentProjectId} disabled={scanning}
          onApplied={() => {
            setCategoryId(undefined)
            void loadCategories()
            if (!categoryId) void loadFiles({ silent: true })
          }} />
        <Select
          style={{ width: 150 }}
          value={fileTypeKey}
          options={typeFilterOptions}
          onChange={(v: string) => setFileTypeKey(v)}
        />
        <Select
          style={{ width: 160 }}
          value={labelId ?? ALL}
          options={labelFilterOptions}
          onChange={(v: string) => setLabelId(v === ALL ? undefined : v)}
        />
        <Select
          style={{ width: 190 }}
          value={groupFilter}
          options={groupFilterOptions}
          onChange={(v: string) => setGroupFilter(v)}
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
        <ImportButton disabled={scanning} />
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void handleRefresh()}>
          刷新列表
        </Button>
        <Button
          icon={<SyncOutlined />}
          loading={scanning}
          title="扫描项目目录内的文件变化"
          onClick={() => void handleScan()}
        >
          扫描文件变化
        </Button>
        <Button icon={<FolderOpenOutlined />} onClick={() => void handleOpenProjectDir()}>
          打开文件位置
        </Button>
        <Button icon={<PlusOutlined />} onClick={openCreateGroup}>
          新建文件夹
        </Button>
        <Button
          type={selectMode ? 'primary' : 'default'}
          icon={<CheckSquareOutlined />}
          onClick={handleToggleSelectMode}
        >
          批量选择
        </Button>
        <Text type="secondary">共 {filteredCount} 个文件</Text>
        {scanning && (
          <Text type="secondary">
            <Spin size="small" style={{ marginInlineEnd: 6 }} />
            正在扫描… 已扫描 {scanScanned} 个文件
          </Text>
        )}
      </Space>

      {/* 外部链接：没有外部引用时整块隐藏；索引未就绪时也不占位 */}
      {linkIndex && linkIndex.external.length > 0 && (
        <ExternalLinksPanel
          projectId={currentProjectId}
          index={linkIndex}
          loading={linkIndexLoading}
          error={linkIndexError}
          onRefresh={() => loadLinkIndex(true)}
          onCopied={handleExternalCopied}
          onShowDetail={openFileById}
        />
      )}

      {/* 当前汇总文件夹：显示名称 / 备注，并提供重命名、移出所选、删除 */}
      {activeGroup && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
            marginBottom: 12,
            padding: '8px 12px',
            background: '#fffbe6',
            border: '1px solid #ffe58f',
            borderRadius: 8
          }}
        >
          <FolderOpenOutlined style={{ color: '#faad14' }} />
          <Text strong>{activeGroup.name}</Text>
          <Text type="secondary" style={{ fontSize: 12 }}>
            {activeGroup.fileIds.length} 个文件
            {activeGroup.note ? ` · ${activeGroup.note}` : ''}
          </Text>
          <div style={{ flex: 1 }} />
          <Button size="small" icon={<EditOutlined />} onClick={openRenameGroup}>
            重命名
          </Button>
          <Button
            size="small"
            icon={<MinusCircleOutlined />}
            disabled={selectedIds.size === 0}
            onClick={() => void handleRemoveSelectedFromGroup()}
          >
            移出所选
          </Button>
          <Popconfirm
            title="删除文件夹"
            description="只删除文件夹，不会删除磁盘上的文件。"
            okText="删除"
            cancelText="取消"
            okButtonProps={{ danger: true }}
            onConfirm={() => void handleDeleteGroup()}
          >
            <Button size="small" danger icon={<DeleteOutlined />}>
              删除文件夹
            </Button>
          </Popconfirm>
        </div>
      )}

      {selectMode && (
        <Space
          wrap
          style={{
            marginBottom: 12,
            padding: '8px 12px',
            background: '#f6ffed',
            border: '1px solid #b7eb8f',
            borderRadius: 8
          }}
        >
          <Text strong>已选 {selectedIds.size} 个</Text>
          {editIds.length > 0 && editIds.length === selectedIds.size && (
            <StudioButton id={editIds[0]} selection={editIds} />
          )}
          {reviewIds.length > 0 && reviewIds.length === selectedIds.size && (
            <Button size="small" icon={<CameraOutlined />} onClick={() => openReview(reviewIds)}>
              进入选片台（{reviewIds.length} 张）
            </Button>
          )}
          {allSelectedIds.size > selectedIds.size && <Text type="secondary">另有 {allSelectedIds.size - selectedIds.size} 个在筛选外，已排除</Text>}
          <Button size="small" icon={<CheckSquareOutlined />} onClick={handleSelectAll}>
            全选当前列表
          </Button>
          <Button size="small" disabled={allSelectedIds.size === 0} onClick={clearSelection}>
            清空选择
          </Button>
          <Dropdown
            trigger={['click']}
            disabled={selectedIds.size === 0}
            menu={{
              items: mergeMenuItems,
              onClick: ({ key }) => {
                if (key === 'new') {
                  openCreateGroup()
                  return
                }
                if (!key.startsWith('g:')) return
                const group = groups.find((g) => g.id === key.slice(2))
                if (group) void handleAddSelectedToGroup(group)
              }
            }}
          >
            <Button
              size="small"
              type="primary"
              icon={<FolderOutlined />}
              disabled={selectedIds.size === 0}
            >
              汇总到文件夹 <DownOutlined />
            </Button>
          </Dropdown>
        </Space>
      )}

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
      ) : typeFilteredFiles.length === 0 && !showGroupedTree ? (
        <Empty
          description={
            activeGroup && !categoryId && !labelId && !search
              ? '该文件夹还没有文件：勾选文件后点「汇总到文件夹」'
              : hasFilter
                ? '没有匹配的文件'
                : '暂无文件，点击「导入」或直接拖入文件和文件夹'
          }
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
              已加载全部 {filteredCount} 个文件
            </div>
          )}
        </>
      )}

      <Drawer
        title={selected?.name ?? '文件详情'}
        extra={selected && isEditableSource(selectedExt) && (
          <Space>
            {ADOBE_DESIGN_EXTENSIONS.includes(selectedExt) && <Button loading={adobeImporting}
              onClick={() => void handleImportAdobe(selected)}>导入可编辑源稿</Button>}
            <StudioButton id={selected.id}/>
            <Button type="primary" onClick={()=>window.dispatchEvent(new CustomEvent('lingxi:open-editor',{detail:selected}))}>快速编辑</Button>
          </Space>
        )}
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

              {canPickBrandImage(selected) && (
                <Button icon={<CameraOutlined />} block style={{ marginBottom: 16 }}
                  onClick={() => reviewImage(selected)}>进入选片台</Button>
              )}
              <Descriptions column={1} size="small" bordered>
                <Descriptions.Item label="名称">{selected.name}</Descriptions.Item>
                <Descriptions.Item label="类型">
                  {fileTypeMeta(selected.ext).label}（{extLabel(selected.ext)}）
                </Descriptions.Item>
                <Descriptions.Item label="色彩模式">
                  {parseResult ? colorModeLabel(parseResult.colorMode) : '—'}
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
              <div style={{ color: '#8c8c8c', fontSize: 12, marginTop: 8 }}>
                当前分类：{categoryNamesOf(selected).join('、') || '未分类'}
              </div>
              <FileCategoryPicker
                key={selected.id}
                style={{ marginTop: 8 }}
                value={selected.categoryIds ?? []}
                options={categoryOptions}
                loading={categorySavingIds.includes(selected.id)}
                onCreate={(name, parentId) => handleCreateCategory(selected.projectId, name, parentId)}
                onChange={ids => void handleSetCategory(selected, ids)}
              />

              <Divider orientation="left" style={{ margin: '16px 0 12px' }}>
                版本
              </Divider>
              {selected.isFinal && (
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
                  <Tag color={selected.approvedVersion ? 'success' : 'warning'}>
                    {selected.approvedVersion
                      ? selected.approvedVersion.sourceMtime !== selected.mtime ||
                          selected.approvedVersion.size !== selected.size
                        ? '工作稿已修改，交付仍使用确认快照'
                        : `已锁定${finalLabelName()}快照`
                      : `旧${finalLabelName()}待确认`}
                  </Tag>
                  <Button size="small" onClick={confirmFinalVersion} disabled={selected.offline}>
                    {selected.approvedVersion ? `重新确认${finalLabelName()}` : `确认${finalLabelName()}`}
                  </Button>
                </div>
              )}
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

              {/* 版本副本 / 分支：由「复制（增加版本号）/（增加分支）」产生的关联文件；
                  两者都为空时整块不渲染，不占位。 */}
              {family && (family.versions.length > 0 || family.branches.children.length > 0) && (
                <>
                  {family.versions.length > 0 && (
                    <>
                      <Divider orientation="left" style={{ margin: '16px 0 12px' }}>
                        版本副本（{family.versions.length}）
                      </Divider>
                      <List
                        size="small"
                        dataSource={family.versions}
                        renderItem={({ file: related, sourceName }) => (
                          <List.Item
                            style={{ cursor: 'pointer', paddingInline: 4 }}
                            onClick={() => openFileById(related.id)}
                          >
                            <List.Item.Meta
                              title={
                                <Space size={6}>
                                  <Text>{related.name}</Text>
                                  {related.offline && <Tag color="error">离线</Tag>}
                                </Space>
                              }
                              description={
                                <span style={{ fontSize: 12 }}>
                                  {formatSize(related.size)} · {formatTime(related.mtime)} · 来源：
                                  {sourceName || '未知'}
                                </span>
                              }
                            />
                          </List.Item>
                        )}
                      />
                    </>
                  )}
                  {family.branches.children.length > 0 && (
                    <>
                      <Divider orientation="left" style={{ margin: '16px 0 12px' }}>
                        分支
                      </Divider>
                      <Tree
                        key={selectedId ?? 'family'}
                        defaultExpandAll
                        blockNode
                        treeData={familyTreeData}
                        onSelect={(_keys, info) => {
                          const fileId = String(info.node.key)
                          if (fileId !== selectedId) openFileById(fileId)
                        }}
                      />
                    </>
                  )}
                </>
              )}

              {/* 引用表：这个文件被哪些 AI 链接使用（图片 / 素材详情里展示） */}
              {selectedUsages.length > 0 && (
                <>
                  <Divider orientation="left" style={{ margin: '16px 0 12px' }}>
                    引用它的 AI 文件（{selectedUsages.length}）
                  </Divider>
                  <List
                    size="small"
                    dataSource={selectedUsages}
                    renderItem={(usage) => (
                      <List.Item
                        style={{ cursor: 'pointer', paddingInline: 0 }}
                        onClick={() => openFileById(usage.fileId)}
                        title="点击打开这个 AI 文件"
                        actions={[
                          usage.count > 1 ? (
                            <Text type="secondary" key="count">
                              ×{usage.count}
                            </Text>
                          ) : (
                            <span key="count" />
                          )
                        ]}
                      >
                        <div style={{ minWidth: 0 }}>
                          <Text ellipsis style={{ display: 'block' }}>
                            {usage.fileName}
                          </Text>
                          <Text type="secondary" style={{ fontSize: 12 }}>
                            {usage.relativePath}
                          </Text>
                        </div>
                      </List.Item>
                    )}
                  />
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    删除这个文件前，这些 AI 里的链接会失效。
                  </Text>
                </>
              )}

              {parseable && (
                <>
                  {/* 色卡：解析完成且有色值时展示，点击色块复制 hex */}
                  {!parseLoading && parseResult && (
                    <>
                      <Divider orientation="left" style={{ margin: '16px 0 12px' }}>
                        色卡
                        {parseResult.colors && parseResult.colors.length > 0
                          ? `（${parseResult.colors.length}）`
                          : ''}
                      </Divider>
                      {parseResult.colors && parseResult.colors.length > 0 ? (
                        <ColorSwatchGrid colors={parseResult.colors} />
                      ) : (
                        <Text type="secondary">未识别到色值</Text>
                      )}
                    </>
                  )}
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
              <Tooltip title="设置流程标注" placement="left">
                <Button
                  type="text"
                  aria-label="设置流程标注"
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
        title="设置流程标注"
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
          记录工作状态和交付用途，例如待确认、定稿或印刷交付。
        </Text>
        <Select
          mode="multiple"
          allowClear
          style={{ width: '100%' }}
          placeholder="选择流程标注"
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
            placeholder="新增流程标注，例如待客户确认"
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

      {/* 汇总文件夹：新建（可选把当前勾选文件一起加入） */}
      <Modal
        title="新建汇总文件夹"
        open={createGroupOpen}
        onOk={() => void handleCreateGroup()}
        onCancel={() => {
          if (!creatingGroup) setCreateGroupOpen(false)
        }}
        okText="创建"
        cancelText="取消"
        confirmLoading={creatingGroup}
        maskClosable={!creatingGroup}
        destroyOnHidden
      >
        <div style={{ marginBottom: 12 }}>
          <Text type="secondary">名称（必填，最多 60 字）</Text>
          <Input
            style={{ marginTop: 6 }}
            maxLength={60}
            showCount
            placeholder="例如：画册定稿"
            value={newGroupName}
            onChange={(e) => setNewGroupName(e.target.value)}
            onPressEnter={() => void handleCreateGroup()}
          />
        </div>
        <div style={{ marginBottom: 12 }}>
          <Text type="secondary">备注（可选）</Text>
          <Input.TextArea
            style={{ marginTop: 6 }}
            rows={3}
            maxLength={200}
            showCount
            placeholder="说明这个文件夹的用途"
            value={newGroupNote}
            onChange={(e) => setNewGroupNote(e.target.value)}
          />
        </div>
        {selectedIds.size > 0 && (
          <Checkbox
            checked={includeSelectedOnCreate}
            onChange={(e) => setIncludeSelectedOnCreate(e.target.checked)}
          >
            同时把已选的 {selectedIds.size} 个文件加入
          </Checkbox>
        )}
      </Modal>

      {/* 汇总文件夹：重命名 */}
      <Modal
        title="重命名汇总文件夹"
        open={renameGroupOpen}
        onOk={() => void handleRenameGroup()}
        onCancel={() => {
          if (!renamingGroup) setRenameGroupOpen(false)
        }}
        okText="保存"
        cancelText="取消"
        confirmLoading={renamingGroup}
        maskClosable={!renamingGroup}
        destroyOnHidden
      >
        <Input
          maxLength={60}
          showCount
          placeholder="文件夹名称"
          value={renameGroupName}
          onChange={(e) => setRenameGroupName(e.target.value)}
          onPressEnter={() => void handleRenameGroup()}
        />
      </Modal>

      {review && (
        <FullscreenPicker projectId={currentProjectId} scopeIds={review.ids}
          initialFileId={review.start} onExit={closeReview} />
      )}
      {/* 右键菜单的弹窗：设置标签 / 分类 / 增加节点（版本）/ 重命名 / 删除 */}
      <FileActionsDialogs
        request={fileAction}
        labels={labels}
        categoryOptions={categoryOptions}
        onCreateCategory={handleCreateCategory}
        onClose={() => setFileAction(null)}
        onChanged={refreshAfterFileAction}
        onRemoved={handleFileRemoved}
        usagesOf={(fileId) => linkIndex?.usages[fileId] ?? []}
      />
    </div>
  )
}
