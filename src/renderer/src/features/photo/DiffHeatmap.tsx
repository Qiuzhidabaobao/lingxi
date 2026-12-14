// 2026-12-03 · 1.0.0 摄影版差异热图：逐像素 RGB 差异着色、阈值 / 透明度可调，并支持左右并排 + 热图合成 PNG 导出。
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Alert, Button, Empty, Slider, Spin, Typography, message } from 'antd'
import { CloseOutlined, DownloadOutlined, SwapOutlined } from '@ant-design/icons'
import type { CSSProperties } from 'react'

const { Text } = Typography

/** 长边超过该阈值时按比例缩小，避免超大图的 ImageData 撑爆内存。 */
const SHRINK_TRIGGER = 4000
/** 缩小后的长边像素。 */
const MAX_LONG_EDGE = 3000
/** 默认阈值（%）：低于该差异强度的像素完全透明。 */
const DEFAULT_THRESHOLD = 8
/** 默认叠加透明度（%）。 */
const DEFAULT_OPACITY = 70
/** 浮层层级：高于选片台全屏层（2000）。 */
const OVERLAY_Z_INDEX = 2100
/** 导出拼图的间距与留白（px）。 */
const EXPORT_GAP = 24
const EXPORT_PADDING = 24
const EXPORT_HEADER = 44

export interface DiffImage {
  name: string
  src: string
}

export interface DiffHeatmapProps {
  open: boolean
  left: DiffImage | null
  right: DiffImage | null
  onClose: () => void
}

interface SizeInfo {
  width: number
  height: number
}

interface DiffResult {
  /** 计算尺寸（长边超限时为缩小后的尺寸） */
  width: number
  height: number
  /** 每像素归一化差异强度，值域 0–255 对应 0–1（|ΔR|+|ΔG|+|ΔB| / 765） */
  intensity: Uint8Array
  mean: number
  max: number
  /** 默认阈值以上像素占比 */
  aboveThresholdRatio: number
  naturalWidth: number
  naturalHeight: number
  /** 计算宽度 / 原始宽度，< 1 表示为了内存做了缩放 */
  workingScale: number
}

type Phase = 'idle' | 'loading' | 'ready' | 'mismatch' | 'error'

interface ColorStop {
  at: number
  r: number
  g: number
  b: number
}

/** 蓝 → 青 → 黄 → 红：差异越强越靠后。 */
const HEAT_STOPS: readonly ColorStop[] = [
  { at: 0, r: 30, g: 90, b: 255 },
  { at: 0.34, r: 0, g: 220, b: 220 },
  { at: 0.67, r: 255, g: 220, b: 40 },
  { at: 1, r: 255, g: 48, b: 48 }
]

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** 线性插值取渐变色，value 为 0–1 的差异强度。 */
function heatColor(value: number): ColorStop {
  const target = clamp(value, 0, 1)
  for (let index = 1; index < HEAT_STOPS.length; index += 1) {
    const previous = HEAT_STOPS[index - 1]
    const current = HEAT_STOPS[index]
    if (target <= current.at) {
      const span = current.at - previous.at
      const ratio = span > 0 ? (target - previous.at) / span : 0
      return {
        at: target,
        r: Math.round(previous.r + (current.r - previous.r) * ratio),
        g: Math.round(previous.g + (current.g - previous.g) * ratio),
        b: Math.round(previous.b + (current.b - previous.b) * ratio)
      }
    }
  }
  return { ...HEAT_STOPS[HEAT_STOPS.length - 1], at: target }
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.crossOrigin = 'anonymous'
    image.decoding = 'async'
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('图片加载失败'))
    image.src = src
  })
}

function drawToImageData(image: HTMLImageElement, width: number, height: number): ImageData {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('无法创建 2D 画布上下文')
  context.drawImage(image, 0, 0, width, height)
  return context.getImageData(0, 0, width, height)
}

