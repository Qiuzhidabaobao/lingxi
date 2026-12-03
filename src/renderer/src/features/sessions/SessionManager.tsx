// 2026-12-03 · 1.0.0 摄影版拍摄场次管理：项目统计、按目录 + 拍摄日期重新归组、场次改名与按场次浏览照片、拍摄参数分布。
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Col,
  Empty,
  Input,
  Popconfirm,
  Row,
  Skeleton,
  Space,
  Statistic,
  Table,
  Tag,
  Tooltip,
  Typography,
  message
} from 'antd'
import {
  CameraOutlined,
  PictureOutlined,
  ReloadOutlined,
  SaveOutlined,
  SyncOutlined
} from '@ant-design/icons'
import type { TableColumnsType } from 'antd'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import type { PhotoSession, PhotoStatBucket, PhotoStats, ProjectFile } from '@shared/types'
import './SessionManager.css'

const { Text } = Typography

/** 照片网格每批渲染 / 请求缩略图的数量。 */
const PAGE_STEP = 60
const THUMB_SIZE = 240
const THUMB_CONCURRENCY = 4

type StatKey = 'byFocal' | 'byAperture' | 'byCamera' | 'byLens'

interface ParamSection {
  key: StatKey
  title: string
  format: (raw: string) => string
}

const PARAM_SECTIONS: ParamSection[] = [
  {
    key: 'byFocal',
    title: '焦段分布',
    format: (raw) => (/mm$/i.test(raw) ? raw : `${raw}mm`)
  },
  {
    key: 'byAperture',
    title: '光圈分布',
    format: (raw) => (/^f\//i.test(raw) ? raw : `f/${raw}`)
  },
  { key: 'byCamera', title: '机身分布', format: (raw) => raw },
  { key: 'byLens', title: '镜头分布', format: (raw) => raw }
]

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

function formatRange(startAt?: number, endAt?: number): string {
  if (!startAt && !endAt) return '—'
  return `${formatTime(startAt)} ~ ${formatTime(endAt)}`
}

function dirLabelOf(session: PhotoSession): string {
  if (session.folder) return session.folder
  if (session.sourceFolders && session.sourceFolders.length > 0) {
    return session.sourceFolders.join('、')
  }
  return '—'
}

// ---------------------------------------------------------------------
// 照片卡片
// ---------------------------------------------------------------------

interface SessionPhotoCardProps {
  file: ProjectFile
  thumb?: string
}

const SessionPhotoCard = memo(function SessionPhotoCard({
  file,
  thumb
}: SessionPhotoCardProps): JSX.Element {
  return (
    <div className="session-photo" title={file.name}>
      <div className="session-photo-thumb">
        {thumb ? (
          <img src={thumb} alt={file.name} draggable={false} loading="lazy" />
        ) : (
          <PictureOutlined />
        )}
      </div>
      <div className="session-photo-name">{file.name}</div>
    </div>
  )
})

// ---------------------------------------------------------------------
// 场次管理主组件
// ---------------------------------------------------------------------

export interface SessionManagerProps {
  /** 可选：不传时回退到全局当前项目，方便菜单注册表统一渲染。 */
  projectId?: string | null
}

export default function SessionManager({
  projectId: projectIdProp
}: SessionManagerProps): JSX.Element {
  const storeProjectId = useAppStore((state) => state.currentProjectId)
  const projectId = projectIdProp ?? storeProjectId

  const [stats, setStats] = useState<PhotoStats | null>(null)
  const [sessions, setSessions] = useState<PhotoSession[]>([])
  const [files, setFiles] = useState<ProjectFile[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [nameDrafts, setNameDrafts] = useState<Record<string, string>>({})
  const [savingNameId, setSavingNameId] = useState<string | null>(null)
  const [rebuilding, setRebuilding] = useState(false)

  /** null = 展示全部照片；点场次行后只显示该场次。 */
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [visibleCount, setVisibleCount] = useState(PAGE_STEP)
  const [thumbs, setThumbs] = useState<Record<string, string>>({})

  const aliveRef = useRef(true)
  const loadSeqRef = useRef(0)
  const loadMoreRef = useRef<HTMLDivElement | null>(null)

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

  // 切换项目：清空上一次的统计 / 场次 / 缩略图，避免跨项目串数据。
  useEffect(() => {
    setStats(null)
    setSessions([])
    setFiles([])
    setLoading(true)
    setLoadError(null)
    setNameDrafts({})
    setActiveSessionId(null)
    setVisibleCount(PAGE_STEP)
    setThumbs({})
    thumbCacheRef.current.clear()
    thumbQueueRef.current = []
    thumbInflightRef.current.clear()
  }, [projectId])

  const loadAll = useCallback(
    async (silent = false): Promise<void> => {
      if (!projectId) return
      const seq = loadSeqRef.current + 1
      loadSeqRef.current = seq
      if (!silent) {
        setLoading(true)
        setLoadError(null)
      }
      try {
        const [statsResult, sessionsResult, filesResult] = await Promise.all([
          api.photo.stats(projectId),
          api.sessions.list(projectId),
          api.files.list({ projectId })
        ])
        if (!aliveRef.current || seq !== loadSeqRef.current) return
        const errors: string[] = []
        if (statsResult.ok && statsResult.data) setStats(statsResult.data)
        else errors.push(statsResult.error || '拍摄参数统计加载失败')
        if (sessionsResult.ok && sessionsResult.data) setSessions(sessionsResult.data)
        else errors.push(sessionsResult.error || '场次列表加载失败')
        if (filesResult.ok && filesResult.data) setFiles(filesResult.data)
        else errors.push(filesResult.error || '照片列表加载失败')
        setLoadError(errors.length > 0 ? errors.join('；') : null)
        if (errors.length > 0) message.error(errors[0])
      } catch (error) {
        if (!aliveRef.current || seq !== loadSeqRef.current) return
        const text = error instanceof Error ? error.message : '加载拍摄数据失败'
        setLoadError(text)
        message.error(text)
      } finally {
        if (aliveRef.current && seq === loadSeqRef.current) setLoading(false)
      }
    },
    [projectId]
  )

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  // -------------------------------------------------------------------
  // 缩略图加载队列（并发 4，卸载后丢弃结果）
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

  // -------------------------------------------------------------------
  // 派生数据
  // -------------------------------------------------------------------
  const sessionCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const file of files) {
      if (!file.sessionId) continue
      counts.set(file.sessionId, (counts.get(file.sessionId) ?? 0) + 1)
    }
    return counts
  }, [files])

  const activeFiles = useMemo(() => {
    if (!activeSessionId) return files
    return files.filter((file) => file.sessionId === activeSessionId)
  }, [files, activeSessionId])

  const visiblePhotos = useMemo(
    () => activeFiles.slice(0, visibleCount),
    [activeFiles, visibleCount]
  )

  const activeSession = useMemo(
    () => (activeSessionId ? sessions.find((session) => session.id === activeSessionId) ?? null : null),
    [activeSessionId, sessions]
  )

  const withExifCount = stats?.withExif ?? 0
  const totalCount = stats?.total ?? files.length

  useEffect(() => {
    setVisibleCount(PAGE_STEP)
  }, [activeSessionId])

  // 选中的场次被重新归组删除后，回到全部照片。
  useEffect(() => {
    if (activeSessionId && !sessions.some((session) => session.id === activeSessionId)) {
      setActiveSessionId(null)
    }
  }, [sessions, activeSessionId])

  useEffect(() => {
    for (const file of visiblePhotos) requestThumb(file.id)
  }, [visiblePhotos, requestThumb])

  // 滚动到照片网格底部时自动追加一批。
  useEffect(() => {
    const element = loadMoreRef.current
    if (!element || activeFiles.length === 0) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        setVisibleCount((previous) => Math.min(activeFiles.length, previous + PAGE_STEP))
      },
      { rootMargin: '500px' }
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [activeFiles.length, visibleCount])

  const saveName = useCallback(
    async (session: PhotoSession): Promise<void> => {
      const draft = nameDrafts[session.id]
      if (draft === undefined) return
      const name = draft.trim()
      if (!name) {
        message.warning('场次名称不能为空')
        return
      }
      if (name === session.name) return
      setSavingNameId(session.id)
      try {
        const result = await api.sessions.update(session.id, { name })
        if (!aliveRef.current) return
        if (result.ok && result.data) {
          const updated = result.data
          setSessions((previous) =>
            previous.map((item) => (item.id === session.id ? updated : item))
          )
          setNameDrafts((previous) => {
            const next = { ...previous }
            delete next[session.id]
            return next
          })
          message.success('场次名称已更新')
        } else {
          message.error(result.error || '保存场次名称失败')
        }
      } catch (error) {
        if (aliveRef.current) {
          message.error(error instanceof Error ? error.message : '保存场次名称失败')
        }
      } finally {
        if (aliveRef.current) setSavingNameId(null)
      }
    },
    [nameDrafts]
  )

  const rebuildSessions = async (): Promise<void> => {
    if (!projectId || rebuilding) return
    setRebuilding(true)
    try {
      const result = await api.sessions.rebuild(projectId)
      if (!aliveRef.current) return
      if (result.ok && result.data) {
        setSessions(result.data)
        setActiveSessionId(null)
        setVisibleCount(PAGE_STEP)
        await loadAll(true)
        if (aliveRef.current) message.success(`已重新归组 ${result.data.length} 个场次`)
      } else {
        message.error(result.error || '重新归组场次失败')
      }
    } catch (error) {
      if (aliveRef.current) {
        message.error(error instanceof Error ? error.message : '重新归组场次失败')
      }
    } finally {
      if (aliveRef.current) setRebuilding(false)
    }
  }

  const columns: TableColumnsType<PhotoSession> = [
    {
      title: '场次名称',
      dataIndex: 'name',
      width: 260,
      render: (_value, session) => (
        <div className="session-name-cell" onClick={(event) => event.stopPropagation()}>
          <Input
            size="small"
            maxLength={60}
            value={nameDrafts[session.id] ?? session.name}
            disabled={savingNameId === session.id}
            onChange={(event) =>
              setNameDrafts((previous) => ({ ...previous, [session.id]: event.target.value }))
            }
            onPressEnter={() => void saveName(session)}
          />
          <Button
            size="small"
            type="text"
            icon={<SaveOutlined />}
            title="保存场次名称"
            loading={savingNameId === session.id}
            disabled={
              (nameDrafts[session.id] ?? session.name).trim() === session.name ||
              (nameDrafts[session.id] ?? '').trim().length === 0
            }
            onClick={() => void saveName(session)}
          />
        </div>
      )
    },
    {
      title: '时间范围',
      dataIndex: 'startAt',
      width: 250,
      render: (_value, session) => (
        <Text style={{ fontSize: 12 }}>{formatRange(session.startAt, session.endAt)}</Text>
      )
    },
    {
      title: '照片数',
      dataIndex: 'id',
      width: 88,
      render: (_value, session) => (
        <Tag color="blue" style={{ marginInlineEnd: 0 }}>
          {sessionCounts.get(session.id) ?? 0} 张
        </Tag>
      )
    },
    {
      title: '目录',
      dataIndex: 'folder',
      render: (_value, session) => {
        const label = dirLabelOf(session)
        return (
          <Tooltip title={label}>
            <Text type="secondary" style={{ fontSize: 12 }} ellipsis>
              {label}
            </Text>
          </Tooltip>
        )
      }
    }
  ]

  if (!projectId) {
    return <Empty style={{ marginTop: 80 }} description="请先在顶部选择项目" />
  }

  return (
    <div className="session-manager">
      <Alert
        type="info"
        showIcon
        message="摄影项目建议把原片统一放在「原片」目录"
        description="扫描后会自动按「所在目录 + EXIF 拍摄日期」归组场次；换机位 / 换卡拍摄的素材放在同一场次目录下即可合并。归组不准时可随时点「重新归组场次」。"
      />

      <div className="session-toolbar">
        <Row gutter={12} className="session-stats">
          <Col xs={12} md={8}>
            <Card size="small" className="session-stat-card">
              <Statistic
                title="总照片"
                value={totalCount}
                prefix={<PictureOutlined />}
                suffix="张"
              />
            </Card>
          </Col>
          <Col xs={12} md={8}>
            <Card size="small" className="session-stat-card">
              <Statistic
                title="有 EXIF"
                value={withExifCount}
                prefix={<CameraOutlined />}
                suffix={totalCount > 0 ? ` / ${totalCount}` : ''}
              />
            </Card>
          </Col>
          <Col xs={24} md={8}>
            <Card size="small" className="session-stat-card">
              <Statistic title="拍摄场次" value={sessions.length} suffix="个" />
            </Card>
          </Col>
        </Row>

        <Space wrap size={8}>
          <Popconfirm
            title="重新归组场次？"
            description="将按「所在目录 + EXIF 拍摄日期」重新拆分 / 合并场次，手动改过的场次名称可能被重置；照片与选片状态不受影响。"
            okText="重新归组"
            cancelText="取消"
            onConfirm={() => void rebuildSessions()}
          >
            <Button icon={<SyncOutlined />} loading={rebuilding}>
              重新归组场次
            </Button>
          </Popconfirm>
          <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void loadAll()}>
            刷新
          </Button>
        </Space>
      </div>

      {loadError && files.length === 0 ? (
        <Alert
          type="error"
          showIcon
          message="加载拍摄数据失败"
          description={loadError}
          action={
            <Button size="small" onClick={() => void loadAll()}>
              重试
            </Button>
          }
        />
      ) : null}

      {loading && sessions.length === 0 && files.length === 0 ? (
        <Card size="small">
          <Skeleton active paragraph={{ rows: 6 }} />
        </Card>
      ) : (
        <>
          <Card
            size="small"
            title={`拍摄场次（${sessions.length}）`}
            extra={
              <Text type="secondary" style={{ fontSize: 12 }}>
                点击场次行可筛选下方照片
              </Text>
            }
          >
            <Table<PhotoSession>
              rowKey="id"
              size="small"
              loading={loading}
              columns={columns}
              dataSource={sessions}
              pagination={false}
              scroll={{ x: 820 }}
              rowClassName={(session) =>
                session.id === activeSessionId ? 'session-row-active' : ''
              }
              onRow={(session) => ({
                onClick: () => setActiveSessionId(session.id)
              })}
              locale={{
                emptyText: (
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description="还没有识别到场次；请把原片放到「原片」目录并重新扫描项目"
                  />
                )
              }}
            />
          </Card>

          <Card
            size="small"
            title={
              <Space size={8}>
                <CameraOutlined />
                <span>{activeSession ? `场次照片 · ${activeSession.name}` : '全部照片'}</span>
                <Tag style={{ marginInlineEnd: 0 }}>{activeFiles.length} 张</Tag>
              </Space>
            }
            extra={
              activeSessionId ? (
                <Button size="small" onClick={() => setActiveSessionId(null)}>
                  查看全部
                </Button>
              ) : (
                <Text type="secondary" style={{ fontSize: 12 }}>
                  按批加载缩略图
                </Text>
              )
            }
          >
            {activeFiles.length === 0 ? (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  activeSessionId ? '该场次还没有照片' : '当前项目还没有照片，请先在文件库扫描项目'
                }
              />
            ) : (
              <>
                <div className="session-photo-grid">
                  {visiblePhotos.map((file) => (
                    <SessionPhotoCard key={file.id} file={file} thumb={thumbs[file.id]} />
                  ))}
                </div>
                <div className="session-loadmore" ref={loadMoreRef}>
                  {visibleCount < activeFiles.length ? (
                    <Button
                      size="small"
                      onClick={() =>
                        setVisibleCount((previous) =>
                          Math.min(activeFiles.length, previous + PAGE_STEP)
                        )
                      }
                    >
                      加载更多（已显示 {visiblePhotos.length} / {activeFiles.length}）
                    </Button>
                  ) : (
                    <Text type="secondary">已显示全部 {activeFiles.length} 张</Text>
                  )}
                </div>
              </>
            )}
          </Card>

          <Card size="small" title="拍摄参数统计">
            <Row gutter={[12, 12]}>
              {PARAM_SECTIONS.map((section) => {
                const buckets: PhotoStatBucket[] = [...(stats?.[section.key] ?? [])].sort(
                  (left, right) => right.count - left.count
                )
                return (
                  <Col xs={24} md={12} xl={6} key={section.key}>
                    <div className="session-param-card">
                      <div className="session-param-title">{section.title}</div>
                      {buckets.length === 0 ? (
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          暂无 EXIF 数据
                        </Text>
                      ) : (
                        <div className="session-param-tags">
                          {buckets.slice(0, 20).map((bucket) => (
                            <span className="session-param-tag" key={bucket.key}>
                              <span className="session-param-tag-key" title={bucket.key}>
                                {section.format(bucket.key)}
                              </span>
                              <span className="session-param-tag-count">{bucket.count}</span>
                            </span>
                          ))}
                          {buckets.length > 20 && (
                            <span className="session-param-more">+{buckets.length - 20}</span>
                          )}
                        </div>
                      )}
                    </div>
                  </Col>
                )
              })}
            </Row>
          </Card>
        </>
      )}
    </div>
  )
}
