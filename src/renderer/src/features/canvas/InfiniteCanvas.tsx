// 无限画布：纯 DOM / CSS 实现，不引入任何绘图库。
// 画布数据（节点、素材、视口）统一走 api.canvas.* 持久化；本文件只负责交互与渲染。
import {Workbench,type Placement,type Target} from '../editor/Workbench'
import {call} from '../editor/ModelSettings'
import type {RefImage} from '../editor/aiImages'
import {BulbOutlined,NodeIndexOutlined} from '@ant-design/icons'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  CSSProperties,
  DragEvent as ReactDragEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { Tooltip, message } from 'antd'
import {
  AimOutlined,
  AppstoreOutlined,
  BorderOutlined,
  CameraOutlined,
  CloseOutlined,
  CustomerServiceOutlined,
  DragOutlined,
  FileExcelOutlined,
  FileImageOutlined,
  FilePdfOutlined,
  FilePptOutlined,
  FileTextOutlined,
  FileUnknownOutlined,
  FileWordOutlined,
  FileZipOutlined,
  FontSizeOutlined,
  FullscreenOutlined,
  GroupOutlined,
  ImportOutlined,
  LogoutOutlined,
  PushpinFilled,
  PushpinOutlined,
  RedoOutlined,
  ReloadOutlined,
  UndoOutlined,
  UngroupOutlined
} from '@ant-design/icons'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import { formatCanvasShortcut, matchesCanvasShortcut } from '@/utils/canvasShortcuts'
import { DEFAULT_CANVAS_SHORTCUTS } from '@shared/canvasShortcuts'
import { CANVAS_PROTOCOL } from '@shared/types'
import type {
  CanvasAsset,
  CanvasAssetKind,
  CanvasBoard,
  CanvasNode,
  CanvasPlacementMode,
  CanvasShortcutMap,
  ScreenshotResult
} from '@shared/types'
import './canvas.css'

// ---------------- 常量 ----------------

/** 网格吸附步长。 */
const GRID_SIZE = 24
/** 分组包围盒外扩距离。 */
const GROUP_PADDING = 16
const MIN_ZOOM = 0.1
const MAX_ZOOM = 4
/** 画布保存防抖。 */
const SAVE_DELAY = 300
/** 判定「拖动」而不是「点击」的像素阈值。 */
const DRAG_THRESHOLD = 4
/** 节点缩放下限（与 normalizeBoard 的兜底值保持一致）。 */
const MIN_NODE_SIZE = 24
/** 撤销历史最多保留的步数。 */
const MAX_HISTORY = 100
/** 对象关键点吸附的屏幕像素阈值。 */
const OBJECT_SNAP_PX = 8
const TEXT_WIDTH = 320
const TEXT_HEIGHT = 60
const IMAGE_SIZE = { width: 320, height: 240 }
const VIDEO_SIZE = { width: 480, height: 270 }
const AUDIO_SIZE = { width: 360, height: 90 }
const DOCUMENT_SIZE = { width: 260, height: 90 }
const ASSET_SIZES: Record<CanvasAssetKind, { width: number; height: number }> = {
  image: IMAGE_SIZE,
  video: VIDEO_SIZE,
  audio: AUDIO_SIZE,
  document: DOCUMENT_SIZE
}

/** 窗口置顶偏好的本地存储键：仅记录用户上次的选择，真实状态以主进程为准。 */
const TOPMOST_STORAGE_KEY = 'dfm-canvas-topmost'

/** 对象关键点：左上、上中、右上、左中、中心、右中、左下、下中、右下。 */
const KEY_POINT_FACTORS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [0.5, 0],
  [1, 0],
  [0, 0.5],
  [0.5, 0.5],
  [1, 0.5],
  [0, 1],
  [0.5, 1],
  [1, 1]
]

/** 缩放手柄：四角 + 四边，n / s / w / e 表示拖动时贴住的那条边。 */
type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

const RESIZE_HANDLES: readonly ResizeHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

/** 手柄对应的鼠标样式：拖动过程中会整体套到画布上。 */
const HANDLE_CURSORS: Record<ResizeHandle, string> = {
  nw: 'nwse-resize',
  n: 'ns-resize',
  ne: 'nesw-resize',
  e: 'ew-resize',
  se: 'nwse-resize',
  s: 'ns-resize',
  sw: 'nesw-resize',
  w: 'ew-resize'
}

// ---------------- 基础工具 ----------------

interface Point {
  x: number
  y: number
}

interface Shift {
  dx: number
  dy: number
}

/** 世界坐标下的矩形（节点几何 / 选区包围盒）。 */
interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * 撤销快照：节点 + 素材 + 选中状态。
 * 不包含 viewport —— 平移 / 缩放属浏览动作，撤销不应该把视口跳回去。
 */
interface CanvasSnapshot {
  /** 快照所属项目：跨项目 undo 一律丢弃，避免把节点的旧画板写进新项目。 */
  projectId: string
  nodes: CanvasNode[]
  assets: CanvasAsset[]
  selectedIds: string[]
}

interface HistoryStack {
  past: CanvasSnapshot[]
  future: CanvasSnapshot[]
}

interface HistoryState {
  canUndo: boolean
  canRedo: boolean
}

/** 画布根节点的内联样式：把视口状态同步给网格背景。 */
type CanvasRootStyle = CSSProperties & {
  '--lx-grid-x': string
  '--lx-grid-y': string
  '--lx-grid-size': string
  '--lx-resize-cursor'?: string
}

interface PanDrag {
  kind: 'pan'
  startClientX: number
  startClientY: number
  startX: number
  startY: number
  button: number
  moved: boolean
}

interface NodeDrag {
  kind: 'nodes'
  startClientX: number
  startClientY: number
  zoom: number
  moved: boolean
  /** 手势开始前的快照：只有真正发生位移才在松手时压入历史。 */
  snapshot: CanvasSnapshot
  /** 被按下的节点：网格 / 对象点吸附都以它为锚点计算统一位移。 */
  anchorId: string
  start: Map<string, Point>
}

interface ResizeDrag {
  kind: 'resize'
  handle: ResizeHandle
  startClientX: number
  startClientY: number
  zoom: number
  moved: boolean
  /** 手势开始前的快照：与 NodeDrag 一样只在松手时压入一次。 */
  snapshot: CanvasSnapshot
  /** 手势开始时的选区包围盒：所有缩放比例都相对它计算。 */
  box: Rect
  /** 参与缩放的节点原始几何（含分组子节点）。 */
  start: Map<string, Rect>
}

type DragState = PanDrag | NodeDrag | ResizeDrag

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function snapToGrid(value: number): number {
  return Math.round(value / GRID_SIZE) * GRID_SIZE
}

function createId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function assetUrl(projectId: string, assetId: string): string {
  return `${CANVAS_PROTOCOL}://asset/${projectId}/${assetId}`
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result)
      else reject(new Error('读取文件失败'))
    }
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
    reader.readAsDataURL(file)
  })
}

function normalizeExt(ext: string): string {
  const value = ext.trim().toLowerCase()
  if (!value) return ''
  return value.startsWith('.') ? value : `.${value}`
}

function extLabel(ext: string): string {
  return normalizeExt(ext).replace(/^\./, '').toUpperCase() || '文件'
}

function documentIcon(ext: string): ReactNode {
  const value = normalizeExt(ext)
  if (['.doc', '.docx', '.rtf', '.md'].includes(value)) return <FileWordOutlined />
  if (['.xls', '.xlsx', '.csv'].includes(value)) return <FileExcelOutlined />
  if (['.ppt', '.pptx', '.key'].includes(value)) return <FilePptOutlined />
  if (['.pdf', '.ai', '.eps', '.psd', '.indd', '.cdr'].includes(value)) return <FilePdfOutlined />
  if (['.zip', '.rar', '.7z', '.tar', '.gz'].includes(value)) return <FileZipOutlined />
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.tif', '.tiff'].includes(value))
    return <FileImageOutlined />
  if (value === '.txt') return <FileTextOutlined />
  return <FileUnknownOutlined />
}

/** 新建素材时的默认尺寸（素材没有可用宽高时按类型取默认值）。 */
function sizeOfAsset(asset: CanvasAsset): { width: number; height: number } {
  // 图片有真实宽高时按比例缩到最大 720×540，避免截图 / 竖图被默认 4:3 拉变形。
  if (asset.kind === 'image' && asset.width && asset.height) {
    const scale = Math.min(720 / asset.width, 540 / asset.height, 1)
    return {
      width: Math.max(64, Math.round(asset.width * scale)),
      height: Math.max(64, Math.round(asset.height * scale))
    }
  }
  return ASSET_SIZES[asset.kind]
}

/** 自由 / 网格落点：多个文件按 24px 阶梯错开，避免完全重叠。 */
function pointForPlacement(base: Point, mode: CanvasPlacementMode, index: number): Point {
  const offset = index * GRID_SIZE
  if (mode === 'grid') {
    return { x: snapToGrid(base.x) + offset, y: snapToGrid(base.y) + offset }
  }
  return { x: base.x + offset, y: base.y + offset }
}

/** 取节点的 9 个对象关键点。 */
function nodeKeyPoints(node: CanvasNode): Point[] {
  return KEY_POINT_FACTORS.map(([ratioX, ratioY]) => ({
    x: node.x + node.width * ratioX,
    y: node.y + node.height * ratioY
  }))
}

/**
 * 在目标节点的关键点中找离锚点最近的一组，返回对齐所需位移。
 * 距离用世界坐标比较，threshold 由屏幕像素换算而来。
 */
function findObjectSnapShift(
  anchorPoints: Point[],
  targets: CanvasNode[],
  threshold: number
): Shift | null {
  let best: Shift | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  for (const target of targets) {
    const targetPoints = nodeKeyPoints(target)
    for (const anchor of anchorPoints) {
      for (const point of targetPoints) {
        const dx = point.x - anchor.x
        const dy = point.y - anchor.y
        const distance = Math.hypot(dx, dy)
        if (distance > threshold || distance >= bestDistance) continue
        best = { dx, dy }
        bestDistance = distance
      }
    }
  }
  return best
}