/** 逐像素计算 RGB 差异；超大图先按比例缩到长边 3000 再算（左右同比例）。 */
function computeDiff(left: HTMLImageElement, right: HTMLImageElement): DiffResult {
  const naturalWidth = left.naturalWidth
  const naturalHeight = left.naturalHeight
  const longEdge = Math.max(naturalWidth, naturalHeight)
  const shrink = longEdge > SHRINK_TRIGGER ? MAX_LONG_EDGE / longEdge : 1
  const width = Math.max(1, Math.round(naturalWidth * shrink))
  const height = Math.max(1, Math.round(naturalHeight * shrink))

  const leftPixels = drawToImageData(left, width, height).data
  const rightPixels = drawToImageData(right, width, height).data
  // 用 Uint8 存归一化强度：3000×3000 时只占 9MB（Float32 要 36MB），着色误差 < 0.4%。
  const intensity = new Uint8Array(width * height)
  const defaultThreshold = DEFAULT_THRESHOLD / 100
  let total = 0
  let max = 0
  let above = 0

  for (let index = 0, offset = 0; index < intensity.length; index += 1, offset += 4) {
    const difference =
      Math.abs(leftPixels[offset] - rightPixels[offset]) +
      Math.abs(leftPixels[offset + 1] - rightPixels[offset + 1]) +
      Math.abs(leftPixels[offset + 2] - rightPixels[offset + 2])
    const normalized = difference / 765
    intensity[index] = Math.round(normalized * 255)
    total += normalized
    if (normalized > max) max = normalized
    if (normalized >= defaultThreshold) above += 1
  }

  return {
    width,
    height,
    intensity,
    mean: intensity.length > 0 ? total / intensity.length : 0,
    max,
    aboveThresholdRatio: intensity.length > 0 ? above / intensity.length : 0,
    naturalWidth,
    naturalHeight,
    workingScale: naturalWidth > 0 ? width / naturalWidth : 1
  }
}

/** 按当前阈值 / 透明度把差异强度画到目标 canvas（透明背景）。 */
function renderHeatmap(
  canvas: HTMLCanvasElement,
  diff: DiffResult,
  threshold: number,
  opacity: number
): void {
  if (canvas.width !== diff.width || canvas.height !== diff.height) {
    canvas.width = diff.width
    canvas.height = diff.height
  }
  const context = canvas.getContext('2d')
  if (!context) return
  const thresholdValue = clamp(threshold, 0, 1)
  const alphaScale = clamp(opacity, 0, 1)
  const span = Math.max(1e-6, 1 - thresholdValue)
  const imageData = context.createImageData(diff.width, diff.height)
  const pixels = imageData.data

  for (let index = 0, offset = 0; index < diff.intensity.length; index += 1, offset += 4) {
    const value = diff.intensity[index] / 255
    if (value < thresholdValue) {
      pixels[offset] = 0
      pixels[offset + 1] = 0
      pixels[offset + 2] = 0
      pixels[offset + 3] = 0
      continue
    }
    // 高于阈值后重新归一化，保证刚过阈值的像素也有一点颜色。
    const level = clamp((value - thresholdValue) / span, 0, 1)
    const color = heatColor(level)
    pixels[offset] = color.r
    pixels[offset + 1] = color.g
    pixels[offset + 2] = color.b
    pixels[offset + 3] = Math.round(255 * alphaScale * (0.35 + 0.65 * level))
  }

  context.putImageData(imageData, 0, 0)
}

function fitText(context: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (context.measureText(text).width <= maxWidth) return text
  let result = text
  while (result.length > 1 && context.measureText(`${result}…`).width > maxWidth) {
    result = result.slice(0, -1)
  }
  return `${result}…`
}

