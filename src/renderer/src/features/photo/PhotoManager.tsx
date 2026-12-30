// 2026-12-03 · 1.0.0 摄影版统一「图片管理」：合并原「文件库 / 选片台 / 拍摄管理」，提供筛选、批量打标、初筛建议与页内全屏选片。
// 2026-12-03 · 1.0.1 增加照片右键菜单的三个流程：打开 RAW（按设置直开 / 询问弹窗）、文件标注、修改场次。
import { formatSessionTime } from '@/utils/displayFormat'
import { useThumbnailRefresh } from '../files/useThumbnailRefresh'
import { RetouchButton } from '@/features/picker/RetouchButton'
import { visibleSelection } from '@shared/workflow'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Empty,
  Modal,
  Segmented,
  Select,
  Skeleton,
  Space,
  Typography,
  message
} from 'antd'
import { api } from '@/api'
import { useProjectWatch } from '../files/useProjectWatch'
import { useAppStore } from '@/store/appStore'
import { EVT, type PhotoProgress } from '@shared/types'
import type {
  AppSettings,
  IpcResult,
  Label,
  PhotoSession,
  PickEntry,
  PickerData,
  PickStatus,
  ProjectFile,
  RawOpenResult
} from '@shared/types'
import CategoryPlanButton from '@/features/categories/CategoryPlanButton'
import PickerStage, { FullscreenPicker } from '@/features/picker/PickerStage'
import SessionManager from '@/features/sessions/SessionManager'
import PhotoFilterBar, {
  ALL_VALUE,
  DEFAULT_PHOTO_FILTERS,
  focalBucketOf,
  type PhotoFilterState,
  type QuickFilter
} from './PhotoFilterBar'
import PhotoGrid, {
  PHOTO_THRESHOLDS,
  STATUS_META,
  buildBurstGroups,
  cameraLabelOf,
  hasRawOf,
  rawFileNameOf,
  statusOf
} from './PhotoGrid'
import InitialCullDrawer, { type CullSuggestion } from './InitialCullDrawer'
import './PhotoManager.css'

const { Text, Title } = Typography

/**
 * 初筛 / 快速筛选阈值（唯一来源）：清晰度低于 20，或过曝 / 欠曝像素占比超过 15% 视为问题照片。
 * 与卡片质量徽标共用 PhotoGrid 的 PHOTO_THRESHOLDS，避免前端出现第二套规则。
 */
export const CULL_THRESHOLDS = {
  sharpnessLow: PHOTO_THRESHOLDS.sharpnessLow,
  overexposedHigh: PHOTO_THRESHOLDS.overexposedHigh,
  underexposedHigh: PHOTO_THRESHOLDS.underexposedHigh
} as const

/** 打开 RAW 时可选的三种确定方式（'ask' 只是设置值，不会作为按钮回调参数）。 */
type RawAppChoice = 'photoshop' | 'lightroom' | 'default'

/** RAW 打开方式的中文文案：成功提示与弹窗按钮共用。 */
const RAW_APP_LABEL: Record<RawAppChoice, string> = {
  photoshop: 'Photoshop',
  lightroom: 'Lightroom',
  default: '系统默认程序'
}

/** 场次 Select 的「未分组」哨兵值：antd Select 的 value 不接受 null，保存时再转回 null。 */
const UNGROUPED = ''

/** 场次时间范围：两端都没有时间时返回空串（Select 里只显示场次名）。 */
function formatSessionRange(session: PhotoSession): string {
  if (!session.startAt && !session.endAt) return ''
  return `${formatSessionTime(session.startAt)} ~ ${formatSessionTime(session.endAt)}`
}

/** 卡片缩略图请求尺寸（短边像素）。 */
const THUMB_SIZE = 320
/** 缩略图并发上限（主进程逐张读盘 / 缩放，并发过高反而排队卡顿）。 */
const THUMB_CONCURRENCY = 4

type PhotoTab = 'images' | 'sessions'

const TAB_OPTIONS: Array<{ label: string; value: PhotoTab }> = [
  { label: '图片', value: 'images' },
  { label: '拍摄管理', value: 'sessions' }
]

/** 是否命中快速质量筛选。 */
function matchesQuickFilter(
  file: ProjectFile,
  quick: QuickFilter,
  burstSizes: Map<string, number>
): boolean {
  switch (quick) {
    case 'lowSharpness':
      return (
        typeof file.scores?.sharpness === 'number' &&
        file.scores.sharpness < CULL_THRESHOLDS.sharpnessLow
      )
    case 'overexposed':
      return (
        typeof file.scores?.overexposed === 'number' &&
        file.scores.overexposed > CULL_THRESHOLDS.overexposedHigh
      )
    case 'underexposed':
      return (
        typeof file.scores?.underexposed === 'number' &&
        file.scores.underexposed > CULL_THRESHOLDS.underexposedHigh
      )
    case 'burst':
      return burstSizes.has(file.id)
    case 'all':
    default:
      return true
  }
}

/**
 * 本地乐观更新一张照片的选片三轨（不重新拉取整个项目）。
 * 与后端语义一致：写本地轨；没有客户轨时同步写终选，有客户轨时终选保持不变。
 */
function withLocalPick(file: ProjectFile, status: PickStatus): ProjectFile {
  const now = Date.now()
  const local: PickEntry = { status, note: file.picks?.local?.note, updatedAt: now }
  const picks = { ...(file.picks ?? {}) }
  picks.local = local
  if (!picks.client) {
    picks.effective = { ...local, source: 'local', decidedAt: now }
  }
  return { ...file, picks }
}

