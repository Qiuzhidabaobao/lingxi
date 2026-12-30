// 2026-12-03 · 1.0.0 图片管理照片网格：四态徽标 / 连拍与质量标记 / RAW+JPG 标签 / 批量条 / 60 张一批的缩略图加载。
// 2026-12-03 · 1.0.1 每张卡片支持右键菜单（打开 RAW 文件 / 文件标注 / 修改场次），
// 菜单只做展示与回调，真正的 IPC 与弹窗状态都在 PhotoManager，避免网格里发请求。
// 本文件同时承载「摄影公共纯函数」：状态解析、机身文案、RAW 判定、pHash 汉明距离与连拍分组，
// 供 PhotoManager / PhotoFilterBar / InitialCullDrawer 共用，避免阈值与规则各写一份。
import StudioButton from '../editor/StudioButton'
import { isEditableSource } from '@shared/designDocuments'
import { supported as editableImage } from '../editor/model'
import { effectiveStatus as statusOf } from '@shared/workflow'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Checkbox, Dropdown, Empty, Space, Tooltip, Typography } from 'antd'
import {
  CalendarOutlined,
  FilterOutlined,
  FolderOpenOutlined,
  PictureOutlined,
  TagsOutlined
} from '@ant-design/icons'
import { compareDrop, dragPhoto } from '@/features/picker/PhotoViewport'
import { openOriginal } from './openOriginal'
import { fileTypeOf } from '@shared/fileTypes'
import type { PickStatus, ProjectFile } from '@shared/types'

const { Text } = Typography

/** 网格每次挂载 / 请求缩略图的照片数：3000 张时首屏也只发 60 个缩略图请求。 */
const PAGE_STEP = 60

/**
 * 摄影质量与连拍阈值：卡片质量徽标、快速筛选、初筛规则共用同一份常量。
 * 注意 hamming 阈值只对 64 位（16 位十六进制）pHash 有意义。
 */
export const PHOTO_THRESHOLDS = {
  /** 清晰度（拉普拉斯方差）低于该值视为糊片。 */
  sharpnessLow: 20,
  /** 过曝像素占比高于该值视为过曝。 */
  overexposedHigh: 0.15,
  /** 欠曝像素占比高于该值视为欠曝。 */
  underexposedHigh: 0.15,
  /** 连拍判定：相邻两张拍摄时间差上限（毫秒）。 */
  burstGapMs: 3000,
  /** 连拍判定：相邻两张 pHash 汉明距离上限。 */
  burstHammingMax: 10
} as const

interface StatusMeta {
  label: string
  color: string
}

/** 四种选片状态在卡片 / 抽屉 / 批量按钮上的统一视觉。 */
export const STATUS_META: Record<PickStatus, StatusMeta> = {
  selected: { label: '选中', color: '#52c41a' },
  backup: { label: '备选', color: '#1677ff' },
  rejected: { label: '淘汰', color: '#ff4d4f' },
  unmarked: { label: '未标', color: '#b6bdc9' }
}

export const STATUS_ORDER: PickStatus[] = ['selected', 'backup', 'rejected', 'unmarked']

/** 当前生效状态：终选优先，其次本地轨，都没有时视为未标。 */
export { statusOf }

/** 机身展示文案：优先型号，缺省回退品牌；都没有时返回空串（筛选选项里会被跳过）。 */
export function cameraLabelOf(file: ProjectFile): string {
  return file.exif?.cameraModel || file.exif?.cameraMake || ''
}

/** 排序用拍摄时间：EXIF 拍摄时间优先，缺省回退文件 mtime。 */
export function photoTimeOf(file: ProjectFile): number {
  return file.exif?.takenAt ?? file.mtime
}

/** 是否 RAW 原片（用共享文件类型表，避免扩展名清单在多处漂移）。 */
export function isRawFile(file: ProjectFile): boolean {
  return fileTypeOf(file.ext || '').key === 'raw'
}

/**
 * 是否能打开 RAW：列表折叠 RAW+JPG 时以 JPG 为代表并附带 companionFileId，
 * 单独存在的 RAW 自身也可以直接打开。
 */
export function hasRawOf(file: ProjectFile): boolean {
  return Boolean(file.companionFileId) || isRawFile(file)
}

/**
 * 右键菜单「打开 RAW」的目标文件名：自身是 RAW 时就是文件名；
 * 配对展示的 JPG 用同名 + 配对扩展名还原（如 IMG_0001.JPG → IMG_0001.CR2）。
 */
