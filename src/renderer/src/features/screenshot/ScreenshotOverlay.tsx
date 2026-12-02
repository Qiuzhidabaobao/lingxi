// 全局截图覆盖层（渲染进程）：只在 ?screenshot=1 分支挂载，铺满当前显示器。
// 交互：拖拽空白处重新框选 / 拖动选区内部移动 / 8 个手柄缩放 / 快捷键完成 / 快捷键取消。
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react'
import { api } from '@/api'
import { formatCanvasShortcut, matchesCanvasShortcut } from '@/utils/canvasShortcuts'
import { DEFAULT_CANVAS_SHORTCUTS } from '@shared/canvasShortcuts'
import type { CanvasShortcutAction, ScreenshotSource } from '@shared/types'
import './screenshot.css'

/** 选区最小边长（逻辑像素）。 */
const MIN_SIZE = 8
/** 按下到抬起的位移小于该值时视为单击，保持原选区不变。 */
const CLICK_THRESHOLD = 4
/** 8 个缩放手柄。 */
const HANDLES: Array<{ id: HandleId; label: string }> = [
  { id: 'nw', label: '左上' },
  { id: 'n', label: '上' },
  { id: 'ne', label: '右上' },
  { id: 'e', label: '右' },
  { id: 'se', label: '右下' },
  { id: 's', label: '下' },
  { id: 'sw', label: '左下' },
  { id: 'w', label: '左' }
]

type HandleId = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'
type DragMode = 'new' | 'move' | 'resize'

/** 视口坐标系（CSS 像素）里的矩形。 */
interface Rect {
  x: number
  y: number
  w: number
  h: number
}

interface Point {
  x: number
  y: number
}

/** 一次拖拽的完整上下文；用 ref 保存，避免 pointermove 里读到旧 state。 */
interface DragState {
  mode: DragMode
  handle: HandleId | null
  pointerId: number
  start: Point
  /** 拖拽开始时的选区（move / resize 的基准）。 */
  base: Rect
  /** new 模式的锚点。 */
  anchor: Point
  /** 单击空白处时用于还原的选区。 */
  previous: Rect
}

/** 裁剪结果。 */
interface CroppedImage {
  dataUrl: string
  width: number
  height: number
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function viewportSize(): { width: number; height: number } {
  return { width: window.innerWidth, height: window.innerHeight }
}

/** 整个视口作为默认选区（全屏视角）。 */
function fullViewportRect(): Rect {
  const { width, height } = viewportSize()
  return { x: 0, y: 0, w: Math.max(1, width), h: Math.max(1, height) }
}

function rectFromPoints(a: Point, b: Point): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y)
  }
}

/** 限制在视口内，并保证最小边长；视口比最小边还小时以视口为准。 */
function normalizeRect(rect: Rect): Rect {
  const { width, height } = viewportSize()
  const maxWidth = Math.max(1, width)
  const maxHeight = Math.max(1, height)
  const w = clamp(rect.w, Math.min(MIN_SIZE, maxWidth), maxWidth)
  const h = clamp(rect.h, Math.min(MIN_SIZE, maxHeight), maxHeight)
  return {
    x: clamp(rect.x, 0, maxWidth - w),
    y: clamp(rect.y, 0, maxHeight - h),
    w,
    h
  }
}

/**
 * 按手柄缩放：只移动手柄所在的那条边 / 那个角，另一侧固定。
 * 拖动超过对边时停在最小尺寸，不做翻转（截图工具里翻转选区没有实际意义）。
 */
function resizeRect(base: Rect, handle: HandleId, point: Point): Rect {
  const { width, height } = viewportSize()
  let left = base.x
  let top = base.y
  const right = base.x + base.w
  const bottom = base.y + base.h

  if (handle.includes('w')) left = clamp(point.x, 0, Math.max(0, right - MIN_SIZE))
  if (handle.includes('n')) top = clamp(point.y, 0, Math.max(0, bottom - MIN_SIZE))
  let nextRight = right
  let nextBottom = bottom
  if (handle.includes('e')) nextRight = clamp(point.x, left + MIN_SIZE, width)
  if (handle.includes('s')) nextBottom = clamp(point.y, top + MIN_SIZE, height)

  return {
    x: left,
    y: top,
    w: Math.max(MIN_SIZE, nextRight - left),
    h: Math.max(MIN_SIZE, nextBottom - top)
  }
}

