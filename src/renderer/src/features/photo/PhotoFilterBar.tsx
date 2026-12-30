// 2026-12-03 · 1.0.0 图片管理筛选条：场次 / 四态 / 文件名 / 机身 / 镜头 / 焦段（与主进程同分桶）/ 快速质量筛选。
import { useMemo } from 'react'
import { Button, Card, Input, Segmented, Select, Space, Typography } from 'antd'
import { ClearOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import type { Category, PhotoSession, PickStatus, ProjectFile } from '@shared/types'
import { ImportButton } from '../files/ImportButton'
import { cameraLabelOf } from './PhotoGrid'

const { Text } = Typography

/** 下拉里「不过滤」的哨兵值。 */
export const ALL_VALUE = '__all__'

export type StatusFilter = 'all' | PickStatus

/** 快速质量筛选：单选取值（全部 / 清晰度低 / 过曝 / 欠曝 / 有连拍组）。 */
export type QuickFilter = 'all' | 'lowSharpness' | 'overexposed' | 'underexposed' | 'burst'

/** 「图片」页的全部筛选条件；项目切换时 Reset 回 DEFAULT_PHOTO_FILTERS。 */
export interface PhotoFilterState {
  categoryId: string
  sessionId: string
  status: StatusFilter
  search: string
  camera: string
  lens: string
  focal: string
  quick: QuickFilter
}

export const DEFAULT_PHOTO_FILTERS: PhotoFilterState = {
  categoryId: ALL_VALUE,
  sessionId: ALL_VALUE,
  status: 'all',
  search: '',
  camera: ALL_VALUE,
  lens: ALL_VALUE,
  focal: ALL_VALUE,
  quick: 'all'
}

/** 焦段分桶：与主进程 src/main/photo/index.ts 的 FOCAL_BUCKETS 完全一致（左闭右闭）。 */
export const FOCAL_BUCKETS = [
  '≤24mm',
  '25–35mm',
  '36–50mm',
  '51–85mm',
  '86–135mm',
  '>135mm'
] as const

export type FocalBucket = (typeof FOCAL_BUCKETS)[number]

/** 焦距（mm）→ 焦段桶；缺失 / 非法值返回 null。 */
export function focalBucketOf(focalLength?: number): FocalBucket | null {
  if (typeof focalLength !== 'number' || !Number.isFinite(focalLength) || focalLength <= 0) {
    return null
  }
  if (focalLength <= 24) return FOCAL_BUCKETS[0]
  if (focalLength <= 35) return FOCAL_BUCKETS[1]
  if (focalLength <= 50) return FOCAL_BUCKETS[2]
  if (focalLength <= 85) return FOCAL_BUCKETS[3]
  if (focalLength <= 135) return FOCAL_BUCKETS[4]
  return FOCAL_BUCKETS[5]
}

const STATUS_FILTER_OPTIONS: Array<{ label: string; value: StatusFilter }> = [
  { label: '全部', value: 'all' },
  { label: '未标', value: 'unmarked' },
  { label: '选中', value: 'selected' },
  { label: '备选', value: 'backup' },
  { label: '淘汰', value: 'rejected' }
]

const QUICK_FILTER_OPTIONS: Array<{ label: string; value: QuickFilter }> = [
  { label: '全部', value: 'all' },
  { label: '清晰度低', value: 'lowSharpness' },
  { label: '过曝', value: 'overexposed' },
  { label: '欠曝', value: 'underexposed' },
  { label: '有连拍组', value: 'burst' }
]

interface SelectOption {
  label: string
  value: string
}

/** 按文件字段聚合出「值 + 张数」下拉项；空值跳过，按数量降序（同数量按名称排序）。 */
function buildCountOptions(
  files: ProjectFile[],
  read: (file: ProjectFile) => string | null,
  allLabel: string
): SelectOption[] {
  const counts = new Map<string, number>()
  for (const file of files) {
    const value = read(file)
    if (!value) continue
    counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  const items = [...counts.entries()].sort(
    (left, right) => right[1] - left[1] || left[0].localeCompare(right[0], 'zh-CN')
  )
  return [
    { label: allLabel, value: ALL_VALUE },
    ...items.map(([value, count]) => ({ label: `${value}（${count}）`, value }))
  ]
}

export interface PhotoFilterBarProps {
  /** 项目全部照片：用于统计机身 / 镜头 / 焦段选项与计数。 */
  files: ProjectFile[]
  categories: Category[]
  sessions: PhotoSession[]
  filters: PhotoFilterState
  /** 筛选后的照片数。 */
  matchedCount: number
  loading: boolean
  onChange: (patch: Partial<PhotoFilterState>) => void
  onReset: () => void
  onRefresh: () => void
}

export default function PhotoFilterBar({
  files,
  categories,
  sessions,
  filters,
  matchedCount,
  loading,
  onChange,
  onReset,
  onRefresh
}: PhotoFilterBarProps): JSX.Element {
  const categoryOptions = useMemo(() => {
    const names = new Map(categories.map(c => [c.id, c.name]))
    const counts = new Map<string, number>()
    for (const file of files) {
      for (const id of new Set([...file.categoryIds, ...(file.companionCategoryIds ?? [])])) {
        counts.set(id, (counts.get(id) ?? 0) + 1)
      }
    }
    return [
      { value: ALL_VALUE, label: '全部分类' },
      ...Array.from(counts, ([value, count]) => ({ value, label: `${names.get(value) ?? '未命名'}（${count}）` }))
    ]
  }, [files, categories])

  const sessionOptions = useMemo<SelectOption[]>(() => {
    const counts = new Map<string, number>()
    for (const file of files) {
      if (!file.sessionId) continue
      counts.set(file.sessionId, (counts.get(file.sessionId) ?? 0) + 1)
    }
    return [
      { label: '全部场次', value: ALL_VALUE },
      ...sessions.map((session) => ({
        label: `${session.name}（${counts.get(session.id) ?? 0} 张）`,
        value: session.id
      }))
    ]
  }, [files, sessions])

  const cameraOptions = useMemo(
    () => buildCountOptions(files, cameraLabelOf, '全部机身'),
    [files]
  )

  const lensOptions = useMemo(
    () => buildCountOptions(files, (file) => file.exif?.lens ?? null, '全部镜头'),
    [files]
  )

  const focalOptions = useMemo<SelectOption[]>(() => {
    const counts = new Map<string, number>()
    for (const file of files) {
      const bucket = focalBucketOf(file.exif?.focalLength)
      if (!bucket) continue
      counts.set(bucket, (counts.get(bucket) ?? 0) + 1)
    }
    return [
      { label: '全部焦段', value: ALL_VALUE },
      ...FOCAL_BUCKETS.filter((bucket) => counts.has(bucket)).map((bucket) => ({
        label: `${bucket}（${counts.get(bucket) ?? 0}）`,
        value: bucket
      }))
    ]
  }, [files])

  const dirty =
    filters.categoryId !== ALL_VALUE ||
    filters.sessionId !== ALL_VALUE ||
    filters.status !== 'all' ||
    filters.search.trim() !== '' ||
    filters.camera !== ALL_VALUE ||
    filters.lens !== ALL_VALUE ||
    filters.focal !== ALL_VALUE ||
    filters.quick !== 'all'

  return (
    <Card size="small" className="photo-filter-bar" styles={{ body: { padding: 12 } }}>
      <div className="photo-filter-row">
        <Space wrap size={8} className="photo-filter-group">
          <Select<string>
            className="photo-select"
            aria-label="按分类筛选"
            value={filters.categoryId}
            options={categoryOptions}
            onChange={categoryId => onChange({ categoryId })}
            showSearch
            optionFilterProp="label"
          />
          <Select<string>
            className="photo-select-session"
            value={filters.sessionId}
            options={sessionOptions}
            onChange={(value) => onChange({ sessionId: value })}
            showSearch
            optionFilterProp="label"
            placeholder="全部场次"
          />
          <Segmented
            value={filters.status}
            options={STATUS_FILTER_OPTIONS}
            onChange={(value) => onChange({ status: value as StatusFilter })}
          />
          <Input
            allowClear
            className="photo-search-input"
            prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
            placeholder="搜索文件名"
            value={filters.search}
            onChange={(event) => onChange({ search: event.target.value })}
          />
        </Space>

        <Space wrap size={8} className="photo-filter-group">
          <Select<string>
            className="photo-select"
            value={filters.camera}
            options={cameraOptions}
            onChange={(value) => onChange({ camera: value })}
            showSearch
            optionFilterProp="label"
            placeholder="全部机身"
          />
          <Select<string>
            className="photo-select"
            value={filters.lens}
            options={lensOptions}
            onChange={(value) => onChange({ lens: value })}
            showSearch
            optionFilterProp="label"
            placeholder="全部镜头"
          />
          <Select<string>
            className="photo-select"
            value={filters.focal}
            options={focalOptions}
            onChange={(value) => onChange({ focal: value })}
            placeholder="全部焦段"
          />
          <Button icon={<ClearOutlined />} disabled={!dirty} onClick={onReset}>
            清除筛选
          </Button>
          <ImportButton />
          <Button icon={<ReloadOutlined />} loading={loading} onClick={onRefresh}>
            扫描文件变化
          </Button>
        </Space>
      </div>

      <div className="photo-filter-row photo-filter-row-bottom">
        <Space wrap size={8} align="center">
          <Text type="secondary" className="photo-filter-label">
            快速筛选
          </Text>
          <Segmented
            value={filters.quick}
            options={QUICK_FILTER_OPTIONS}
            onChange={(value) => onChange({ quick: value as QuickFilter })}
          />
        </Space>
        <Text type="secondary" className="photo-filter-count">
          筛选后 <b>{matchedCount}</b> / 共 {files.length} 张
        </Text>
      </div>
    </Card>
  )
}