export function rawFileNameOf(file: ProjectFile): string {
  if (isRawFile(file)) return file.name
  if (!file.companionExt) return file.name
  const dot = file.name.lastIndexOf('.')
  const base = dot > 0 ? file.name.slice(0, dot) : file.name
  const ext = file.companionExt.startsWith('.') ? file.companionExt : `.${file.companionExt}`
  return `${base}${ext.toUpperCase()}`
}

/** 十六进制 nibble 的 popcount 查表（0–15）。 */
const NIBBLE_POPCOUNT = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4] as const

function nibbleValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48 // 0-9
  if (code >= 97 && code <= 102) return code - 87 // a-f
  if (code >= 65 && code <= 70) return code - 55 // A-F
  return -1
}

/**
 * 64 位感知哈希的汉明距离：逐字符异或后统计 1 的位数。
 * 长度不等 / 空值 / 非法十六进制统一返回 99（视为完全不像，不参与连拍归组）。
 */
export function hammingHex(a?: string | null, b?: string | null): number {
  if (!a || !b || a.length !== b.length) return 99
  let distance = 0
  for (let index = 0; index < a.length; index += 1) {
    const left = nibbleValue(a.charCodeAt(index))
    const right = nibbleValue(b.charCodeAt(index))
    if (left < 0 || right < 0) return 99
    distance += NIBBLE_POPCOUNT[left ^ right]
  }
  return distance
}

/**
 * 前端计算连拍 / 相似组：按拍摄时间排序，连续两张时间差 ≤3s 且 pHash 汉明距离 ≤10 视为同组。
 * 返回 fileId → 组大小（只记录组大小 >1 的照片）。复杂度 O(n log n)，3000 张只在数据变化时算一次。
 */
export function buildBurstGroups(files: ProjectFile[]): Map<string, number> {
  const sorted = [...files].sort((left, right) => photoTimeOf(left) - photoTimeOf(right))
  const sizes = new Map<string, number>()
  let group: ProjectFile[] = []
  const flush = (): void => {
    if (group.length > 1) {
      for (const file of group) sizes.set(file.id, group.length)
    }
    group = []
  }
  for (const file of sorted) {
    const previous = group[group.length - 1]
    if (
      previous &&
      photoTimeOf(file) - photoTimeOf(previous) <= PHOTO_THRESHOLDS.burstGapMs &&
      hammingHex(previous.phash, file.phash) <= PHOTO_THRESHOLDS.burstHammingMax
    ) {
      group.push(file)
    } else {
      flush()
      group = [file]
    }
  }
  flush()
  return sizes
}

interface QualityFlag {
  key: string
  text: string
  warn: boolean
}

/** 卡片质量徽标：清晰度数值常显，过曝 / 欠曝只在超过阈值时提示。 */
function qualityFlagsOf(file: ProjectFile): QualityFlag[] {
  const scores = file.scores
  const flags: QualityFlag[] = []
  if (typeof scores?.sharpness === 'number') {
    flags.push({
      key: 'sharpness',
      text: `清晰 ${Math.round(scores.sharpness)}`,
      warn: scores.sharpness < PHOTO_THRESHOLDS.sharpnessLow
    })
  }
  if (
    typeof scores?.overexposed === 'number' &&
    scores.overexposed > PHOTO_THRESHOLDS.overexposedHigh
  ) {
    flags.push({
      key: 'overexposed',
      text: `过曝 ${Math.round(scores.overexposed * 100)}%`,
      warn: true
    })
  }
  if (
    typeof scores?.underexposed === 'number' &&
    scores.underexposed > PHOTO_THRESHOLDS.underexposedHigh
  ) {
    flags.push({
      key: 'underexposed',
      text: `欠曝 ${Math.round(scores.underexposed * 100)}%`,
      warn: true
    })
  }
  if (flags.length === 0) flags.push({ key: 'none', text: '未体检', warn: false })
  return flags
}

// ---------------------------------------------------------------------
// 单张照片卡片（memo：缩略图逐张到达时只重绘拿到图的那一张）
// ---------------------------------------------------------------------

