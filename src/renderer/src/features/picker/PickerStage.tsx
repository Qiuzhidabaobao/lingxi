// 2026-12-03 · 1.0.0 摄影版选片台：分场次 / 分状态浏览，键盘四态打标、批量操作、并排对比与大图预览，并接入选片包导出 / 回传。
import { effectiveStatus as statusOf, hasPickDifference, inReviewOrder, photoQuota, visibleSelection } from '@shared/workflow'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Empty,
  Input,
  Segmented,
  Select,
  Skeleton,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
  message
} from 'antd'
import {
  ArrowLeftOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  CloseOutlined,
  ExportOutlined,
  EyeInvisibleOutlined,
  EyeOutlined,
  HistoryOutlined,
  ImportOutlined,
  LeftOutlined,
  MinusCircleOutlined,
  PictureOutlined,
  ReloadOutlined,
  RightOutlined,
  SaveOutlined,
  SearchOutlined,
  StarOutlined,
  SwapOutlined
} from '@ant-design/icons'
import { RetouchButton } from './RetouchButton'
import { openOriginal } from '@/features/photo/openOriginal'
import { libraryThumbnail } from '../files/useViewportThumbnails'
import { photoUrl } from '@shared/photoSource'
import { fileTypeOf } from '@shared/fileTypes'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import { EVT, type PhotoProgress } from '@shared/types'
import type {
  PickEntry,
  PickImportPreview,
  PickStatus,
  PickerData,
  ProjectFile
} from '@shared/types'
import PickPackageDialog from './PickPackageDialog'
import ImportPreviewDialog from './ImportPreviewDialog'
import PickRoundDrawer from './PickRoundDrawer'
import { compareDrop, dragPhoto, PhotoViewport } from './PhotoViewport'
import CompareViewer from '@/features/photo/CompareViewer'
import DiffHeatmap from '@/features/photo/DiffHeatmap'
import './PickerStage.css'

const { Text } = Typography

/** 网格每次追加渲染的照片数：3000 张时也只按 60 张一批挂载，配合缩略图队列避免首屏爆请求。 */
const PAGE_STEP = 60
/** 卡片缩略图请求尺寸（短边像素）。 */
const THUMB_SIZE = 320
/** 缩略图并发上限（主进程逐张读盘 / 缩放，并发过高会排队卡顿）。 */
const THUMB_CONCURRENCY = 4
/** 场次下拉里代表「全部场次」的哨兵值。 */
const ALL_SESSIONS = '__all__'

type StatusFilter = 'all' | 'different' | PickStatus

interface StatusMeta {
  label: string
  color: string
}

/** 四态在卡片色条 / 徽章 / 按钮上的统一视觉。 */
const STATUS_META: Record<PickStatus, StatusMeta> = {
  selected: { label: '选中', color: '#52c41a' },
  backup: { label: '备选', color: '#1677ff' },
  rejected: { label: '淘汰', color: '#ff4d4f' },
  unmarked: { label: '未标', color: '#b6bdc9' }
}

const STATUS_ORDER: PickStatus[] = ['selected', 'backup', 'rejected', 'unmarked']

const STATUS_ICONS: Record<PickStatus, JSX.Element> = {
  selected: <CheckCircleOutlined />,
  backup: <StarOutlined />,
  rejected: <CloseCircleOutlined />,
  unmarked: <MinusCircleOutlined />
}

const FILTER_OPTIONS: Array<{ label: string; value: StatusFilter }> = [
  { label: '全部', value: 'all' },
  { label: '未标', value: 'unmarked' },
  { label: '选中', value: 'selected' },
  { label: '备选', value: 'backup' },
  { label: '淘汰', value: 'rejected' },
  { label: '我选与终选不同', value: 'different' }
]

/** 最近一次成功提示的时间：单张打标时按 1.2s 节流，批量 / 备注保存强制提示。 */
const TOAST_INTERVAL = 1200

/** 本地备注：与客户备注分开，优先读本地轨 note，旧数据回退到 pickNote。 */
function localNoteOf(file: ProjectFile): string {
  return file.picks?.local?.note ?? file.pickNote ?? ''
}

/**
 * 本地乐观更新一张照片的选片三轨（不重新拉取整个项目）。
 * 后端语义：写本地轨；没有客户轨时同步写终选。有客户轨时终选由裁决策略决定，
 * 这里保持终选不变，仅记录本地意见，避免前端显示与服务端裁决不一致。
 */
function withLocalPick(file: ProjectFile, status: PickStatus, note?: string): ProjectFile {
  const now = Date.now()
  // 批量改状态时调用方不传 note：保留原有本地备注，只有显式传入字符串时才覆盖 / 清空。
  const trimmed = (note === undefined ? localNoteOf(file) : note).trim()
  const local: PickEntry = { status, note: trimmed || undefined, updatedAt: now }
  const picks = { ...(file.picks ?? {}) }
  picks.local = local
  if (!picks.client) {
    picks.effective = { ...local, source: 'local', decidedAt: now }
  }
  return { ...file, picks, pickNote: trimmed || undefined }
}

/** EXIF 展示用的四种参数。 */
function exifItems(file: ProjectFile): Array<{ label: string; value: string }> {
  const exif = file.exif
  return [
    { label: '快门', value: exif?.shutter ? `${exif.shutter}s` : '—' },
    { label: '光圈', value: typeof exif?.aperture === 'number' ? `f/${exif.aperture}` : '—' },
    { label: 'ISO', value: typeof exif?.iso === 'number' ? String(exif.iso) : '—' },
    {
      label: '焦段',
      value: typeof exif?.focalLength === 'number' ? `${exif.focalLength}mm` : '—'
    }
  ]
}

/** 键盘四态映射（数字键）。 */
const KEY_STATUS: Record<string, PickStatus> = {
  '1': 'selected',
  '2': 'backup',
  '3': 'rejected',
  '0': 'unmarked'
}

/** 四态在底部快捷键栏里对应的按键提示（与 KEY_STATUS 保持一致）。 */
const KEY_HINT: Record<PickStatus, string> = {
  selected: '1',
  backup: '2',
  rejected: '3',
  unmarked: '0'
}

// ---------------------------------------------------------------------
// 缩略图卡片（memo：缩略图逐张到达时只重绘拿到图的那张）
// ---------------------------------------------------------------------

interface PickCardProps {
  file: ProjectFile
  index: number
  active: boolean
  checked: boolean
  thumb?: string
  onActivate: (fileId: string) => void
  onToggleCheck: (fileId: string) => void
  onZoom: (fileId: string) => void
  onCompare: (left: string, right: string) => void
}

