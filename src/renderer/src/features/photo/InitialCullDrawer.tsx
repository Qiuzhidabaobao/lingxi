// 2026-12-03 · 1.0.0 图片管理初筛抽屉：按清晰度 / 过曝 / 欠曝规则列出建议淘汰的照片，用户勾选确认后才写入淘汰状态。
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Checkbox, Drawer, Empty, Space, Tag, Typography } from 'antd'
import { PictureOutlined } from '@ant-design/icons'
import type { PickStatus } from '@shared/types'
import { PHOTO_THRESHOLDS, STATUS_META } from './PhotoGrid'

const { Text } = Typography

/** 抽屉内每批渲染的建议条数（一次几百条时也只挂载前 80 条并逐批追加）。 */
const CULL_PAGE_STEP = 80

/** 一条初筛建议：原因文案由 PhotoManager 按统一阈值算好，抽屉只负责展示与勾选。 */
export interface CullSuggestion {
  fileId: string
  name: string
  /** 当前选片状态（可能是未标 / 选中 / 备选；已淘汰的不会进入建议列表）。 */
  status: PickStatus
  /** 命中原因，如「清晰度 12」「过曝 32%」「欠曝 21%」。 */
  reasons: string[]
}

interface CullRowProps {
  item: CullSuggestion
  thumb?: string
  checked: boolean
  onToggle: (fileId: string) => void
}

const CullRow = memo(function CullRow({
  item,
  thumb,
  checked,
  onToggle
}: CullRowProps): JSX.Element {
  const meta = STATUS_META[item.status]
  return (
    <div className="photo-cull-row" onClick={() => onToggle(item.fileId)}>
      <span
        className="photo-cull-check"
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <Checkbox checked={checked} onChange={() => onToggle(item.fileId)} />
      </span>
      <div className="photo-cull-thumb">
        {thumb ? (
          <img src={thumb} alt={item.name} draggable={false} loading="lazy" />
        ) : (
          <PictureOutlined />
        )}
      </div>
      <div className="photo-cull-info">
        <div className="photo-cull-name" title={item.name}>
          {item.name}
        </div>
        <Space size={4} wrap>
          {item.reasons.map((reason) => (
            <Tag key={reason} color="orange" className="photo-cull-reason">
              {reason}
            </Tag>
          ))}
        </Space>
      </div>
      <span className="photo-status-pill" style={{ background: meta.color }}>
        {meta.label}
      </span>
    </div>
  )
})

export interface InitialCullDrawerProps {
  open: boolean
  /** 建议淘汰的照片（已排除当前就是「淘汰」的照片）。 */
  items: CullSuggestion[]
  /** fileId → 缩略图 dataUrl（与网格共用 PhotoManager 的缓存）。 */
  thumbs: Record<string, string>
  applying: boolean
  onRequestThumb: (fileId: string) => void
  onClose: () => void
  /** 用户确认后回调勾选的文件 id；状态写入由 PhotoManager 负责。 */
  onApply: (fileIds: string[]) => void
}

export default function InitialCullDrawer({
  open,
  items,
  thumbs,
  applying,
  onRequestThumb,
  onClose,
  onApply
}: InitialCullDrawerProps): JSX.Element {
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set())
  const [visibleCount, setVisibleCount] = useState(CULL_PAGE_STEP)
  const listRef = useRef<HTMLDivElement | null>(null)
  const sentinelRef = useRef<HTMLDivElement | null>(null)

  // 每次打开（或建议列表变化）默认全选，用户可逐条取消；初筛绝不自动写入状态。
  useEffect(() => {
    if (!open) return
    setCheckedIds(new Set(items.map((item) => item.fileId)))
    setVisibleCount(CULL_PAGE_STEP)
  }, [open, items])

  const visible = useMemo(() => items.slice(0, visibleCount), [items, visibleCount])

  useEffect(() => {
    if (!open) return
    for (const item of visible) onRequestThumb(item.fileId)
  }, [open, visible, onRequestThumb])

  // 抽屉内滚动哨兵：滚动到底再追加 80 条。
  useEffect(() => {
    if (!open) return
    const element = sentinelRef.current
    if (!element || visibleCount >= items.length) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        setVisibleCount((previous) => Math.min(items.length, previous + CULL_PAGE_STEP))
      },
      { root: listRef.current, rootMargin: '200px' }
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [open, items.length, visibleCount])

  const toggleOne = useCallback((fileId: string): void => {
    setCheckedIds((previous) => {
      const next = new Set(previous)
      if (next.has(fileId)) next.delete(fileId)
      else next.add(fileId)
      return next
    })
  }, [])

  const selectAll = useCallback((): void => {
    setCheckedIds(new Set(items.map((item) => item.fileId)))
  }, [items])

  const clearAll = useCallback((): void => {
    setCheckedIds(new Set())
  }, [])

  /** 规则说明文案直接取阈值常量，避免改了阈值却忘记同步提示文字。 */
  const ruleText = `规则：清晰度 < ${PHOTO_THRESHOLDS.sharpnessLow}、过曝像素 > ${Math.round(
    PHOTO_THRESHOLDS.overexposedHigh * 100
  )}% 或欠曝像素 > ${Math.round(
    PHOTO_THRESHOLDS.underexposedHigh * 100
  )}%。初筛不会自动修改状态，确认后才会把这些照片标记为「淘汰」；可逐条取消勾选。`

  const footer = (
    <div className="photo-cull-footer">
      <Text type="secondary" className="photo-cull-count">
        已选 {checkedIds.size} / 共 {items.length} 张
      </Text>
      <Space size={8}>
        <Button onClick={onClose} disabled={applying}>
          取消
        </Button>
        <Button
          danger
          type="primary"
          loading={applying}
          disabled={checkedIds.size === 0 || applying}
          onClick={() => onApply([...checkedIds])}
        >
          应用初筛（标为淘汰）
        </Button>
      </Space>
    </div>
  )

  return (
    <Drawer
      open={open}
      width={620}
      title={`初筛建议（${items.length} 张）`}
      onClose={onClose}
      footer={footer}
      className="photo-cull-drawer"
    >
      <Text type="secondary" className="photo-cull-tip">
        {ruleText}
      </Text>

      <div className="photo-cull-toolbar">
        <Space size={8}>
          <Button size="small" disabled={items.length === 0} onClick={selectAll}>
            全选
          </Button>
          <Button size="small" disabled={checkedIds.size === 0} onClick={clearAll}>
            全不选
          </Button>
        </Space>
        <Text type="secondary" className="photo-cull-count">
          显示 {visible.length} / {items.length}
        </Text>
      </div>

      {items.length === 0 ? (
        <Empty
          style={{ marginTop: 48 }}
          description="没有需要初筛淘汰的照片（清晰度、曝光均在阈值内）"
        />
      ) : (
        <div className="photo-cull-list" ref={listRef}>
          {visible.map((item) => (
            <CullRow
              key={item.fileId}
              item={item}
              thumb={thumbs[item.fileId]}
              checked={checkedIds.has(item.fileId)}
              onToggle={toggleOne}
            />
          ))}
          <div className="photo-cull-loadmore" ref={sentinelRef}>
            {visibleCount < items.length
              ? `已显示 ${visible.length} / ${items.length} 张，继续滚动加载`
              : `已显示全部 ${items.length} 张`}
          </div>
        </div>
      )}
    </Drawer>
  )
}