interface PhotoCardProps {
  file: ProjectFile
  index: number
  active: boolean
  checked: boolean
  thumb?: string
  burstSize: number
  onActivate: (fileId: string) => void
  onOpen: (fileId: string, compare?: string[]) => void
  onToggleCheck: (fileId: string) => void
  /** 右键菜单：打开 RAW（弹窗 / 设置分支在 PhotoManager 处理）。 */
  onOpenRaw: (file: ProjectFile) => void
  /** 右键菜单：文件标注弹窗。 */
  onEditLabels: (file: ProjectFile) => void
  /** 右键菜单：修改场次弹窗。 */
  onEditSession: (file: ProjectFile) => void
}

const PhotoCard = memo(function PhotoCard({
  file,
  index,
  active,
  checked,
  thumb,
  burstSize,
  onActivate,
  onOpen,
  onToggleCheck,
  onOpenRaw,
  onEditLabels,
  onEditSession
}: PhotoCardProps): JSX.Element {
  const status = statusOf(file)
  const meta = STATUS_META[status]
  const exif = file.exif
  const exifParts: string[] = []
  const camera = cameraLabelOf(file)
  if (camera) exifParts.push(camera)
  if (typeof exif?.focalLength === 'number') exifParts.push(`${exif.focalLength}mm`)
  if (typeof exif?.aperture === 'number') exifParts.push(`f/${exif.aperture}`)
  const quality = qualityFlagsOf(file)
  /** 是否有可打开的 RAW：决定右键菜单第一项是否可用。 */
  const rawAvailable = hasRawOf(file)

  return (
    <Dropdown
      trigger={['contextMenu']}
      placement="bottomLeft"
      menu={{
        items: [
          { key: 'original', icon: <PictureOutlined />, label: '打开原图' },
          { key: 'picker', label: '进入选片台' },
          {
            key: 'open-raw',
            icon: <FolderOpenOutlined />,
            disabled: !rawAvailable,
            label: rawAvailable ? (
              '打开 RAW 文件'
            ) : (
              <Tooltip title="这张照片没有配对 RAW">
                <span>打开 RAW 文件</span>
              </Tooltip>
            )
          },
          { type: 'divider' },
          { key: 'edit-labels', icon: <TagsOutlined />, label: '文件标注…' },
          { key: 'edit-session', icon: <CalendarOutlined />, label: '修改场次…' }
        ],
        onClick: ({ key, domEvent }) => {
          // 菜单操作不应顺带触发卡片的选中 / 双击。
          domEvent.stopPropagation()
          if (key === 'original') return openOriginal(file.id)
          if (key === 'picker') return onOpen(file.id)
          if (key === 'open-raw') {
            if (rawAvailable) onOpenRaw(file)
            return
          }
          if (key === 'edit-labels') onEditLabels(file)
          else if (key === 'edit-session') onEditSession(file)
        }
      }}
    >
      <div
        data-photo-file-id={file.id}
        draggable
        onDragStart={event => dragPhoto(event, file.id)}
        {...compareDrop(id => { if (file.id !== id) onOpen(file.id, [file.id, id]) })}
        className={`photo-card${active ? ' is-active' : ''}`}
        title={`${file.name}\n双击打开原图，拖到另一张照片上对比`}
        onClick={() => onActivate(file.id)}
        onDoubleClick={(event) => {
          event.preventDefault()
          openOriginal(file.id)
        }}
        onContextMenu={(event) => {
          // Dropdown 已经 preventDefault 并打开菜单，这里再兜一层：右键不选中、不冒泡。
          event.preventDefault()
          event.stopPropagation()
        }}
      >
        <div className="photo-card-thumb">
          {thumb ? (
            <img src={thumb} alt={file.name} draggable={false} loading="lazy" />
          ) : (
            <div className="photo-card-thumb-empty">
              <PictureOutlined />
            </div>
          )}
          <span className="photo-card-index">{index + 1}</span>
          <span
            className="photo-card-check"
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <Checkbox checked={checked} onChange={() => onToggleCheck(file.id)} />
          </span>
          <span className="photo-status-pill" style={{ background: meta.color }}>
            {meta.label}
          </span>
          <div className="photo-card-badges">
            {burstSize > 1 && <span className="photo-burst-tag">连拍 {burstSize}</span>}
            {file.companionFileId && (
              <span
                className="photo-raw-tag"
                title={`RAW + JPG 配对（${file.companionExt ?? 'RAW'}）`}
              >
                RAW+JPG
              </span>
            )}
          </div>
        </div>
        <div className="photo-card-body">
          <div className="photo-card-name" title={file.name}>
            {file.finishStage&&<strong>{file.finishStage} · </strong>}{file.name}
          </div>
          <div className="photo-card-quality">
            {quality.map((flag) => (
              <span key={flag.key} className={`photo-quality-tag${flag.warn ? ' is-warn' : ''}`}>
                {flag.text}
              </span>
            ))}
          </div>
          <div className="photo-card-exif" title={file.relativePath}>
            {exifParts.length > 0 ? exifParts.join(' · ') : '无 EXIF'}
          </div>
        </div>
      </div>
    </Dropdown>
  )
})

