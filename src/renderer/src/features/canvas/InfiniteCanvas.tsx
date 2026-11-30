// 无限画布：纯 DOM / CSS 实现，不引入任何绘图库。
// 画布数据（节点、素材、视口）统一走 api.canvas.* 持久化；本文件只负责交互与渲染。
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
  ReloadOutlined,
  SnippetsOutlined,
  UngroupOutlined
} from '@ant-design/icons'
import { api } from '@/api'
import { CANVAS_PROTOCOL } from '@shared/types'
import type {
  CanvasAsset,
  CanvasAssetKind,
  CanvasBoard,
  CanvasNode,
  CanvasPlacementMode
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

// ---------------- 基础工具 ----------------

interface Point {
  x: number
  y: number
}

interface Shift {
  dx: number
  dy: number
}

/** 画布根节点的内联样式：把视口状态同步给网格背景。 */
type CanvasRootStyle = CSSProperties & {
  '--lx-grid-x': string
  '--lx-grid-y': string
  '--lx-grid-size': string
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
  /** 被按下的节点：网格 / 对象点吸附都以它为锚点计算统一位移。 */
  anchorId: string
  start: Map<string, Point>
}

type DragState = PanDrag | NodeDrag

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
  onClick,
  children
}: {
  title: string
  active?: boolean
  onClick: () => void
  children: ReactNode
}): JSX.Element {
  return (
    <Tooltip title={title} placement="right" color="#242424">
      <button
        type="button"
        className={`lx-canvas-tool${active ? ' is-active' : ''}`}
        aria-label={title}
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
  projectId
}: {
  onExit: () => void
  projectId: string | null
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

  const rootRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<DragState | null>(null)
  /** 当前已经加载完成、允许自动保存的项目；切换中 / 加载中为 null。 */
  const loadedProjectIdRef = useRef<string | null>(null)
  const projectIdRef = useRef<string | null>(projectId)
  const editingIdRef = useRef<string | null>(null)
  const boardRef = useRef(board)
  const selectedIdsRef = useRef(selectedIds)
  const placementRef = useRef(placement)
  const pendingAssetsRef = useRef(pendingAssets)
  const pendingTextRef = useRef(pendingText)

  // 事件回调里读取最新值，避免闭包过期。
  boardRef.current = board
  projectIdRef.current = projectId
  selectedIdsRef.current = selectedIds
  placementRef.current = placement
  pendingAssetsRef.current = pendingAssets
  pendingTextRef.current = pendingText
  editingIdRef.current = editingId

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

  // 世界网格仍是 24px；缩小时按 24 的整数倍跳点，保证屏幕上的点距不小于 24px。
  const canvasStyle = useMemo<CanvasRootStyle>(() => {
    const zoom = board.viewport.zoom
    const worldStep = GRID_SIZE * Math.max(1, Math.ceil(1 / zoom))
    return {
      '--lx-grid-x': `${board.viewport.x}px`,
      '--lx-grid-y': `${board.viewport.y}px`,
      '--lx-grid-size': `${worldStep * zoom}px`
    }
  }, [board.viewport.x, board.viewport.y, board.viewport.zoom])

  // ---------------- 加载与保存 ----------------

  const saveBoard = useCallback((targetProjectId: string, targetBoard: CanvasBoard): void => {
    if (!targetProjectId || targetBoard.projectId !== targetProjectId) return
    void api.canvas.save(targetProjectId, targetBoard).catch(() => undefined)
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
  }, [projectId, saveBoard])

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

  const appendNodes = useCallback((newNodes: CanvasNode[]): void => {
    if (!newNodes.length) return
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
  }, [])

  const deleteNodes = useCallback((ids: Set<string>): void => {
    if (!ids.size) return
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
  }, [])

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

  /** 粘贴的素材一律放在当前视窗中心（网格模式再吸附）。 */
  const placeAssetAtCenter = useCallback(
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

  const handlePastedImage = useCallback(
    async (dataUrl: string, name: string, targetProjectId: string): Promise<void> => {
      if (projectIdRef.current !== targetProjectId) return
      const asset = await importDataUrl(dataUrl, name, targetProjectId)
      if (!asset || projectIdRef.current !== targetProjectId) return
      placeAssetAtCenter(asset)
    },
    [importDataUrl, placeAssetAtCenter]
  )

  // 系统级 Ctrl+V：有图片就导入到视窗中心；文字编辑中不拦截。
  useEffect(() => {
    const onPaste = (event: ClipboardEvent): void => {
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return
      }
      const targetProjectId = projectIdRef.current
      if (!targetProjectId) return
      const items = event.clipboardData?.items
      if (!items) return
      for (const item of Array.from(items)) {
        if (!item.type.startsWith('image/')) continue
        const file = item.getAsFile()
        if (!file) continue
        event.preventDefault()
        void (async () => {
          try {
            const dataUrl = await readFileAsDataUrl(file)
            await handlePastedImage(dataUrl, file.name || '粘贴图片.png', targetProjectId)
          } catch (error) {
            message.error(errorText(error, '读取剪贴板图片失败'))
          }
        })()
        break
      }
    }
    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
  }, [handlePastedImage])

  const pasteFromClipboard = useCallback(async (): Promise<void> => {
    const targetProjectId = projectIdRef.current
    if (!targetProjectId) {
      message.warning('请先在顶部选择项目后再进入无限画布')
      return
    }
    try {
      const result = await api.canvas.clipboardImage()
      if (projectIdRef.current !== targetProjectId) return
      if (!result.ok) {
        message.error(result.error || '读取剪贴板失败')
        return
      }
      if (!result.data?.dataUrl) {
        message.info('剪贴板里没有图片')
        return
      }
      await handlePastedImage(result.data.dataUrl, `粘贴图片-${Date.now()}.png`, targetProjectId)
    } catch (error) {
      message.error(errorText(error, '读取剪贴板失败'))
    }
  }, [handlePastedImage])

  const captureScreen = useCallback(async (): Promise<void> => {
    try {
      const result = await api.canvas.captureScreen()
      if (!result.ok) {
        message.error(result.error || '截图失败')
        return
      }
      // 不自动创建节点：截图已经在剪贴板里，由用户 Ctrl+V 粘到画布中心。
      message.success('截图已复制到剪贴板，按 Ctrl+V 粘贴到画布中心')
    } catch (error) {
      message.error(errorText(error, '截图失败'))
    }
  }, [])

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
      if (paths.length) {
        await importPathsAt(paths, base, mode, targetProjectId)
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
    const ids = new Set(groups.map((group) => group.id))
    // 建组时没有改写子节点 z，删除 group 即可恢复子节点原有层级。
    setBoard((prev) => ({
      ...prev,
      nodes: prev.nodes.filter((node) => !ids.has(node.id)),
      updatedAt: Date.now()
    }))
    setSelectedIds(new Set())
    message.success('已取消分组')
  }, [])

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

  const commitText = useCallback((nodeId: string, element: HTMLDivElement): void => {
    const wrapper = element.closest('.lx-canvas-node')
    const measured =
      wrapper instanceof HTMLElement ? Math.ceil(wrapper.offsetHeight) : TEXT_HEIGHT
    const height = Math.max(TEXT_HEIGHT, measured)
    const text = element.innerText
    setBoard((prev) => ({
      ...prev,
      nodes: prev.nodes.map((node) =>
        node.id === nodeId ? { ...node, text, height, updatedAt: Date.now() } : node
      ),
      updatedAt: Date.now()
    }))
    setEditingId(null)
  }, [])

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

  const handleRootMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>): void => {
      const target = event.target as HTMLElement
      if (
        target.closest('.lx-canvas-toolbar') ||
        target.closest('.lx-canvas-topmost') ||
        target.closest('.lx-canvas-node') ||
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
        anchorId: node.id,
        start
      }
      setInteracting(true)
    },
    [blurEditing]
  )

  const handleNodeDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>, node: CanvasNode): void => {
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
      if (drag.kind === 'pan' && !drag.moved && drag.button === 0) {
        handleCanvasClick(event.clientX, event.clientY)
      }
    }

    const handleWindowBlur = (): void => {
      dragRef.current = null
      setInteracting(false)
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    window.addEventListener('blur', handleWindowBlur)
    return () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
      window.removeEventListener('blur', handleWindowBlur)
    }
  }, [handleCanvasClick])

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

  // 快捷键：Esc 取消 / Delete 删除 / F 适应 / Ctrl(⌘)+0 重置缩放。
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      const modifier = event.ctrlKey || event.metaKey
      if (modifier && event.key === '0') {
        event.preventDefault()
        resetZoom()
        return
      }
      if (event.key === 'Escape') {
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
      if (isTyping) return
      if (event.key === 'Delete' || event.key === 'Backspace') {
        // 没有选中时也要拦下 Backspace，避免 Electron 开发模式下触发页面前进 / 后退。
        event.preventDefault()
        if (selectedIdsRef.current.size) deleteSelected()
        return
      }
      if (!modifier && !event.altKey && (event.key === 'f' || event.key === 'F')) {
        event.preventDefault()
        fitToView()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [deleteSelected, fitToView, resetZoom])

  // ---------------- 渲染 ----------------

  const nodeStyle = (node: CanvasNode): CSSProperties => {
    const style: CSSProperties = {
      left: node.x,
      top: node.y,
      width: node.width,
      // 分组在数据里 z 最高，但视觉上要垫在子节点后面。
      zIndex: node.kind === 'group' ? node.z : zOffset + node.z
    }
    if (node.kind !== 'text') style.height = node.height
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
            if (event.key === 'Escape') {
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

  // Portal 到 body：避免被 App 内容区 / Layout 的 z-index 层叠上下文困住，确保真正整页覆盖。
  return createPortal(
    <div
      ref={rootRef}
      className={`lx-canvas${interacting ? ' is-interacting' : ''}`}
      style={canvasStyle}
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
        {projectId && board.projectId === projectId ? orderedNodes.map(renderNode) : null}
      </div>

      <div
        className={`lx-canvas-toolbar${projectId ? '' : ' is-empty'}`}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <ToolButton title="退出画布" onClick={onExit}>
          <LogoutOutlined />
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
            void captureScreen()
          }}
        >
          <CameraOutlined />
        </ToolButton>
        <ToolButton
          title="粘贴"
          onClick={() => {
            void pasteFromClipboard()
          }}
        >
          <SnippetsOutlined />
        </ToolButton>

        <div className="lx-canvas-tool-sep" />

        <ToolButton title="建组" onClick={groupSelected}>
          <GroupOutlined />
        </ToolButton>
        <ToolButton title="取消建组" onClick={ungroupSelected}>
          <UngroupOutlined />
        </ToolButton>

        <div className="lx-canvas-tool-sep" />

        <ToolButton title="适应画布" onClick={fitToView}>
          <FullscreenOutlined />
        </ToolButton>
        <ToolButton title="重置缩放" onClick={resetZoom}>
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
          <span className="lx-canvas-hint-sub">Esc 取消</span>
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