function isInside(rect: Rect, point: Point): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.w &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.h
  )
}

/**
 * 选区是否铺满整个视口（默认状态）。
 * 此时没有「选区外」的空白可拖，按下应当直接开始新框选，否则用户无法框选。
 */
function isFullViewport(rect: Rect): boolean {
  const { width, height } = viewportSize()
  return rect.x <= 0 && rect.y <= 0 && rect.w >= width - 1 && rect.h >= height - 1
}

/**
 * 按原图与视口的比例裁剪选区，导出 PNG。
 * source.width 是屏幕物理像素，selection 是覆盖层 CSS 像素，两者比例即缩放系数。
 */
async function cropSelection(source: ScreenshotSource, rect: Rect): Promise<CroppedImage> {
  // 图片用 object-fit:fill 铺满窗口，因此以实际窗口视口为基准换算；
  // 不能直接用 display.bounds：Windows 会把覆盖层限制在工作区内，两者可能差几十像素。
  const viewport = viewportSize()
  const scaleX = source.width / Math.max(1, viewport.width)
  const scaleY = source.height / Math.max(1, viewport.height)
  const sx = clamp(Math.round(rect.x * scaleX), 0, Math.max(0, source.width - 1))
  const sy = clamp(Math.round(rect.y * scaleY), 0, Math.max(0, source.height - 1))
  const sw = clamp(Math.round(rect.w * scaleX), 1, source.width - sx)
  const sh = clamp(Math.round(rect.h * scaleY), 1, source.height - sy)

  const image = new Image()
  image.src = source.dataUrl
  await image.decode()

  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, sw)
  canvas.height = Math.max(1, sh)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建裁剪画布')
  // 截图按 1:1 还原物理像素，不使用平滑，避免文字发虚
  ctx.imageSmoothingEnabled = false
  ctx.drawImage(image, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height)
  return { dataUrl: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height }
}

/**
 * 取当前生效的快捷键：主进程已把设置快照放进 source；
 * 旧版本主进程给的 source 可能没有 shortcuts 字段，逐项回退到共享默认值。
 */
function shortcutOf(source: ScreenshotSource | null, action: CanvasShortcutAction): string {
  const value = source?.shortcuts?.[action]
  return typeof value === 'string' && value.trim() ? value : DEFAULT_CANVAS_SHORTCUTS[action]
}