// ---------------------------------------------------------------------
// 网格主组件：分批渲染 + 缩略图请求 + 批量操作条
// ---------------------------------------------------------------------

export interface PhotoGridProps {
  /** 当前筛选结果（已由 PhotoManager 过滤）。 */
  files: ProjectFile[]
  /** 筛选条件指纹：变化时回到第一批（批量打标引起的 data 更新不清空滚动位置）。 */
  filterKey: string
  /** 无结果时的说明文案。 */
  emptyDescription: string
  /** 是否处于筛选态：决定空状态是否给「清除筛选」按钮。 */
  hasActiveFilters: boolean
  /** fileId → 连拍组大小（buildBurstGroups 的结果）。 */
  burstSizes: Map<string, number>
  /** fileId → 缩略图 dataUrl（由 PhotoManager 统一缓存，抽屉复用同一份）。 */
  thumbs: Record<string, string>
  activeId: string | null
  /** 当前单击高亮的照片（已过滤列表内），用于底部操作条。 */
  activeFile: ProjectFile | null
  checkedIds: Set<string>
  batchLoading: PickStatus | null
  /** 单张打标的进行中状态（底部操作条按钮 loading）。 */
  markingStatus: PickStatus | null
  /** 初筛建议数量，显示在按钮上。 */
  cullCount: number
  finished?: boolean
  onRequestThumb: (fileId: string) => void
  onActivate: (fileId: string) => void
  onOpen: (fileId: string, compare?: string[]) => void
  onToggleCheck: (fileId: string) => void
  /** 右键菜单「打开 RAW 文件」：按设置直接打开或弹出选择框。 */
  onOpenRaw: (file: ProjectFile) => void
  /** 右键菜单「文件标注…」：打开标注弹窗。 */
  onEditLabels: (file: ProjectFile) => void
  /** 右键菜单「修改场次…」：打开场次弹窗。 */
  onEditSession: (file: ProjectFile) => void
  onSelectAll: () => void
  onClearSelection: () => void
  onBatch: (status: PickStatus) => void
  onMarkActive: (status: PickStatus) => void
  onOpenCull: () => void
  onResetFilters: () => void
}

