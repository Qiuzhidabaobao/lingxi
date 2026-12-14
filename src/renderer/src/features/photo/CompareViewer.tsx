// 2026-12-03 · 1.0.0 摄影版同步对比视图：2–4 张并排、共享缩放与平移、适应窗口 / 1:1 / 键盘操作与全屏深色浮层。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button, Empty, Spin, Tooltip, Typography } from 'antd'
import {
  CloseOutlined,
  ExpandOutlined,
  ZoomInOutlined,
  ZoomOutOutlined
} from '@ant-design/icons'
import type { CSSProperties, PointerEvent as ReactPointerEvent, SyntheticEvent } from 'react'
import './CompareViewer.css'

const { Text } = Typography

/** 最多并排的面板数：超过 4 张只取前 4 张（受屏幕宽度与内存限制）。 */
const MAX_PANELS = 4
/** 缩放范围（相对「适应窗口」的基准尺寸）。 */
const MIN_SCALE = 0.2
const MAX_SCALE = 8
/** 平移时至少保留在面板内的图片像素，避免图片被完全拖出视口。 */
const MIN_VISIBLE = 48
/** 按钮 / 键盘每次缩放的倍率。 */
const ZOOM_STEP = 1.25
/** 滚轮灵敏度：deltaY 每 1px 的指数缩放系数。 */
const WHEEL_SENSITIVITY = 0.0015

export interface CompareItem {
  id: string
  name: string
  status: string
  failed?: boolean
  src: string
}

export interface CompareViewerProps {
  open: boolean
  items: CompareItem[]
  onMark: (id: string, key: string) => void
  onClose: () => void
}

interface ViewState {
  scale: number
  offsetX: number
  offsetY: number
}

interface NaturalSize {
  width: number
  height: number
}

interface PanelMetrics {
  /** 面板可视区尺寸（px） */
  panelWidth: number
  panelHeight: number
  /** 图片原始像素尺寸 */
  naturalWidth: number
  naturalHeight: number
  /** 「适应窗口」时的显示尺寸（px） */
  fitWidth: number
  fitHeight: number
}

interface DragState {
  pointerId: number
  lastX: number
  lastY: number
  itemId: string
}

const DEFAULT_VIEW: ViewState = { scale: 1, offsetX: 0, offsetY: 0 }

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * 平移限位：图片渲染矩形与面板至少保留 MIN_VISIBLE 像素交集。
 * 面板比图片大且图片本身不足 MIN_VISIBLE 像素时，退化为「整图留在面板内」。
 */
function clampView(view: ViewState, metrics: PanelMetrics | null): ViewState {
  if (!metrics) return view
  const scaledWidth = metrics.fitWidth * view.scale
  const scaledHeight = metrics.fitHeight * view.scale
  const limitX = Math.max(
    0,
    (metrics.panelWidth + scaledWidth) / 2 - Math.min(MIN_VISIBLE, scaledWidth)
  )
  const limitY = Math.max(
    0,
    (metrics.panelHeight + scaledHeight) / 2 - Math.min(MIN_VISIBLE, scaledHeight)
  )
  return {
    scale: view.scale,
    offsetX: clamp(view.offsetX, -limitX, limitX),
    offsetY: clamp(view.offsetY, -limitY, limitY)
  }
}