export default function ScreenshotOverlay(): JSX.Element {
  const [source, setSource] = useState<ScreenshotSource | null>(null)
  const [selection, setSelection] = useState<Rect>(() => fullViewportRect())
  const [loadError, setLoadError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // 覆盖层按键以主进程下发的设置快照为准，保证与设置页所选快捷键一致
  const cancelKey = shortcutOf(source, 'cancel')
  const confirmKey = shortcutOf(source, 'screenshotConfirm')

  const rootRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<DragState | null>(null)
  const detachRef = useRef<(() => void) | null>(null)

  /** 结束当前拖拽并移除全局监听。 */
  const stopDrag = useCallback((): void => {
    detachRef.current?.()
    detachRef.current = null
    dragRef.current = null
  }, [])

  const beginDrag = useCallback(
    (state: DragState): void => {
      stopDrag()
      dragRef.current = state
      const captureTarget = rootRef.current
      try {
        captureTarget?.setPointerCapture(state.pointerId)
      } catch {
        /* 指针可能已经释放 */
      }

      const onMove = (event: PointerEvent): void => {
        const drag = dragRef.current
        if (!drag || event.pointerId !== drag.pointerId) return
        const point: Point = { x: event.clientX, y: event.clientY }

        if (drag.mode === 'move') {
          const { width, height } = viewportSize()
          const x = clamp(drag.base.x + point.x - drag.start.x, 0, Math.max(0, width - drag.base.w))
          const y = clamp(
            drag.base.y + point.y - drag.start.y,
            0,
            Math.max(0, height - drag.base.h)
          )
          setSelection({ x, y, w: drag.base.w, h: drag.base.h })
          return
        }

        if (drag.mode === 'resize' && drag.handle) {
          setSelection(resizeRect(drag.base, drag.handle, point))
          return
        }

        setSelection(normalizeRect(rectFromPoints(drag.anchor, point)))
      }

      const onUp = (event: PointerEvent): void => {
        const drag = dragRef.current
        if (!drag || event.pointerId !== drag.pointerId) return
        if (drag.mode === 'new') {
          const moved =
            Math.abs(event.clientX - drag.start.x) + Math.abs(event.clientY - drag.start.y)
          // 单击空白处不算重新框选，保持原选区
          if (moved < CLICK_THRESHOLD) setSelection(drag.previous)
        }
        try {
          captureTarget?.releasePointerCapture(event.pointerId)
        } catch {
          /* 指针可能已经释放 */
        }
        stopDrag()
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
      detachRef.current = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
      }
    },
    [stopDrag]
  )

  // 组件卸载时清理全局监听
  useEffect(() => stopDrag, [stopDrag])

  // 挂载后主动拉取屏幕原图：主进程事件可能早于 React 订阅，这里用主动拉取规避时序问题
  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const result = await api.screenshot.ready()
        if (!active) return
        if (!result.ok || !result.data) {
          setLoadError(result.error || '无法获取屏幕画面')
          return
        }
        setSource(result.data)
        setSelection(fullViewportRect())
      } catch (err) {
        if (!active) return
        setLoadError(err instanceof Error ? err.message : '无法获取屏幕画面')
      }
    })()
    return () => {
      active = false
    }
  }, [])

  // 覆盖层不可缩放，但显示器分辨率变化时仍把选区收进视口
  useEffect(() => {
    const onResize = (): void => setSelection((prev) => normalizeRect(prev))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  /** 取消截图：交给主进程关窗口；通道不可用时自己兜底关闭。 */
  const cancel = useCallback(async (): Promise<void> => {
    try {
      const result = await api.screenshot.cancel()
      if (!result.ok) window.close()
    } catch {
      window.close()
    }
  }, [])

  /** 完成截图：裁剪 → 回传主进程（写剪贴板 + 关闭覆盖层 + 转发主窗口）。 */
  const complete = useCallback(async (): Promise<void> => {
    if (!source || busy) return
    if (selection.w < MIN_SIZE || selection.h < MIN_SIZE) {
      setNotice('选区太小，请重新框选')
      return
    }
    setBusy(true)
    setNotice(null)
    try {
      const cropped = await cropSelection(source, selection)
      const result = await api.screenshot.complete({
        dataUrl: cropped.dataUrl,
        width: cropped.width,
        height: cropped.height
      })
      if (!result.ok) {
        setNotice(result.error || '截图保存失败，请重试')
        setBusy(false)
      }
      // 成功时主进程会关闭本窗口，这里不需要复位状态
    } catch (err) {
      console.error('截图裁剪失败', err)
      setNotice('截图处理失败，请重试')
      setBusy(false)
    }
  }, [source, selection, busy])

  /** 重置为整个屏幕（全屏选区）。 */
  const resetSelection = useCallback((): void => {
    if (busy) return
    setSelection(fullViewportRect())
    setNotice(null)
  }, [busy])

  // 键盘快捷键：取消键取消、完成键完成；都来自设置快照，不硬编码 Escape / Enter
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (matchesCanvasShortcut(event, cancelKey)) {
        event.preventDefault()
        void cancel()
        return
      }
      if (matchesCanvasShortcut(event, confirmKey)) {
        event.preventDefault()
        void complete()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [cancel, complete, cancelKey, confirmKey])

  /** 根节点按下：选区外重新框选，选区内移动（铺满视口时直接开始新框选）。 */
  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      if (busy || loadError || !source) return
      if (event.button !== 0) return
      event.preventDefault()
      const point: Point = { x: event.clientX, y: event.clientY }
      const inside = !isFullViewport(selection) && isInside(selection, point)
      beginDrag({
        mode: inside ? 'move' : 'new',
        handle: null,
        pointerId: event.pointerId,
        start: point,
        base: selection,
        anchor: point,
        previous: selection
      })
    },
    [busy, loadError, source, selection, beginDrag]
  )

  /** 手柄按下：开始缩放，stopPropagation 避免被根节点当成新框选。 */
  const handleHandleDown = useCallback(
    (handle: HandleId) =>
      (event: ReactPointerEvent<HTMLSpanElement>): void => {
        if (busy) return
        if (event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        const point: Point = { x: event.clientX, y: event.clientY }
        beginDrag({
          mode: 'resize',
          handle,
          pointerId: event.pointerId,
          start: point,
          base: selection,
          anchor: point,
          previous: selection
        })
      },
    [busy, selection, beginDrag]
  )

  /** 右键取消截图。 */
  const handleContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>): void => {
      event.preventDefault()
      void cancel()
    },
    [cancel]
  )

  /** 双击选区直接完成。 */
  const handleSelectionDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>): void => {
      event.stopPropagation()
      void complete()
    },
    [complete]
  )

  if (loadError) {
    return (
      <div className="lx-shot-root lx-shot-root--error">
        <div className="lx-shot-error">
          <div className="lx-shot-error-title">无法获取屏幕画面</div>
          <div className="lx-shot-error-text">{loadError}</div>
          <button
            type="button"
            className="lx-shot-btn lx-shot-btn--primary"
            onClick={() => void cancel()}
          >
            关闭
          </button>
        </div>
      </div>
    )
  }

  if (!source) {
    return (
      <div className="lx-shot-root lx-shot-root--loading">
        <div className="lx-shot-loading">正在准备截图…</div>
      </div>
    )
  }

  const viewport = viewportSize()
  const scaleX = source.width / Math.max(1, viewport.width)
  const scaleY = source.height / Math.max(1, viewport.height)
  const labelWidth = Math.max(1, Math.round(selection.w * scaleX))
  const labelHeight = Math.max(1, Math.round(selection.h * scaleY))

  return (
    <div
      ref={rootRef}
      className={`lx-shot-root${busy ? ' is-busy' : ''}`}
      onPointerDown={handlePointerDown}
      onContextMenu={handleContextMenu}
    >
      <img className="lx-shot-image" src={source.dataUrl} alt="" draggable={false} />

      <div
        className="lx-shot-selection"
        style={{
          left: `${selection.x}px`,
          top: `${selection.y}px`,
          width: `${selection.w}px`,
          height: `${selection.h}px`
        }}
        onDoubleClick={handleSelectionDoubleClick}
      >
        <span
          className="lx-shot-size"
          style={selection.y >= 32 ? { left: '0px', top: '-26px' } : { left: '8px', top: '8px' }}
        >
          {labelWidth} × {labelHeight}
        </span>
        {HANDLES.map((handle) => (
          <span
            key={handle.id}
            className={`lx-shot-handle lx-shot-handle--${handle.id}`}
            title={handle.label}
            onPointerDown={handleHandleDown(handle.id)}
          />
        ))}
      </div>

      <div
        className="lx-shot-toolbar"
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <button type="button" className="lx-shot-btn" disabled={busy} onClick={resetSelection}>
          全屏
        </button>
        <button
          type="button"
          className="lx-shot-btn"
          title={`取消（${formatCanvasShortcut(cancelKey)}）`}
          disabled={busy}
          onClick={() => void cancel()}
        >
          取消
        </button>
        <button
          type="button"
          className="lx-shot-btn lx-shot-btn--primary"
          title={`完成（${formatCanvasShortcut(confirmKey)}）`}
          disabled={busy}
          onClick={() => void complete()}
        >
          {busy ? '处理中…' : '完成'}
        </button>
      </div>

      {notice ? <div className="lx-shot-notice">{notice}</div> : null}
      {busy ? <div className="lx-shot-busy">正在处理截图…</div> : null}
    </div>
  )
}