export default function PhotoGrid({
  files,
  filterKey,
  emptyDescription,
  hasActiveFilters,
  burstSizes,
  thumbs,
  activeId,
  activeFile,
  checkedIds,
  batchLoading,
  markingStatus,
  cullCount,
  finished,onRequestThumb,
  onActivate,
  onOpen,
  onToggleCheck,
  onOpenRaw,
  onEditLabels,
  onEditSession,
  onSelectAll,
  onClearSelection,
  onBatch,
  onMarkActive,
  onOpenCull,
  onResetFilters
}: PhotoGridProps): JSX.Element {
  const [visibleCount, setVisibleCount] = useState(PAGE_STEP)
  const loadMoreRef = useRef<HTMLDivElement | null>(null)

  // 筛选条件变化才回到第一批：批量打标只更新文件字段，不应打断滚动位置。
  useEffect(() => {
    setVisibleCount(PAGE_STEP)
  }, [filterKey])

  const visible = useMemo(() => files.slice(0, visibleCount), [files, visibleCount])

  // 只为本批可见卡片排队请求缩略图，避免一次 3000 个 IPC。
  useEffect(() => {
    for (const file of visible) onRequestThumb(finished&&file.finishId||file.id)
  }, [visible, onRequestThumb,finished])

  // 滚动哨兵：进入视口再追加 60 张。
  useEffect(() => {
    const element = loadMoreRef.current
    if (!element || visibleCount >= files.length) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        setVisibleCount((previous) => Math.min(files.length, previous + PAGE_STEP))
      },
      { rootMargin: '600px' }
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [files.length, visibleCount])

  return (
    <div className="photo-grid-wrap">
      <div className="photo-batchbar">
        <Space size={8} wrap className="photo-batchbar-left">
          <Text className="photo-batch-count">
            已勾选 <b>{checkedIds.size}</b> 张
          </Text>
          <Button size="small" disabled={files.length === 0} onClick={onSelectAll}>
            全选当前筛选
          </Button>
          <Button size="small" disabled={checkedIds.size === 0} onClick={onClearSelection}>
            清空
          </Button>
        </Space>
        <Space size={6} wrap className="photo-batchbar-right">
          {STATUS_ORDER.map((status) => (
            <Button
              key={status}
              size="small"
              disabled={checkedIds.size === 0 || batchLoading !== null}
              loading={batchLoading === status}
              style={{ color: STATUS_META[status].color, borderColor: '#e5e7eb' }}
              onClick={() => onBatch(status)}
            >
              批量{STATUS_META[status].label}
            </Button>
          ))}
          <Button size="small" disabled={checkedIds.size < 2 || checkedIds.size > 4}
            title="勾选 2 至 4 张图片，或把图片拖到另一张上"
            onClick={() => {
              const ids = Array.from(checkedIds)
              onOpen(ids[0], ids)
            }}>对比</Button>
          <span className="photo-batch-sep" />
          <Button size="small" icon={<FilterOutlined />} onClick={onOpenCull}>
            初筛建议{cullCount > 0 ? `（${cullCount}）` : ''}
          </Button>
        </Space>
      </div>

      {files.length === 0 ? (
        <div className="photo-empty">
          <Empty description={emptyDescription}>
            {hasActiveFilters && (
              <Button size="small" onClick={onResetFilters}>
                清除筛选
              </Button>
            )}
          </Empty>
        </div>
      ) : (
        <>
          <div className="photo-grid">
            {visible.map((file, index) => (
              <PhotoCard
                key={file.id}
                file={file}
                index={index}
                active={file.id === activeId}
                checked={checkedIds.has(file.id)}
                thumb={thumbs[finished&&file.finishId||file.id]}
                burstSize={burstSizes.get(file.id) ?? 0}
                onActivate={onActivate}
                onOpen={onOpen}
                onToggleCheck={onToggleCheck}
                onOpenRaw={onOpenRaw}
                onEditLabels={onEditLabels}
                onEditSession={onEditSession}
              />
            ))}
          </div>
          <div className="photo-loadmore" ref={loadMoreRef}>
            {visibleCount < files.length
              ? `已显示 ${visible.length} / ${files.length} 张，继续向下滚动加载`
              : `已显示全部 ${files.length} 张`}
          </div>
          {activeFile && (
            <div className="photo-activebar">
              <div className="photo-activebar-info">
                <span
                  className="photo-status-pill"
                  style={{ background: STATUS_META[statusOf(activeFile)].color }}
                >
                  {STATUS_META[statusOf(activeFile)].label}
                </span>
                <Text
                  strong
                  className="photo-activebar-name"
                  ellipsis={{ tooltip: activeFile.name }}
                >
                  {activeFile.name}
                </Text>
                <Text type="secondary" className="photo-activebar-hint">
                  双击打开原图，右键进入选片台
                </Text>
              </div>
              <Space size={6} wrap>
                {STATUS_ORDER.map((status) => (
                  <Button
                    key={status}
                    size="small"
                    disabled={markingStatus !== null}
                    loading={markingStatus === status}
                    style={{ color: STATUS_META[status].color, borderColor: '#e5e7eb' }}
                    onClick={() => onMarkActive(status)}
                  >
                    标为{STATUS_META[status].label}
                  </Button>
                ))}
                {(isEditableSource(activeFile.ext)||editableImage(activeFile.ext)||/^\.(dng|cr[23w]|nef|arw|raf|rw2|orf|pef|srw|raw|iiq|3fr|fff|nrw|tiff?)$/i.test(activeFile.ext))&&<StudioButton id={activeFile.id} small/>}
                {(isEditableSource(activeFile.ext)||editableImage(activeFile.ext)) && <Button size="small" onClick={()=>window.dispatchEvent(new CustomEvent('lingxi:open-editor',{detail:activeFile}))}>快速编辑</Button>}
                <Button size="small" onClick={() => openOriginal(activeFile.id)}>打开原图</Button>
                <Button size="small" type="primary" ghost onClick={() => onOpen(activeFile.id)}>
                  进入选片台
                </Button>
              </Space>
            </div>
          )}
        </>
      )}
    </div>
  )
}