export default function CompareViewer({
  open,
  items,
  onMark,
  onClose
}: CompareViewerProps): JSX.Element | null {
  const visibleItems = useMemo(() => items.slice(0, MAX_PANELS), [items])
  const itemsKey = visibleItems.map(item => item.id).join('|')
  const [selected, setSelected] = useState(0)
  const [overlay, setOverlay] = useState(true)
  const [divider, setDivider] = useState(50)
  const split = overlay && visibleItems.length === 2

  const [view, setView] = useState<ViewState>(DEFAULT_VIEW)
  const [naturalSizes, setNaturalSizes] = useState<Record<string, NaturalSize>>({})
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0
  })
  const [failedIds, setFailedIds] = useState<Record<string, boolean>>({})
  const [dragging, setDragging] = useState(false)

  const rootRef = useRef<HTMLDivElement | null>(null)
  const stageRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const dragRef = useRef<DragState | null>(null)

  /** 每个面板的「适应窗口」尺寸；面板等宽，统一按第一块测量值计算。 */
  const metricsById = useMemo<Record<string, PanelMetrics>>(() => {
    const map: Record<string, PanelMetrics> = {}
    if (stageSize.width <= 0 || stageSize.height <= 0) return map
    for (const item of visibleItems) {
      const natural = naturalSizes[item.id]
      if (!natural || natural.width <= 0 || natural.height <= 0) continue
      const ratio = Math.min(
        stageSize.width / natural.width,
        stageSize.height / natural.height
      )
      map[item.id] = {
        panelWidth: stageSize.width,
        panelHeight: stageSize.height,
        naturalWidth: natural.width,
        naturalHeight: natural.height,
        fitWidth: natural.width * ratio,
        fitHeight: natural.height * ratio
      }
    }
    return map
  }, [visibleItems, naturalSizes, stageSize])

  // 原生滚轮监听只挂一次，事件里通过 ref 读取最新布局，避免每帧像素缩放都重建监听。
  const metricsRef = useRef<Record<string, PanelMetrics>>(metricsById)
  metricsRef.current = metricsById

  const primaryMetrics = useCallback((): PanelMetrics | null => {
    const first = visibleItems[0]
    if (!first) return null
    return metricsRef.current[first.id] ?? null
  }, [visibleItems])

  /** 同步缩放：所有面板共用同一份 {scale, offsetX, offsetY}。 */
  const fitToWindow = useCallback((): void => {
    setView(DEFAULT_VIEW)
  }, [])

  const zoomBy = useCallback(
    (factor: number): void => {
      setView((previous) => {
        const nextScale = clamp(previous.scale * factor, MIN_SCALE, MAX_SCALE)
        if (Math.abs(nextScale - previous.scale) < 1e-6) return previous
        const ratio = nextScale / previous.scale
        return clampView(
          {
            scale: nextScale,
            offsetX: previous.offsetX * ratio,
            offsetY: previous.offsetY * ratio
          },
          primaryMetrics()
        )
      })
    },
    [primaryMetrics]
  )

  /** 缩放到指定倍率（以面板中心为锚点），用于「1:1」等绝对倍率按钮。 */
  const zoomTo = useCallback((nextScale: number, metrics: PanelMetrics | null): void => {
    setView((previous) => {
      const target = clamp(nextScale, MIN_SCALE, MAX_SCALE)
      if (Math.abs(target - previous.scale) < 1e-6) return previous
      const ratio = target / previous.scale
      return clampView(
        {
          scale: target,
          offsetX: previous.offsetX * ratio,
          offsetY: previous.offsetY * ratio
        },
        metrics
      )
    })
  }, [])

  /** 1:1 以第一张图的原始像素为准；超大图受 8× 上限约束。 */
  const oneToOneScale = useMemo(() => {
    const first = visibleItems[0]
    if (!first) return 1
    const metrics = metricsById[first.id]
    if (!metrics || metrics.naturalWidth <= 0) return 1
    return clamp(metrics.naturalWidth / metrics.fitWidth, MIN_SCALE, MAX_SCALE)
  }, [visibleItems, metricsById])

  const percent = useMemo(() => {
    const first = visibleItems[0]
    const metrics = first ? metricsById[first.id] : undefined
    const pixelScale = metrics ? (view.scale * metrics.fitWidth) / metrics.naturalWidth : view.scale
    return Math.round(pixelScale * 100)
  }, [visibleItems, metricsById, view.scale])

  // 每次打开 / 换图 / 关闭都回到「适应窗口」，并清掉上一轮的图片尺寸、失败标记与拖拽态。
  useEffect(() => {
    setView(DEFAULT_VIEW)
    setSelected(0)
    setDivider(50)
    setOverlay(true)
    setNaturalSizes({})
    setFailedIds({})
    dragRef.current = null
    setDragging(false)
  }, [open, itemsKey])

  // 面板尺寸：ResizeObserver 跟随窗口变化，保证「适应窗口」始终贴合可视区。
  useEffect(() => {
    if (!open) return
    const stages = Array.from(stageRefs.current.values())
    if (stages.length === 0) return
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const { width, height } = entry.contentRect
      setStageSize((previous) =>
        Math.abs(previous.width - width) < 0.5 && Math.abs(previous.height - height) < 0.5
          ? previous
          : { width, height }
      )
    })
    for (const stage of stages) observer.observe(stage)
    return () => observer.disconnect()
  }, [open, itemsKey])

  // 浮层打开时锁滚动，关闭 / 卸载时恢复。
  useEffect(() => {
    if (!open) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previousOverflow
    }
  }, [open])

  // 滚轮缩放：必须用 passive: false 的原生监听，React 的 onWheel 是 passive，preventDefault 无效。
  useEffect(() => {
    if (!open) return
    const root = rootRef.current
    if (!root) return
    const handleWheel = (event: WheelEvent): void => {
      const target = event.target
      if (!(target instanceof Element)) return
      const stage = target.closest('[data-compare-panel]')
      if (!(stage instanceof HTMLElement)) return
      const itemId = stage.dataset.comparePanel
      if (!itemId) return
      const metrics = metricsRef.current[itemId]
      if (!metrics) return
      event.preventDefault()
      const rect = stage.getBoundingClientRect()
      const anchorX = event.clientX - (rect.left + rect.width / 2)
      const anchorY = event.clientY - (rect.top + rect.height / 2)
      // deltaMode === 1 表示按行滚动（部分鼠标驱动），折算成像素。
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY
      const factor = Math.exp(-delta * WHEEL_SENSITIVITY)
      setView((previous) => {
        const nextScale = clamp(previous.scale * factor, MIN_SCALE, MAX_SCALE)
        if (Math.abs(nextScale - previous.scale) < 1e-6) return previous
        const ratio = nextScale / previous.scale
        return clampView(
          {
            scale: nextScale,
            offsetX: anchorX - (anchorX - previous.offsetX) * ratio,
            offsetY: anchorY - (anchorY - previous.offsetY) * ratio
          },
          metrics
        )
      })
    }
    root.addEventListener('wheel', handleWheel, { passive: false })
    return () => root.removeEventListener('wheel', handleWheel)
  }, [open])

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, itemId: string): void => {
      if (event.button !== 0) return
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      dragRef.current = {
        pointerId: event.pointerId,
        lastX: event.clientX,
        lastY: event.clientY,
        itemId
      }
      setDragging(true)
    },
    []
  )

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const deltaX = event.clientX - drag.lastX
    const deltaY = event.clientY - drag.lastY
    if (deltaX === 0 && deltaY === 0) return
    drag.lastX = event.clientX
    drag.lastY = event.clientY
    const metrics = metricsRef.current[drag.itemId] ?? null
    setView((previous) =>
      clampView(
        {
          scale: previous.scale,
          offsetX: previous.offsetX + deltaX,
          offsetY: previous.offsetY + deltaY
        },
        metrics
      )
    )
  }, [])

  const endDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    dragRef.current = null
    setDragging(false)
  }, [])

  const handleImageLoaded = useCallback(
    (itemId: string, event: SyntheticEvent<HTMLImageElement>): void => {
      const { naturalWidth, naturalHeight } = event.currentTarget
      if (naturalWidth <= 0 || naturalHeight <= 0) return
      setNaturalSizes((previous) => {
        const current = previous[itemId]
        if (current && current.width === naturalWidth && current.height === naturalHeight) {
          return previous
        }
        return { ...previous, [itemId]: { width: naturalWidth, height: naturalHeight } }
      })
    },
    []
  )

  const handleImageError = useCallback((itemId: string): void => {
    setFailedIds((previous) => (previous[itemId] ? previous : { ...previous, [itemId]: true }))
  }, [])

  // 对比层独占方向键和数字键，保留现有缩放快捷键。
  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return
      const target = event.target
      if (target instanceof HTMLElement) {
        const tagName = target.tagName.toLowerCase()
        if (
          tagName === 'input' ||
          tagName === 'textarea' ||
          tagName === 'select' ||
          target.isContentEditable
        ) {
          return
        }
        if (target.closest('.ant-select, .ant-picker, .ant-modal, .ant-drawer')) return
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomBy(ZOOM_STEP)
        return
      }
      if (event.key === '-' || event.key === '_') {
        event.preventDefault()
        zoomBy(1 / ZOOM_STEP)
        return
      }
      const count = visibleItems.length
      if (count && ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'].includes(event.key)) {
        event.preventDefault()
        const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1
        setSelected(index => (index + count + step) % count)
      } else if (/^[0123]$/.test(event.key) && visibleItems[selected]) {
        event.preventDefault()
        if (!event.repeat) onMark(visibleItems[selected].id, event.key)
      } else if (event.key.toLowerCase() === 'f') {
        event.preventDefault()
        fitToWindow()
      } else if (split && (event.key === '[' || event.key === ']')) {
        event.preventDefault()
        setDivider(value => clamp(value + (event.key === '[' ? -5 : 5), 0, 100))
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, onClose, zoomBy, fitToWindow, selected, visibleItems, onMark, split])

  if (!open) return null

  const count = visibleItems.length
  const hasPair = count >= 2
  const moveDivider = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const bounds = event.currentTarget.parentElement!.getBoundingClientRect()
    setDivider(clamp(100 * (event.clientX - bounds.left) / bounds.width, 0, 100))
  }

  return createPortal(
    <div className="cmp-root" role="dialog" aria-modal="true" aria-label="同步对比" ref={rootRef}>
      <div className="cmp-top">
        <div className="cmp-title">
          <Text strong>同步对比</Text>
          <Text className="cmp-count">
            {count > 0 ? `${count} 张 · 缩放与平移同步` : '暂无图片'}
          </Text>
        </div>
        <div className="cmp-toolbar">
          {count === 2 && (
            <Button size="small" onClick={() => { setOverlay(!overlay); fitToWindow() }}>
              {split ? '切换并排' : '切换分界线'}
            </Button>
          )}
          <Tooltip title="适应窗口（F）">
            <Button size="small" icon={<ExpandOutlined />} onClick={fitToWindow}>
              适应窗口
            </Button>
          </Tooltip>
          <Tooltip title="原始像素 1:1">
            <Button size="small" onClick={() => zoomTo(oneToOneScale, primaryMetrics())}>
              1:1
            </Button>
          </Tooltip>
          <Button
            size="small"
            icon={<ZoomOutOutlined />}
            aria-label="缩小（-）"
            onClick={() => zoomBy(1 / ZOOM_STEP)}
          />
          <span className="cmp-zoom-value" aria-label="当前缩放比例">
            {percent}%
          </span>
          <Button
            size="small"
            icon={<ZoomInOutlined />}
            aria-label="放大（+）"
            onClick={() => zoomBy(ZOOM_STEP)}
          />
          <Button size="small" type="text" icon={<CloseOutlined />} onClick={onClose}>
            关闭
          </Button>
        </div>
      </div>

      {hasPair ? (
        <div className={`cmp-grid${split ? ' is-split' : ''}`} data-count={count}>
          {visibleItems.map((item, index) => {
            const metrics = metricsById[item.id]
            const failed = item.failed || Boolean(failedIds[item.id])
            const ready = Boolean(metrics)
            const imageStyle: CSSProperties = {
              transform: `translate(${view.offsetX}px, ${view.offsetY}px) scale(${view.scale})`
            }
            if (metrics) {
              imageStyle.width = `${metrics.fitWidth}px`
              imageStyle.height = `${metrics.fitHeight}px`
            } else {
              imageStyle.maxWidth = '100%'
              imageStyle.maxHeight = '100%'
            }
            return (
              <div className="cmp-panel" key={item.id}
                style={split ? { clipPath: index === 0 ? `inset(0 ${100 - divider}% 0 0)` : `inset(0 0 0 ${divider}%)` } : undefined}
                onPointerDown={() => setSelected(index)}>
                <div className="cmp-panel-head">
                  <span className="cmp-panel-index">{index + 1}</span>
                  <Text className="cmp-panel-name" ellipsis={{ tooltip: item.name }}>
                    {item.name}
                  </Text>
                </div>
                <div
                  className={`cmp-stage${dragging ? ' is-dragging' : ''}`}
                  data-compare-panel={item.id}
                  ref={(node) => {
                    if (node) stageRefs.current.set(item.id, node)
                    else stageRefs.current.delete(item.id)
                  }}
                  onPointerDown={(event) => handlePointerDown(event, item.id)}
                  onPointerMove={handlePointerMove}
                  onPointerUp={endDrag}
                  onPointerCancel={endDrag}
                  onLostPointerCapture={endDrag}
                  onDoubleClick={fitToWindow}
                >
                  {failed ? (
                    <span className="cmp-error">图片加载失败</span>
                  ) : (
                    <>
                      {!ready && (
                        <span className="cmp-loading">
                          <Spin size="small" />
                        </span>
                      )}
                      {item.src && <img
                        className="cmp-image"
                        src={item.src}
                        alt={item.name}
                        draggable={false}
                        style={imageStyle}
                        onLoad={(event) => handleImageLoaded(item.id, event)}
                        onError={() => handleImageError(item.id)}
                      />}
                    </>
                  )}
                </div>
              </div>
            )
          })}
          {split && <div className="cmp-divider" role="separator" aria-label="拖动对比分界线"
            aria-orientation="vertical" aria-valuenow={Math.round(divider)} tabIndex={0}
            style={{ left: `${divider}%` }} title="左右拖动分界线，双击居中"
            onPointerDown={event => {
              if (event.button !== 0) return
              event.preventDefault()
              event.currentTarget.setPointerCapture(event.pointerId)
              moveDivider(event)
            }}
            onPointerMove={event => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) moveDivider(event)
            }}
            onDoubleClick={() => setDivider(50)}>
            <span>↔</span>
          </div>}
        </div>
      ) : (
        <div className="cmp-empty">
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="至少选择两张图片才能对比" />
        </div>
      )}

      <div className="cmp-selection" role="group" aria-label="选择要打标的图片">
        {visibleItems.map((item, index) => (
          <button key={item.id} type="button" aria-pressed={index === selected}
            title={item.name} onClick={() => setSelected(index)}>
            <span className="cmp-dot" aria-hidden="true" />
            <span className="cmp-selected-name">{item.name}</span>
            <span className="cmp-mark">{item.status}</span>
          </button>
        ))}
      </div>
      <div className="cmp-foot">
        <span>方向键切图 · 绿点指示当前图片</span>
        <span>1 选中　2 备选　3 淘汰　0 清除</span>
        <span>滚轮缩放 · 左键平移 · F 复位 · Esc 返回</span>
      </div>
    </div>,
    document.body
  )
}