/** 初筛命中原因：与快速筛选、卡片徽标共用 CULL_THRESHOLDS。 */
function cullReasonsOf(file: ProjectFile): string[] {
  const scores = file.scores
  const reasons: string[] = []
  if (
    typeof scores?.sharpness === 'number' &&
    scores.sharpness < CULL_THRESHOLDS.sharpnessLow
  ) {
    reasons.push(`清晰度 ${Math.round(scores.sharpness)}`)
  }
  if (
    typeof scores?.overexposed === 'number' &&
    scores.overexposed > CULL_THRESHOLDS.overexposedHigh
  ) {
    reasons.push(`过曝 ${Math.round(scores.overexposed * 100)}%`)
  }
  if (
    typeof scores?.underexposed === 'number' &&
    scores.underexposed > CULL_THRESHOLDS.underexposedHigh
  ) {
    reasons.push(`欠曝 ${Math.round(scores.underexposed * 100)}%`)
  }
  return reasons
}

export interface PhotoManagerProps {
  /** 可选：不传时回退到全局当前项目，方便菜单注册表统一渲染。 */
  projectId?: string | null
}

export default function PhotoManager({
  projectId: projectIdProp
}: PhotoManagerProps): JSX.Element {
  const storeProjectId = useAppStore((state) => state.currentProjectId)
  const storeProjectName = useAppStore((state) => state.currentProjectName)
  const projects = useAppStore((state) => state.projects)
  const projectId = projectIdProp || storeProjectId
  useProjectWatch(projectId)

  const [data, setData] = useState<PickerData | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [tab, setTab] = useState<PhotoTab>('images')
  const [filters, setFilters] = useState<PhotoFilterState>({ ...DEFAULT_PHOTO_FILTERS })

  /** 单击高亮的照片 id（卡片描边 + 底部操作条）。 */
  const [activeId, setActiveId] = useState<string | null>(null)
  /** 复选框批量选择（与选片状态是两件事）。 */
  const [allCheckedIds, setCheckedIds] = useState<Set<string>>(new Set())
  const [batchLoading, setBatchLoading] = useState<PickStatus | null>(null)
  const [markingStatus, setMarkingStatus] = useState<PickStatus | null>(null)

  const [cullOpen, setCullOpen] = useState(false)
  const [cullApplying, setCullApplying] = useState(false)

  /** 非空时在页面内渲染全屏选片台覆盖层。 */
  const [initialCompare, setInitialCompare] = useState<string[]>()
  const [scanning, setScanning] = useState(false)
  const [reviewIds, setReviewIds] = useState<string[]>()
  const [clientOpen, setClientOpen] = useState(false)
  const [pickerFileId, setPickerFileId] = useState<string | null>(null)

  /**
   * 右键菜单三个流程的弹窗状态全部收在这里：
   * rawFile = 等待选择打开方式的照片（设置是 ask / 主进程返回 needsChoice）；
   * labelFile / sessionFile = 当前正在编辑标注 / 场次的照片。
   */
  const [rawFile, setRawFile] = useState<ProjectFile | null>(null)
  const [rawRemember, setRawRemember] = useState(false)
  const [rawPending, setRawPending] = useState<RawAppChoice | null>(null)
  const [rawBusy, setRawBusy] = useState(false)

  const [labelFile, setLabelFile] = useState<ProjectFile | null>(null)
  const [labelOptions, setLabelOptions] = useState<Label[]>([])
  const [labelDraft, setLabelDraft] = useState<string[]>([])
  const [labelLoading, setLabelLoading] = useState(false)
  const [labelSaving, setLabelSaving] = useState(false)

  const [sessionFile, setSessionFile] = useState<ProjectFile | null>(null)
  const [sessionOptions, setSessionOptions] = useState<PhotoSession[]>([])
  const [sessionDraft, setSessionDraft] = useState<string>(UNGROUPED)
  const [sessionLoading, setSessionLoading] = useState(false)
  const [sessionSaving, setSessionSaving] = useState(false)

  /** 缩略图缓存：网格与初筛抽屉共用同一份（fileId → dataUrl）。 */
  const [thumbs, setThumbs] = useState<Record<string, string>>({})

  const aliveRef = useRef(true)
  const loadSeqRef = useRef(0)
  /** 项目代次：切换项目后丢弃旧项目仍在途的缩略图结果。 */
  const thumbEpochRef = useRef(0)

  const thumbQueueRef = useRef<string[]>([])
  const thumbInflightRef = useRef<Set<string>>(new Set())
  const thumbCacheRef = useRef<Map<string, string>>(new Map())
  const refreshThumbs = useCallback(() => {
    setThumbs(Object.fromEntries(thumbCacheRef.current))
  }, [])
  const { schedule: scheduleThumbs, cancel: cancelThumbs } = useThumbnailRefresh(refreshThumbs)
  const thumbRunningRef = useRef(0)
  const requestedThumbs = useRef(new Set<string>())
  const [analysis, setAnalysis] = useState<PhotoProgress | null>(null)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  // -------------------------------------------------------------------
  // 缩略图队列：分批入队、并发 4、卸载 / 切项目后丢弃结果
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
        const epoch = thumbEpochRef.current
        thumbRunningRef.current += 1
        void api.files
          .thumbSmall(fileId, THUMB_SIZE)
          .then((result) => {
            if (!aliveRef.current || epoch !== thumbEpochRef.current) return
            if (result.ok && result.data && result.data.dataUrl) {
              const url = result.data.dataUrl
              thumbCacheRef.current.set(fileId, url)
              scheduleThumbs()
            }
          })
          .catch(() => undefined)
          .finally(() => {
            thumbRunningRef.current -= 1
            if (epoch === thumbEpochRef.current) thumbInflightRef.current.delete(fileId)
            // 旧项目的在途请求结束时也要继续泵：切换项目后队列已清空，
            // 这里只处理新项目队列（每次请求出队时才读取当前 epoch）。
            if (aliveRef.current) pump()
          })
      }
    }
    pump()
  }, [scheduleThumbs])

  const requestThumb = useCallback(
    (fileId: string): void => {
      requestedThumbs.current.add(fileId)
      if (thumbCacheRef.current.has(fileId) || thumbInflightRef.current.has(fileId)) return
      thumbInflightRef.current.add(fileId)
      thumbQueueRef.current.push(fileId)
      pumpThumbQueue()
    },
    [pumpThumbQueue]
  )

  // -------------------------------------------------------------------
  // 取数：一次拿 files / sessions / config；失败 message.error
  // -------------------------------------------------------------------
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
          const error = result.error || '加载图片数据失败'
          setLoadError(error)
          message.error(error)
        }
      } catch (error) {
        if (!aliveRef.current || seq !== loadSeqRef.current) return
        const text = error instanceof Error ? error.message : '加载图片数据失败'
        setLoadError(text)
        message.error(text)
      } finally {
        if (aliveRef.current && seq === loadSeqRef.current) setLoading(false)
      }
    },
    [projectId]
  )

  const scanChanges = async (): Promise<void> => {
    if (!projectId || scanning) return
    setScanning(true)
    try {
      const result = await api.projects.scan(projectId)
      if (!aliveRef.current) return
      if (result.ok) message.success('扫描完成，正在更新图片列表')
      else message.error(result.error || '扫描失败')
      await loadData(true)
    } catch (err) {
      message.error(err instanceof Error ? err.message : '扫描失败')
    } finally {
      setScanning(false)
    }
  }

  // 切换项目：清空上一次的状态与缓存，再重新取数（loadData 随 projectId 变化重建）。
  useEffect(() => {
    loadSeqRef.current += 1
    thumbEpochRef.current += 1
    setData(null)
    setLoading(true)
    setLoadError(null)
    setTab('images')
    setFilters({ ...DEFAULT_PHOTO_FILTERS })
    setActiveId(null)
    setCheckedIds(new Set())
    setBatchLoading(null)
    setMarkingStatus(null)
    setCullOpen(false)
    setCullApplying(false)
    setPickerFileId(null)
    // 右键菜单的三个弹窗随项目切换一并清空，避免把上一个项目的照片带进新项目。
    setRawFile(null)
    setRawRemember(false)
    setRawPending(null)
    setRawBusy(false)
    setLabelFile(null)
    setLabelOptions([])
    setLabelDraft([])
    setLabelLoading(false)
    setLabelSaving(false)
    setSessionFile(null)
    setSessionOptions([])
    setSessionDraft(UNGROUPED)
    setSessionLoading(false)
    setSessionSaving(false)
    cancelThumbs()
    setThumbs({})
    setAnalysis(null)
    requestedThumbs.current.clear()
    thumbCacheRef.current.clear()
    thumbQueueRef.current = []
    thumbInflightRef.current.clear()
    void loadData()
  }, [loadData, cancelThumbs])

  useEffect(() => {
    const imported = (event: Event): void => {
      if ((event as CustomEvent<{ projectId: string }>).detail?.projectId === projectId) void loadData(true)
    }
    window.addEventListener('dfm:files-imported', imported)
    return () => window.removeEventListener('dfm:files-imported', imported)
  }, [projectId, loadData])

  // 只重试网格已请求的图片。整批结束后再取一次元数据，避免每张图都重建筛选和连拍组。
  useEffect(() => window.api.on(EVT.photoProgress, (raw) => {
    const progress = raw as PhotoProgress
    if (progress.projectId !== projectId) return
    setAnalysis(progress.done ? null : progress)
    const started = !progress.done && !progress.analyzed && !progress.skipped && !progress.failed
    if (started || progress.done) void loadData(true)
    for (const id of progress.ready) {
      if (requestedThumbs.current.has(id)) {
        thumbCacheRef.current.delete(id)
        requestThumb(id)
      }
    }
  }), [projectId, loadData, requestThumb])

  const files = useMemo<ProjectFile[]>(() => data?.files ?? [], [data])
  const sessions = useMemo(() => data?.sessions ?? [], [data])

  const projectName = useMemo(() => {
    const found = projectId ? projects.find((project) => project.id === projectId) : undefined
    if (found) return found.name
    if (projectId && projectId === storeProjectId && storeProjectName) return storeProjectName
    return ''
  }, [projects, projectId, storeProjectId, storeProjectName])

  // 连拍 / 相似组：只在 files 变化时算一次。
  const burstSizes = useMemo(() => buildBurstGroups(files), [files])

  useEffect(()=>{
    let timer:ReturnType<typeof setTimeout>|undefined
    const off=window.api.on(EVT.projectDirty,id=>{
      if(id!==projectId)return
      clearTimeout(timer)
      timer=setTimeout(()=>void loadData(true),380)
    })
    return ()=>{clearTimeout(timer);off()}
  },[projectId,loadData])
  const [stage,stageTo]=useState('全部进度')
  const [finished,showFinished]=useState(true)
  const filtered = useMemo(() => {
    const keyword = filters.search.trim().toLowerCase()
    return files.filter((file) => {
      if(stage!=='全部进度'&&(file.finishStage||'未修图')!==stage)return false
      if (filters.categoryId !== ALL_VALUE && !file.categoryIds.includes(filters.categoryId) &&
          !file.companionCategoryIds?.includes(filters.categoryId)) return false
      if (filters.sessionId !== ALL_VALUE && file.sessionId !== filters.sessionId) return false
      if (filters.status !== 'all' && statusOf(file) !== filters.status) return false
      if (keyword && !file.name.toLowerCase().includes(keyword)) return false
      if (filters.camera !== ALL_VALUE && cameraLabelOf(file) !== filters.camera) return false
      if (filters.lens !== ALL_VALUE && (file.exif?.lens ?? '') !== filters.lens) return false
      if (
        filters.focal !== ALL_VALUE &&
        focalBucketOf(file.exif?.focalLength) !== filters.focal
      ) {
        return false
      }
      return matchesQuickFilter(file, filters.quick, burstSizes)
    })
  }, [files, filters, burstSizes,stage])

  const checkedIds = useMemo(() => visibleSelection(filtered, allCheckedIds), [filtered, allCheckedIds])

  /**
   * 筛选指纹：网格只在这个值变化时回到第一批，批量打标不会打断滚动位置。
   * 带上项目 id，切换项目后可见批次从 60 张重新开始，避免沿用上一个项目的滚动深度。
   */
  const filterKey = `${projectId ?? ''}|${filters.categoryId}|${filters.sessionId}|${filters.status}|${filters.search}|${filters.camera}|${filters.lens}|${filters.focal}|${filters.quick}`

  const hasActiveFilters =
    filters.categoryId !== ALL_VALUE ||
    filters.sessionId !== ALL_VALUE ||
    filters.status !== 'all' ||
    filters.search.trim() !== '' ||
    filters.camera !== ALL_VALUE ||
    filters.lens !== ALL_VALUE ||
    filters.focal !== ALL_VALUE ||
    filters.quick !== 'all'

  const selectedCount = useMemo(
    () => files.filter((file) => statusOf(file) === 'selected').length,
    [files]
  )

  /** 底部操作条对应的照片：从「筛选结果」里找，被筛掉后操作条自动消失。 */
  const activeFile = useMemo(
    () => (activeId ? filtered.find((file) => file.id === activeId) ?? null : null),
    [filtered, activeId]
  )

  /** 修改场次弹窗的选项：未分组 + 每个场次（名称 + 时间范围）。 */
  const sessionSelectOptions = useMemo(
    () => [
      { value: UNGROUPED, label: '未分组' },
      ...sessionOptions.map((session) => {
        const range = formatSessionRange(session)
        return {
          value: session.id,
          label: range ? `${session.name} · ${range}` : session.name
        }
      })
    ],
    [sessionOptions]
  )

  /** 弹窗里「当前场次」的展示名。 */
  const editingSessionName = useMemo(() => {
    if (!sessionFile) return ''
    if (!sessionFile.sessionId) return '未分组'
    return (
      sessionOptions.find((session) => session.id === sessionFile.sessionId)?.name ?? '未知场次'
    )
  }, [sessionFile, sessionOptions])

  /** 初筛建议：排除已经是「淘汰」的照片，其余按三条阈值列出。 */
  const cullItems = useMemo<CullSuggestion[]>(() => {
    const items: CullSuggestion[] = []
    for (const file of filtered) {
      const status = statusOf(file)
      if (status === 'rejected') continue
      const reasons = cullReasonsOf(file)
      if (reasons.length === 0) continue
      items.push({
        fileId: file.id,
        name: file.name,
        status,
        reasons
      })
    }
    return items
  }, [filtered])

  // 文件列表刷新后，丢弃已不存在的勾选项，避免批量操作带上旧 id。
  useEffect(() => {
    setCheckedIds((previous) => {
      if (previous.size === 0) return previous
      const aliveIds = new Set(files.map((file) => file.id))
      const next = new Set<string>()
      let dropped = false
      for (const id of previous) {
        if (aliveIds.has(id)) next.add(id)
        else dropped = true
      }
      return dropped ? next : previous
    })
    setActiveId((previous) => (previous && files.some((file) => file.id === previous) ? previous : null))
  }, [files])

  // 场次被重新归组 / 删除后，避免 Select 停在一个已不存在的场次 id 上。
  useEffect(() => {
    if (filters.sessionId === ALL_VALUE) return
    if (sessions.some((session) => session.id === filters.sessionId)) return
    setFilters((previous) => ({ ...previous, sessionId: ALL_VALUE }))
  }, [sessions, filters.sessionId])

  // -------------------------------------------------------------------
  // 交互
  // -------------------------------------------------------------------
  const patchFilters = useCallback((patch: Partial<PhotoFilterState>): void => {
    setFilters((previous) => ({ ...previous, ...patch }))
  }, [])

  const resetFilters = useCallback((): void => {
    setFilters({ ...DEFAULT_PHOTO_FILTERS })
  }, [])

  const toggleChecked = useCallback((fileId: string): void => {
    setCheckedIds((previous) => {
      const next = new Set(previous)
      if (next.has(fileId)) next.delete(fileId)
      else next.add(fileId)
      return next
    })
  }, [])

  const selectAllFiltered = useCallback((): void => {
    setCheckedIds(new Set(filtered.map((file) => file.id)))
  }, [filtered])

  const clearSelection = useCallback((): void => {
    setCheckedIds(new Set())
  }, [])

  const openPicker = useCallback((fileId: string, compare?: string[]): void => {
    setReviewIds(filtered.map(file => file.id))
    setInitialCompare(compare)
    setPickerFileId(fileId)
  }, [filtered])

  // 退出选片台后重新取数：用户可能在里面改了选中 / 淘汰 / 备注，网格要跟着刷新。
  const closePicker = useCallback((): void => {
    setReviewIds(undefined)
    setClientOpen(false)
    setPickerFileId(null)
    void loadData(true)
  }, [loadData])

  /** 批量写状态：成功后按 id 集合局部更新，只弹一次提示。 */
  const applyBulk = useCallback(
    async (status: PickStatus): Promise<void> => {
      const ids = [...checkedIds]
      if (ids.length === 0) return
      setBatchLoading(status)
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
        message.success(
          `已将 ${result.data ?? ids.length} 张批量标记为${STATUS_META[status].label}`
        )
      } catch (error) {
        if (aliveRef.current) {
          message.error(error instanceof Error ? error.message : '批量标记失败')
        }
      } finally {
        if (aliveRef.current) setBatchLoading(null)
      }
    },
    [checkedIds]
  )

  /** 底部操作条单张打标：写本地轨，成功后就地更新这一张。 */
  const markActive = useCallback(
    async (status: PickStatus): Promise<void> => {
      if (!activeFile || markingStatus !== null) return
      const fileId = activeFile.id
      setMarkingStatus(status)
      try {
        const result = await api.picker.setPick(fileId, status)
        if (!aliveRef.current) return
        if (!result.ok) {
          message.error(result.error || '保存选片状态失败')
          return
        }
        setData((previous) =>
          previous
            ? {
                ...previous,
                files: previous.files.map((file) =>
                  file.id === fileId ? withLocalPick(file, status) : file
                )
              }
            : previous
        )
        message.success(
          status === 'unmarked' ? '已清除选片标记' : `已标记为${STATUS_META[status].label}`
        )
      } catch (error) {
        if (aliveRef.current) {
          message.error(error instanceof Error ? error.message : '保存选片状态失败')
        }
      } finally {
        if (aliveRef.current) setMarkingStatus(null)
      }
    },
    [activeFile, markingStatus]
  )

  /** 应用初筛：用户确认后才写淘汰，成功后关闭抽屉并局部刷新。 */
  const applyCull = useCallback(async (ids: string[]): Promise<void> => {
    if (ids.length === 0) return
    setCullApplying(true)
    try {
      const result = await api.picker.bulkPick(ids, 'rejected')
      if (!aliveRef.current) return
      if (!result.ok) {
        message.error(result.error || '应用初筛失败')
        return
      }
      const idSet = new Set(ids)
      setData((previous) =>
        previous
          ? {
              ...previous,
              files: previous.files.map((file) =>
                idSet.has(file.id) ? withLocalPick(file, 'rejected') : file
              )
            }
          : previous
      )
      setCullOpen(false)
      message.success(`初筛完成：${result.data ?? ids.length} 张已标记为淘汰`)
    } catch (error) {
      if (aliveRef.current) {
        message.error(error instanceof Error ? error.message : '应用初筛失败')
      }
    } finally {
      if (aliveRef.current) setCullApplying(false)
    }
  }, [])

  // -------------------------------------------------------------------
  // 右键菜单：打开 RAW / 文件标注 / 修改场次
  // -------------------------------------------------------------------
  /** 用主进程返回的 ProjectFile 就地替换列表里的同一张照片，避免重新拉取整个项目。 */
  const replaceFile = useCallback((next: ProjectFile): void => {
    setData((previous) => {
      if (!previous) return previous
      return {
        ...previous,
        files: previous.files.map((file) =>
          file.id === next.id
            ? {
                ...file,
                ...next,
                // 配对 RAW 信息由列表接口临时附带、不在数据库里，替换时保留，避免 RAW+JPG 徽标消失。
                companionFileId: next.companionFileId ?? file.companionFileId,
                companionExt: next.companionExt ?? file.companionExt
              }
            : file
        )
      }
    })
  }, [])

  /** 打开「用哪个软件打开 RAW」弹窗（设置 ask 或主进程返回 needsChoice 时）。 */
  const showRawChoice = useCallback((file: ProjectFile): void => {
    setRawFile(file)
    setRawRemember(false)
    setRawPending(null)
  }, [])

  const closeRawChoice = useCallback((): void => {
    if (rawBusy) return
    setRawFile(null)
    setRawRemember(false)
  }, [rawBusy])

  /** 统一处理 openRaw 的返回：needsChoice 转弹窗，成功 / 失败分别提示。 */
  const afterRawOpen = useCallback(
    (result: IpcResult<RawOpenResult>, file: ProjectFile, app: RawAppChoice): void => {
      if (!result.ok) {
        message.error(result.error || '打开 RAW 失败，请确认已安装对应软件')
        return
      }
      const data = result.data
      // 设置里是 ask 但渲染端没读到（例如设置刚被别处改过）：按主进程要求补弹选择框。
      if (data && !data.opened && data.needsChoice) {
        showRawChoice(file)
        return
      }
      if (data?.opened) {
        const used = data.openedWith ?? app
        message.success(
          `已用${RAW_APP_LABEL[used]}打开${data.rawName ? ` ${data.rawName}` : ' RAW'}`
        )
        return
      }
      message.error('打开 RAW 失败，请确认已安装对应软件')
    },
    [showRawChoice]
  )

  /**
   * 右键「打开 RAW 文件」：读设置里的 rawOpenApp（缺省 ask）。
   * photoshop / lightroom / default 直接打开；ask 弹窗让用户选，并可按需记住选择。
   */
  const openRaw = useCallback(
    async (file: ProjectFile): Promise<void> => {
      if (!hasRawOf(file)) {
        message.warning('这张照片没有配对 RAW')
        return
      }
      setRawBusy(true)
      try {
        const settingsResult = await api.settings.get()
        if (!aliveRef.current) return
        const saved: AppSettings['rawOpenApp'] = settingsResult.ok
          ? settingsResult.data?.rawOpenApp
          : undefined
        const app: 'ask' | RawAppChoice = saved ?? 'ask'
        if (app === 'ask') {
          showRawChoice(file)
          return
        }
        const result = await api.files.openRaw(file.id, app)
        if (!aliveRef.current) return
        afterRawOpen(result, file, app)
      } catch (error) {
        if (aliveRef.current) {
          message.error(error instanceof Error ? error.message : '打开 RAW 失败')
        }
      } finally {
        if (aliveRef.current) setRawBusy(false)
      }
    },
    [afterRawOpen, showRawChoice]
  )

  /** 弹窗里选择软件：打开成功后关闭弹窗；勾选「记住」时写回设置。 */
  const chooseRawApp = useCallback(
    async (choice: RawAppChoice): Promise<void> => {
      const file = rawFile
      if (!file || rawBusy) return
      setRawBusy(true)
      setRawPending(choice)
      try {
        const result = await api.files.openRaw(file.id, choice)
        if (!aliveRef.current) return
        if (!result.ok) {
          message.error(result.error || '打开 RAW 失败，请确认已安装对应软件')
          return
        }
        const data = result.data
        if (data && !data.opened && data.needsChoice) {
          // 主进程仍要求选择（例如设置被并发改回 ask）：保留弹窗让用户重试。
          message.warning('未能确定用哪个软件打开，请重试')
          return
        }
        if (!data?.opened) {
          message.error('打开 RAW 失败，请确认已安装对应软件')
          return
        }
        if (rawRemember) {
          const saved = await api.settings.save({ rawOpenApp: choice })
          if (!aliveRef.current) return
          if (!saved.ok) {
            message.warning(
              saved.error || '本次已打开成功，但没能记住选择（设置 → 通用可修改）'
            )
          }
        }
        message.success(
          `已用${RAW_APP_LABEL[choice]}打开${data.rawName ? ` ${data.rawName}` : ' RAW'}`
        )
        setRawFile(null)
        setRawRemember(false)
      } catch (error) {
        if (aliveRef.current) {
          message.error(error instanceof Error ? error.message : '打开 RAW 失败')
        }
      } finally {
        if (aliveRef.current) {
          setRawBusy(false)
          setRawPending(null)
        }
      }
    },
    [rawFile, rawBusy, rawRemember]
  )

  /** 打开「文件标注」弹窗：先按当前 labelIds 预勾选，再拉取标注定义。 */
  const openLabelEditor = useCallback(async (file: ProjectFile): Promise<void> => {
    setLabelFile(file)
    setLabelDraft([...file.labelIds])
    setLabelOptions([])
    setLabelLoading(true)
    try {
      const result = await api.labels.list()
      if (!aliveRef.current) return
      if (result.ok && result.data) setLabelOptions(result.data)
      else message.error(result.error || '加载标注列表失败')
    } catch (error) {
      if (aliveRef.current) {
        message.error(error instanceof Error ? error.message : '加载标注列表失败')
      }
    } finally {
      if (aliveRef.current) setLabelLoading(false)
    }
  }, [])

  const closeLabelEditor = useCallback((): void => {
    setLabelFile(null)
    setLabelOptions([])
    setLabelDraft([])
  }, [])

  /** 保存标注：用返回的 ProjectFile 替换，labelIds / isFinal 以数据库为准。 */
  const saveLabels = useCallback(async (): Promise<void> => {
    const file = labelFile
    if (!file || labelSaving) return
    setLabelSaving(true)
    try {
      const result = await api.files.setLabels(file.id, labelDraft)
      if (!aliveRef.current) return
      if (!result.ok || !result.data) {
        message.error(result.error || '保存文件标注失败')
        return
      }
      replaceFile(result.data)
      setLabelFile(null)
      message.success('文件标注已更新')
    } catch (error) {
      if (aliveRef.current) {
        message.error(error instanceof Error ? error.message : '保存文件标注失败')
      }
    } finally {
      if (aliveRef.current) setLabelSaving(false)
    }
  }, [labelFile, labelSaving, labelDraft, replaceFile])

  /** 打开「修改场次」弹窗：重新拉一次场次列表，保证刚在拍摄管理里新建的场次可选。 */
  const openSessionEditor = useCallback(
    async (file: ProjectFile): Promise<void> => {
      if (!projectId) return
      setSessionFile(file)
      setSessionDraft(file.sessionId ?? UNGROUPED)
      setSessionOptions([])
      setSessionLoading(true)
      try {
        const result = await api.sessions.list(projectId)
        if (!aliveRef.current) return
        if (result.ok && result.data) setSessionOptions(result.data)
        else message.error(result.error || '加载拍摄场次失败')
      } catch (error) {
        if (aliveRef.current) {
          message.error(error instanceof Error ? error.message : '加载拍摄场次失败')
        }
      } finally {
        if (aliveRef.current) setSessionLoading(false)
      }
    },
    [projectId]
  )

  const closeSessionEditor = useCallback((): void => {
    setSessionFile(null)
    setSessionOptions([])
    setSessionDraft(UNGROUPED)
  }, [])

  /** 保存场次：未分组传 null；成功后就地更新该文件并提示。 */
  const saveSession = useCallback(async (): Promise<void> => {
    const file = sessionFile
    if (!file || sessionSaving) return
    const nextSessionId = sessionDraft === UNGROUPED ? null : sessionDraft
    setSessionSaving(true)
    try {
      const result = await api.files.setSession(file.id, nextSessionId)
      if (!aliveRef.current) return
      if (!result.ok || !result.data) {
        message.error(result.error || '保存拍摄场次失败')
        return
      }
      replaceFile(result.data)
      setSessionFile(null)
      message.success(nextSessionId ? '拍摄场次已更新' : '已取消场次归组')
    } catch (error) {
      if (aliveRef.current) {
        message.error(error instanceof Error ? error.message : '保存拍摄场次失败')
      }
    } finally {
      if (aliveRef.current) setSessionSaving(false)
    }
  }, [sessionFile, sessionSaving, sessionDraft, replaceFile])

  // 传给 PhotoGrid 的回调必须引用稳定：PhotoCard 是 memo，缩略图逐张到达时不能因为
  // 新函数引用把 60 张卡片全部重绘。
  const handleOpenRaw = useCallback(
    (file: ProjectFile): void => {
      void openRaw(file)
    },
    [openRaw]
  )

  const handleEditLabels = useCallback(
    (file: ProjectFile): void => {
      void openLabelEditor(file)
    },
    [openLabelEditor]
  )

  const handleEditSession = useCallback(
    (file: ProjectFile): void => {
      void openSessionEditor(file)
    },
    [openSessionEditor]
  )

  if (!projectId) {
    return <Empty style={{ marginTop: 80 }} description="请先在顶部选择项目" />
  }

  if (clientOpen) return <PickerStage projectId={projectId} scopeIds={reviewIds} onExit={closePicker} />

  const emptyDescription =
    files.length === 0
      ? '当前项目还没有照片，点击「导入」或直接拖入照片和文件夹'
      : '没有符合筛选条件的照片'

  return (
    <div className="photo-manager">
      <div className="photo-header">
        <div className="photo-header-main">
          <div className="photo-header-title">
            <Title level={4}>图片管理</Title>
            <Text strong className="photo-header-project">
              {projectName || '当前项目'}
            </Text>
            <Text type="secondary" className="photo-header-sub">
              共 {files.length} 张 · 终选入选 {selectedCount} 张
              {analysis && ` · 后台分析 ${analysis.analyzed + analysis.skipped + analysis.failed}/${analysis.total}`}
            </Text>
          </div>
          <Space wrap>
            {tab === 'images' && <>
              <Button type="primary" disabled={!filtered.length} onClick={() => openPicker(activeFile?.id ?? filtered[0].id)}>
                进入选片台（{filtered.length} 张）
              </Button>
              <Button onClick={() => {
                setReviewIds(checkedIds.size ? [...checkedIds] : filtered.map(file => file.id))
                setClientOpen(true)
              }}>客户选片（{checkedIds.size || filtered.length} 张）</Button>
              <Select aria-label="精修进度" value={stage} onChange={stageTo} style={{width:142}}
                options={['全部进度','未修图','已存工程','已出片','需复核','返修','已交付'].map(value=>({value,label:value+' · '+(value==='全部进度'?files:files.filter(f=>(f.finishStage||'未修图')===value)).length}))}/>
              <Segmented aria-label="网格预览版本" value={finished?'精修':'原片'} options={['原片','精修']} onChange={v=>showFinished(v==='精修')}/>
              {activeFile?.retouch&&<Select aria-label="修改当前照片精修进度" title={activeFile.name} value={activeFile.finishStage} options={['返修','已交付','恢复'].map(value=>({value,label:value,disabled:value==='已交付'&&!activeFile.finishId}))}
                onChange={async v=>{const r=await api.picker.retouchStage(projectId,activeFile.retouch!.source,v);if(!r.ok)message.error(r.error);else void loadData(true)}}/>}
              <RetouchButton rows={filtered} disabled={loading || scanning} />
              <CategoryPlanButton key={projectId} projectId={projectId} onApplied={() => {
                patchFilters({ categoryId: ALL_VALUE })
                void loadData(true)
              }} />
            </>}
            <Segmented
              value={tab}
              options={TAB_OPTIONS}
              onChange={(value) => {
                const next = value as PhotoTab
                setTab(next)
                if (next === 'images') void loadData(true)
              }}
            />
          </Space>
        </div>
      </div>

      {tab === 'sessions' ? (
        <SessionManager projectId={projectId} />
      ) : (
        <>
          <PhotoFilterBar
            files={files}
            categories={data?.categories ?? []}
            sessions={sessions}
            filters={filters}
            matchedCount={filtered.length}
            loading={loading || scanning}
            onChange={patchFilters}
            onReset={resetFilters}
            onRefresh={() => void scanChanges()}
          />
          {allCheckedIds.size > checkedIds.size && (
            <Space>
              <Text type="secondary">另有 {allCheckedIds.size - checkedIds.size} 张在筛选外，不参与批量操作</Text>
              <Button size="small" onClick={resetFilters}>清除筛选查看勾选</Button>
              <Button size="small" onClick={() => setCheckedIds(new Set())}>清空全部勾选</Button>
            </Space>
          )}

          {loadError && !data ? (
            <Alert
              type="error"
              showIcon
              message="加载图片数据失败"
              description={loadError}
              action={
                <Button size="small" onClick={() => void loadData()}>
                  重试
                </Button>
              }
            />
          ) : loading && !data ? (
            <Card size="small">
              <Skeleton active paragraph={{ rows: 10 }} />
            </Card>
          ) : (
            <PhotoGrid finished={finished}
              files={filtered}
              filterKey={filterKey}
              emptyDescription={emptyDescription}
              hasActiveFilters={hasActiveFilters}
              burstSizes={burstSizes}
              thumbs={thumbs}
              activeId={activeId}
              activeFile={activeFile}
              checkedIds={checkedIds}
              batchLoading={batchLoading}
              markingStatus={markingStatus}
              cullCount={cullItems.length}
              onRequestThumb={requestThumb}
              onActivate={setActiveId}
              onOpen={openPicker}
              onToggleCheck={toggleChecked}
              onOpenRaw={handleOpenRaw}
              onEditLabels={handleEditLabels}
              onEditSession={handleEditSession}
              onSelectAll={selectAllFiltered}
              onClearSelection={clearSelection}
              onBatch={(status) => void applyBulk(status)}
              onMarkActive={(status) => void markActive(status)}
              onOpenCull={() => setCullOpen(true)}
              onResetFilters={resetFilters}
            />
          )}
        </>
      )}

      <InitialCullDrawer
        open={cullOpen}
        items={cullItems}
        thumbs={thumbs}
        applying={cullApplying}
        onRequestThumb={requestThumb}
        onClose={() => setCullOpen(false)}
        onApply={(ids) => void applyCull(ids)}
      />

      {/* 打开 RAW：设置是 ask（或主进程返回 needsChoice）时才出现 */}
      <Modal
        open={rawFile !== null}
        title="用哪个软件打开 RAW？"
        maskClosable={!rawBusy}
        closable={!rawBusy}
        keyboard={!rawBusy}
        destroyOnHidden
        onCancel={closeRawChoice}
        footer={[
          <Button
            key="photoshop"
            type="primary"
            disabled={rawBusy && rawPending !== 'photoshop'}
            loading={rawPending === 'photoshop'}
            onClick={() => void chooseRawApp('photoshop')}
          >
            Photoshop
          </Button>,
          <Button
            key="lightroom"
            disabled={rawBusy && rawPending !== 'lightroom'}
            loading={rawPending === 'lightroom'}
            onClick={() => void chooseRawApp('lightroom')}
          >
            Lightroom
          </Button>,
          <Button
            key="default"
            disabled={rawBusy && rawPending !== 'default'}
            loading={rawPending === 'default'}
            onClick={() => void chooseRawApp('default')}
          >
            系统默认程序
          </Button>,
          <Button key="cancel" disabled={rawBusy} onClick={closeRawChoice}>
            取消
          </Button>
        ]}
      >
        {rawFile && (
          <div className="photo-raw-choice">
            <div className="photo-raw-target">
              目标 RAW：<Text strong>{rawFileNameOf(rawFile)}</Text>
            </div>
            <Text type="secondary" className="photo-raw-desc">
              {rawFile.companionFileId
                ? `「${rawFile.name}」配有同名的 RAW 原片，请选择用哪个软件打开。`
                : '这是 RAW 原片，请选择用哪个软件打开。'}
            </Text>
            <Checkbox
              checked={rawRemember}
              onChange={(event) => setRawRemember(event.target.checked)}
            >
              记住此选择（设置 → 通用可修改）
            </Checkbox>
          </div>
        )}
      </Modal>

      {/* 文件标注：直接按当前 labelIds 预勾选，保存后局部替换该文件 */}
      <Modal
        open={labelFile !== null}
        title="文件标注"
        okText="保存"
        cancelText="取消"
        confirmLoading={labelSaving}
        maskClosable={!labelSaving}
        closable={!labelSaving}
        keyboard={!labelSaving}
        destroyOnHidden
        onCancel={closeLabelEditor}
        onOk={() => void saveLabels()}
      >
        {labelFile && (
          <div className="photo-modal-form">
            <Text type="secondary" className="photo-modal-file">
              {labelFile.name}
            </Text>
            {labelLoading ? (
              <Skeleton active title={false} paragraph={{ rows: 3 }} />
            ) : labelOptions.length === 0 ? (
              <Text type="secondary">还没有可用的标注定义，请先在设置里添加标注。</Text>
            ) : (
              <Checkbox.Group
                className="photo-label-group"
                value={labelDraft}
                onChange={(ids: string[]) => setLabelDraft(ids)}
              >
                {labelOptions.map((label) => (
                  <Checkbox key={label.id} value={label.id} className="photo-label-item">
                    <span className="photo-label-dot" style={{ background: label.color }} />
                    {label.name}
                  </Checkbox>
                ))}
              </Checkbox.Group>
            )}
            <Text type="secondary" className="photo-modal-hint">
              勾选结果会替换这张照片当前的标注；标注定义本身不会被删除。
            </Text>
          </div>
        )}
      </Modal>

      {/* 修改场次：未分组保存为 null */}
      <Modal
        open={sessionFile !== null}
        title="修改场次"
        okText="保存"
        cancelText="取消"
        confirmLoading={sessionSaving}
        maskClosable={!sessionSaving}
        closable={!sessionSaving}
        keyboard={!sessionSaving}
        destroyOnHidden
        onCancel={closeSessionEditor}
        onOk={() => void saveSession()}
      >
        {sessionFile && (
          <div className="photo-modal-form">
            <Text type="secondary" className="photo-modal-file">
              {sessionFile.name}
            </Text>
            <div className="photo-modal-row">
              <Text>当前场次：</Text>
              <Text strong>{sessionLoading ? '加载中…' : editingSessionName}</Text>
            </div>
            <Select
              className="photo-session-select"
              value={sessionDraft}
              options={sessionSelectOptions}
              onChange={(value: string) => setSessionDraft(value)}
              loading={sessionLoading}
              showSearch
              optionFilterProp="label"
              placeholder="选择拍摄场次"
              notFoundContent="还没有场次，可在「拍摄管理」里重建场次"
            />
            <Text type="secondary" className="photo-modal-hint">
              选择「未分组」会把这张照片从当前场次里移出。
            </Text>
          </div>
        )}
      </Modal>

      {pickerFileId && (
        <FullscreenPicker
          projectId={projectId}
          initialFileId={pickerFileId}
          scopeIds={reviewIds}
          initialCompareIds={initialCompare}
          onExit={closePicker}
        />
      )}
    </div>
  )
}