const PickCard = memo(function PickCard({
  file,
  index,
  active,
  checked,
  thumb,
  onActivate,
  onToggleCheck,
  onZoom,
  onCompare
}: PickCardProps): JSX.Element {
  const status = statusOf(file)
  const meta = STATUS_META[status]
  return (
    <div
      data-picker-file-id={file.id}
      draggable
      onDragStart={event => dragPhoto(event, file.id)}
      {...compareDrop(id => onCompare(file.id, id))}
      className={`pick-card${active ? ' is-active' : ''}`}
      style={{ borderTopColor: meta.color }}
      onClick={() => onActivate(file.id)}
      onDoubleClick={(event) => {
        event.preventDefault()
        onZoom(file.id)
      }}
    >
      <div className="pick-card-thumb">
        {thumb ? (
          <img src={thumb} alt={file.name} draggable={false} loading="lazy" />
        ) : (
          <div className="pick-card-thumb-empty">
            <PictureOutlined />
          </div>
        )}
        <span
          className="pick-card-check"
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <Checkbox checked={checked} onChange={() => onToggleCheck(file.id)} />
        </span>
        <span className="pick-card-index">{index + 1}</span>
        <span className="pick-card-badge" style={{ background: meta.color }}>
          {meta.label}
        </span>
      </div>
      <div className="pick-card-name" title={file.name}>
        {file.name}
      </div>
    </div>
  )
})

// ---------------------------------------------------------------------
// 选片台主组件
// ---------------------------------------------------------------------

export interface PickerStageProps {
  /** 可选：不传时回退到全局当前项目，方便菜单注册表统一渲染。 */
  projectId?: string | null
  scopeIds?: string[]
  initialCompareIds?: string[]
  /** 从图片管理进入时，直接定位到这张照片。 */
  initialFileId?: string
  /** 从图片管理进入时直接打开全屏选片；关闭全屏即返回图片管理。 */
  initialFullscreen?: boolean
  /** 作为图片管理子页面时的返回入口；不传则独立页面显示。 */
  onExit?: () => void
}

/** 在原页面上打开选片台，退出时保留列表的筛选、滚动位置与勾选。 */
export function FullscreenPicker(props: PickerStageProps & { initialFileId: string; onExit: () => void }): JSX.Element {
  return createPortal(
    <div data-photo-picker-overlay style={{
      position: 'fixed', inset: 0, zIndex: 1500, background: '#fff', overflow: 'auto', padding: 16
    }}>
      <PickerStage {...props} initialFullscreen />
    </div>,
    document.body
  )
}