/** 一组节点的整体包围盒；空数组返回 null。 */
function boundsOfNodes(nodes: CanvasNode[]): Rect | null {
  if (!nodes.length) return null
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const node of nodes) {
    minX = Math.min(minX, node.x)
    minY = Math.min(minY, node.y)
    maxX = Math.max(maxX, node.x + node.width)
    maxY = Math.max(maxY, node.y + node.height)
  }
  return { x: minX, y: minY, width: Math.max(0, maxX - minX), height: Math.max(0, maxY - minY) }
}

/** 保留两位小数：避免拖动时把 0.30000000000000004 这类浮点噪声写进画板。 */
function roundGeometry(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * 计算一次缩放手势后的节点几何。
 * 以手势开始时的包围盒为基准，把每个节点按同一比例映射过去（锚点是手柄对面的边 / 角），
 * 因此多选、分组内部的相对位置与比例都能保持；单个节点缩小时以 MIN_NODE_SIZE 兜底。
 */
function resizeRects(
  drag: ResizeDrag,
  deltaX: number,
  deltaY: number,
  keepRatio: boolean
): Map<string, Rect> {
  const { box, handle } = drag
  const west = handle.includes('w')
  const east = handle.includes('e')
  const north = handle.includes('n')
  const south = handle.includes('s')
  const boxWidth = Math.max(1, box.width)
  const boxHeight = Math.max(1, box.height)
  const minScaleX = MIN_NODE_SIZE / boxWidth
  const minScaleY = MIN_NODE_SIZE / boxHeight

  let scaleX = 1
  let scaleY = 1
  if (east) scaleX = (boxWidth + deltaX) / boxWidth
  else if (west) scaleX = (boxWidth - deltaX) / boxWidth
  if (south) scaleY = (boxHeight + deltaY) / boxHeight
  else if (north) scaleY = (boxHeight - deltaY) / boxHeight
  scaleX = Math.max(scaleX, minScaleX)
  scaleY = Math.max(scaleY, minScaleY)

  // Shift + 角手柄：锁定宽高比，取变化更大的那个方向作为统一比例。
  if (keepRatio && (west || east) && (north || south)) {
    const uniform = Math.abs(scaleX - 1) >= Math.abs(scaleY - 1) ? scaleX : scaleY
    const scale = Math.max(uniform, minScaleX, minScaleY)
    scaleX = scale
    scaleY = scale
  }

  // 锚点：拖西 / 北边时固定对边，拖东 / 南边时固定自身。
  const anchorX = west ? box.x + boxWidth : box.x
  const anchorY = north ? box.y + boxHeight : box.y
  const result = new Map<string, Rect>()
  for (const [id, rect] of drag.start) {
    result.set(id, {
      x: roundGeometry(anchorX + (rect.x - anchorX) * scaleX),
      y: roundGeometry(anchorY + (rect.y - anchorY) * scaleY),
      width: roundGeometry(Math.max(MIN_NODE_SIZE, rect.width * scaleX)),
      height: roundGeometry(Math.max(MIN_NODE_SIZE, rect.height * scaleY))
    })
  }
  return result
}

function createAssetNode(asset: CanvasAsset, x: number, y: number): CanvasNode {
  const size = sizeOfAsset(asset)
  const now = Date.now()
  return {
    id: createId('asset'),
    kind: asset.kind,
    x,
    y,
    width: size.width,
    height: size.height,
    z: 0,
    assetId: asset.id,
    name: asset.name,
    createdAt: now,
    updatedAt: now
  }
}

function createTextNode(x: number, y: number, text = ''): CanvasNode {
  const now = Date.now()
  return {
    id: createId('text'),
    kind: 'text',
    x,
    y,
    width: TEXT_WIDTH,
    height: TEXT_HEIGHT,
    z: 0,
    text,
    createdAt: now,
    updatedAt: now
  }
}

function createEmptyBoard(projectId: string): CanvasBoard {
  return {
    version: 1,
    projectId,
    nodes: [],
    assets: [],
    viewport: { x: 0, y: 0, zoom: 1 },
    updatedAt: Date.now()
  }
}

/** 兼容旧数据 / 手改 JSON：补齐数值字段，避免 NaN 把整个画布拖垮。 */
function normalizeBoard(input: CanvasBoard, projectId: string): CanvasBoard {
  const viewport = input.viewport ?? { x: 0, y: 0, zoom: 1 }
  const zoom = Number.isFinite(viewport.zoom) ? clamp(viewport.zoom, MIN_ZOOM, MAX_ZOOM) : 1
  return {
    version: 1,
    projectId,
    nodes: Array.isArray(input.nodes)
      ? input.nodes.map((node) => ({
          ...node,
          width: Math.max(24, Number.isFinite(node.width) ? node.width : 24),
          height: Math.max(24, Number.isFinite(node.height) ? node.height : 24),
          z: Number.isFinite(node.z) ? Math.max(0, node.z) : 1
        }))
      : [],
    assets: Array.isArray(input.assets) ? input.assets : [],
    viewport: {
      x: Number.isFinite(viewport.x) ? viewport.x : 0,
      y: Number.isFinite(viewport.y) ? viewport.y : 0,
      zoom
    },
    updatedAt: Number.isFinite(input.updatedAt) ? input.updatedAt : Date.now()
  }
}

// ---------------- 工具栏按钮 ----------------

function ToolButton({
  title,
  active = false,
  disabled = false,
  onClick,
  children
}: {
  title: string
  active?: boolean
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}): JSX.Element {
  return (
    <Tooltip title={title} placement="right" color="#242424">
      <button
        type="button"
        className={`lx-canvas-tool${active ? ' is-active' : ''}`}
        aria-label={title}
        disabled={disabled}
        onClick={onClick}
      >
        {children}
      </button>
    </Tooltip>
  )
}

// ---------------- 组件 ----------------

/**
 * 无限画布。
 * 视口变换：屏幕坐标 = 视口位移 + 世界坐标 * zoom；
 * 因此世界坐标 = (屏幕坐标 - 视口位移) / zoom。
 */
export default function InfiniteCanvas({
  onExit,
  projectId,
  shortcuts = DEFAULT_CANVAS_SHORTCUTS,
  pendingScreenshot = null,
  onScreenshotConsumed
}: {
  onExit: () => void
  projectId: string | null
  /** 画布快捷键映射（设置页可改）；缺省用共享默认值，保证向后兼容。 */
  shortcuts?: CanvasShortcutMap
  /** 截图覆盖层确认后的裁剪结果：由 App 传入，导入完由本组件消费掉。 */
  pendingScreenshot?: ScreenshotResult | null
  /** 通知 App 清空 pendingScreenshot。 */
  onScreenshotConsumed?: () => void
}): JSX.Element {
  const [board, setBoard] = useState<CanvasBoard>(() => createEmptyBoard(projectId ?? ''))
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set<string>())
  const [placement, setPlacement] = useState<CanvasPlacementMode>('grid')
  const [activeTool, setActiveTool] = useState<'select' | CanvasPlacementMode>('select')
  const [pendingAssets, setPendingAssets] = useState<CanvasAsset[]>([])
  const [pendingText, setPendingText] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [interacting, setInteracting] = useState(false)
  const [loading, setLoading] = useState(true)
  /** 窗口是否置顶（真实状态来自主进程，本地只做偏好记忆）。 */
  const [topmost, setTopmost] = useState(false)
  /** 撤销 / 重做按钮的可用状态（历史本体放在 ref 里，避免拖动时反复渲染）。 */
  const [historyState, setHistoryState] = useState<HistoryState>({
    canUndo: false,
    canRedo: false
  })
  /** 正在缩放的手柄：仅用于套用正确的鼠标样式。 */
  const [resizeHandle, setResizeHandle] = useState<ResizeHandle | null>(null)

  const rootRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<DragState | null>(null)
  /** 当前已经加载完成、允许自动保存的项目；切换中 / 加载中为 null。 */
  const loadedProjectIdRef = useRef<string | null>(null)
  const projectIdRef = useRef<string | null>(projectId)
  const editingIdRef = useRef<string | null>(null)
  const boardRef = useRef(board)
  const selectedIdsRef = useRef(selectedIds)
  const placementRef = useRef(placement)
  const pendingAssetsRef = useRef<CanvasAsset[]>(pendingAssets)
  const pendingTextRef = useRef(pendingText)
  const historyRef = useRef<HistoryStack>({ past: [], future: [] })
  const shortcutsRef = useRef<CanvasShortcutMap>(shortcuts)
  const onScreenshotConsumedRef = useRef<(() => void) | undefined>(onScreenshotConsumed)
  /** 正在导入中的截图：防止同一条结果并发导入两次。 */
  const screenshotBusyRef = useRef(false)
  /** 已经处理过的截图对象（按引用去重，同一张屏幕截两次也能区分）。 */
  const handledScreenshotRef = useRef<WeakSet<ScreenshotResult>>(new WeakSet())

  // 事件回调里读取最新值，避免闭包过期。
  boardRef.current = board
  projectIdRef.current = projectId
  selectedIdsRef.current = selectedIds
  placementRef.current = placement
  pendingAssetsRef.current = pendingAssets
  pendingTextRef.current = pendingText
  editingIdRef.current = editingId
  shortcutsRef.current = shortcuts
  onScreenshotConsumedRef.current = onScreenshotConsumed

  // ---------------- 撤销 / 重做 ----------------

  /** 快照当前画板 + 选中状态（节点浅拷贝，childIds 再复制一份避免被后续操作改到）。 */
  const captureSnapshot = useCallback((): CanvasSnapshot => {
    const current = boardRef.current
    return {
      projectId: current.projectId,
      nodes: current.nodes.map((node) =>
        node.childIds ? { ...node, childIds: [...node.childIds] } : { ...node }
      ),
      assets: [...current.assets],
      selectedIds: [...selectedIdsRef.current]
    }
  }, [])

  const syncHistoryState = useCallback((): void => {
    setHistoryState({
      canUndo: historyRef.current.past.length > 0,
      canRedo: historyRef.current.future.length > 0
    })
  }, [])

  /** 压入一条「变更前」快照；新操作会清空重做栈。 */
  const pushSnapshot = useCallback(
    (snapshot: CanvasSnapshot): void => {
      const history = historyRef.current
      history.past.push(snapshot)
      if (history.past.length > MAX_HISTORY) {
        history.past.splice(0, history.past.length - MAX_HISTORY)
      }
      history.future.length = 0
      syncHistoryState()
    },
    [syncHistoryState]
  )

  /** 各写入动作在真正改数据前调用：把当前状态记成「变更前」。 */
  const pushHistory = useCallback((): void => {
    pushSnapshot(captureSnapshot())
  }, [captureSnapshot, pushSnapshot])

  const applySnapshot = useCallback((snapshot: CanvasSnapshot): void => {
    if (snapshot.projectId !== projectIdRef.current) return
    const now = Date.now()
    const nextBoard: CanvasBoard = {
      ...boardRef.current,
      nodes: snapshot.nodes,
      assets: snapshot.assets,
      updatedAt: now
    }
    // 先写 ref：撤销后紧接着的其它操作也要读到恢复后的画板。
    boardRef.current = nextBoard
    selectedIdsRef.current = new Set(snapshot.selectedIds)
    dragRef.current = null
    setBoard(nextBoard)
    setSelectedIds(new Set(snapshot.selectedIds))
    setEditingId(null)
    setInteracting(false)
    setResizeHandle(null)
  }, [])

  const undo = useCallback((): void => {
    const history = historyRef.current
    const snapshot = history.past.pop()
    if (!snapshot) {
      syncHistoryState()
      return
    }
    // 跨项目的旧历史直接丢弃，避免把上一个项目的节点写进当前画板。
    if (snapshot.projectId !== projectIdRef.current) {
      history.past.length = 0
      history.future.length = 0
      syncHistoryState()
      return
    }
    history.future.push(captureSnapshot())
    applySnapshot(snapshot)
    syncHistoryState()
  }, [applySnapshot, captureSnapshot, syncHistoryState])

  const redo = useCallback((): void => {
    const history = historyRef.current
    const snapshot = history.future.pop()
    if (!snapshot) {
      syncHistoryState()
      return
    }
    if (snapshot.projectId !== projectIdRef.current) {
      history.past.length = 0
      history.future.length = 0
      syncHistoryState()
      return
    }
    history.past.push(captureSnapshot())
    applySnapshot(snapshot)
    syncHistoryState()
  }, [applySnapshot, captureSnapshot, syncHistoryState])

  /** 切换项目 / 重新加载画板时清空历史。 */
  const clearHistory = useCallback((): void => {
    historyRef.current = { past: [], future: [] }
    syncHistoryState()
  }, [syncHistoryState])

  const assetMap = useMemo(() => {
    const map = new Map<string, CanvasAsset>()
    for (const asset of board.assets) map.set(asset.id, asset)
    return map
  }, [board.assets])

  const maxZ = useMemo(
    () => board.nodes.reduce((max, node) => Math.max(max, node.z), 0),
    [board.nodes]
  )
  // 分组在数据里 z 最高，但渲染时要垫在所有子节点后面：
  // 普通节点整体再加一个大于最大 z 的偏移，分组保持自身 z。
  const zOffset = maxZ + 1
  const orderedNodes = useMemo(
    () => [...board.nodes].sort((left, right) => left.z - right.z),
    [board.nodes]
  )

  /** 选区包围盒（世界坐标）：缩放基准与屏幕上的选择框共用同一份数据。 */
  const selectionBounds = useMemo(() => {
    if (!projectId || board.projectId !== projectId || !selectedIds.size) return null
    return boundsOfNodes(board.nodes.filter((node) => selectedIds.has(node.id)))
  }, [board.nodes, board.projectId, projectId, selectedIds])

  // 世界网格仍是 24px；缩小时按 24 的整数倍跳点，保证屏幕上的点距不小于 24px。
  const canvasStyle = useMemo<CanvasRootStyle>(() => {
    const zoom = board.viewport.zoom
    const worldStep = GRID_SIZE * Math.max(1, Math.ceil(1 / zoom))
    const style: CanvasRootStyle = {
      '--lx-grid-x': `${board.viewport.x}px`,
      '--lx-grid-y': `${board.viewport.y}px`,
      '--lx-grid-size': `${worldStep * zoom}px`
    }
    // 缩放过程中把鼠标样式透传给整个画布，指针离开手柄也不会跳回 grab。
    if (resizeHandle) style['--lx-resize-cursor'] = HANDLE_CURSORS[resizeHandle]
    return style
  }, [board.viewport.x, board.viewport.y, board.viewport.zoom, resizeHandle])

  // ---------------- 加载与保存 ----------------

  const saveBoard = useCallback((targetProjectId: string, targetBoard: CanvasBoard): void => {
    if (!targetProjectId || targetBoard.projectId !== targetProjectId) return
    void api.canvas.save(targetProjectId, targetBoard).then(r=>{if(!r.ok)message.error(r.error||'画布保存失败')}).catch(()=>message.error('画布保存失败'))
  }, [])

  // 每个项目一块画板：projectId 变化时先保存上一个项目的最后状态，再加载新项目。
  useEffect(() => {
    let cancelled = false

    // 切换项目时清空所有项目相关的交互状态。
    setSelectedIds(new Set())
    setEditingId(null)
    setPendingAssets([])
    setPendingText(false)
    dragRef.current = null
    setInteracting(false)
    setResizeHandle(null)
    // 历史快照绑定的是旧画板，切换项目必须丢弃。
    clearHistory()

    if (!projectId) {
      // 没有项目：不加载、不保存，只保留退出按钮和居中提示。
      loadedProjectIdRef.current = null
      setBoard(createEmptyBoard(''))
      setLoading(false)
      return () => {
        // 无项目可保存
      }
    }

    const currentProjectId = projectId
    loadedProjectIdRef.current = null
    setBoard(createEmptyBoard(currentProjectId))
    setLoading(true)

    const load = async (): Promise<void> => {
      try {
        const result = await api.canvas.load(currentProjectId)
        if (cancelled) return
        if (result.ok) {
          const loadedBoard = result.data
            ? normalizeBoard(result.data, currentProjectId)
            : createEmptyBoard(currentProjectId)
          setBoard(loadedBoard)
          // 同步写 ref：即便紧接着卸载 / 切项目，也保存刚加载到的画板而不是空的占位板。
          boardRef.current = loadedBoard
          loadedProjectIdRef.current = currentProjectId
        } else {
          message.error(result.error || '加载画布失败')
        }
      } catch (error) {
        if (!cancelled) message.error(errorText(error, '加载画布失败'))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()

    // 切换项目 / 卸载组件时，把上一个项目在内存中的最后一份画板落盘。
    return () => {
      cancelled = true
      const lastBoard = boardRef.current
      if (
        loadedProjectIdRef.current === currentProjectId &&
        lastBoard.projectId === currentProjectId
      ) {
        saveBoard(currentProjectId, lastBoard)
      }
      if (loadedProjectIdRef.current === currentProjectId) {
        loadedProjectIdRef.current = null
      }
    }
  }, [projectId, saveBoard, clearHistory])

  // 300ms 防抖保存：自动保存必须同时匹配 projectId 与 board.projectId。
  useEffect(() => {
    if (!projectId) return
    if (board.projectId !== projectId) return
    if (loadedProjectIdRef.current !== projectId) return
    const timer = window.setTimeout(() => {
      saveBoard(projectId, board)
    }, SAVE_DELAY)
    return () => window.clearTimeout(timer)
  }, [board, projectId, saveBoard])

  // ---------------- 窗口置顶 ----------------

  // 进入画布时把真实窗口状态与本地偏好对齐；退出画布时无条件取消置顶。
  useEffect(() => {
    let alive = true
    // 偏好读取失败按「关闭」处理，不能因为 localStorage 异常挡住进入画布。
    let prefersTopmost = false
    try {
      prefersTopmost = window.localStorage.getItem(TOPMOST_STORAGE_KEY) === '1'
    } catch {
      // 读取失败保持关闭。
    }

    const sync = async (): Promise<void> => {
      try {
        const current = await api.window.getAlwaysOnTop()
        if (!alive || !current.ok) return
        const currentOn = current.data?.alwaysOnTop ?? false
        // 真实状态已经和偏好一致：不用多发一次设置。
        if (currentOn === prefersTopmost) {
          setTopmost(currentOn)
          return
        }
        const applied = await api.window.setAlwaysOnTop(prefersTopmost)
        if (!alive) return
        setTopmost(applied.ok ? (applied.data?.alwaysOnTop ?? currentOn) : currentOn)
      } catch {
        // 读取 / 同步失败时保持本地状态，不抛错也不打断画布。
      }
    }
    void sync()

    return () => {
      alive = false
      // 退出画布（含切到其他功能）必须恢复普通窗口；外部恢复的置顶也一并关闭。
      void api.window.setAlwaysOnTop(false).catch(() => undefined)
    }
  }, [])

  const toggleTopmost = useCallback(async (): Promise<void> => {
    try {
      const next = !topmost
      const result = await api.window.setAlwaysOnTop(next)
      if (!result.ok) {
        message.error(result.error || '设置窗口置顶失败')
        return
      }
      const actual = result.data?.alwaysOnTop ?? next
      setTopmost(actual)
      try {
        window.localStorage.setItem(TOPMOST_STORAGE_KEY, actual ? '1' : '0')
      } catch {
        // 偏好写入失败不影响本次置顶。
      }
    } catch (error) {
      message.error(errorText(error, '设置窗口置顶失败'))
    }
  }, [topmost])

  // ---------------- 坐标换算 ----------------

  const clientToWorld = useCallback((clientX: number, clientY: number): Point => {
    const root = rootRef.current
    const rect = root?.getBoundingClientRect()
    const viewport = boardRef.current.viewport
    const left = rect?.left ?? 0
    const top = rect?.top ?? 0
    return {
      x: (clientX - left - viewport.x) / viewport.zoom,
      y: (clientY - top - viewport.y) / viewport.zoom
    }
  }, [])

  /** 当前视窗中心对应的世界坐标。 */
  const viewportCenter = useCallback((): Point => {
    const root = rootRef.current
    const width = root?.clientWidth ?? window.innerWidth
    const height = root?.clientHeight ?? window.innerHeight
    const viewport = boardRef.current.viewport
    return {
      x: (width / 2 - viewport.x) / viewport.zoom,
      y: (height / 2 - viewport.y) / viewport.zoom
    }
  }, [])

  // ---------------- 节点 / 素材写入 ----------------

  const appendAssets = useCallback((assets: CanvasAsset[]): void => {
    if (!assets.length) return
    setBoard((prev) => {
      const map = new Map(prev.assets.map((asset) => [asset.id, asset]))
      for (const asset of assets) map.set(asset.id, asset)
      return { ...prev, assets: [...map.values()], updatedAt: Date.now() }
    })
  }, [])

  const appendNodes = useCallback(
    (newNodes: CanvasNode[]): void => {
      if (!newNodes.length) return
      // 新增节点属于可撤销操作：先把变更前的画板记入历史。
      pushHistory()
      const now = Date.now()
      setBoard((prev) => {
        const baseZ = prev.nodes.reduce((max, node) => Math.max(max, node.z), 0)
        return {
          ...prev,
          nodes: [
            ...prev.nodes,
            ...newNodes.map((node, index) => ({
              ...node,
              z: baseZ + index + 1,
              createdAt: node.createdAt || now,
              updatedAt: now
            }))
          ],
          updatedAt: now
        }
      })
    },
    [pushHistory]
  )

  const deleteNodes = useCallback(
    (ids: Set<string>): void => {
      if (!ids.size) return
      // 只有确实删掉了节点才记历史，避免空操作把撤销栈撑大。
      if (!boardRef.current.nodes.some((node) => ids.has(node.id))) return
      pushHistory()
      setBoard((prev) => {
        const nodes = prev.nodes
          .filter((node) => !ids.has(node.id))
          .map((node) => {
            if (node.kind !== 'group' || !node.childIds?.length) return node
            const childIds = node.childIds.filter((childId) => !ids.has(childId))
            if (childIds.length === node.childIds.length) return node
            return { ...node, childIds, updatedAt: Date.now() }
          })
        return { ...prev, nodes, updatedAt: Date.now() }
      })
      setSelectedIds((prev) => {
        const next = new Set(prev)
        for (const id of ids) next.delete(id)
        return next
      })
      if (editingIdRef.current && ids.has(editingIdRef.current)) setEditingId(null)
    },
    [pushHistory]
  )

  const deleteSelected = useCallback((): void => {
    deleteNodes(selectedIdsRef.current)
  }, [deleteNodes])

  const deleteNode = useCallback(
    (id: string): void => {
      deleteNodes(new Set([id]))
    },
    [deleteNodes]
  )

  // ---------------- 导入 / 放置 ----------------

  const placeAssets = useCallback(
    (assets: CanvasAsset[], base: Point, mode: CanvasPlacementMode): void => {
      if (!assets.length) return
      if (mode === 'click') {
        setPendingAssets((prev) => [...prev, ...assets])
        setPendingText(false)
        message.info(
          assets.length > 1
            ? `已准备 ${assets.length} 个素材，点击画布依次放置`
            : '已准备素材，点击画布放置'
        )
        return
      }
      const nodes = assets.map((asset, index) => {
        const point = pointForPlacement(base, mode, index)
        return createAssetNode(asset, point.x, point.y)
      })
      appendNodes(nodes)
      setSelectedIds(new Set(nodes.map((node) => node.id)))
    },
    [appendNodes]
  )

  const importPathsAt = useCallback(
    async (
      paths: string[],
      base: Point,
      mode: CanvasPlacementMode,
      expectedProjectId?: string
    ): Promise<void> => {
      const targetProjectId = expectedProjectId ?? projectIdRef.current
      if (!targetProjectId) {
        message.warning('请先在顶部选择项目后再进入无限画布')
        return
      }
      if (projectIdRef.current !== targetProjectId) return
      try {
        const result = await api.canvas.importFiles(targetProjectId, paths)
        if (projectIdRef.current !== targetProjectId) return
        if (!result.ok) {
          message.error(result.error || '导入素材失败')
          return
        }
        const assets = result.data ?? []
        if (!assets.length) {
          message.warning('没有可导入的素材')
          return
        }
        appendAssets(assets)
        placeAssets(assets, base, mode)
      } catch (error) {
        message.error(errorText(error, '导入素材失败'))
      }
    },
    [appendAssets, placeAssets]
  )

  const importDataUrl = useCallback(
    async (
      dataUrl: string,
      name: string,
      expectedProjectId?: string
    ): Promise<CanvasAsset | null> => {
      const targetProjectId = expectedProjectId ?? projectIdRef.current
      if (!targetProjectId) {
        message.warning('请先在顶部选择项目后再进入无限画布')
        return null
      }
      if (projectIdRef.current !== targetProjectId) return null
      try {
        const result = await api.canvas.importDataUrl(targetProjectId, dataUrl, name)
        if (projectIdRef.current !== targetProjectId) return null
        if (!result.ok || !result.data) {
          message.error(result.error || '导入图片失败')
          return null
        }
        appendAssets([result.data])
        return result.data
      } catch (error) {
        message.error(errorText(error, '导入图片失败'))
        return null
      }
    },
    [appendAssets]
  )

  /** 截图素材落在当前视窗中心（网格模式下吸附到 24px 网格）。 */
  const placeScreenshotAsset = useCallback(
    (asset: CanvasAsset): void => {
      const center = viewportCenter()
      const size = sizeOfAsset(asset)
      const mode = placementRef.current
      const x = mode === 'grid' ? snapToGrid(center.x - size.width / 2) : center.x - size.width / 2
      const y = mode === 'grid' ? snapToGrid(center.y - size.height / 2) : center.y - size.height / 2
      const node = createAssetNode(asset, x, y)
      appendNodes([node])
      setSelectedIds(new Set([node.id]))
    },
    [appendNodes, viewportCenter]
  )

  /** 截图按钮 / 快捷键：只负责唤起主进程的截图覆盖层，结果由 App 经 pendingScreenshot 推回。 */
  const takeScreenshot = useCallback(async (): Promise<void> => {
    try {
      const result = await api.screenshot.take()
      if (!result.ok) message.error(result.error || '截图失败')
    } catch (error) {
      message.error(errorText(error, '截图失败'))
    }
  }, [])

  // 截图结果导入：画板已加载且项目匹配时才执行，导入成功 / 失败都要消费掉，
  // 否则 App 里这条 pendingScreenshot 会一直挂着，下次进画布还会重复导入。
  useEffect(() => {
    if (!pendingScreenshot || !pendingScreenshot.dataUrl) return
    if (!projectId || loading) return
    if (board.projectId !== projectId) return
    if (loadedProjectIdRef.current !== projectId) return
    // 按对象引用去重：同一条结果在 App 清空状态前可能触发多次 effect。
    if (screenshotBusyRef.current || handledScreenshotRef.current.has(pendingScreenshot)) return

    const dataUrl = pendingScreenshot.dataUrl
    const targetProjectId = projectId
    const shot = pendingScreenshot
    screenshotBusyRef.current = true
    let consumed = false
    const consume = (): void => {
      if (consumed) return
      consumed = true
      handledScreenshotRef.current.add(shot)
      screenshotBusyRef.current = false
      onScreenshotConsumedRef.current?.()
    }

    const run = async (): Promise<void> => {
      try {
        const asset = await importDataUrl(dataUrl, `截图-${Date.now()}.png`, targetProjectId)
        if (projectIdRef.current !== targetProjectId) return
        if (!asset) return
        placeScreenshotAsset(asset)
      } catch (error) {
        message.error(errorText(error, '截图导入到画布失败'))
      } finally {
        consume()
      }
    }
    void run()
  }, [pendingScreenshot, projectId, loading, board.projectId, importDataUrl, placeScreenshotAsset])

  const chooseFiles = useCallback(async (): Promise<void> => {
    const targetProjectId = projectIdRef.current
    if (!targetProjectId) {
      message.warning('请先在顶部选择项目后再进入无限画布')
      return
    }
    try {
      const result = await api.canvas.chooseFiles()
      if (projectIdRef.current !== targetProjectId) return
      if (!result.ok) {
        message.error(result.error || '选择文件失败')
        return
      }
      const paths = result.data ?? []
      if (!paths.length) return
      await importPathsAt(paths, viewportCenter(), placementRef.current, targetProjectId)
    } catch (error) {
      message.error(errorText(error, '选择文件失败'))
    }
  }, [importPathsAt, viewportCenter])

  const handleDrop = useCallback(
    async (event: ReactDragEvent<HTMLDivElement>): Promise<void> => {
      event.preventDefault()
      event.stopPropagation()
      const targetProjectId = projectIdRef.current
      if (!targetProjectId) {
        message.warning('请先在顶部选择项目后再进入无限画布')
        return
      }
      const files = Array.from(event.dataTransfer.files)
      if (!files.length) return
      const base = clientToWorld(event.clientX, event.clientY)
      const mode = placementRef.current
      const paths: string[] = []
      const imageFallbacks: File[] = []
      const rejected: string[] = []
      for (const file of files) {
        // webUtils 在个别 Electron 版本 / 沙箱环境下可能不可用：取不到路径时不要抛错，
        // 图片继续走 dataURL 兜底，其它类型提示用户改用「导入素材」。
        const path =
          typeof window.api.getPathForFile === 'function'
            ? window.api.getPathForFile(file)
            : ''
        if (path) {
          paths.push(path)
        } else if (file.type.startsWith('image/')) {
          // 浏览器拖拽（非系统文件）拿不到路径时，图片退化为 dataURL 导入。
          imageFallbacks.push(file)
        } else {
          rejected.push(file.name)
        }
      }
      if (rejected.length) {
        message.warning(`以下文件无法获取路径或类型不支持：${rejected.join('、')}`)
      }
      // 拖入的 zip 先尝试按「项目包」导入：项目包会保存到「文档」并加入项目列表，
      // 不是项目包的 zip 才继续作为画布素材（document）导入。
      const zipPaths = paths.filter((item) => /\.zip$/i.test(item))
      const canvasPaths = paths.filter((item) => !/\.zip$/i.test(item))
      for (const zipPath of zipPaths.slice(0, 5)) {
        try {
          const result = await api.projectPackage.import(zipPath)
          if (!result.ok) {
            message.error(result.error || '项目包导入失败')
            continue
          }
          if (result.data?.isPackage) {
            message.success(
              `项目包已导入：${result.data.projectName || '未命名项目'}（已加入项目列表）`
            )
            await useAppStore.getState().refreshProjects()
            if (result.data.projectId) {
              void api.projects.scan(result.data.projectId).catch(() => undefined)
            }
          } else {
            canvasPaths.push(zipPath)
          }
        } catch (error) {
          message.error(errorText(error, '项目包导入失败'))
        }
      }
      if (canvasPaths.length) {
        await importPathsAt(canvasPaths, base, mode, targetProjectId)
      }
      if (projectIdRef.current !== targetProjectId) return
      for (const file of imageFallbacks) {
        if (projectIdRef.current !== targetProjectId) return
        try {
          const dataUrl = await readFileAsDataUrl(file)
          if (projectIdRef.current !== targetProjectId) return
          const asset = await importDataUrl(dataUrl, file.name || '图片.png', targetProjectId)
          if (!asset || projectIdRef.current !== targetProjectId) return
          placeAssets([asset], base, mode)
        } catch (error) {
          message.error(errorText(error, `读取「${file.name}」失败`))
        }
      }
    },
    [clientToWorld, importDataUrl, importPathsAt, placeAssets]
  )

  // ---------------- 工具动作 ----------------

  const changePlacement = useCallback((mode: CanvasPlacementMode): void => {
    setPlacement(mode)
    setActiveTool(mode)
    setPendingAssets([])
    setPendingText(false)
  }, [])

  const activateSelect = useCallback((): void => {
    setActiveTool('select')
    setPendingAssets([])
    setPendingText(false)
  }, [])

  const addText = useCallback((): void => {
    if (!projectIdRef.current) {
      message.warning('请先在顶部选择项目后再进入无限画布')
      return
    }
    if (placementRef.current === 'click') {
      setPendingAssets([])
      setPendingText(true)
      message.info('点击画布放置文字')
      return
    }
    const point = pointForPlacement(viewportCenter(), placementRef.current, 0)
    const node = createTextNode(point.x, point.y)
    appendNodes([node])
    setSelectedIds(new Set([node.id]))
    setEditingId(node.id)
  }, [appendNodes, viewportCenter])

  const groupSelected = useCallback((): void => {
    const nodes = boardRef.current.nodes
    const nestedIds = new Set<string>()
    for (const node of nodes) {
      if (node.kind === 'group' && node.childIds) {
        for (const childId of node.childIds) nestedIds.add(childId)
      }
    }
    const selected = nodes.filter(
      (node) =>
        selectedIdsRef.current.has(node.id) && node.kind !== 'group' && !nestedIds.has(node.id)
    )
    if (selected.length < 2) {
      message.warning('请先选中 2 个以上节点再建组')
      return
    }
    const minX = Math.min(...selected.map((node) => node.x))
    const minY = Math.min(...selected.map((node) => node.y))
    const maxX = Math.max(...selected.map((node) => node.x + node.width))
    const maxY = Math.max(...selected.map((node) => node.y + node.height))
    const now = Date.now()
    const group: CanvasNode = {
      id: createId('group'),
      kind: 'group',
      x: minX - GROUP_PADDING,
      y: minY - GROUP_PADDING,
      width: maxX - minX + GROUP_PADDING * 2,
      height: maxY - minY + GROUP_PADDING * 2,
      z: 0,
      childIds: selected.map((node) => node.id),
      name: `分组（${selected.length} 个节点）`,
      createdAt: now,
      updatedAt: now
    }
    appendNodes([group])
    setSelectedIds(new Set([group.id]))
  }, [appendNodes])

  const ungroupSelected = useCallback((): void => {
    const groups = boardRef.current.nodes.filter(
      (node) => node.kind === 'group' && selectedIdsRef.current.has(node.id)
    )
    if (!groups.length) {
      message.warning('请先选中要取消的分组')
      return
    }
    pushHistory()
    const ids = new Set(groups.map((group) => group.id))
    // 建组时没有改写子节点 z，删除 group 即可恢复子节点原有层级。
    setBoard((prev) => ({
      ...prev,
      nodes: prev.nodes.filter((node) => !ids.has(node.id)),
      updatedAt: Date.now()
    }))
    setSelectedIds(new Set())
    message.success('已取消分组')
  }, [pushHistory])

  const fitToView = useCallback((): void => {
    const nodes = boardRef.current.nodes
    const root = rootRef.current
    const width = root?.clientWidth ?? window.innerWidth
    const height = root?.clientHeight ?? window.innerHeight
    if (!nodes.length) {
      setBoard((prev) => ({
        ...prev,
        viewport: { x: 0, y: 0, zoom: 1 },
        updatedAt: Date.now()
      }))
      return
    }
    const minX = Math.min(...nodes.map((node) => node.x))
    const minY = Math.min(...nodes.map((node) => node.y))
    const maxX = Math.max(...nodes.map((node) => node.x + node.width))
    const maxY = Math.max(...nodes.map((node) => node.y + node.height))
    const boxWidth = Math.max(1, maxX - minX)
    const boxHeight = Math.max(1, maxY - minY)
    const padding = 96
    const zoom = clamp(
      Math.min((width - padding * 2) / boxWidth, (height - padding * 2) / boxHeight),
      MIN_ZOOM,
      MAX_ZOOM
    )
    const x = (width - boxWidth * zoom) / 2 - minX * zoom
    const y = (height - boxHeight * zoom) / 2 - minY * zoom
    setBoard((prev) => ({
      ...prev,
      viewport: { x, y, zoom },
      updatedAt: Date.now()
    }))
  }, [])

  const resetZoom = useCallback((): void => {
    const root = rootRef.current
    const width = root?.clientWidth ?? window.innerWidth
    const height = root?.clientHeight ?? window.innerHeight
    setBoard((prev) => {
      const centerX = (width / 2 - prev.viewport.x) / prev.viewport.zoom
      const centerY = (height / 2 - prev.viewport.y) / prev.viewport.zoom
      return {
        ...prev,
        viewport: {
          x: width / 2 - centerX,
          y: height / 2 - centerY,
          zoom: 1
        },
        updatedAt: Date.now()
      }
    })
  }, [])

  const openAsset = useCallback(async (assetId: string): Promise<void> => {
    const currentProjectId = projectIdRef.current
    if (!currentProjectId) {
      message.warning('请先在顶部选择项目后再进入无限画布')
      return
    }
    try {
      const result = await api.canvas.openAsset(currentProjectId, assetId)
      if (!result.ok && projectIdRef.current === currentProjectId) {
        message.error(result.error || '打开文件失败')
      }
    } catch (error) {
      message.error(errorText(error, '打开文件失败'))
    }
  }, [])

  const commitText = useCallback(
    (nodeId: string, element: HTMLDivElement): void => {
      const wrapper = element.closest('.lx-canvas-node')
      const measured =
        wrapper instanceof HTMLElement ? Math.ceil(wrapper.offsetHeight) : TEXT_HEIGHT
      const height = Math.max(TEXT_HEIGHT, measured)
      const text = element.innerText
      const current = boardRef.current.nodes.find((node) => node.id === nodeId)
      // 内容与高度都没变（只是点进点出）时不写历史，避免撤销栈被空编辑塞满。
      if (!current || (current.text === text && Math.abs(current.height - height) < 1)) {
        setEditingId(null)
        return
      }
      pushHistory()
      const now = Date.now()
      setBoard((prev) => ({
        ...prev,
        nodes: prev.nodes.map((node) =>
          node.id === nodeId ? { ...node, text, height, updatedAt: now } : node
        ),
        updatedAt: now
      }))
      setEditingId(null)
    },
    [pushHistory]
  )

  const blurEditing = useCallback((): void => {
    if (!editingIdRef.current) return
    const active = document.activeElement
    if (active instanceof HTMLElement && active.isContentEditable) active.blur()
    else setEditingId(null)
  }, [])

  // 进入文字编辑后聚焦并把光标放到末尾。
  useEffect(() => {
    if (!editingId) return
    const root = rootRef.current
    if (!root) return
    const frame = window.requestAnimationFrame(() => {
      const element = root.querySelector<HTMLElement>(
        `[data-node-id="${editingId}"] .lx-canvas-text`
      )
      if (!element) return
      element.focus()
      const selection = window.getSelection()
      if (!selection) return
      const range = document.createRange()
      range.selectNodeContents(element)
      range.collapse(false)
      selection.removeAllRanges()
      selection.addRange(range)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [editingId])

  // ---------------- 画布交互 ----------------

  /**
   * 点定位模式下的点击放置：新节点左上角仍以点击位置为准，
   * 只有点击位置落在已有对象关键点的阈值内时，才整体微调到该关键点。
   */
  const snapPlacementPoint = useCallback((point: Point): Point => {
    if (placementRef.current !== 'click') return point
    const threshold = OBJECT_SNAP_PX / boardRef.current.viewport.zoom
    const shift = findObjectSnapShift([point], boardRef.current.nodes, threshold)
    if (!shift) return point
    return { x: point.x + shift.dx, y: point.y + shift.dy }
  }, [])

  const handleCanvasClick = useCallback(
    (clientX: number, clientY: number): void => {
      if (!projectIdRef.current) {
        setSelectedIds(new Set())
        return
      }
      const rawPoint = clientToWorld(clientX, clientY)
      const point = snapPlacementPoint(rawPoint)
      if (pendingTextRef.current) {
        const node = createTextNode(point.x, point.y)
        appendNodes([node])
        setSelectedIds(new Set([node.id]))
        setPendingText(false)
        setEditingId(node.id)
        return
      }
      const queue = pendingAssetsRef.current
      if (queue.length) {
        const [asset, ...rest] = queue
        const node = createAssetNode(asset, point.x, point.y)
        appendNodes([node])
        setSelectedIds(new Set([node.id]))
        setPendingAssets(rest)
        return
      }
      setSelectedIds(new Set())
    },
    [appendNodes, clientToWorld, snapPlacementPoint]
  )

  const [ai,setAi]=useState<Target>()
  const [marquee,mark]=useState<Rect>()
  const [boxing,boxMode]=useState(false)
  const [lines,showLines]=useState(true)
  const boxStart=useRef<Point>()
  const promptCanvas=async(reopen?:CanvasNode)=>{
    const pid=projectIdRef.current,b=boardRef.current
    if(!pid||pid!==b.projectId)return
    try{
      const ids=new Set(selectedIdsRef.current)
      for(const n of b.nodes)if(ids.has(n.id)&&n.childIds)for(const child of n.childIds)ids.add(child)
      const refs:RefImage[]=[]
      for(const n of b.nodes.filter(n=>ids.has(n.id)&&n.kind!=='group').sort((a,b)=>a.z-b.z)){
        if(n.kind!=='image'&&n.kind!=='text')continue
        const src=n.kind==='image'?await call('reference',{project:pid,id:n.assetId}):undefined
        refs.push({id:n.id,title:n.text||n.name||'参考图',src,role:src?'风格':'文字',weight:1,x:n.x,y:n.y,w:n.width,h:n.height,rotation:n.rotation,asset:n.assetId})
      }
      if(pid!==projectIdRef.current)return
      const center=viewportCenter(),area=boundsOfNodes(b.nodes.filter(n=>ids.has(n.id)))
      const w=Math.min(innerWidth-390,560),h=Math.min(440,innerHeight-310)
      const x=area?area.x+area.width+32:center.x-210,y=area?area.y:center.y-180
      setAi({title:'无限画布',manager:true,project:pid,refs,src:'',box:{x,y,w:768,h:768},screen:{x:(innerWidth-336-w)/2,y:72,w,h:Math.min(w,h)},run:reopen?.aiRun,anchor:reopen?.id})
    }catch(e){message.error(String(e))}
  }
  async function placeAI(r:Placement){
    if(!ai||ai.project!==projectIdRef.current)throw Error('当前项目已切换')
    const nodes:CanvasNode[]=[]
    let x=r.box.x,y=r.box.y,row=0
    for(const [i,src] of r.sources.entries()){
      const asset=await importDataUrl(src,'AI · '+r.labels[i]+'.png',ai.project)
      if(!asset)throw Error('置入失败，请检查文件大小')
      const n=createAssetNode(asset,x,y)
      n.aiRun=r.run
      n.aiSources=(ai.anchor?[ai.anchor]:(ai.refs??[]).map(a=>a.id)).slice(0,24)
      nodes.push(n);row=Math.max(row,n.height)
      if(i%3===2){x=r.box.x;y+=row+24;row=0}else x+=n.width+24
    }
    if(projectIdRef.current!==ai.project)return
    appendNodes(nodes);setSelectedIds(new Set(nodes.map(n=>n.id)))
  }
  useEffect(()=>{
    if(!marquee)return
    function move(e:MouseEvent){
      const a=boxStart.current
      if(!a)return
      mark({x:Math.min(a.x,e.clientX),y:Math.min(a.y,e.clientY),width:Math.abs(e.clientX-a.x),height:Math.abs(e.clientY-a.y)})
    }
    function finish(e:MouseEvent){
      const a=boxStart.current
      if(!a)return
      const p=clientToWorld(a.x,a.y),q=clientToWorld(e.clientX,e.clientY)
      const ids=new Set(e.ctrlKey?selectedIdsRef.current:[])
      for(const n of boardRef.current.nodes)if(n.x<=Math.max(p.x,q.x)&&n.x+n.width>=Math.min(p.x,q.x)&&n.y<=Math.max(p.y,q.y)&&n.y+n.height>=Math.min(p.y,q.y))ids.add(n.id)
      setSelectedIds(ids);boxStart.current=undefined;mark(undefined);boxMode(false)
    }
    window.addEventListener('mousemove',move);window.addEventListener('mouseup',finish)
    return ()=>{window.removeEventListener('mousemove',move);window.removeEventListener('mouseup',finish)}
  },[!!marquee,clientToWorld])
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      if(e.ctrlKey&&e.altKey&&e.code==='KeyG'&&!ai){e.preventDefault();void promptCanvas()}
      if(e.key==='Escape'&&boxing){e.preventDefault();e.stopImmediatePropagation();boxMode(false);mark(undefined);boxStart.current=undefined}
    }
    window.addEventListener('keydown',key,true);return()=>window.removeEventListener('keydown',key,true)
  })
  const handleRootMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>): void => {
      const target = event.target as HTMLElement
      if (
        target.closest('.lx-canvas-toolbar') ||
        target.closest('.lx-canvas-topmost') ||
        target.closest('.lx-canvas-node') ||
        // 选择框 / 缩放手柄自己处理按下，不能触发画布平移。
        target.closest('.lx-canvas-selection') ||
        target.closest('.lx-canvas-hint')
      ) {
        return
      }
      if (event.button !== 0 && event.button !== 1) return
      event.preventDefault()
      blurEditing()
      dragRef.current = {
        kind: 'pan',
        startClientX: event.clientX,
        startClientY: event.clientY,
        startX: boardRef.current.viewport.x,
        startY: boardRef.current.viewport.y,
        button: event.button,
        moved: false
      }
      setInteracting(true)
    },
    [blurEditing]
  )

  const handleNodeMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>, node: CanvasNode): void => {
      if (event.button !== 0) return
      const target = event.target as HTMLElement
      if (target.closest('button, audio, video, a, input, textarea, select')) return
      if (target.isContentEditable) return
      if (editingIdRef.current === node.id) return
      event.preventDefault()
      event.stopPropagation()
      blurEditing()

      // 手势开始前先拍快照（此时选中状态还没变），松手时若真移动过才压入历史。
      const snapshot = captureSnapshot()
      const selection = new Set(selectedIdsRef.current)
      if (event.ctrlKey || event.metaKey) {
        // Ctrl / Cmd 点击只切换选中，不启动拖动。
        if (selection.has(node.id)) selection.delete(node.id)
        else selection.add(node.id)
        setSelectedIds(selection)
        return
      }
      if (!selection.has(node.id)) {
        selection.clear()
        selection.add(node.id)
        setSelectedIds(selection)
      }

      // 选中的分组要带着所有子节点一起移动。
      const moveIds = new Set(selection)
      for (const id of selection) {
        const selectedNode = boardRef.current.nodes.find((item) => item.id === id)
        if (selectedNode?.kind === 'group' && selectedNode.childIds) {
          for (const childId of selectedNode.childIds) moveIds.add(childId)
        }
      }
      const start = new Map<string, Point>()
      for (const item of boardRef.current.nodes) {
        if (moveIds.has(item.id)) start.set(item.id, { x: item.x, y: item.y })
      }
      if (!start.size) return
      dragRef.current = {
        kind: 'nodes',
        startClientX: event.clientX,
        startClientY: event.clientY,
        zoom: boardRef.current.viewport.zoom,
        moved: false,
        snapshot,
        anchorId: node.id,
        start
      }
      setInteracting(true)
    },
    [blurEditing, captureSnapshot]
  )

  /**
   * 缩放手柄按下：以当前选区包围盒为基准，把「选中节点 + 分组子节点」的原始几何都拍下来，
   * 拖动过程中按比例重算，松手时只压入一次历史。
   */
  const handleResizeMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLSpanElement>, handle: ResizeHandle): void => {
      if (event.button !== 0) return
      event.preventDefault()
      event.stopPropagation()
      const box = selectionBounds
      if (!box) return
      blurEditing()

      const selectedNodes = boardRef.current.nodes.filter((node) =>
        selectedIdsRef.current.has(node.id)
      )
      // 分组节点要带着 childIds 一起缩放，否则子节点会留在原地。
      const targetIds = new Set(selectedNodes.map((node) => node.id))
      for (const node of selectedNodes) {
        if (node.kind === 'group' && node.childIds) {
          for (const childId of node.childIds) targetIds.add(childId)
        }
      }
      const start = new Map<string, Rect>()
      for (const node of boardRef.current.nodes) {
        if (!targetIds.has(node.id)) continue
        start.set(node.id, {
          x: node.x,
          y: node.y,
          width: node.width,
          height: node.height
        })
      }
      if (!start.size) return
      dragRef.current = {
        kind: 'resize',
        handle,
        startClientX: event.clientX,
        startClientY: event.clientY,
        zoom: boardRef.current.viewport.zoom,
        moved: false,
        snapshot: captureSnapshot(),
        box,
        start
      }
      setResizeHandle(handle)
      setInteracting(true)
    },
    [blurEditing, captureSnapshot, selectionBounds]
  )

  useEffect(()=>window.api.on('studio:board',(pid,raw,rawAsset)=>{
    if(pid!==projectIdRef.current)return
    const node=raw as CanvasNode, asset=rawAsset as CanvasAsset
    setBoard(prev=>({...prev,assets:[...prev.assets.filter(a=>a.id!==asset.id),asset],
      nodes:prev.nodes.some(n=>n.id===node.id)?prev.nodes.map(n=>n.id===node.id?{...n,assetId:asset.id}:n):[...prev.nodes,node]}))
  }),[])
  const handleNodeDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>, node: CanvasNode): void => {
      if(node.aiRun){event.stopPropagation();void promptCanvas(node);return}
      if(node.kind==='image'&&node.studioLink?.startsWith('studio/')){
        event.stopPropagation()
        void api.designEditor.launchStudio(node.studioLink.split('/')[1]).then(r=>{if(!r.ok)message.error(r.error)})
        return
      }
      if (node.kind === 'text') {
        event.stopPropagation()
        setSelectedIds(new Set([node.id]))
        setEditingId(node.id)
        return
      }
      if (node.kind === 'document' && node.assetId) {
        event.stopPropagation()
        void openAsset(node.assetId)
      }
    },
    [openAsset]
  )

  // 全局拖动跟踪：节点拖动按 delta/zoom 更新坐标，空白拖动移动视口。
  useEffect(() => {
    const handleMouseMove = (event: MouseEvent): void => {
      const drag = dragRef.current
      if (!drag) return
      const deltaX = event.clientX - drag.startClientX
      const deltaY = event.clientY - drag.startClientY
      if (!drag.moved) {
        if (Math.hypot(deltaX, deltaY) < DRAG_THRESHOLD) return
        drag.moved = true
      }
      if (drag.kind === 'pan') {
        setBoard((prev) => ({
          ...prev,
          viewport: {
            ...prev.viewport,
            x: drag.startX + deltaX,
            y: drag.startY + deltaY
          },
          updatedAt: Date.now()
        }))
        return
      }
      if (drag.kind === 'resize') {
        // 缩放：按包围盒比例重算每个节点，实时写回画板（松手时才记一次历史）。
        const next = resizeRects(drag, deltaX / drag.zoom, deltaY / drag.zoom, event.shiftKey)
        const now = Date.now()
        setBoard((prev) => ({
          ...prev,
          nodes: prev.nodes.map((node) => {
            const rect = next.get(node.id)
            if (!rect) return node
            return { ...node, ...rect, updatedAt: now }
          }),
          updatedAt: now
        }))
        return
      }
      const worldDeltaX = deltaX / drag.zoom
      const worldDeltaY = deltaY / drag.zoom
      let appliedDeltaX = worldDeltaX
      let appliedDeltaY = worldDeltaY
      const anchorOrigin = drag.start.get(drag.anchorId)
      const anchorNode = boardRef.current.nodes.find((node) => node.id === drag.anchorId)
      if (anchorOrigin && anchorNode) {
        const mode = placementRef.current
        if (mode === 'grid') {
          // 以被按下的节点为锚点吸附，再把同一位移应用到所有被拖动节点，
          // 保证分组 / 多选内部相对位置不变。
          appliedDeltaX = snapToGrid(anchorOrigin.x + worldDeltaX) - anchorOrigin.x
          appliedDeltaY = snapToGrid(anchorOrigin.y + worldDeltaY) - anchorOrigin.y
        } else if (mode === 'click') {
          // 点定位模式：主节点的 9 个关键点对齐到其他节点最近的关键点。
          const targets = boardRef.current.nodes.filter((node) => !drag.start.has(node.id))
          const proposed: CanvasNode = {
            ...anchorNode,
            x: anchorOrigin.x + worldDeltaX,
            y: anchorOrigin.y + worldDeltaY
          }
          const shift = findObjectSnapShift(
            nodeKeyPoints(proposed),
            targets,
            OBJECT_SNAP_PX / drag.zoom
          )
          if (shift) {
            appliedDeltaX += shift.dx
            appliedDeltaY += shift.dy
          }
        }
      }
      const now = Date.now()
      setBoard((prev) => ({
        ...prev,
        nodes: prev.nodes.map((node) => {
          const origin = drag.start.get(node.id)
          if (!origin) return node
          return {
            ...node,
            x: origin.x + appliedDeltaX,
            y: origin.y + appliedDeltaY,
            updatedAt: now
          }
        }),
        updatedAt: now
      }))
    }

    const handleMouseUp = (event: MouseEvent): void => {
      const drag = dragRef.current
      if (!drag) return
      dragRef.current = null
      setInteracting(false)
      setResizeHandle(null)
      if (!drag.moved) {
        // 没有真正拖动：平移手势退化为一次点击（放置 / 取消选中）。
        if (drag.kind === 'pan' && drag.button === 0) {
          handleCanvasClick(event.clientX, event.clientY)
        }
        return
      }
      // 拖动 / 缩放只在手势结束时入栈一次，不会留下空历史。
      if (drag.kind !== 'pan') pushSnapshot(drag.snapshot)
    }

    const handleWindowBlur = (): void => {
      const drag = dragRef.current
      dragRef.current = null
      setInteracting(false)
      setResizeHandle(null)
      // 手势被打断但节点已经被改过：补记一次历史，避免出现无法撤销的改动。
      if (drag && drag.kind !== 'pan' && drag.moved) pushSnapshot(drag.snapshot)
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    window.addEventListener('blur', handleWindowBlur)
    return () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
      window.removeEventListener('blur', handleWindowBlur)
    }
  }, [handleCanvasClick, pushSnapshot])

  // 滚轮缩放：以鼠标所在世界点为锚点。
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const handleWheel = (event: WheelEvent): void => {
      const target = event.target as HTMLElement | null
      if (target?.closest('.lx-canvas-toolbar')) return
      event.preventDefault()
      const rect = root.getBoundingClientRect()
      const pointerX = event.clientX - rect.left
      const pointerY = event.clientY - rect.top
      setBoard((prev) => {
        const factor = Math.exp(-event.deltaY * 0.0015)
        const zoom = clamp(prev.viewport.zoom * factor, MIN_ZOOM, MAX_ZOOM)
        if (Math.abs(zoom - prev.viewport.zoom) < 0.0005) return prev
        const worldX = (pointerX - prev.viewport.x) / prev.viewport.zoom
        const worldY = (pointerY - prev.viewport.y) / prev.viewport.zoom
        return {
          ...prev,
          viewport: {
            x: pointerX - worldX * zoom,
            y: pointerY - worldY * zoom,
            zoom
          },
          updatedAt: Date.now()
        }
      })
    }
    root.addEventListener('wheel', handleWheel, { passive: false })
    return () => root.removeEventListener('wheel', handleWheel)
  }, [])

  // 快捷键：全部动作走 shortcuts 映射（设置页可改），各分支顺序即同键冲突时的优先级。
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      const map = shortcutsRef.current
      // 取消键在任何情况下都要能退出编辑 / 取消放置状态，所以放在 isTyping 判断之前。
      if (matchesCanvasShortcut(event, map.cancel)) {
        // 取消键可能是 Ctrl+W 等浏览器默认组合，先阻止默认行为再清理画布状态。
        event.preventDefault()
        if (editingIdRef.current) {
          const active = document.activeElement
          if (active instanceof HTMLElement && active.isContentEditable) active.blur()
          setEditingId(null)
        }
        setSelectedIds(new Set())
        setPendingAssets([])
        setPendingText(false)
        return
      }
      const target = event.target as HTMLElement | null
      const isTyping =
        !!target &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      // 输入框 / 文字编辑中的按键全部交给系统处理，Ctrl+Z 保留文本撤销。
      if (isTyping) return

      // 必须先判 Ctrl+Shift+Z：matchesCanvasShortcut 是精确匹配（shift 也要一致）。
      if (matchesCanvasShortcut(event, map.redo)) {
        event.preventDefault()
        redo()
        return
      }
      if (matchesCanvasShortcut(event, map.undo)) {
        event.preventDefault()
        undo()
        return
      }
      if (matchesCanvasShortcut(event, map.placementFree)) {
        event.preventDefault()
        changePlacement('free')
        return
      }
      if (matchesCanvasShortcut(event, map.placementGrid)) {
        event.preventDefault()
        changePlacement('grid')
        return
      }
      if (matchesCanvasShortcut(event, map.placementClick)) {
        event.preventDefault()
        changePlacement('click')
        return
      }
      if (matchesCanvasShortcut(event, map.addText)) {
        event.preventDefault()
        addText()
        return
      }
      if (matchesCanvasShortcut(event, map.importAssets)) {
        event.preventDefault()
        void chooseFiles()
        return
      }
      if (matchesCanvasShortcut(event, map.screenshot)) {
        event.preventDefault()
        void takeScreenshot()
        return
      }
      if (matchesCanvasShortcut(event, map.group)) {
        event.preventDefault()
        groupSelected()
        return
      }
      if (matchesCanvasShortcut(event, map.ungroup)) {
        event.preventDefault()
        ungroupSelected()
        return
      }

      if (matchesCanvasShortcut(event, map.resetZoom)) {
        event.preventDefault()
        resetZoom()
        return
      }
      // Delete 与 Backspace 是两个独立动作：用户可以把备用键改成别的键。
      if (
        matchesCanvasShortcut(event, map.deleteSelection) ||
        matchesCanvasShortcut(event, map.deleteSelectionAlt)
      ) {
        // 没有选中时也要拦下，避免 Electron 开发模式下 Backspace 触发页面前进 / 后退。
        event.preventDefault()
        if (selectedIdsRef.current.size) deleteSelected()
        return
      }
      // 适应画布：无修饰键的要求由 matches 精确匹配保证，不再额外判断。
      if (matchesCanvasShortcut(event, map.fitView)) {
        event.preventDefault()
        fitToView()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    addText,
    changePlacement,
    chooseFiles,
    deleteSelected,
    fitToView,
    groupSelected,
    redo,
    resetZoom,
    takeScreenshot,
    undo,
    ungroupSelected
  ])

  // ---------------- 渲染 ----------------

  const nodeStyle = (node: CanvasNode): CSSProperties => {
    const style: CSSProperties = {
      left: node.x,
      top: node.y,
      width: node.width,
      // 分组在数据里 z 最高，但视觉上要垫在子节点后面。
      zIndex: node.kind === 'group' ? node.z : zOffset + node.z
    }
    if (node.kind === 'text' && editingId === node.id) {
      // 编辑时放开高度让内容自动撑开，commitText 再按实际高度写回；
      // 下限取当前高度，避免双击编辑把用户手动缩放的高度直接压回默认值。
      style.height = 'auto'
      style.minHeight = Math.max(TEXT_HEIGHT, node.height)
    } else {
      // 文字节点同样吃缩放后的高度（未编辑时高度以数据为准）。
      style.height = node.height
    }
    return style
  }

  const renderNode = (node: CanvasNode): JSX.Element => {
    const asset = node.assetId ? assetMap.get(node.assetId) : undefined
    const assetSource = asset && projectId ? assetUrl(projectId, asset.id) : ''
    const selected = selectedIds.has(node.id)
    const editing = editingId === node.id
    const className = `lx-canvas-node lx-canvas-node--${node.kind}${selected ? ' is-selected' : ''}`
    let content: ReactNode = null

    if (node.kind === 'image') {
      content = asset ? (
        <div className="lx-canvas-media">
          <img
            className="lx-canvas-image"
            src={assetSource}
            alt={asset.name}
            draggable={false}
          />
        </div>
      ) : (
        <div className="lx-canvas-missing">素材不可用</div>
      )
    } else if (node.kind === 'video') {
      content = asset ? (
        <div className="lx-canvas-media">
          <video className="lx-canvas-video" src={assetSource} controls preload="metadata" />
          {/* 顶部留一条拖动带，避免视频控件区无法拖节点。 */}
          <span className="lx-canvas-drag-strip" aria-hidden="true" />
        </div>
      ) : (
        <div className="lx-canvas-missing">素材不可用</div>
      )
    } else if (node.kind === 'audio') {
      content = asset ? (
        <>
          <div className="lx-canvas-audio-head">
            <CustomerServiceOutlined className="lx-canvas-audio-icon" />
            <span className="lx-canvas-file-name" title={asset.name}>
              {asset.name}
            </span>
          </div>
          <audio className="lx-canvas-audio" src={assetSource} controls preload="metadata" />
        </>
      ) : (
        <div className="lx-canvas-missing">素材不可用</div>
      )
    } else if (node.kind === 'document') {
      content = asset ? (
        <>
          <span className="lx-canvas-document-icon">{documentIcon(asset.ext)}</span>
          <span className="lx-canvas-document-meta">
            <span className="lx-canvas-document-name" title={asset.name}>
              {asset.name}
            </span>
            <span className="lx-canvas-document-ext">{extLabel(asset.ext)}</span>
          </span>
        </>
      ) : (
        <div className="lx-canvas-missing">素材不可用</div>
      )
    } else if (node.kind === 'text') {
      content = (
        <div
          className="lx-canvas-text"
          data-placeholder="双击编辑文字"
          contentEditable={editing}
          suppressContentEditableWarning
          onBlur={(event) => {
            if (editing) commitText(node.id, event.currentTarget)
          }}
          onKeyDown={(event) => {
            // 退出编辑沿用取消键映射；React 事件要取 nativeEvent 才能交给匹配函数。
            if (matchesCanvasShortcut(event.nativeEvent, shortcutsRef.current.cancel)) {
              event.preventDefault()
              event.currentTarget.blur()
            }
          }}
        >
          {node.text ?? ''}
        </div>
      )
    } else {
      content = <span className="lx-canvas-group-label">{node.name || '分组'}</span>
    }

    return (
      <div
        key={node.id}
        className={className}
        data-node-id={node.id}
        style={nodeStyle(node)}
        onMouseDown={(event) => handleNodeMouseDown(event, node)}
        onDoubleClick={(event) => handleNodeDoubleClick(event, node)}
      >
        {content}
        <button
          type="button"
          className="lx-canvas-node-close"
          aria-label="删除节点"
          title="删除节点"
          onMouseDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            deleteNode(node.id)
          }}
        >
          <CloseOutlined />
        </button>
      </div>
    )
  }

  const pendingCount = pendingAssets.length

  // 选择框用屏幕坐标渲染：边框 / 手柄的粗细不随 zoom 变化。
  const selectionScreenRect =
    selectionBounds && !editingId && projectId && board.projectId === projectId
      ? {
          left: board.viewport.x + selectionBounds.x * board.viewport.zoom,
          top: board.viewport.y + selectionBounds.y * board.viewport.zoom,
          width: selectionBounds.width * board.viewport.zoom,
          height: selectionBounds.height * board.viewport.zoom
        }
      : null

  // Portal 到 body：避免被 App 内容区 / Layout 的 z-index 层叠上下文困住，确保真正整页覆盖。
  return createPortal(
    <div
      ref={rootRef}
      className={`lx-canvas${interacting ? ' is-interacting' : ''}${
        resizeHandle ? ' is-resizing' : ''
      }`}
      style={canvasStyle}
      onMouseDownCapture={e=>{
        if(e.button!==0||(!boxing&&!e.shiftKey)||(e.target as Element).closest('.lx-canvas-toolbar,.lai'))return
        e.preventDefault();e.stopPropagation();boxStart.current={x:e.clientX,y:e.clientY};mark({x:e.clientX,y:e.clientY,width:0,height:0})
      }}
      onMouseDown={handleRootMouseDown}
      onDragOver={(event) => {
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
      }}
      onDrop={(event) => {
        void handleDrop(event)
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div
        className="lx-canvas-world"
        style={{
          transform: `translate(${board.viewport.x}px, ${board.viewport.y}px) scale(${board.viewport.zoom})`
        }}
      >
        {lines&&<svg width={1} height={1} style={{position:'absolute',overflow:'visible',pointerEvents:'none'}}>
          {board.nodes.map(n=>n.aiSources?.map(id=>{
            const a=board.nodes.find(i=>i.id===id)
            return a?<line key={n.id+id} x1={a.x+a.width/2} y1={a.y+a.height/2} x2={n.x+n.width/2} y2={n.y+n.height/2} stroke="#499c96" strokeDasharray="6 5" strokeWidth={2}/>:null
          }))}
        </svg>}
        {projectId && board.projectId === projectId ? orderedNodes.map(renderNode) : null}
      </div>

      {marquee&&<div className="lai-box" style={{left:marquee.x,top:marquee.y,width:marquee.width,height:marquee.height}}/>}
      {ai&&ai.project===projectId&&<Workbench target={ai} commit={placeAI} close={()=>setAi(undefined)}/>}
      {selectionScreenRect && (
        <div
          className="lx-canvas-selection"
          style={{
            left: selectionScreenRect.left,
            top: selectionScreenRect.top,
            width: selectionScreenRect.width,
            height: selectionScreenRect.height
          }}
        >
          {RESIZE_HANDLES.map((handle) => (
            <span
              key={handle}
              className={`lx-canvas-handle lx-canvas-handle--${handle}`}
              data-handle={handle}
              onMouseDown={(event) => handleResizeMouseDown(event, handle)}
            />
          ))}
        </div>
      )}

      <div
        className={`lx-canvas-toolbar${projectId ? '' : ' is-empty'}`}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <ToolButton title="退出画布" onClick={onExit}>
          <LogoutOutlined />
        </ToolButton>
        <ToolButton title="框选参考元素 · Shift 拖动" active={boxing} onClick={()=>boxMode(!boxing)}><BorderOutlined/></ToolButton>
        <ToolButton title="AI 创作与项目参考组 · Ctrl+Alt+G" disabled={!projectId||loading} onClick={()=>void promptCanvas()}><BulbOutlined/></ToolButton>
        <ToolButton title="显示生成来源连线" active={lines} onClick={()=>showLines(!lines)}><NodeIndexOutlined/></ToolButton>

        <div className="lx-canvas-tool-sep" />

        <ToolButton
          title={`撤销（${formatCanvasShortcut(shortcuts.undo)}）`}
          disabled={!historyState.canUndo}
          onClick={undo}
        >
          <UndoOutlined />
        </ToolButton>
        <ToolButton
          title={`回退撤销（${formatCanvasShortcut(shortcuts.redo)}）`}
          disabled={!historyState.canRedo}
          onClick={redo}
        >
          <RedoOutlined />
        </ToolButton>

        <div className="lx-canvas-tool-sep" />

        <ToolButton title="选择 / 拖动" active={activeTool === 'select'} onClick={activateSelect}>
          <DragOutlined />
        </ToolButton>
        <ToolButton
          title="自由定位"
          active={activeTool === 'free'}
          onClick={() => changePlacement('free')}
        >
          <BorderOutlined />
        </ToolButton>
        <ToolButton
          title="网格定位"
          active={activeTool === 'grid'}
          onClick={() => changePlacement('grid')}
        >
          <AppstoreOutlined />
        </ToolButton>
        <ToolButton
          title="点定位"
          active={activeTool === 'click'}
          onClick={() => changePlacement('click')}
        >
          <AimOutlined />
        </ToolButton>

        <div className="lx-canvas-tool-sep" />

        <ToolButton title="添加文字" onClick={addText}>
          <FontSizeOutlined />
        </ToolButton>
        <ToolButton
          title="导入素材"
          onClick={() => {
            void chooseFiles()
          }}
        >
          <ImportOutlined />
        </ToolButton>
        <ToolButton
          title="截图"
          onClick={() => {
            void takeScreenshot()
          }}
        >
          <CameraOutlined />
        </ToolButton>

        <div className="lx-canvas-tool-sep" />

        <ToolButton title="建组" onClick={groupSelected}>
          <GroupOutlined />
        </ToolButton>
        <ToolButton title="取消建组" onClick={ungroupSelected}>
          <UngroupOutlined />
        </ToolButton>

        <div className="lx-canvas-tool-sep" />

        <ToolButton
          title={`适应画布（${formatCanvasShortcut(shortcuts.fitView)}）`}
          onClick={fitToView}
        >
          <FullscreenOutlined />
        </ToolButton>
        <ToolButton
          title={`重置缩放（${formatCanvasShortcut(shortcuts.resetZoom)}）`}
          onClick={resetZoom}
        >
          <ReloadOutlined />
        </ToolButton>
      </div>

      {/* 右上角窗口置顶：不依赖 projectId，画布模式始终可用。 */}
      <button
        type="button"
        className={`lx-canvas-topmost${topmost ? ' is-active' : ''}`}
        aria-pressed={topmost}
        title={
          topmost
            ? '取消置顶（画布不再浮于其他窗口）'
            : '窗口置顶：画布浮于所有窗口之上，退出画布自动关闭'
        }
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          void toggleTopmost()
        }}
      >
        {topmost ? <PushpinFilled /> : <PushpinOutlined />}
        <span>{topmost ? '已置顶' : '窗口置顶'}</span>
      </button>

      {projectId && (pendingCount > 0 || pendingText) && (
        <div className="lx-canvas-hint">
          {pendingText ? '点击画布放置文字' : `点击画布放置素材（剩余 ${pendingCount} 个）`}
          <span className="lx-canvas-hint-sub">
            {formatCanvasShortcut(shortcuts.cancel)} 取消
          </span>
        </div>
      )}

      {!projectId && (
        <div className="lx-canvas-empty">请先在顶部选择项目后再进入无限画布</div>
      )}

      {loading && projectId && <div className="lx-canvas-loading">画布加载中…</div>}
    </div>,
    document.body
  )
}
