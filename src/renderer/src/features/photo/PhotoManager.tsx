// 2026-12-03 · 1.0.0 摄影版统一「图片管理」：合并原「文件库 / 选片台 / 拍摄管理」，提供筛选、批量打标、初筛建议与页内全屏选片。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Alert, Button, Card, Empty, Segmented, Skeleton, Typography, message } from 'antd'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import type { PickEntry, PickerData, PickStatus, ProjectFile } from '@shared/types'
import PickerStage from '@/features/picker/PickerStage'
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

  const [data, setData] = useState<PickerData | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [tab, setTab] = useState<PhotoTab>('images')
  const [filters, setFilters] = useState<PhotoFilterState>({ ...DEFAULT_PHOTO_FILTERS })

  /** 单击高亮的照片 id（卡片描边 + 底部操作条）。 */
  const [activeId, setActiveId] = useState<string | null>(null)
  /** 复选框批量选择（与选片状态是两件事）。 */
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set())
  const [batchLoading, setBatchLoading] = useState<PickStatus | null>(null)
  const [markingStatus, setMarkingStatus] = useState<PickStatus | null>(null)

  const [cullOpen, setCullOpen] = useState(false)
  const [cullApplying, setCullApplying] = useState(false)

  /** 非空时在页面内渲染全屏选片台覆盖层。 */
  const [pickerFileId, setPickerFileId] = useState<string | null>(null)

  /** 缩略图缓存：网格与初筛抽屉共用同一份（fileId → dataUrl）。 */
  const [thumbs, setThumbs] = useState<Record<string, string>>({})

  const aliveRef = useRef(true)
  const loadSeqRef = useRef(0)
  /** 项目代次：切换项目后丢弃旧项目仍在途的缩略图结果。 */
  const thumbEpochRef = useRef(0)

  const thumbQueueRef = useRef<string[]>([])
  const thumbInflightRef = useRef<Set<string>>(new Set())
  const thumbCacheRef = useRef<Map<string, string>>(new Map())
  const thumbRunningRef = useRef(0)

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
              setThumbs((previous) => (previous[fileId] ? previous : { ...previous, [fileId]: url }))
            }
          })
          .catch(() => undefined)
          .finally(() => {
            thumbRunningRef.current -= 1
            thumbInflightRef.current.delete(fileId)
            // 旧项目的在途请求结束时也要继续泵：切换项目后队列已清空，
            // 这里只处理新项目队列（每次请求出队时才读取当前 epoch）。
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
    setThumbs({})
    thumbCacheRef.current.clear()
    thumbQueueRef.current = []
    thumbInflightRef.current.clear()
    void loadData()
  }, [loadData])

  // 全屏选片期间锁住背景滚动；PickerStage 自己处理 Esc / 全屏预览，这里不注册任何键盘监听。
  useEffect(() => {
    if (!pickerFileId) return
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previous
    }
  }, [pickerFileId])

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

  const filtered = useMemo(() => {
    const keyword = filters.search.trim().toLowerCase()
    return files.filter((file) => {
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
  }, [files, filters, burstSizes])

  /**
   * 筛选指纹：网格只在这个值变化时回到第一批，批量打标不会打断滚动位置。
   * 带上项目 id，切换项目后可见批次从 60 张重新开始，避免沿用上一个项目的滚动深度。
   */
  const filterKey = `${projectId ?? ''}|${filters.sessionId}|${filters.status}|${filters.search}|${filters.camera}|${filters.lens}|${filters.focal}|${filters.quick}`

  const hasActiveFilters =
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

  /** 初筛建议：排除已经是「淘汰」的照片，其余按三条阈值列出。 */
  const cullItems = useMemo<CullSuggestion[]>(() => {
    const items: CullSuggestion[] = []
    for (const file of files) {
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
  }, [files])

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

  const openPicker = useCallback((fileId: string): void => {
    setPickerFileId(fileId)
  }, [])

  // 退出选片台后重新取数：用户可能在里面改了选中 / 淘汰 / 备注，网格要跟着刷新。
  const closePicker = useCallback((): void => {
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

  if (!projectId) {
    return <Empty style={{ marginTop: 80 }} description="请先在顶部选择项目" />
  }

  const emptyDescription =
    files.length === 0
      ? '当前项目还没有照片，请把原片放入「原片」目录后重新扫描项目'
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
              共 {files.length} 张 · 已选 {selectedCount} 张
            </Text>
          </div>
          <Segmented
            value={tab}
            options={TAB_OPTIONS}
            onChange={(value) => {
              const next = value as PhotoTab
              setTab(next)
              // 拍摄管理里可能重新归组了场次，切回图片页时静默刷新一次，保持两页一致。
              if (next === 'images') void loadData(true)
            }}
          />
        </div>
        <Text type="secondary" className="photo-header-hint">
          原「文件库 / 选片台 / 拍摄管理」已合并到此页：浏览与筛选原片、双击进入选片台打标，
          切到「拍摄管理」维护场次与拍摄参数。
        </Text>
      </div>

      {tab === 'sessions' ? (
        <SessionManager projectId={projectId} />
      ) : (
        <>
          <PhotoFilterBar
            files={files}
            sessions={sessions}
            filters={filters}
            matchedCount={filtered.length}
            loading={loading}
            onChange={patchFilters}
            onReset={resetFilters}
            onRefresh={() => void loadData()}
          />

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
            <PhotoGrid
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

      {pickerFileId && createPortal((
        <div
          data-photo-picker-overlay
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 1500,
            background: '#ffffff',
            overflow: 'auto',
            padding: 16
          }}
        >
          <PickerStage
            projectId={projectId}
            initialFileId={pickerFileId}
            onExit={closePicker}
          />
        </div>
      ), document.body)}
    </div>
  )
}