/** 导出：左图 / 右图 / 热图三栏并排，深色背景 + 文件名标题。 */
function buildExportCanvas(options: {
  leftImage: HTMLImageElement
  rightImage: HTMLImageElement
  heatmap: HTMLCanvasElement
  width: number
  height: number
  leftName: string
  rightName: string
}): HTMLCanvasElement {
  const { leftImage, rightImage, heatmap, width, height, leftName, rightName } = options
  const canvas = document.createElement('canvas')
  canvas.width = EXPORT_PADDING * 2 + width * 3 + EXPORT_GAP * 2
  canvas.height = EXPORT_PADDING * 2 + EXPORT_HEADER + height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('无法创建导出画布')

  context.fillStyle = '#0b0d10'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.font = '600 18px "Microsoft YaHei", "PingFang SC", sans-serif'
  context.textBaseline = 'middle'
  context.fillStyle = '#cbd5e1'

  const startY = EXPORT_PADDING + EXPORT_HEADER
  const columns: Array<{ label: string; paint: (x: number, y: number) => void }> = [
    {
      label: `左 · ${leftName}`,
      paint: (x, y) => context.drawImage(leftImage, x, y, width, height)
    },
    {
      label: `右 · ${rightName}`,
      paint: (x, y) => context.drawImage(rightImage, x, y, width, height)
    },
    {
      label: '差异热图',
      paint: (x, y) => context.drawImage(heatmap, x, y, width, height)
    }
  ]

  columns.forEach((column, index) => {
    const x = EXPORT_PADDING + index * (width + EXPORT_GAP)
    context.fillText(fitText(context, column.label, width), x, EXPORT_PADDING + EXPORT_HEADER / 2)
    column.paint(x, startY)
  })

  return canvas
}

function sanitizeName(value: string): string {
  return value
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 60)
}

function buildExportFileName(leftName?: string, rightName?: string): string {
  const stamp = new Date()
    .toISOString()
    .slice(0, 19)
    .replace(/[:T]/g, '-')
  return `差异热图_${sanitizeName(leftName ?? '左图')}_${sanitizeName(rightName ?? '右图')}_${stamp}.png`
}

const ROOT_STYLE: CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: OVERLAY_Z_INDEX,
  display: 'flex',
  flexDirection: 'column',
  overflow: 'hidden',
  color: '#e5e7eb',
  background: '#0b0d10'
}

const TOP_BAR_STYLE: CSSProperties = {
  display: 'flex',
  flexShrink: 0,
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 16,
  padding: '10px 18px',
  background: 'rgba(15, 18, 22, 0.96)',
  borderBottom: '1px solid #222831'
}

const TITLE_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
  minWidth: 0
}

const META_STYLE: CSSProperties = {
  fontSize: 12,
  color: '#8b949e'
}

const BODY_STYLE: CSSProperties = {
  display: 'flex',
  flex: 1,
  minHeight: 0
}

const STAGE_STYLE: CSSProperties = {
  display: 'flex',
  flex: 1,
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: 0,
  minHeight: 0,
  padding: 16,
  overflow: 'hidden',
  background: '#0d1014'
}

const CENTER_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 12
}

const FRAME_STYLE: CSSProperties = {
  position: 'relative',
  display: 'inline-block',
  maxWidth: '100%',
  maxHeight: '70vh',
  lineHeight: 0
}

const BASE_IMAGE_STYLE: CSSProperties = {
  position: 'absolute',
  inset: 0,
  zIndex: 0,
  width: '100%',
  height: '100%',
  objectFit: 'fill'
}

const CANVAS_STYLE: CSSProperties = {
  position: 'relative',
  zIndex: 1,
  display: 'block',
  width: 'auto',
  height: 'auto',
  maxWidth: '100%',
  maxHeight: '70vh',
  objectFit: 'contain'
}

const SIDE_STYLE: CSSProperties = {
  display: 'flex',
  flexShrink: 0,
  flexDirection: 'column',
  gap: 14,
  width: 340,
  padding: '18px 18px 24px',
  overflowY: 'auto',
  background: 'rgba(15, 18, 22, 0.96)',
  borderLeft: '1px solid #1f252d'
}

const FIELD_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4
}

const FIELD_LABEL_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  justifyContent: 'space-between',
  gap: 8
}

const LABEL_STYLE: CSSProperties = {
  fontSize: 12,
  color: '#cbd5e1'
}