export default function PickerStage({
  projectId: projectIdProp,
  initialFileId,
  initialCompareIds,
  scopeIds,
  initialFullscreen = false,
  onExit
}: PickerStageProps): JSX.Element {
  const storeProjectId = useAppStore((state) => state.currentProjectId)
  const projectId = projectIdProp ?? storeProjectId

  const [data, setData] = useState<PickerData | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [sessionId, setSessionId] = useState<string>(ALL_SESSIONS)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [search, setSearch] = useState('')
  const [visibleCount, setVisibleCount] = useState(PAGE_STEP)

  /** 复选框勾选（批量操作 / 对比用），与「选中」选片状态是两件事。 */
  const [allCheckedIds, setCheckedIds] = useState<Set<string>>(new Set())
  const [activeId, setActiveId] = useState<string | null>(null)
  const [previewOpen, setPreviewOpen] = useState(true)
  const [zoomOpen, setZoomOpen] = useState(false)
  const [compareIds, setCompareIds] = useState<string[] | null>(null)
  /** 差异热图：勾选恰好 2 张时可用；等大图加载完再打开，避免拿到空 src。 */
  const [diffPending, setDiffPending] = useState(false)
  const [diffOpen, setDiffOpen] = useState(false)

  const [packageOpen, setPackageOpen] = useState(false)
  const [roundsOpen, setRoundsOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [importPreview, setImportPreview] = useState<PickImportPreview | null>(null)
  const [importLoading, setImportLoading] = useState(false)

  const [noteDraft, setNoteDraft] = useState('')
  const [noteSaving, setNoteSaving] = useState(false)

  /** 缩略图 / 大图缓存与加载状态：key 都是 fileId。 */
  const [thumbs, setThumbs] = useState<Record<string, string>>({})
  const [bigImages, setBigImages] = useState<Record<string, string>>({})
  const [bigPending, setBigPending] = useState<Record<string, boolean>>({})
  const [pendingPicks, setPendingPicks] = useState(0)
  const [bigErrors, setBigErrors] = useState<Record<string, boolean>>({})

  const aliveRef = useRef(true)
  /** 取数代次：项目切换 / 手动刷新时丢弃过期响应。 */
  const loadSeqRef = useRef(0)
  const gridScrollRef = useRef<HTMLDivElement | null>(null)
  const loadMoreRef = useRef<HTMLDivElement | null>(null)
  const lastToastRef = useRef(0)

  const thumbQueueRef = useRef<string[]>([])
  const thumbInflightRef = useRef<Set<string>>(new Set())
  const thumbCacheRef = useRef<Map<string, string>>(new Map())
  const thumbRunningRef = useRef(0)

  const bigCacheRef = useRef<Map<string, string>>(new Map())
  const bigInflightRef = useRef<Set<string>>(new Set())
  /** 从图片管理带入的初始照片只定位一次，之后用户自由浏览。 */
  const initialFileAppliedRef = useRef(false)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  // 切换项目：清空上一次的项目数据与图片缓存，避免短暂串图。
  useEffect(() => {
    setData(null)
    setLoading(true)
    setLoadError(null)
    setSessionId(ALL_SESSIONS)
    setStatusFilter('all')
    setSearch('')
    setVisibleCount(PAGE_STEP)
    setCheckedIds(new Set())
    setActiveId(null)
    setZoomOpen(false)
    setCompareIds(null)
    setDiffPending(false)
    setDiffOpen(false)
    setNoteDraft('')
    setThumbs({})
    setBigImages({})
    setBigPending({})
    setBigErrors({})
    thumbCacheRef.current.clear()
    bigCacheRef.current.clear()
    thumbQueueRef.current = []
    thumbInflightRef.current.clear()
    bigInflightRef.current.clear()
    initialFileAppliedRef.current = false
  }, [projectId])

  const loadData = useCallback(
    async (silent = false): Promise<void> => {
      if (!projectId) return
      const seq = loadSeqRef.current + 1
      loadSeqRef.current = seq
      if (!silent) {
        setLoading(true)
        setLoadError(null)
      }
      try {
        const result = await api.picker.data(projectId)
        if (!aliveRef.current || seq !== loadSeqRef.current) return
        if (result.ok && result.data) {
          setData(result.data)
          setLoadError(null)
        } else {
          const error = result.error || '加载选片数据失败'
          setLoadError(error)
          message.error(error)
        }
      } catch (error) {
        if (!aliveRef.current || seq !== loadSeqRef.current) return
        const text = error instanceof Error ? error.message : '加载选片数据失败'
        setLoadError(text)
        message.error(text)
      } finally {
        if (aliveRef.current && seq === loadSeqRef.current) setLoading(false)
      }
    },
    [projectId]
  )

  useEffect(() => {
    void loadData()
  }, [loadData])

  // -------------------------------------------------------------------
  // 缩略图按需加载：可见批次入队，队列并发 4，卸载后丢弃结果
  // -------------------------------------------------------------------
  const pumpThumbQueue = useCallback((): void => {
    const pump = (): void => {
      while (
        aliveRef.current &&
        thumbRunningRef.current < THUMB_CONCURRENCY &&
        thumbQueueRef.current.length > 0
      ) {
        const fileId = thumbQueueRef.current.shift()
        if (!fileId) return
        thumbRunningRef.current += 1
        void api.files
          .thumbSmall(fileId, THUMB_SIZE)
          .then((result) => {
            if (!aliveRef.current) return
            if (result.ok && result.data && result.data.dataUrl) {
              const url = result.data.dataUrl
              thumbCacheRef.current.set(fileId, url)
              setThumbs((previous) => (previous[fileId] ? previous : { ...previous, [fileId]: url }))
            }
          })
          .catch(() => undefined)
          .finally(() => {
            thumbRunningRef.current -= 1
            thumbInflightRef.current.delete(fileId)
            if (aliveRef.current) pump()
          })
      }
    }
    pump()
  }, [])

  const requestThumb = useCallback(
    (fileId: string): void => {
      if (thumbCacheRef.current.has(fileId) || thumbInflightRef.current.has(fileId)) return
      thumbInflightRef.current.add(fileId)
      thumbQueueRef.current.push(fileId)
      pumpThumbQueue()
    },
    [pumpThumbQueue]
  )

  const loadBigImage = useCallback(async (fileId: string): Promise<void> => {
    if (bigCacheRef.current.has(fileId) || bigInflightRef.current.has(fileId)) return
    bigInflightRef.current.add(fileId)
    setBigPending((previous) => ({ ...previous, [fileId]: true }))
    setBigErrors((previous) => {
      if (!previous[fileId]) return previous
      const next = { ...previous }
      delete next[fileId]
      return next
    })
    try {
      const preview = await api.files.preview(fileId)
      const url = preview.ok ? preview.data?.url : undefined
      if (!aliveRef.current) return
      if (url) {
        bigCacheRef.current.set(fileId, url)
        setBigImages((previous) => ({ ...previous, [fileId]: url }))
      } else {
        setBigErrors((previous) => ({ ...previous, [fileId]: true }))
      }
    } catch {
      if (aliveRef.current) setBigErrors((previous) => ({ ...previous, [fileId]: true }))
    } finally {
      bigInflightRef.current.delete(fileId)
      if (aliveRef.current) {
        setBigPending((previous) => {
          const next = { ...previous }
          delete next[fileId]
          return next
        })
      }
    }
  }, [])

  // -------------------------------------------------------------------
  // 派生数据：场次计数 / 筛选结果 / 额度
  // -------------------------------------------------------------------
  const files = useMemo(() => inReviewOrder(data?.files ?? [], scopeIds), [data, scopeIds])
  const [zoomIds, setZoomIds] = useState<string[]>()
  const sessions = data?.sessions ?? []
  const config = data?.config ?? {}

  // 图片管理带进来的照片：数据就绪后定位一次（之后仍可自由翻页）。
  useEffect(() => {
    if (!initialFileId || initialFileAppliedRef.current) return
    if (!files.some((file) => file.id === initialFileId)) return
    initialFileAppliedRef.current = true
    setActiveId(initialFileId)
    if (initialCompareIds) {
      const valid = initialCompareIds.filter(id => files.some(file => file.id === id))
      if (valid.length >= 2) setCompareIds(valid.slice(0, 4))
    }
    setPreviewOpen(true)
  }, [initialFileId, initialCompareIds, files])

  const sessionCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const file of files) {
      if (!file.sessionId) continue
      counts.set(file.sessionId, (counts.get(file.sessionId) ?? 0) + 1)
    }
    return counts
  }, [files])

  const sessionOptions = useMemo(
    () => [
      { label: '全部场次', value: ALL_SESSIONS },
      ...sessions.map((session) => ({
        label: `${session.name}（${sessionCounts.get(session.id) ?? 0} 张）`,
        value: session.id
      }))
    ],
    [sessions, sessionCounts]
  )

  const filtered = useMemo(() => {
    if (zoomOpen && zoomIds) return inReviewOrder(files, zoomIds)
    const keyword = search.trim().toLowerCase()
    return files.filter((file) => {
      if (sessionId !== ALL_SESSIONS && file.sessionId !== sessionId) return false
      if (statusFilter === 'different') {
        if (!hasPickDifference(file)) return false
      } else if (statusFilter !== 'all' && statusOf(file) !== statusFilter) return false
      if (keyword && !file.name.toLowerCase().includes(keyword)) return false
      return true
    })
  }, [files, sessionId, statusFilter, search, zoomOpen, zoomIds])

  const checkedIds = useMemo(() => visibleSelection(filtered, allCheckedIds), [filtered, allCheckedIds])
  const packageIds = useMemo(() => allCheckedIds.size ? [...checkedIds] : filtered.map(file => file.id),
    [allCheckedIds, checkedIds, filtered])

  const visible = useMemo(
    () => filtered.slice(0, visibleCount),
    [filtered, visibleCount]
  )

  const activeFile = useMemo(
    () => (activeId ? filtered.find((file) => file.id === activeId) ?? null : null),
    [filtered, activeId]
  )
  const activeFileId = activeFile?.id ?? null

  const activeIndex = activeId ? filtered.findIndex((file) => file.id === activeId) : -1
  const strip = useMemo(() => {
    const start = Math.max(0, Math.min(activeIndex - 4, filtered.length - 9))
    return filtered.slice(start, start + 9)
  }, [activeIndex, filtered])
  const startComparison = useCallback((left: string, right: string): void => {
    if (left === right || !filtered.some(file => file.id === right)) return
    setCompareIds([left, right])
  }, [filtered])

  // 当前照片被筛选 / 删除后自动退出全屏，避免停在一张空白大图上。
  useEffect(() => {
    if (!zoomOpen || activeFile) return
    setZoomOpen(false)
    if (initialFullscreen) onExit?.()
  }, [zoomOpen, activeFile, initialFullscreen, onExit])

  const quota = useMemo(() => photoQuota(data?.files ?? [], data?.config ?? {}), [data])

  // 筛选条件变化后回到第一批，避免停留在旧的位置。
  useEffect(() => {
    setVisibleCount(PAGE_STEP)
  }, [sessionId, statusFilter, search])

  // 当前大图不在列表里（重新加载后文件被移除）时清空。
  useEffect(() => {
    if (activeId && files.length > 0 && !files.some((file) => file.id === activeId)) {
      setActiveId(null)
    }
  }, [files, activeId])

  // 当前筛选的场次被删改后回到「全部场次」，避免 Select 显示一个不存在的 id。
  useEffect(() => {
    if (sessionId === ALL_SESSIONS) return
    if (!sessions.some((session) => session.id === sessionId)) setSessionId(ALL_SESSIONS)
  }, [sessions, sessionId])

  // 切换当前照片时同步备注草稿（只在 id 变化时重置，避免保存后覆盖用户正在输入的内容）。
  useEffect(() => {
    if (!activeFile) {
      setNoteDraft('')
      return
    }
    setNoteDraft(localNoteOf(activeFile))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFileId])

  // 全屏在 body 上独立渲染，焦点不得留在文件库的复选框或筛选框上。
  const fullscreenRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!zoomOpen) return
    const root = document.getElementById('root')
    const inert = root?.inert ?? false
    const previous = document.body.style.overflow
    const trigger = document.activeElement
    document.body.style.overflow = 'hidden'
    if (root) root.inert = true
    fullscreenRef.current?.focus({ preventScroll: true })
    return () => {
      document.body.style.overflow = previous
      if (root) root.inert = inert
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [zoomOpen])

  // 全屏只取底部胶片条。后台分析尚未完成时，等对应图片就绪再补取缩略图。
  const thumbBatch = zoomOpen || initialFullscreen ? strip : visible
  useEffect(() => {
    if (initialFullscreen && !activeFileId) return
    const ids = new Set<string>()
    const shared: Record<string, string> = {}
    for (const file of thumbBatch) {
      const url = libraryThumbnail(file)
      if (url) shared[file.id] = url
      else ids.add(file.id)
    }
    if (Object.keys(shared).length) setThumbs(previous => ({ ...previous, ...shared }))
    if (zoomOpen && activeFileId && ids.has(activeFileId)) requestThumb(activeFileId)
    for (const id of ids) requestThumb(id)
    return window.api.on(EVT.photoProgress, raw => {
      const progress = raw as PhotoProgress
      if (progress.projectId !== projectId) return
      for (const id of progress.ready) {
        if (ids.has(id)) requestThumb(id)
      }
    })
  }, [projectId, thumbBatch, requestThumb, initialFullscreen, activeFileId, zoomOpen])

  // 大图按需加载（右侧预览 / 放大 / 对比共用一份缓存）。
  const rawUrl = activeFile && fileTypeOf(activeFile.ext).key === 'raw' ? photoUrl(activeFile) : undefined
  useEffect(() => {
    if ((!previewOpen && !zoomOpen) || !activeId || rawUrl) return
    void loadBigImage(activeId)
  }, [previewOpen, zoomOpen, activeId, rawUrl, loadBigImage])

  // 只预解码紧邻的下一张 RAW。快速翻动时取消未开始的请求，避免整批高分辨率图片占用内存。
  const nextFile = zoomOpen && activeIndex >= 0 ? filtered[activeIndex + 1] : undefined
  const nextRaw = nextFile && fileTypeOf(nextFile.ext).key === 'raw' ? photoUrl(nextFile) : undefined
  useEffect(() => {
    if (!nextRaw) return
    const image = new Image()
    const timer = window.setTimeout(() => {
      image.src = nextRaw
      void image.decode().catch(() => undefined)
    }, 180)
    return () => {
      window.clearTimeout(timer)
      image.removeAttribute('src')
    }
  }, [nextRaw])

  useEffect(() => {
    if (!compareIds) return
    for (const fileId of compareIds) void loadBigImage(fileId)
  }, [compareIds, loadBigImage])

  // 差异热图要等两张图都加载完再打开；10 秒仍未就绪则提示，避免用户以为按钮没反应。
  useEffect(() => {
    if (!diffPending || !compareIds || compareIds.length !== 2) return
    const [leftId, rightId] = compareIds
    if (bigImages[leftId] && bigImages[rightId]) {
      setDiffPending(false)
      setDiffOpen(true)
    }
  }, [diffPending, compareIds, bigImages])

  useEffect(() => {
    if (!diffPending) return
    const timer = window.setTimeout(() => {
      setDiffPending(false)
      message.warning('大图尚未加载完成，请稍后再试')
    }, 10000)
    return () => window.clearTimeout(timer)
  }, [diffPending])

  // 滚动加载哨兵：可见批次变化后重新观察，若哨兵仍在视口内会继续补一批。
  useEffect(() => {
    const element = loadMoreRef.current
    if (!element || !data) return
    const root = gridScrollRef.current
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        setVisibleCount((previous) => Math.min(filtered.length, previous + PAGE_STEP))
      },
      { root, rootMargin: '400px' }
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [data, filtered.length, visibleCount])

  // 键盘导航 / 打标：焦点在输入框或弹层里时不拦截，避免和表单控件抢按键。
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (packageOpen || importOpen || roundsOpen || compareIds || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target
      if (target instanceof HTMLElement) {
        const tagName = target.tagName.toLowerCase()
        // 输入类控件永远不抢键；按钮 / 链接只在非全屏时跳过，
        // 否则点过底部快捷键按钮后 1/2/3/0 会失效。
        if (
          tagName === 'input' ||
          tagName === 'textarea' ||
          tagName === 'select' ||
          target.isContentEditable
        ) {
          return
        }
        if (!zoomOpen && (tagName === 'button' || tagName === 'a')) return
        if (target.closest('.ant-select, .ant-picker, .ant-modal, .ant-drawer')) return
      }
      if (event.key === 'Escape') {
        if (zoomOpen) {
          event.preventDefault()
          setZoomOpen(false)
          if (initialFullscreen) onExit?.()
        } else if (previewOpen) {
          event.preventDefault()
          setPreviewOpen(false)
        }
        return
      }
      if (!data) return
      if (event.key === ' ' || event.code === 'Space') {
        event.preventDefault()
        // 全屏选片时不响应空格：避免把背后的右侧预览悄悄收起。
        if (!zoomOpen) setPreviewOpen((previous) => !previous)
        return
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        if (filtered.length === 0) return
        event.preventDefault()
        const currentIndex = activeId ? filtered.findIndex((file) => file.id === activeId) : -1
        const nextIndex =
          event.key === 'ArrowLeft'
            ? Math.max(0, currentIndex - 1)
            : currentIndex < 0
              ? 0
              : Math.min(filtered.length - 1, currentIndex + 1)
        const nextFile = filtered[nextIndex]
        if (nextFile) {
          if (nextIndex >= visibleCount) {
            setVisibleCount(
              Math.min(filtered.length, Math.ceil((nextIndex + 1) / PAGE_STEP) * PAGE_STEP)
            )
          }
          setActiveId(nextFile.id)
        }
        return
      }
      const status = KEY_STATUS[event.key]
      if (status && activeFile) {
        event.preventDefault()
        void setSingleStatus(activeFile, status, noteDraft, false)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
    // setSingleStatus 在下方定义，闭包引用的是最新渲染的函数；依赖列表保持事件监听按需重建。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, filtered, activeId, activeFile, noteDraft, zoomOpen, compareIds, packageOpen, importOpen, roundsOpen, previewOpen, visibleCount, initialFullscreen, onExit])

  const notify = useCallback((text: string, force = false): void => {
    const now = Date.now()
    if (!force && now - lastToastRef.current < TOAST_INTERVAL) return
    lastToastRef.current = now
    message.success(text)
  }, [])

  /** 写单张状态：成功后就地更新 files（不重新拉取），额度随之刷新。 */
  const setSingleStatus = useCallback(
    async (
      file: ProjectFile,
      status: PickStatus,
      note: string,
      forceToast: boolean
    ): Promise<void> => {
      const trimmed = note.trim()
      setPendingPicks(n => n + 1)
      try {
        const result = await api.picker.setPick(file.id, status, trimmed || undefined)
        if (!aliveRef.current) return
        if (!result.ok) {
          message.error(result.error || '保存选片状态失败')
          return
        }
        setData((previous) =>
          previous
            ? {
                ...previous,
                files: previous.files.map((item) =>
                  item.id === file.id ? withLocalPick(item, status, trimmed) : item
                )
              }
            : previous
        )
        notify(
          status === 'unmarked'
            ? '已清除选片标记'
            : `已标记为${STATUS_META[status].label}`,
          forceToast
        )
      } catch (error) {
        if (aliveRef.current) {
          message.error(error instanceof Error ? error.message : '保存选片状态失败')
        }
      } finally {
        setPendingPicks(n => n - 1)
      }
    },
    [notify]
  )

  const saveNote = useCallback(async (): Promise<void> => {
    if (!activeFile || noteSaving) return
    if (noteDraft.trim() === localNoteOf(activeFile).trim()) return
    setNoteSaving(true)
    try {
      const status = activeFile.picks?.local?.status ?? statusOf(activeFile)
      await setSingleStatus(activeFile, status, noteDraft, true)
    } finally {
      if (aliveRef.current) setNoteSaving(false)
    }
  }, [activeFile, noteDraft, noteSaving, setSingleStatus])

  const markStatus = useCallback(
    (status: PickStatus): void => {
      if (!activeFile) return
      void setSingleStatus(activeFile, status, noteDraft, false)
    },
    [activeFile, noteDraft, setSingleStatus]
  )

  const toggleChecked = useCallback((fileId: string): void => {
    setCheckedIds((previous) => {
      const next = new Set(previous)
      if (next.has(fileId)) next.delete(fileId)
      else next.add(fileId)
      return next
    })
  }, [])

  const openZoom = useCallback((fileId: string): void => {
    setZoomIds(filtered.map(file => file.id))
    setActiveId(fileId)
    setZoomOpen(true)
  }, [filtered])

  /** 关闭全屏：作为图片管理入口时直接返回，不再露出选片台页面。 */
  const closeFullscreen = useCallback((): void => {
    setZoomOpen(false)
    if (initialFullscreen) onExit?.()
  }, [initialFullscreen, onExit])

  // 图片管理入口在数据就绪后打开全屏选片。
  useEffect(() => {
    if (!initialFullscreen || !initialFileId || !data) return
    if (!files.some((file) => file.id === initialFileId)) {
      message.warning('照片已不在项目中，请重新选择')
      onExit?.()
      return
    }
    setZoomOpen(true)
  }, [initialFullscreen, initialFileId, data, files, onExit])

  const selectAllFiltered = useCallback((): void => {
    setCheckedIds(new Set(filtered.map((file) => file.id)))
  }, [filtered])

  /** 批量写状态：成功后按 id 集合局部更新。 */
  const applyBulk = useCallback(
    async (status: PickStatus): Promise<void> => {
      const ids = [...checkedIds]
      if (ids.length === 0) return
      setPendingPicks(n => n + 1)
      try {
        const result = await api.picker.bulkPick(ids, status)
        if (!aliveRef.current) return
        if (!result.ok) {
          message.error(result.error || '批量标记失败')
          return
        }
        const idSet = new Set(ids)
        setData((previous) =>
          previous
            ? {
                ...previous,
                files: previous.files.map((file) =>
                  idSet.has(file.id) ? withLocalPick(file, status) : file
                )
              }
            : previous
        )
        notify(
          `已批量标记 ${result.data ?? ids.length} 张为${STATUS_META[status].label}`,
          true
        )
      } catch (error) {
        if (aliveRef.current) {
          message.error(error instanceof Error ? error.message : '批量标记失败')
        }
      } finally {
        setPendingPicks(n => n - 1)
      }
    },
    [checkedIds, notify]
  )

  const startImport = useCallback(async (): Promise<void> => {
    if (importLoading) return
    setImportLoading(true)
    try {
      const picked = await api.picker.chooseImport()
      if (!aliveRef.current) return
      if (!picked.ok) {
        message.error(picked.error || '选择回传文件失败')
        return
      }
      if (!picked.data) return
      const preview = await api.picker.importPreview(picked.data)
      if (!aliveRef.current) return
      if (!preview.ok || !preview.data) {
        message.error(preview.error || '解析选片回传失败')
        return
      }
      setImportPreview(preview.data)
      setImportOpen(true)
    } catch (error) {
      if (aliveRef.current) {
        message.error(error instanceof Error ? error.message : '解析选片回传失败')
      }
    } finally {
      if (aliveRef.current) setImportLoading(false)
    }
  }, [importLoading])

  const refreshRounds = useCallback(async (): Promise<void> => {
    if (!projectId) return
    try {
      const result = await api.picker.rounds(projectId)
      if (!aliveRef.current) return
      if (result.ok && result.data) {
        const rounds = result.data
        setData((previous) => (previous ? { ...previous, rounds } : previous))
      }
    } catch {
      // 批次记录刷新失败不影响选片包主流程，静默处理。
    }
  }, [projectId])

  const stepActive = useCallback(
    (offset: number): void => {
      if (filtered.length === 0) return
      const currentIndex = activeId ? filtered.findIndex((file) => file.id === activeId) : -1
      const nextIndex =
        currentIndex < 0
          ? 0
          : Math.max(0, Math.min(filtered.length - 1, currentIndex + offset))
      const nextFile = filtered[nextIndex]
      if (!nextFile) return
      if (nextIndex >= visibleCount) {
        setVisibleCount(
          Math.min(filtered.length, Math.ceil((nextIndex + 1) / PAGE_STEP) * PAGE_STEP)
        )
      }
      setActiveId(nextFile.id)
    },
    [activeId, filtered, visibleCount]
  )

  if (!projectId) {
    return <Empty style={{ marginTop: 80 }} description="请先在顶部选择项目" />
  }

  const localStatus = activeFile
    ? activeFile.picks?.local?.status ?? statusOf(activeFile)
    : 'unmarked'
  const activeExif = activeFile ? exifItems(activeFile) : []
  const handleImageError = (): void => {
    if (!activeFile) return
    bigCacheRef.current.delete(activeFile.id)
    setBigErrors(previous => ({ ...previous, [activeFile.id]: true }))
  }
  const activeBig = activeFile && !bigErrors[activeFile.id] ? rawUrl ?? bigImages[activeFile.id] : undefined
  const activeBigPending = activeFile ? Boolean(bigPending[activeFile.id]) : false
  const activeBigError = activeFile ? Boolean(bigErrors[activeFile.id]) : false
  const compareFiles = (compareIds ?? [])
    .map((fileId) => files.find((file) => file.id === fileId))
    .filter((file): file is ProjectFile => Boolean(file))
  const showAmount = quota.amount !== null

  return (
    <div className="picker-stage">
      {initialFullscreen && !zoomOpen && (
        <Space style={{ margin: '20vh auto' }}>
          {loadError ? <Alert type="error" message={loadError} /> : <Spin />}
          <Button onClick={onExit}>退出选片</Button>
        </Space>
      )}
      {!initialFullscreen && <>
      {onExit && (
        <div className="picker-backbar">
          <Button icon={<ArrowLeftOutlined />} onClick={onExit}>
            返回图片管理
          </Button>
          <Text type="secondary">客户选片 · 发包限本次带入的 {files.length} 张，回传与批次记录按整个项目处理</Text>
        </div>
      )}
      <Card className="picker-toolbar" size="small" styles={{ body: { padding: 12 } }}>
        <div className="picker-toolbar-main">
          <Space wrap size={8} className="picker-toolbar-left">
            <Select<string>
              className="picker-session-select"
              value={sessionId}
              options={sessionOptions}
              onChange={(value) => setSessionId(value)}
              showSearch
              optionFilterProp="label"
            />
            <Segmented
              value={statusFilter}
              options={FILTER_OPTIONS}
              onChange={(value) => setStatusFilter(value as StatusFilter)}
            />
            <Input
              allowClear
              prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
              placeholder="搜索文件名"
              style={{ width: 190 }}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <Text type="secondary" className="picker-count">
              共 {filtered.length} 张
            </Text>
          </Space>

          <Space wrap size={8} className="picker-toolbar-right">
            <div className={`picker-quota${quota.extra > 0 ? ' is-over' : ''}`}>
              <span>
                项目终选 <b>{quota.selected}</b> / 含 {quota.included} 张
              </span>
              {quota.extra > 0 && (
                <span className="picker-quota-extra">
                  超出 {quota.extra} 张
                  {showAmount ? ` × ¥${quota.extraPrice} = ¥${quota.amount}` : ''}
                </span>
              )}
            </div>
            {!zoomOpen && <RetouchButton picker rows={filtered} disabled={pendingPicks > 0} onSent={onExit} />}
            <Button type="primary" icon={<ExportOutlined />} disabled={!packageIds.length} onClick={() => setPackageOpen(true)}>
              导出选片包
            </Button>
            <Button
              icon={<ImportOutlined />}
              loading={importLoading}
              onClick={() => void startImport()}
            >
              导入回传
            </Button>
            <Button icon={<HistoryOutlined />} onClick={() => setRoundsOpen(true)}>
              批次记录
            </Button>
            <Tooltip title={previewOpen ? '收起大图（空格）' : '展开大图（空格）'}>
              <Button
                aria-label="切换大图预览"
                icon={previewOpen ? <EyeInvisibleOutlined /> : <EyeOutlined />}
                onClick={() => setPreviewOpen((previous) => !previous)}
              />
            </Tooltip>
            <Tooltip title="刷新选片数据">
              <Button
                aria-label="刷新"
                icon={<ReloadOutlined />}
                loading={loading}
                onClick={() => void loadData()}
              />
            </Tooltip>
          </Space>
        </div>

        <div className="picker-bulkbar">
          <Text type="secondary">已勾选 {checkedIds.size} 张{allCheckedIds.size > checkedIds.size && `，筛选外另有 ${allCheckedIds.size - checkedIds.size} 张已排除`}</Text>
          <Button size="small" disabled={filtered.length === 0} onClick={selectAllFiltered}>
            全选当前筛选
          </Button>
          <Button
            size="small"
            disabled={allCheckedIds.size === 0}
            onClick={() => setCheckedIds(new Set())}
          >
            清空选择
          </Button>
          <span className="picker-bulk-sep" />
          {STATUS_ORDER.map((status) => (
            <Button
              key={status}
              size="small"
              disabled={checkedIds.size === 0}
              style={{ color: STATUS_META[status].color, borderColor: '#e5e7eb' }}
              onClick={() => void applyBulk(status)}
            >
              批量{STATUS_META[status].label}
            </Button>
          ))}
          <Tooltip
            title={
              checkedIds.size < 2 || checkedIds.size > 4
                ? '勾选 2–4 张后可并排对比'
                : '并排查看大图'
            }
          >
            <Button
              size="small"
              icon={<SwapOutlined />}
              disabled={checkedIds.size < 2 || checkedIds.size > 4}
              onClick={() => setCompareIds([...checkedIds])}
            >
              对比
            </Button>
          </Tooltip>
          <Tooltip
            title={
              checkedIds.size === 2
                ? '查看两张图的像素差异热图'
                : '勾选恰好 2 张后可生成差异热图'
            }
          >
            <Button
              size="small"
              icon={<PictureOutlined />}
              disabled={checkedIds.size !== 2}
              loading={diffPending}
              onClick={() => {
                setCompareIds([...checkedIds])
                setDiffPending(true)
              }}
            >
              差异热图
            </Button>
          </Tooltip>
        </div>
      </Card>

      {loadError && !data ? (
        <Alert
          type="error"
          showIcon
          message="加载选片数据失败"
          description={loadError}
          action={
            <Button size="small" onClick={() => void loadData()}>
              重试
            </Button>
          }
        />
      ) : null}

      {loading && !data ? (
        <Card size="small">
          <Skeleton active paragraph={{ rows: 8 }} />
        </Card>
      ) : (
        <div className={`picker-body${previewOpen ? '' : ' picker-body-collapsed'}`}>
          <div className="picker-grid-scroll" ref={gridScrollRef}>
            {filtered.length === 0 ? (
              <Empty
                style={{ marginTop: 56 }}
                description={
                  files.length === 0
                    ? '本次范围没有照片，请返回图片管理调整筛选或扫描文件变化'
                    : '没有符合筛选条件的照片'
                }
              />
            ) : (
              <>
                <div className="picker-grid">
                  {visible.map((file, index) => (
                    <PickCard
                      key={file.id}
                      file={file}
                      index={index}
                      active={file.id === activeId}
                      checked={checkedIds.has(file.id)}
                      thumb={thumbs[file.id]}
                      onActivate={setActiveId}
                      onToggleCheck={toggleChecked}
                      onZoom={openZoom}
                      onCompare={startComparison}
                    />
                  ))}
                </div>
                <div className="picker-loadmore" ref={loadMoreRef}>
                  {visibleCount < filtered.length ? (
                    <Button
                      size="small"
                      onClick={() =>
                        setVisibleCount((previous) =>
                          Math.min(filtered.length, previous + PAGE_STEP)
                        )
                      }
                    >
                      加载更多（已显示 {visible.length} / {filtered.length}）
                    </Button>
                  ) : (
                    <Text type="secondary">已显示全部 {filtered.length} 张</Text>
                  )}
                </div>
              </>
            )}
          </div>

          {previewOpen && !zoomOpen && !compareIds && (
            <aside className="picker-preview">
              <div className="picker-preview-head">
                <Text strong>大图预览</Text>
                <Button
                  type="text"
                  size="small"
                  aria-label="收起大图"
                  icon={<CloseOutlined />}
                  onClick={() => setPreviewOpen(false)}
                />
              </div>
              {activeFile ? (
                <div className="picker-preview-body">
                  <div
                    className="picker-preview-image"
                    title="双击查看大图"
                    onDoubleClick={() => openZoom(activeFile.id)}
                  >
                    {activeBig ? (
                      <img key={activeFile.id} src={activeBig} alt={activeFile.name} onError={handleImageError} draggable={false} />
                    ) : activeBigError ? (
                      <div className="picker-image-fallback">大图加载失败</div>
                    ) : (
                      <Spin spinning={activeBigPending} tip="加载大图…">
                        <span className="picker-image-placeholder" />
                      </Spin>
                    )}
                  </div>

                  <div className="picker-preview-title">
                    <Text strong ellipsis={{ tooltip: activeFile.name }}>
                      {activeFile.name}
                    </Text>
                    <Text type="secondary" className="picker-preview-path">
                      {activeFile.relativePath}
                    </Text>
                  </div>

                  <Space wrap size={4}>
                    <span
                      className="picker-status-pill"
                      style={{ background: STATUS_META[statusOf(activeFile)].color }}
                    >
                      终选 · {STATUS_META[statusOf(activeFile)].label}
                    </span>
                    {activeFile.picks?.local && (
                      <Tag style={{ marginInlineEnd: 0 }}>
                        本地 · {STATUS_META[activeFile.picks.local.status].label}
                      </Tag>
                    )}
                    {activeFile.picks?.client && (
                      <Tag color="gold" style={{ marginInlineEnd: 0 }}>
                        客户 · {STATUS_META[activeFile.picks.client.status].label}
                      </Tag>
                    )}
                  </Space>

                  {activeFile.picks?.client && (
                    <Text type="secondary" className="picker-track-hint">
                      本地修改只写入本地轨；终选仍按项目裁决策略，可在「批次记录」中撤销或重新导入。
                    </Text>
                  )}

                  <div className="picker-exif">
                    {activeExif.map((item) => (
                      <span key={item.label} title={`${item.label}：${item.value}`}>
                        {item.label} {item.value}
                      </span>
                    ))}
                  </div>

                  <Input.TextArea
                    rows={3}
                    maxLength={500}
                    showCount
                    placeholder="本地备注（失焦自动保存）"
                    value={noteDraft}
                    onChange={(event) => setNoteDraft(event.target.value)}
                    onBlur={() => void saveNote()}
                  />
                  <Space size={8}>
                    <Button
                      size="small"
                      icon={<SaveOutlined />}
                      loading={noteSaving}
                      onClick={() => void saveNote()}
                    >
                      保存备注
                    </Button>
                    <Text type="secondary" className="picker-key-hint">
                      快捷键：1 选中 / 2 备选 / 3 淘汰 / 0 未标
                    </Text>
                  </Space>

                  <div className="picker-status-actions">
                    {STATUS_ORDER.map((status) => {
                      const current = localStatus === status
                      const meta = STATUS_META[status]
                      return (
                        <Button
                          key={status}
                          size="small"
                          icon={STATUS_ICONS[status]}
                          style={{
                            color: current ? '#ffffff' : meta.color,
                            background: current ? meta.color : '#ffffff',
                            borderColor: current ? meta.color : '#e5e7eb'
                          }}
                          onClick={() => markStatus(status)}
                        >
                          {meta.label}
                          <span className="picker-status-key">
                            {status === 'selected'
                              ? '1'
                              : status === 'backup'
                                ? '2'
                                : status === 'rejected'
                                  ? '3'
                                  : '0'}
                          </span>
                        </Button>
                      )
                    })}
                  </div>
                </div>
              ) : (
                <div className="picker-preview-empty">
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description="点击照片查看大图与 EXIF"
                  />
                </div>
              )}
            </aside>
          )}
        </div>
      )}

      </>}
      {zoomOpen && activeFile && createPortal((
        <div ref={fullscreenRef} tabIndex={-1} className="picker-fs" role="dialog" aria-modal="true" aria-label="全屏选片">
          <div className="picker-fs-top">
            <div className="picker-fs-title">
              <Text strong ellipsis={{ tooltip: activeFile.name }}>
                {activeFile.name}
              </Text>
              <Text type="secondary" className="picker-fs-path">
                {activeFile.relativePath}
              </Text>
            </div>
            <div className="picker-fs-top-actions">
              {fileTypeOf(activeFile.ext).key === 'raw' && <span>RAW 快速预览</span>}
              <RetouchButton picker rows={filtered} disabled={pendingPicks > 0} onSent={onExit ?? closeFullscreen} />
              <Button size="small" onClick={() => openOriginal(activeFile.id)}>打开原图</Button>
              {hasPickDifference(activeFile) && <span>我选 · {STATUS_META[activeFile.picks?.local?.status ?? 'unmarked'].label}</span>}
              <span
                className="picker-fs-status"
                style={{ background: STATUS_META[statusOf(activeFile)].color }}
              >
                终选 · {STATUS_META[statusOf(activeFile)].label}
              </span>
              <Text className="picker-fs-count">
                {activeIndex >= 0 ? `${activeIndex + 1} / ${filtered.length}` : ''}
              </Text>
              <Button
                className="picker-fs-exit"
                type="text"
                icon={<CloseOutlined />}
                onClick={closeFullscreen}
              >
                退出全屏
              </Button>
            </div>
          </div>

          <button
            type="button"
            className="picker-fs-nav is-prev"
            aria-label="上一张"
            title="上一张（←）"
            disabled={activeIndex <= 0}
            onClick={() => stepActive(-1)}
          >
            <LeftOutlined />
          </button>

          <PhotoViewport key={activeFile.id} file={activeFile} src={activeBig} thumb={libraryThumbnail(activeFile) ?? thumbs[activeFile.id]}
            onClose={closeFullscreen} onError={handleImageError}
            onCompare={id => startComparison(activeFile.id, id)}
            fallback={activeBigError ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={fileTypeOf(activeFile.ext).key === 'raw'
                  ? 'RAW 解析失败，请检查文件完整性和机型支持，或点击「打开原图」'
                  : '无法在选片台显示，请点击「打开原图」使用系统应用查看'} />
            ) : (
              <Spin spinning={activeBigPending} tip="正在加载大图…">
                <span className="picker-fs-placeholder" />
              </Spin>
            )} />

          <button
            type="button"
            className="picker-fs-nav is-next"
            aria-label="下一张"
            title="下一张（→）"
            disabled={activeIndex < 0 || activeIndex >= filtered.length - 1}
            onClick={() => stepActive(1)}
          >
            <RightOutlined />
          </button>

          <div className="picker-fs-bottom">
            <div className="picker-filmstrip">
              {strip.map(file => (
                <button key={file.id} type="button" draggable
                  aria-pressed={file.id === activeFile.id}
                  title={file.name + ' · 拖到大图上对比'}
                  onDragStart={event => dragPhoto(event, file.id)}
                  {...compareDrop(id => startComparison(file.id, id))}
                  onClick={() => setActiveId(file.id)}>
                  {thumbs[file.id] ? <img draggable={false} src={thumbs[file.id]} alt={file.name} /> : file.name}
                </button>
              ))}
              <button className="picker-compare-target" type="button" disabled={filtered.length < 2}
                {...compareDrop(id => startComparison(activeFile.id, id))}
                onClick={() => {
                  const next = filtered[activeIndex + 1] ?? filtered[activeIndex - 1]
                  if (next) startComparison(activeFile.id, next.id)
                }}
                title="拖入另一张照片，或点击与相邻照片对比">
                <SwapOutlined /> 拖入对比
              </button>
            </div>
            <div className="picker-fs-exif">
              {activeExif.map((item) => (
                <span key={item.label} title={`${item.label}：${item.value}`}>
                  {item.label} {item.value}
                </span>
              ))}
              {localNoteOf(activeFile) && (
                <span className="picker-fs-note" title={localNoteOf(activeFile)}>
                  备注：{localNoteOf(activeFile)}
                </span>
              )}
            </div>

            <div className="picker-fs-keys" role="group" aria-label="快捷标注">
              {STATUS_ORDER.map((status) => {
                const meta = STATUS_META[status]
                const current = localStatus === status
                return (
                  <button
                    key={status}
                    type="button"
                    className={`picker-fs-key${current ? ' is-active' : ''}`}
                    style={{
                      color: current ? '#ffffff' : meta.color,
                      borderColor: current ? meta.color : undefined,
                      background: current ? meta.color : undefined
                    }}
                    onClick={() => markStatus(status)}
                    title={`${meta.label}（按 ${KEY_HINT[status]}）`}
                  >
                    <kbd>{KEY_HINT[status]}</kbd>
                    <span>{meta.label}</span>
                  </button>
                )
              })}
              <span className="picker-fs-divider" />
              <button
                type="button"
                className="picker-fs-key"
                onClick={() => stepActive(-1)}
                disabled={activeIndex <= 0}
              >
                <kbd>←</kbd>
                <span>上一张</span>
              </button>
              <button
                type="button"
                className="picker-fs-key"
                onClick={() => stepActive(1)}
                disabled={activeIndex < 0 || activeIndex >= filtered.length - 1}
              >
                <kbd>→</kbd>
                <span>下一张</span>
              </button>
              <button type="button" className="picker-fs-key" onClick={closeFullscreen}>
                <kbd>Esc</kbd>
                <span>退出</span>
              </button>
            </div>
            <div className="picker-fs-tip">
              滚轮缩放 · 左键拖动 · 拖入另一张照片对比 · 双击复位或退出
            </div>
          </div>
        </div>
      ), document.body)}

      <CompareViewer
        open={compareIds !== null && !diffOpen}
        items={compareFiles.map((file) => ({
          id: file.id,
          name: file.name,
          status: hasPickDifference(file)
            ? `我选 ${STATUS_META[file.picks?.local?.status ?? 'unmarked'].label} / 终选 ${STATUS_META[statusOf(file)].label}`
            : STATUS_META[statusOf(file)].label,
          failed: bigErrors[file.id],
          src: bigImages[file.id] ?? ''
        }))}
        onMark={(id, key) => {
          const file = compareFiles.find(item => item.id === id)
          const status = KEY_STATUS[key]
          if (file && status) void setSingleStatus(file, status, id === activeId ? noteDraft : localNoteOf(file), false)
        }}
        onClose={() => {
          setCompareIds(null)
          setDiffPending(false)
          setDiffOpen(false)
        }}
      />

      <DiffHeatmap
        open={diffOpen}
        left={
          compareIds && compareIds.length === 2
            ? {
                name: compareFiles[0]?.name ?? '',
                src: bigImages[compareIds[0]] ?? ''
              }
            : null
        }
        right={
          compareIds && compareIds.length === 2
            ? {
                name: compareFiles[1]?.name ?? '',
                src: bigImages[compareIds[1]] ?? ''
              }
            : null
        }
        onClose={() => setDiffOpen(false)}
      />

      <PickPackageDialog
        open={packageOpen}
        projectId={projectId}
        sessionId={sessionId === ALL_SESSIONS ? undefined : sessionId}
        fileIds={packageIds}
        config={config}
        onClose={() => setPackageOpen(false)}
        onExported={() => {
          void refreshRounds()
        }}
      />

      <ImportPreviewDialog
        open={importOpen}
        preview={importPreview}
        onClose={() => {
          setImportOpen(false)
          setImportPreview(null)
        }}
        onApplied={() => {
          void loadData(true)
        }}
        defaultStrategy={data?.verdictPolicy}
      />

      <PickRoundDrawer
        open={roundsOpen}
        projectId={projectId}
        onClose={() => setRoundsOpen(false)}
        onChanged={() => {
          void loadData(true)
        }}
      />
    </div>
  )
}