const VALUE_STYLE: CSSProperties = {
  fontSize: 12,
  color: '#93c5fd',
  fontVariantNumeric: 'tabular-nums'
}

const HINT_STYLE: CSSProperties = {
  fontSize: 11,
  color: '#6b7280'
}

const LEGEND_STYLE: CSSProperties = {
  height: 8,
  borderRadius: 999,
  background:
    'linear-gradient(90deg, rgb(30,90,255) 0%, rgb(0,220,220) 34%, rgb(255,220,40) 67%, rgb(255,48,48) 100%)'
}

const LEGEND_ROW_STYLE: CSSProperties = {
  display: 'flex',
  justifyContent: 'space-between',
  fontSize: 11,
  color: '#6b7280'
}

const STATS_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  padding: '10px 12px',
  fontSize: 12,
  background: '#111418',
  border: '1px solid #1f252d',
  borderRadius: 8
}

const STAT_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  justifyContent: 'space-between',
  gap: 8
}

const FOOT_STYLE: CSSProperties = {
  display: 'flex',
  flexShrink: 0,
  flexWrap: 'wrap',
  gap: '6px 18px',
  padding: '8px 18px',
  fontSize: 11,
  color: '#6b7280',
  background: 'rgba(15, 18, 22, 0.96)',
  borderTop: '1px solid #1b2129'
}

export default function DiffHeatmap({
  open,
  left,
  right,
  onClose
}: DiffHeatmapProps): JSX.Element | null {
  const leftSrc = left?.src ?? null
  const rightSrc = right?.src ?? null

  const [phase, setPhase] = useState<Phase>('idle')
  const [diff, setDiff] = useState<DiffResult | null>(null)
  const [errorMessage, setErrorMessage] = useState('')
  const [sizeInfo, setSizeInfo] = useState<{ left: SizeInfo; right: SizeInfo } | null>(null)
  const [threshold, setThreshold] = useState(DEFAULT_THRESHOLD)
  const [opacity, setOpacity] = useState(DEFAULT_OPACITY)
  const [heatOnly, setHeatOnly] = useState(false)
  const [exporting, setExporting] = useState(false)

  const heatmapRef = useRef<HTMLCanvasElement | null>(null)
  const imagesRef = useRef<{ left: HTMLImageElement; right: HTMLImageElement } | null>(null)

  // 每次打开重置阈值 / 透明度 / 显示模式，避免继承上一组图片的调节状态。
  useEffect(() => {
    if (!open) return
    setThreshold(DEFAULT_THRESHOLD)
    setOpacity(DEFAULT_OPACITY)
    setHeatOnly(false)
  }, [open])

  // 加载左右图并在空闲时按像素计算差异；依赖只取 src，避免 lead 每次渲染传新对象时重复计算大图。
  useEffect(() => {
    setDiff(null)
    setPhase('idle')
    setErrorMessage('')
    setSizeInfo(null)
    imagesRef.current = null
    if (!open) return
    if (!leftSrc || !rightSrc) return

    let cancelled = false
    setPhase('loading')
    // 延后一帧执行重计算，先让加载态渲染出来，避免同步像素循环卡住首屏。
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const [leftImage, rightImage] = await Promise.all([
            loadImageElement(leftSrc),
            loadImageElement(rightSrc)
          ])
          if (cancelled) return
          const leftSize: SizeInfo = {
            width: leftImage.naturalWidth,
            height: leftImage.naturalHeight
          }
          const rightSize: SizeInfo = {
            width: rightImage.naturalWidth,
            height: rightImage.naturalHeight
          }
          setSizeInfo({ left: leftSize, right: rightSize })
          if (leftSize.width !== rightSize.width || leftSize.height !== rightSize.height) {
            setPhase('mismatch')
            return
          }
          const result = computeDiff(leftImage, rightImage)
          if (cancelled) return
          imagesRef.current = { left: leftImage, right: rightImage }
          setDiff(result)
          setPhase('ready')
        } catch (error) {
          if (cancelled) return
          setErrorMessage(error instanceof Error ? error.message : '图片加载失败')
          setPhase('error')
        }
      })()
    }, 30)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [open, leftSrc, rightSrc])

  // 阈值 / 透明度 / 模式变化时按帧重绘热图（大图重绘约几十毫秒，rAF 合并连续拖动）。
  useEffect(() => {
    if (!open || !diff) return
    const canvas = heatmapRef.current
    if (!canvas) return
    const frame = window.requestAnimationFrame(() => {
      renderHeatmap(canvas, diff, threshold / 100, opacity / 100)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [open, diff, threshold, opacity])

  // 打开时锁滚动，关闭 / 卸载时恢复。
  useEffect(() => {
    if (!open) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previousOverflow
    }
  }, [open])

  // Esc 关闭；输入类控件不拦截。
  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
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
      }
      event.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, onClose])

  if (!open) return null

  const ready = phase === 'ready' && diff !== null
  const hasPair = Boolean(left && right)

  const handleExport = (): void => {
    const images = imagesRef.current
    if (!diff || !images || exporting) return
    setExporting(true)
    try {
      const heatCanvas = document.createElement('canvas')
      renderHeatmap(heatCanvas, diff, threshold / 100, opacity / 100)
      const composite = buildExportCanvas({
        leftImage: images.left,
        rightImage: images.right,
        heatmap: heatCanvas,
        width: diff.width,
        height: diff.height,
        leftName: left?.name ?? '左图',
        rightName: right?.name ?? '右图'
      })
      composite.toBlob((blob) => {
        setExporting(false)
        if (!blob) {
          message.error('导出失败：无法生成 PNG')
          return
        }
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = buildExportFileName(left?.name, right?.name)
        document.body.appendChild(link)
        link.click()
        document.body.removeChild(link)
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
        message.success('对比图已导出')
      }, 'image/png')
    } catch (error) {
      setExporting(false)
      message.error(error instanceof Error ? `导出失败：${error.message}` : '导出失败')
    }
  }

  const renderStage = (): JSX.Element => {
    if (!left || !right) {
      return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请选择左右两张图片进行对比" />
    }
    if (phase === 'mismatch') {
      return (
        <div style={CENTER_STYLE}>
          <Alert
            type="warning"
            showIcon
            message="两张图片尺寸不同，无法逐像素对比"
            description={
              sizeInfo
                ? `左 ${sizeInfo.left.width} × ${sizeInfo.left.height}，右 ${sizeInfo.right.width} × ${sizeInfo.right.height}`
                : undefined
            }
            style={{ maxWidth: 540 }}
          />
        </div>
      )
    }
    if (phase === 'error') {
      return (
        <div style={CENTER_STYLE}>
          <Alert
            type="error"
            showIcon
            message="图片加载失败"
            description={errorMessage || '无法读取图片数据'}
            style={{ maxWidth: 540 }}
          />
        </div>
      )
    }
    if (!ready || !diff) {
      return (
        <div style={CENTER_STYLE}>
          <Spin />
          <Text style={META_STYLE}>正在按像素计算差异…</Text>
        </div>
      )
    }
    return (
      <div style={FRAME_STYLE}>
        {/* 原图始终挂载，只切换可见性：避免切换模式时重新解码大图造成闪动 / 布局跳动。 */}
        <img
          src={left.src}
          alt={left.name}
          draggable={false}
          style={{ ...BASE_IMAGE_STYLE, visibility: heatOnly ? 'hidden' : 'visible' }}
        />
        <canvas ref={heatmapRef} style={CANVAS_STYLE} role="img" aria-label="差异热图" />
      </div>
    )
  }

  return createPortal(
    <div style={ROOT_STYLE} role="dialog" aria-modal="true" aria-label="差异热图">
      <div style={TOP_BAR_STYLE}>
        <div style={TITLE_STYLE}>
          <Text strong style={{ color: '#f3f4f6' }}>
            差异热图
          </Text>
          <Text style={META_STYLE}>
            {diff
              ? `${diff.naturalWidth} × ${diff.naturalHeight}${
                  diff.workingScale < 1 ? ` · 计算尺寸 ${diff.width} × ${diff.height}` : ''
                }`
              : hasPair
                ? '逐像素 RGB 差异 · 蓝 → 青 → 黄 → 红'
                : '未选择图片'}
          </Text>
        </div>
        <Button
          type="text"
          icon={<CloseOutlined />}
          onClick={onClose}
          style={{ color: '#e5e7eb' }}
        >
          关闭
        </Button>
      </div>

      <div style={BODY_STYLE}>
        <div style={STAGE_STYLE}>{renderStage()}</div>

        <aside style={SIDE_STYLE}>
          <div style={FIELD_STYLE}>
            <div style={FIELD_LABEL_ROW_STYLE}>
              <Text style={LABEL_STYLE}>叠加透明度</Text>
              <Text style={VALUE_STYLE}>{opacity}%</Text>
            </div>
            <Slider
              min={0}
              max={100}
              value={opacity}
              disabled={!ready}
              onChange={(value) => setOpacity(value)}
              tooltip={{ formatter: (value) => `${value ?? 0}%` }}
            />
            <Text style={HINT_STYLE}>控制热图叠在照片上的不透明度。</Text>
          </div>

          <div style={FIELD_STYLE}>
            <div style={FIELD_LABEL_ROW_STYLE}>
              <Text style={LABEL_STYLE}>差异阈值</Text>
              <Text style={VALUE_STYLE}>{threshold}%</Text>
            </div>
            <Slider
              min={0}
              max={50}
              value={threshold}
              disabled={!ready}
              onChange={(value) => setThreshold(value)}
              tooltip={{ formatter: (value) => `${value ?? 0}%` }}
            />
            <Text style={HINT_STYLE}>低于阈值的像素保持透明，只显示明显差异。</Text>
          </div>

          <div style={FIELD_STYLE}>
            <Text style={LABEL_STYLE}>差异强度</Text>
            <div style={LEGEND_STYLE} />
            <div style={LEGEND_ROW_STYLE}>
              <span>低</span>
              <span>高</span>
            </div>
          </div>

          {diff && (
            <div style={STATS_STYLE}>
              <div style={STAT_ROW_STYLE}>
                <span style={HINT_STYLE}>平均差异</span>
                <span>{(diff.mean * 100).toFixed(1)}%</span>
              </div>
              <div style={STAT_ROW_STYLE}>
                <span style={HINT_STYLE}>最大差异</span>
                <span>{(diff.max * 100).toFixed(1)}%</span>
              </div>
              <div style={STAT_ROW_STYLE}>
                <span style={HINT_STYLE}>超过默认阈值像素</span>
                <span>{(diff.aboveThresholdRatio * 100).toFixed(1)}%</span>
              </div>
            </div>
          )}

          <Button
            block
            icon={<SwapOutlined />}
            disabled={!ready}
            onClick={() => setHeatOnly((previous) => !previous)}
          >
            {heatOnly ? '叠加原图' : '只看热图'}
          </Button>

          <Button
            block
            type="primary"
            icon={<DownloadOutlined />}
            disabled={!ready}
            loading={exporting}
            onClick={handleExport}
          >
            导出对比图
          </Button>

          <Text style={HINT_STYLE}>
            导出为「左图 | 右图 | 热图」三栏 PNG；热图按当前阈值与透明度烘焙。
          </Text>
        </aside>
      </div>

      <div style={FOOT_STYLE}>
        <span>逐像素差异 = |ΔR| + |ΔG| + |ΔB|（0–765）归一化后按阈值着色</span>
        <span>
          {sizeInfo && phase === 'mismatch'
            ? '尺寸不一致时已禁用热图生成'
            : 'Esc 关闭 · 大图自动缩到长边 3000 计算'}
        </span>
      </div>
    </div>,
    document.body
  )
}
