// 2026-12-01 · 0.28.2 校验主窗口 IPC 并在迁移期间暂停业务请求。
import { handleIpc } from '@/util/ipc'
// 无限画布 —— 按项目隔离的画板持久化、素材导入 / 截图 / 剪贴板，以及 lingxi-canvas:// 资源协议。
// 每个项目一块画布：board.json 与素材都在 <数据目录>/canvas/projects/<projectId>/ 下。
import {
  BrowserWindow,
  clipboard,
  ClipboardItem,
  desktopCapturer,
  dialog,
  nativeImage,
  net,
  screen,
  shell
} from 'electron'
import {
  constants as fsConstants,
  existsSync,
  promises as fsp,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import type { Stats } from 'fs'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'path'
import { pathToFileURL } from 'url'
import { copySync, ensureDirSync } from 'fs-extra'
import { nanoid } from 'nanoid'
import {
  CANVAS_PROTOCOL,
  CH,
  type CanvasAsset,
  type CanvasAssetKind,
  type CanvasBoard,
  type CanvasNode,
  type CanvasNodeKind,
  type CanvasViewport,
  type IpcResult
} from '@shared/types'
import { getAppRootDir } from '@/config'
import { store } from '@/store'
import { logError } from '@/util/logger'
import {
  isDangerousRealFile,
  isPathInside,
  isRealPathInside,
  isUncPath,
  isValidFileId
} from '@/util/security'

/** 画板内节点 / 素材的数组上限，防止异常数据把主进程内存打满。 */
const MAX_BOARD_ITEMS = 5000
/** 单个文本节点最多保留的字符数。 */
const MAX_TEXT_CHARS = 20000
/** 素材显示名最多保留的字符数。 */
const MAX_NAME_CHARS = 200
/** 一次最多导入的文件数。 */
const MAX_IMPORT_FILES = 50
/** 单个导入文件大小上限：2GB。 */
const MAX_IMPORT_BYTES = 2 * 1024 * 1024 * 1024
/** 单次导入所有文件的总大小上限：4GB，避免一次请求把磁盘写满。 */
const MAX_IMPORT_TOTAL_BYTES = 4 * 1024 * 1024 * 1024
/** 剪贴板 / 截图导入图片解码后的大小上限：30MB。 */
const MAX_IMAGE_BYTES = 30 * 1024 * 1024
/** 超过该大小的图片不再用 nativeImage 解码取宽高，避免主进程内存被超大图打满。 */
const MAX_DIMENSION_READ_BYTES = 256 * 1024 * 1024
/** 截图缩略图单边最大像素，避免 8K 屏生成超大位图。 */
const MAX_THUMBNAIL_EDGE = 4096
/** 画布缩放范围。 */
const MIN_ZOOM = 0.1
const MAX_ZOOM = 4

/** 用户勾选「本次运行不再提示」后，本会话内不再弹截屏 / 剪贴板确认框。 */
let screenCaptureNoPrompt = false
let clipboardImageNoPrompt = false

/** 素材节点允许的类型。 */
const ASSET_KINDS = new Set<CanvasAssetKind>(['image', 'video', 'audio', 'document'])
/** 画布节点允许的类型（素材 / 文本 / 分组）。 */
const NODE_KINDS = new Set<CanvasNodeKind>([
  'image',
  'video',
  'audio',
  'document',
  'text',
  'group'
])

/** 允许导入的扩展名 → 素材类型。 */
const EXT_KIND: Record<string, CanvasAssetKind> = {
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.gif': 'image',
  '.webp': 'image',
  '.bmp': 'image',
  '.svg': 'image',
  '.mp4': 'video',
  '.webm': 'video',
  '.mov': 'video',
  '.m4v': 'video',
  '.mkv': 'video',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.ogg': 'audio',
  '.m4a': 'audio',
  '.flac': 'audio',
  '.aac': 'audio',
  '.ai': 'document',
  '.psd': 'document',
  '.pdf': 'document',
  '.doc': 'document',
  '.docx': 'document',
  '.xls': 'document',
  '.xlsx': 'document',
  '.ppt': 'document',
  '.pptx': 'document',
  '.txt': 'document',
  '.md': 'document',
  '.zip': 'document',
  '.rar': 'document',
  '.7z': 'document'
}

/** 扩展名 → MIME。 */
const EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.ai': 'application/postscript',
  '.psd': 'image/vnd.adobe.photoshop',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed'
}

/** 统一的成功 / 失败包装，与其他主进程模块保持一致。 */
function ok<T>(data: T): IpcResult<T> {
  return { ok: true, data }
}

function fail(error: string): IpcResult<never> {
  return { ok: false, error }
}

/** 解析结果：要么带值，要么带中文错误。 */
type Checked<T> = { ok: true; value: T } | { ok: false; error: string }

/** 画布根目录（全局只放旧版数据，供一次性迁移使用）。 */
interface CanvasRootPaths {
  dataDir: string
  canvasRoot: string
  projectsDir: string
  legacyBoardFile: string
  legacyAssetsDir: string
}

/** 某个项目自己的画布目录。 */
interface ProjectPaths extends CanvasRootPaths {
  projectId: string
  projectDir: string
  boardFile: string
  assetsDir: string
}

/** 已落盘的素材文件（id + 相对素材目录的路径 + 绝对路径）。 */
interface StoredAssetFile {
  id: string
  relativePath: string
  abs: string
}

/** 通过校验的待导入文件。 */
interface ImportSource {
  abs: string
  ext: string
  kind: CanvasAssetKind
  size: number
  name: string
}

/** 画板校验参数：所有路径都限定在所属项目的 assets 目录内。 */
interface CheckBoardOptions {
  projectId: string
  assetsDir: string
  requireFiles: boolean
  strict: boolean
  /** 保存时必须校验 board.projectId 与参数一致。 */
  requireProjectMatch: boolean
}

/** 解析当前数据目录下的画布根路径。 */
function canvasRootPaths(): CanvasRootPaths {
  const dataDir = resolve(store.getDataDir())
  const canvasRoot = join(dataDir, 'canvas')
  return {
    dataDir,
    canvasRoot,
    projectsDir: join(canvasRoot, 'projects'),
    legacyBoardFile: join(canvasRoot, 'board.json'),
    legacyAssetsDir: join(canvasRoot, 'assets')
  }
}

/** 解析某个项目的画布路径；projectId 必须已经过 isValidFileId 校验。 */
function projectPaths(projectId: string): ProjectPaths {
  const root = canvasRootPaths()
  const projectDir = join(root.projectsDir, projectId)
  return {
    ...root,
    projectId,
    projectDir,
    boardFile: join(projectDir, 'board.json'),
    assetsDir: join(projectDir, 'assets')
  }
}

/** 路径比较用的归一化键（Windows 下大小写不敏感）。 */
function pathKey(target: string): string {
  const abs = resolve(target)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

/** 确保项目画布目录存在（会自动创建 canvas/projects 父目录）。 */
function ensureProjectDirs(paths: ProjectPaths): void {
  ensureDirSync(paths.assetsDir)
}

/** 项目是否存在（数据目录里的项目列表是唯一事实来源）。 */
function projectExists(projectId: string): boolean {
  return store.data.projects.some((project) => project.id === projectId)
}

/**
 * 校验 projectId：格式合法 + 项目真实存在。
 * 返回项目画布路径，失败时返回中文错误。
 */
function resolveProject(value: unknown): Checked<ProjectPaths> {
  if (typeof value !== 'string' || !isValidFileId(value)) {
    return { ok: false, error: '项目标识不合法' }
  }
  if (!projectExists(value)) return { ok: false, error: '项目不存在或已被删除' }
  return { ok: true, value: projectPaths(value) }
}

/** 全新的空画板。 */
function createDefaultBoard(projectId: string): CanvasBoard {
  return {
    version: 1,
    projectId,
    nodes: [],
    assets: [],
    viewport: { x: 0, y: 0, zoom: 1 },
    updatedAt: Date.now()
  }
}

// ---------------- 画板缓存 ----------------
// 一个项目一块画布：缓存按 projectId 分开；数据目录切换后整体失效，避免读到旧目录的画板。
let boardCache = new Map<string, CanvasBoard>()
let cacheDataDirKey = ''

/** 数据目录变化时清空所有项目的画板缓存。 */
function syncCacheScope(dataDir: string): void {
  const key = pathKey(dataDir)
  if (key === cacheDataDirKey) return
  cacheDataDirKey = key
  boardCache = new Map()
}

/** 读取某个项目的画板：优先用内存缓存，否则从该项目的 board.json 加载。 */
function getBoard(paths: ProjectPaths): CanvasBoard {
  syncCacheScope(paths.dataDir)
  ensureProjectDirs(paths)
  const cached = boardCache.get(paths.projectId)
  if (cached) return cached
  const loaded = loadProjectBoard(paths, true)
  boardCache.set(paths.projectId, loaded)
  return loaded
}

/**
 * 只读地看一眼项目画板：协议请求不能触发旧全局画板迁移，
 * 否则一个旧 URL 就可能把旧画板提前搬到别的项目里。
 * 没有项目 board 时返回 null（不会创建默认画板缓存，避免影响后续迁移）。
 */
function peekBoard(paths: ProjectPaths): CanvasBoard | null {
  syncCacheScope(paths.dataDir)
  const cached = boardCache.get(paths.projectId)
  if (cached) return cached
  if (!existsSync(paths.boardFile)) return null
  const loaded = loadProjectBoard(paths, false)
  boardCache.set(paths.projectId, loaded)
  return loaded
}

/** 更新某个项目的画板缓存。 */
function rememberBoard(paths: ProjectPaths, board: CanvasBoard): void {
  syncCacheScope(paths.dataDir)
  boardCache.set(paths.projectId, board)
}

/**
 * 从项目目录读取 board.json：
 * - 项目 board 不存在且旧全局 board 存在 → 一次性迁移；
 * - 解析失败 / 版本不符 / 结构非法 → 把坏文件改名备份为 board.json.corrupt-<时间>，
 *   然后用空画板启动，绝不把异常抛到启动流程；
 * - 读取成功 → 按同一套规则清洗（允许素材文件暂时缺失，避免误删历史节点）。
 */
function loadProjectBoard(paths: ProjectPaths, allowLegacyMigration: boolean): CanvasBoard {
  ensureProjectDirs(paths)
  if (existsSync(paths.boardFile)) {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(paths.boardFile, 'utf-8'))
    } catch (err) {
      backupCorruptBoard(paths.boardFile, err)
      return createDefaultBoard(paths.projectId)
    }
    const checked = checkBoard(raw, {
      projectId: paths.projectId,
      assetsDir: paths.assetsDir,
      requireFiles: false,
      strict: false,
      requireProjectMatch: false
    })
    if (!checked.ok) {
      backupCorruptBoard(paths.boardFile, checked.error)
      return createDefaultBoard(paths.projectId)
    }
    return checked.value
  }

  // 项目还没有画板：只有旧版全局画板存在时才做一次迁移
  if (allowLegacyMigration && existsSync(paths.legacyBoardFile)) {
    const migrated = migrateLegacyBoard(paths)
    if (migrated) return migrated
  }
  return createDefaultBoard(paths.projectId)
}

/**
 * 旧版全局画布 → 当前项目的一次性迁移：
 * 把旧 canvas/board.json 与旧 canvas/assets 复制到项目目录，旧 relativePath 不变；
 * 写入带 projectId 的项目 board 后，把旧 board 改名为 board.json.legacy。
 * 任何异常都只记录日志，不阻塞当前项目打开空画板。
 */
function migrateLegacyBoard(paths: ProjectPaths): CanvasBoard | null {
  try {
    if (!existsSync(paths.legacyBoardFile)) return null
    ensureProjectDirs(paths)
    if (existsSync(paths.legacyAssetsDir)) {
      // 只补充项目里还没有的文件，避免覆盖已有素材
      copySync(paths.legacyAssetsDir, paths.assetsDir, {
        overwrite: false,
        errorOnExist: false
      })
    }
    const raw: unknown = JSON.parse(readFileSync(paths.legacyBoardFile, 'utf-8'))
    const checked = checkBoard(raw, {
      projectId: paths.projectId,
      assetsDir: paths.assetsDir,
      requireFiles: false,
      strict: false,
      requireProjectMatch: false
    })
    if (!checked.ok) {
      logError('旧全局画板数据不合法，跳过迁移', {
        file: paths.legacyBoardFile,
        error: checked.error
      })
      return null
    }
    const board = checked.value
    board.updatedAt = Date.now()
    writeBoardToDisk(paths.boardFile, board)
    retireLegacyBoard(paths.legacyBoardFile)
    return board
  } catch (err) {
    logError('迁移旧全局画板失败', err)
    return null
  }
}

/** 迁移完成后把旧全局 board 改名，避免每个项目重复复制；失败只记录日志。 */
function retireLegacyBoard(legacyBoardFile: string): void {
  try {
    renameSync(legacyBoardFile, `${legacyBoardFile}.legacy`)
  } catch (err) {
    logError('旧全局画板改名失败，已保留原文件', { file: legacyBoardFile, error: err })
  }
}

/** 把损坏的 board.json 改名备份；改名失败时退化为复制后删除。 */
function backupCorruptBoard(boardFile: string, detail: unknown): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let backup = `${boardFile}.corrupt-${stamp}`
  let suffix = 1
  while (existsSync(backup)) {
    backup = `${boardFile}.corrupt-${stamp}-${suffix}`
    suffix += 1
  }
  try {
    renameSync(boardFile, backup)
  } catch {
    try {
      // 改名失败（占用 / 权限）时至少保留一份副本
      writeFileSync(backup, readFileSync(boardFile))
      unlinkSync(boardFile)
    } catch {
      /* 备份失败也不能阻塞启动 */
    }
  }
  logError('画布数据 board.json 读取失败，已备份并使用空画板', {
    file: boardFile,
    backup,
    error: detail
  })
}

/** 原子写入画板：先写临时文件再 rename 替换，避免写到一半损坏正式文件。 */
function writeBoardToDisk(boardFile: string, board: CanvasBoard): void {
  ensureDirSync(dirname(boardFile))
  const tmp = `${boardFile}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(board), 'utf8')
    renameSync(tmp, boardFile)
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      /* 临时文件可能已被移走 */
    }
    throw err
  }
}

/** 只接受有限数字。 */
function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 截断字符串并避免把 emoji 等代理对切成半个字符。 */
function truncateText(value: string, max: number): string {
  if (value.length <= max) return value
  let end = max
  const code = value.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return value.slice(0, end)
}

/** 清理显示名：去控制字符、去目录分隔符、截断长度。 */
function cleanDisplayName(value: unknown): string {
  if (typeof value !== 'string') return ''
  // 先截掉超长前缀再拆分，避免恶意超长字符串被整块复制
  const clipped = value.length > 1000 ? value.slice(-1000) : value
  const name = clipped
    .split(/[\\/]/)
    .pop()
    ?.replace(/[\u0000-\u001f]/g, '')
    .trim()
  return name ? truncateText(name, MAX_NAME_CHARS) : ''
}

/** 节点 id：只要求非空、长度合理、不含 NUL。 */
function cleanNodeId(value: unknown): string {
  if (typeof value !== 'string') return ''
  const id = value.trim()
  if (!id || id.length > 120 || id.includes('\u0000')) return ''
  return id
}

/**
 * 校验素材相对路径：
 * - 统一正斜杠；
 * - 拒绝绝对路径 / UNC / 盘符 / `..` / 空段；
 * - 返回相对素材目录的规范路径，非法时返回空串。
 */
function normalizeAssetRelativePath(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!text || text.includes('\u0000')) return ''
  if (isAbsolute(text)) return ''
  if (/^(\\\\|\/\/)/.test(text)) return ''
  const normalized = text.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return ''
  const parts = normalized.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..' || part.includes(':'))) return ''
  return parts.join('/')
}

/**
 * 相对素材路径 → 绝对路径；必须落在当前项目的 assets 目录内
 * （含真实路径校验，防符号链接越界）。非法或越界时返回空串。
 */
function resolveAssetAbsolute(relativePath: string, assetsDir: string): string {
  const abs = resolve(assetsDir, relativePath)
  if (!isPathInside(assetsDir, abs)) return ''
  try {
    if (existsSync(abs) && !isRealPathInside(assetsDir, abs)) return ''
  } catch {
    return ''
  }
  return abs
}

/** 扩展名标准化为带点的小写形式。 */
function normalizeAssetExt(value: unknown): string {
  if (typeof value !== 'string') return ''
  const ext = value.trim().toLowerCase()
  return /^\.[a-z0-9]{1,16}$/.test(ext) ? ext : ''
}

/** 素材类型：声明值合法时用声明值，否则按扩展名推断。 */
function normalizeAssetKind(value: unknown, ext: string): CanvasAssetKind {
  if (typeof value === 'string' && ASSET_KINDS.has(value as CanvasAssetKind)) {
    return value as CanvasAssetKind
  }
  return EXT_KIND[ext] ?? 'document'
}

/** 只接受形如 image/png 的 MIME，避免把任意字符串拼进 data URL。 */
function safeMime(value: unknown): string {
  if (typeof value !== 'string') return ''
  const mime = value.trim().toLowerCase()
  return /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(mime) ? mime : ''
}

/** 扩展名对应的 MIME；未知类型按二进制流处理。 */
function mimeForExt(ext: string): string {
  return EXT_MIME[ext] ?? 'application/octet-stream'
}

/** 校验并规整一个素材；非法返回 null。 */
function checkAsset(raw: unknown, requireFile: boolean, assetsDir: string): CanvasAsset | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const rawId = obj.id
  if (!isValidFileId(rawId)) return null
  const id = rawId

  const relativePath = normalizeAssetRelativePath(obj.relativePath)
  if (!relativePath) return null
  const abs = resolveAssetAbsolute(relativePath, assetsDir)
  if (!abs) return null

  let storedSize = 0
  let fileExists = false
  try {
    const st = statSync(abs)
    if (!st.isFile()) return null
    storedSize = st.size
    fileExists = true
  } catch {
    if (requireFile) return null
  }

  const ext = extname(relativePath).toLowerCase() || normalizeAssetExt(obj.ext)
  const kind = normalizeAssetKind(obj.kind, ext)
  const width = finiteNumber(obj.width)
  const height = finiteNumber(obj.height)
  const asset: CanvasAsset = {
    id,
    name: cleanDisplayName(obj.name) || relativePath.split('/').pop() || `${id}${ext}`,
    ext,
    mime: safeMime(obj.mime) || mimeForExt(ext),
    size: fileExists ? storedSize : Math.max(0, Math.trunc(finiteNumber(obj.size) ?? 0)),
    kind,
    relativePath,
    createdAt: finiteNumber(obj.createdAt) ?? Date.now()
  }
  if (width !== null && width > 0) asset.width = Math.round(width)
  if (height !== null && height > 0) asset.height = Math.round(height)
  return asset
}

/** 校验并规整一个节点；返回节点与原始 childIds（分组节点在全部节点确定后再过滤）。 */
function checkNode(
  raw: unknown,
  assetIds: Set<string>
): { node: CanvasNode; childIds: unknown } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const rawKind = obj.kind
  if (typeof rawKind !== 'string' || !NODE_KINDS.has(rawKind as CanvasNodeKind)) return null
  const kind = rawKind as CanvasNodeKind
  const id = cleanNodeId(obj.id)
  if (!id) return null

  const x = finiteNumber(obj.x)
  const y = finiteNumber(obj.y)
  const width = finiteNumber(obj.width)
  const height = finiteNumber(obj.height)
  const z = finiteNumber(obj.z)
  if (x === null || y === null || width === null || height === null || z === null) return null

  const node: CanvasNode = {
    id,
    kind,
    x,
    y,
    width,
    height,
    z,
    createdAt: finiteNumber(obj.createdAt) ?? Date.now(),
    updatedAt: finiteNumber(obj.updatedAt) ?? Date.now()
  }
  if(kind==='image'&&typeof obj.studioLink==='string'&&/^studio\/[a-z0-9_-]+\/\d+$/i.test(obj.studioLink))node.studioLink=obj.studioLink
  if(kind==='image'&&typeof obj.aiRun==='string'&&/^[a-f0-9-]{36}$/.test(obj.aiRun)){
    node.aiRun=obj.aiRun
    if(Array.isArray(obj.aiSources))node.aiSources=obj.aiSources.map(cleanNodeId).filter(Boolean).slice(0,24)
  }
  const rotation = finiteNumber(obj.rotation)
  if (rotation !== null) node.rotation = rotation
  if (typeof obj.text === 'string') {
    // 先截断再清洗，避免超长文本在替换时被整块复制
    node.text = truncateText(obj.text, MAX_TEXT_CHARS).replace(/\u0000/g, '')
  }
  const name = cleanDisplayName(obj.name)
  if (name) node.name = name

  const rawAssetId = obj.assetId
  const hasAssetId = rawAssetId !== undefined && rawAssetId !== null && rawAssetId !== ''
  if (hasAssetId) {
    // 只要节点声明了 assetId，就必须能在本项目素材列表里找到，否则整条节点视为非法
    if (typeof rawAssetId !== 'string' || !assetIds.has(rawAssetId)) return null
    node.assetId = rawAssetId
  } else if (kind !== 'text' && kind !== 'group') {
    // 素材节点必须引用素材
    return null
  }
  return { node, childIds: kind === 'group' ? obj.childIds : undefined }
}

/** 视口：缺省 / 非法值回退到安全默认值，zoom 夹在 0.1~4。 */
function checkViewport(raw: unknown): CanvasViewport {
  const obj: Record<string, unknown> =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const zoom = finiteNumber(obj.zoom) ?? 1
  return {
    x: finiteNumber(obj.x) ?? 0,
    y: finiteNumber(obj.y) ?? 0,
    zoom: Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom))
  }
}

/**
 * 校验整块画板。
 * strict = true 用于保存：节点 / 素材字段缺失或数组非法直接拒绝；
 * requireFiles = true 用于保存：素材文件必须真实存在；
 * requireProjectMatch = true 用于保存：board.projectId 必须与参数一致。
 */
function checkBoard(raw: unknown, options: CheckBoardOptions): Checked<CanvasBoard> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '画板数据格式不正确' }
  }
  const obj = raw as Record<string, unknown>
  if (obj.version !== 1) return { ok: false, error: '画板数据版本不受支持' }
  if (options.requireProjectMatch && obj.projectId !== options.projectId) {
    return { ok: false, error: '画板所属项目不匹配' }
  }
  if (options.strict && (!Array.isArray(obj.nodes) || !Array.isArray(obj.assets))) {
    return { ok: false, error: '画板数据结构不完整' }
  }
  const rawNodes = Array.isArray(obj.nodes) ? obj.nodes : []
  const rawAssets = Array.isArray(obj.assets) ? obj.assets : []
  if (rawNodes.length > MAX_BOARD_ITEMS) {
    return { ok: false, error: `画板节点数量超过上限（${MAX_BOARD_ITEMS}）` }
  }
  if (rawAssets.length > MAX_BOARD_ITEMS) {
    return { ok: false, error: `画板素材数量超过上限（${MAX_BOARD_ITEMS}）` }
  }

  const assets: CanvasAsset[] = []
  const assetIds = new Set<string>()
  for (const item of rawAssets) {
    const asset = checkAsset(item, options.requireFiles, options.assetsDir)
    if (!asset || assetIds.has(asset.id)) continue
    assetIds.add(asset.id)
    assets.push(asset)
  }

  const nodes: CanvasNode[] = []
  const nodeIds = new Set<string>()
  const groups: Array<{ node: CanvasNode; childIds: unknown }> = []
  for (const item of rawNodes) {
    const checked = checkNode(item, assetIds)
    if (!checked || nodeIds.has(checked.node.id)) continue
    nodeIds.add(checked.node.id)
    nodes.push(checked.node)
    if (checked.node.kind === 'group') groups.push(checked)
  }
  // 分组节点只保留确实存在的子节点 id，并去掉自身 / 重复项
  for (const group of groups) {
    const childIds: string[] = []
    const seen = new Set<string>()
    if (Array.isArray(group.childIds)) {
      for (const id of group.childIds) {
        if (typeof id !== 'string' || id === group.node.id || !nodeIds.has(id)) continue
        if (seen.has(id)) continue
        seen.add(id)
        childIds.push(id)
        if (childIds.length >= MAX_BOARD_ITEMS) break
      }
    }
    group.node.childIds = childIds
  }

  return {
    ok: true,
    value: {
      version: 1,
      projectId: options.projectId,
      nodes,
      assets,
      viewport: checkViewport(obj.viewport),
      updatedAt: finiteNumber(obj.updatedAt) ?? Date.now()
    }
  }
}

/** 把 args 当作普通对象读取，避免 null / 数组导致属性访问异常。 */
function readObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** 读取并校验 assetId 参数。 */
function readAssetId(args: unknown): string {
  const value = readObject(args).assetId
  return typeof value === 'string' && isValidFileId(value) ? value : ''
}

/** 判断底层错误码（用于处理极低概率的文件名碰撞）。 */
function isErrno(err: unknown, code: string): boolean {
  return !!err && typeof err === 'object' && (err as NodeJS.ErrnoException).code === code
}

/** 用 nativeImage 读取图片尺寸；读不到时返回 null（不填写宽高）。 */
function imageSizeOf(image: Electron.NativeImage): { width: number; height: number } | null {
  try {
    if (image.isEmpty()) return null
    const { width, height } = image.getSize()
    return width > 0 && height > 0 ? { width, height } : null
  } catch {
    return null
  }
}

function readImageSize(abs: string): { width: number; height: number } | null {
  try {
    return imageSizeOf(nativeImage.createFromPath(abs))
  } catch {
    return null
  }
}

function readBufferSize(buffer: Buffer): { width: number; height: number } | null {
  try {
    return imageSizeOf(nativeImage.createFromBuffer(buffer))
  } catch {
    return null
  }
}

/** 校验单个待导入文件：绝对路径、存在、是文件、白名单扩展名、不超过 2GB。 */
function checkImportSource(value: unknown): Checked<ImportSource> {
  if (typeof value !== 'string') return { ok: false, error: '文件路径不合法' }
  const input = value.trim()
  if (!input || input.includes('\u0000')) return { ok: false, error: '文件路径不合法' }
  if (isUncPath(input)) {
    return { ok: false, error: `不支持网络路径（UNC）：${basename(input)}` }
  }
  if (!isAbsolute(input)) {
    return { ok: false, error: `文件路径必须是绝对路径：${basename(input)}` }
  }
  const abs = resolve(input)
  // resolve 后再查一次：`\/server`、`/\server` 等混用分隔符只有规范化后才看得出是 UNC
  if (isUncPath(abs)) {
    return { ok: false, error: `不支持网络路径（UNC）：${basename(abs)}` }
  }
  // 禁止从数据目录 / 软件安装目录导入：否则可把已有素材自我复制，放大磁盘占用
  if (isPathInside(store.getDataDir(), abs) || isRealPathInside(store.getDataDir(), abs)) {
    return { ok: false, error: `不能从数据目录导入文件：${basename(abs)}` }
  }
  if (isPathInside(getAppRootDir(), abs) || isRealPathInside(getAppRootDir(), abs)) {
    return { ok: false, error: `不能从软件安装目录导入文件：${basename(abs)}` }
  }
  let st: Stats
  try {
    st = statSync(abs)
  } catch {
    return { ok: false, error: `文件不存在：${basename(abs)}` }
  }
  if (!st.isFile()) return { ok: false, error: `不是文件：${basename(abs)}` }
  if (st.size > MAX_IMPORT_BYTES) {
    return { ok: false, error: `文件超过 2GB：${basename(abs)}` }
  }
  const ext = extname(abs).toLowerCase()
  const kind = EXT_KIND[ext]
  if (!kind) {
    return { ok: false, error: `不支持的文件类型（${ext || '无扩展名'}）：${basename(abs)}` }
  }
  return { ok: true, value: { abs, ext, kind, size: st.size, name: basename(abs) } }
}

/** 复制素材到项目 assets 目录，文件名用 `<nanoid><ext>`，不覆盖已有文件。 */
async function copyAssetFile(
  paths: ProjectPaths,
  sourceAbs: string,
  ext: string
): Promise<StoredAssetFile> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const id = nanoid()
    const relativePath = `${id}${ext}`
    const abs = join(paths.assetsDir, relativePath)
    try {
      await fsp.copyFile(sourceAbs, abs, fsConstants.COPYFILE_EXCL)
      return { id, relativePath, abs }
    } catch (err) {
      if (isErrno(err, 'EEXIST')) continue
      try {
        await fsp.unlink(abs)
      } catch {
        /* 目标文件可能还未创建 */
      }
      throw err
    }
  }
  throw new Error('无法生成唯一的素材文件名')
}

/** 把内存中的图片写入项目 assets 目录（剪贴板 / 截图导入）。 */
async function writeAssetBuffer(
  paths: ProjectPaths,
  buffer: Buffer,
  ext: string
): Promise<StoredAssetFile> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const id = nanoid()
    const relativePath = `${id}${ext}`
    const abs = join(paths.assetsDir, relativePath)
    try {
      await fsp.writeFile(abs, buffer, { flag: 'wx' })
      return { id, relativePath, abs }
    } catch (err) {
      if (isErrno(err, 'EEXIST')) continue
      try {
        await fsp.unlink(abs)
      } catch {
        /* 目标文件可能还未创建 */
      }
      throw err
    }
  }
  throw new Error('无法生成唯一的素材文件名')
}

/** 由已落盘文件构造 CanvasAsset；图片尽量补上宽高。 */
function buildAsset(input: {
  id: string
  relativePath: string
  abs: string
  name: string
  ext: string
  kind: CanvasAssetKind
  size: number
}): CanvasAsset {
  const asset: CanvasAsset = {
    id: input.id,
    name: cleanDisplayName(input.name) || `${input.id}${input.ext}`,
    ext: input.ext,
    mime: mimeForExt(input.ext),
    size: input.size,
    kind: input.kind,
    relativePath: input.relativePath,
    createdAt: Date.now()
  }
  if (input.kind === 'image' && input.size <= MAX_DIMENSION_READ_BYTES) {
    const size = readImageSize(input.abs)
    if (size) {
      asset.width = size.width
      asset.height = size.height
    }
  }
  return asset
}

/** 清理本次导入已复制的素材（导入整体失败时使用）。 */
async function removeImportedFiles(
  paths: ProjectPaths,
  assets: CanvasAsset[]
): Promise<void> {
  for (const asset of assets) {
    try {
      await fsp.unlink(join(paths.assetsDir, asset.relativePath))
    } catch {
      /* 清理失败不影响返回结果 */
    }
  }
}

/**
 * 新导入的素材先写进该项目自己的内存画板缓存：这样 lingxi-canvas:// 协议与
 * openAsset 在渲染端保存画板之前就能立即读到素材。
 * 正式落盘仍由 canvas:save 完成。
 */
function rememberAssets(paths: ProjectPaths, assets: CanvasAsset[]): void {
  if (assets.length === 0) return
  const board = getBoard(paths)
  const known = new Set(board.assets.map((asset) => asset.id))
  for (const asset of assets) {
    if (known.has(asset.id)) continue
    known.add(asset.id)
    board.assets.push(asset)
  }
}

/** 在给定画板里按 id 查找素材，并校验真实文件。 */
function locateAsset(
  board: CanvasBoard,
  paths: ProjectPaths,
  assetId: string
): Checked<{ asset: CanvasAsset; abs: string }> {
  const asset = board.assets.find((item) => item.id === assetId)
  if (!asset) return { ok: false, error: '素材不存在或已被移除' }
  const abs = resolveAssetAbsolute(asset.relativePath, paths.assetsDir)
  if (!abs) return { ok: false, error: '素材路径不合法' }
  let st: Stats
  try {
    st = statSync(abs)
  } catch {
    return { ok: false, error: '素材文件不存在' }
  }
  if (!st.isFile()) return { ok: false, error: '素材不是文件' }
  return { ok: true, value: { asset, abs } }
}

/** 在指定项目的画板里按 id 查找素材（必要时会触发旧画板迁移）。 */
function findAsset(
  paths: ProjectPaths,
  assetId: string
): Checked<{ asset: CanvasAsset; abs: string }> {
  return locateAsset(getBoard(paths), paths, assetId)
}

/** 解析图片 data URL：只接受 PNG / JPEG / WebP，base64 解码后不超过 30MB。 */
function parseImageDataUrl(dataUrl: string): Checked<{ buffer: Buffer; ext: string }> {
  const match = /^data:image\/(png|jpeg|webp);base64,([\s\S]*)$/i.exec(dataUrl.trim())
  if (!match) return { ok: false, error: '只支持 PNG / JPEG / WebP 图片数据' }
  const format = (match[1] ?? '').toLowerCase()
  const payload = (match[2] ?? '').replace(/\s+/g, '')
  if (!payload) return { ok: false, error: '图片数据不能为空' }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
    return { ok: false, error: '图片数据格式不正确' }
  }
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  const estimated = Math.floor((payload.length * 3) / 4) - padding
  if (estimated > MAX_IMAGE_BYTES) return { ok: false, error: '图片超过 30MB，已拒绝导入' }
  const buffer = Buffer.from(payload, 'base64')
  if (buffer.length === 0) return { ok: false, error: '图片数据为空' }
  if (buffer.length > MAX_IMAGE_BYTES) return { ok: false, error: '图片超过 30MB，已拒绝导入' }
  return { ok: true, value: { buffer, ext: format === 'jpeg' ? '.jpg' : `.${format}` } }
}

/** Electron 44 之前同步剪贴板图片接口（新版本已移除，仅作兼容兜底）。 */
interface LegacyClipboardImageApi {
  readImage?: () => Electron.NativeImage
  writeImage?: (image: Electron.NativeImage) => void
}

/**
 * 把图片写入系统剪贴板。
 * Electron 44 起同步的 writeImage 被移除，改用异步 ClipboardItem API；
 * 旧版本 Electron 没有 write 时再回退到 writeImage。
 */
async function writeImageToClipboard(image: Electron.NativeImage): Promise<void> {
  try {
    // BlobPart 不接受 Buffer<ArrayBufferLike>：复制到独立 ArrayBuffer 再构造 Blob
    const png = image.toPNG()
    const copy = new Uint8Array(png.byteLength)
    copy.set(png)
    const blob = new Blob([copy.buffer], { type: 'image/png' })
    await clipboard.write([new ClipboardItem({ 'image/png': blob })])
  } catch (err) {
    const legacy = clipboard as unknown as LegacyClipboardImageApi
    if (typeof legacy.writeImage !== 'function') throw err
    legacy.writeImage(image)
  }
}

/** 从系统剪贴板读取图片；没有图片时返回 null。 */
async function readImageFromClipboard(): Promise<Electron.NativeImage | null> {
  try {
    const items = await clipboard.read()
    for (const item of items) {
      const type = item.types.find((mime) => mime.startsWith('image/'))
      if (!type) continue
      const blob = (await item.getType(type)) as Blob
      const image = nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer()))
      if (!image.isEmpty()) return image
    }
    return null
  } catch (err) {
    // 兼容旧版本 Electron：没有异步 read 时回退到同步 readImage
    const legacy = clipboard as unknown as LegacyClipboardImageApi
    if (typeof legacy.readImage !== 'function') throw err
    const image = legacy.readImage()
    return image && !image.isEmpty() ? image : null
  }
}

/** 截取主屏：thumbnailSize 用主屏物理像素（单边不超过 4096）。 */
async function capturePrimaryScreen(): Promise<
  Checked<{ dataUrl: string; width: number; height: number }>
> {
  const primary = screen.getPrimaryDisplay()
  const scale =
    Number.isFinite(primary.scaleFactor) && primary.scaleFactor > 0 ? primary.scaleFactor : 1
  const thumbnailSize = {
    width: Math.min(MAX_THUMBNAIL_EDGE, Math.max(1, Math.round(primary.size.width * scale))),
    height: Math.min(MAX_THUMBNAIL_EDGE, Math.max(1, Math.round(primary.size.height * scale)))
  }
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize })
  if (sources.length === 0) return { ok: false, error: '没有可捕获的屏幕' }
  const primaryId = String(primary.id)
  const source = sources.find((item) => item.display_id === primaryId) ?? sources[0]
  if (!source) return { ok: false, error: '没有可捕获的屏幕' }
  if (source.thumbnail.isEmpty()) {
    return { ok: false, error: '未能捕获屏幕画面，请检查系统的屏幕录制权限' }
  }
  // 截图同时写入剪贴板，方便用户直接粘贴到其他软件（写剪贴板失败不影响返回截图）
  try {
    await writeImageToClipboard(source.thumbnail)
  } catch (err) {
    logError('截图写入剪贴板失败', err)
  }
  const size = source.thumbnail.getSize()
  return {
    ok: true,
    value: {
      dataUrl: source.thumbnail.toDataURL(),
      width: size.width,
      height: size.height
    }
  }
}

/** 截屏 / 读剪贴板确认结果。 */
interface CanvasConfirmAnswer {
  allowed: boolean
  remember: boolean
}

/**
 * 截屏 / 读取剪贴板前的用户确认：勾选「本次运行不再提示」后本会话不再弹窗。
 * 未勾选时每次调用都会确认，避免渲染进程无手势静默读取屏幕 / 剪贴板。
 */
async function confirmCanvasAction(
  win: BrowserWindow | null,
  input: { title: string; message: string }
): Promise<CanvasConfirmAnswer> {
  const options: Electron.MessageBoxOptions = {
    type: 'question',
    title: input.title,
    message: input.message,
    buttons: ['允许', '取消'],
    defaultId: 0,
    cancelId: 1,
    checkboxLabel: '本次运行不再提示'
  }
  const result = win
    ? await dialog.showMessageBox(win, options)
    : await dialog.showMessageBox(options)
  return { allowed: result.response === 0, remember: result.checkboxChecked }
}

/** 404 响应：协议层的非法请求统一用它（禁止 MIME 嗅探）。 */
function notFoundResponse(): Response {
  return new Response('Not found', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff'
    }
  })
}

/** 注册画布相关的 IPC。应用启动时调用一次；确保根目录存在，项目目录在读写时按需创建。 */
export function registerCanvasIpc(): void {
  try {
    const root = canvasRootPaths()
    ensureDirSync(root.projectsDir)
    syncCacheScope(root.dataDir)
  } catch (err) {
    logError('初始化画布目录失败', err)
  }

  // 读取指定项目的画板
  handleIpc(CH.canvasLoad, async (_e, args: unknown): Promise<IpcResult<CanvasBoard>> => {
    try {
      const resolved = resolveProject(readObject(args).projectId)
      if (!resolved.ok) return fail(resolved.error)
      return ok(getBoard(resolved.value))
    } catch (err) {
      logError('读取画板失败', err)
      return fail('读取画板失败')
    }
  })

  // 保存指定项目的画板：严格校验 + 原子替换
  handleIpc(CH.canvasSave, async (_e, args: unknown): Promise<IpcResult<null>> => {
    try {
      const input = readObject(args)
      const resolved = resolveProject(input.projectId)
      if (!resolved.ok) return fail(resolved.error)
      const paths = resolved.value
      const boardInput = input.board
      if (!boardInput || typeof boardInput !== 'object' || Array.isArray(boardInput)) {
        return fail('画板数据格式不正确')
      }
      ensureProjectDirs(paths)
      const checked = checkBoard(boardInput, {
        projectId: paths.projectId,
        assetsDir: paths.assetsDir,
        requireFiles: true,
        strict: true,
        requireProjectMatch: true
      })
      if (!checked.ok) return fail(checked.error)
      const board = checked.value
      board.updatedAt = Date.now()
      writeBoardToDisk(paths.boardFile, board)
      rememberBoard(paths, board)
      return ok(null)
    } catch (err) {
      logError('保存画板失败', err)
      return fail('保存画板失败')
    }
  })

  // 选择本地文件（只负责弹窗，导入由 canvas:importFiles 按项目完成）
  handleIpc(CH.canvasChooseFiles, async (e): Promise<IpcResult<string[]>> => {
    try {
      const win = BrowserWindow.fromWebContents(e.sender)
      if (!win) return fail('窗口不可用')
      const result = await dialog.showOpenDialog(win, {
        properties: ['openFile', 'multiSelections']
      })
      return ok(result.canceled ? [] : result.filePaths)
    } catch (err) {
      logError('选择画布素材失败', err)
      return fail('选择文件失败')
    }
  })

  // 导入本地文件：复制到指定项目的 assets 目录，返回素材元数据
  handleIpc(CH.canvasImportFiles, async (_e, args: unknown): Promise<IpcResult<CanvasAsset[]>> => {
    try {
      const input = readObject(args)
      const resolved = resolveProject(input.projectId)
      if (!resolved.ok) return fail(resolved.error)
      const paths = resolved.value
      const filePaths = input.filePaths
      if (!Array.isArray(filePaths)) return fail('文件列表格式不正确')
      if (filePaths.length === 0) return ok([])
      if (filePaths.length > MAX_IMPORT_FILES) {
        return fail(`一次最多导入 ${MAX_IMPORT_FILES} 个文件`)
      }
      const sources: ImportSource[] = []
      for (const item of filePaths) {
        const checked = checkImportSource(item)
        if (!checked.ok) return fail(checked.error)
        sources.push(checked.value)
      }
      const totalBytes = sources.reduce((sum, source) => sum + source.size, 0)
      if (totalBytes > MAX_IMPORT_TOTAL_BYTES) {
        return fail('一次导入的文件总大小超过 4GB')
      }

      ensureProjectDirs(paths)
      const imported: CanvasAsset[] = []
      try {
        for (const source of sources) {
          const stored = await copyAssetFile(paths, source.abs, source.ext)
          imported.push(
            buildAsset({
              id: stored.id,
              relativePath: stored.relativePath,
              abs: stored.abs,
              name: source.name,
              ext: source.ext,
              kind: source.kind,
              size: source.size
            })
          )
        }
      } catch (err) {
        await removeImportedFiles(paths, imported)
        logError('复制画布素材失败', err)
        return fail('复制素材失败，请检查磁盘空间或文件权限')
      }

      if (pathKey(paths.dataDir) !== pathKey(canvasRootPaths().dataDir)) {
        await removeImportedFiles(paths, imported)
        return fail('数据目录已切换，请重新导入素材')
      }
      rememberAssets(paths, imported)
      return ok(imported)
    } catch (err) {
      logError('导入画布素材失败', err)
      return fail('导入素材失败')
    }
  })

  // 导入 data URL 图片（剪贴板粘贴 / 截图）到指定项目
  handleIpc(CH.canvasImportDataUrl, async (_e, args: unknown): Promise<IpcResult<CanvasAsset>> => {
    try {
      const input = readObject(args)
      const resolved = resolveProject(input.projectId)
      if (!resolved.ok) return fail(resolved.error)
      const paths = resolved.value
      const dataUrl = typeof input.dataUrl === 'string' ? input.dataUrl : ''
      const name = typeof input.name === 'string' ? input.name : ''
      if (!dataUrl) return fail('图片数据不能为空')
      const parsed = parseImageDataUrl(dataUrl)
      if (!parsed.ok) return fail(parsed.error)

      ensureProjectDirs(paths)
      const stored = await writeAssetBuffer(paths, parsed.value.buffer, parsed.value.ext)
      const asset = buildAsset({
        id: stored.id,
        relativePath: stored.relativePath,
        abs: stored.abs,
        name: name || `图片${parsed.value.ext}`,
        ext: parsed.value.ext,
        kind: 'image',
        size: parsed.value.buffer.length
      })
      // 图片尺寸从内存取一次，避免某些格式 createFromPath 解析失败时缺宽高
      const size = readBufferSize(parsed.value.buffer)
      if (size) {
        asset.width = size.width
        asset.height = size.height
      }

      if (pathKey(paths.dataDir) !== pathKey(canvasRootPaths().dataDir)) {
        await removeImportedFiles(paths, [asset])
        return fail('数据目录已切换，请重新导入图片')
      }
      rememberAssets(paths, [asset])
      return ok(asset)
    } catch (err) {
      logError('导入画布图片失败', err)
      return fail('导入图片失败')
    }
  })

  // 截取主屏并写入剪贴板（与项目无关）：首次调用需用户确认
  handleIpc(
    CH.canvasCaptureScreen,
    async (e): Promise<IpcResult<{ dataUrl: string; width: number; height: number }>> => {
      try {
        if (!screenCaptureNoPrompt) {
          const win = BrowserWindow.fromWebContents(e.sender)
          const answer = await confirmCanvasAction(win, {
            title: '截取屏幕',
            message: '是否允许截取当前屏幕并复制到剪贴板？'
          })
          if (!answer.allowed) return fail('已取消截取屏幕')
          if (answer.remember) screenCaptureNoPrompt = true
        }
        const checked = await capturePrimaryScreen()
        return checked.ok ? ok(checked.value) : fail(checked.error)
      } catch (err) {
        logError('截取屏幕失败', err)
        return fail('截取屏幕失败')
      }
    }
  )

  // 读取剪贴板图片（与项目无关）：首次调用需用户确认
  handleIpc(
    CH.canvasClipboardImage,
    async (e): Promise<IpcResult<{ dataUrl: string } | null>> => {
      try {
        if (!clipboardImageNoPrompt) {
          const win = BrowserWindow.fromWebContents(e.sender)
          const answer = await confirmCanvasAction(win, {
            title: '读取剪贴板',
            message: '是否允许读取剪贴板中的图片？'
          })
          if (!answer.allowed) return fail('已取消读取剪贴板图片')
          if (answer.remember) clipboardImageNoPrompt = true
        }
        const image = await readImageFromClipboard()
        if (!image) return ok(null)
        return ok({ dataUrl: image.toDataURL() })
      } catch (err) {
        logError('读取剪贴板图片失败', err)
        return fail('读取剪贴板图片失败')
      }
    }
  )

  // 用系统默认程序打开指定项目里的素材
  handleIpc(CH.canvasOpenAsset, async (_e, args: unknown): Promise<IpcResult<null>> => {
    try {
      const input = readObject(args)
      const resolved = resolveProject(input.projectId)
      if (!resolved.ok) return fail(resolved.error)
      const assetId = readAssetId(input)
      if (!assetId) return fail('素材标识不合法')
      const found = findAsset(resolved.value, assetId)
      if (!found.ok) return fail(found.error)
      if (isDangerousRealFile(found.value.abs)) {
        return fail('该类型文件不能直接用系统程序打开')
      }
      const message = await shell.openPath(found.value.abs)
      if (message) {
        logError('打开画布素材失败', { assetId, message })
        return fail('打开素材失败，请检查是否已关联默认程序')
      }
      return ok(null)
    } catch (err) {
      logError('打开画布素材异常', err)
      return fail('打开素材失败')
    }
  })
}

/**
 * 自定义协议：lingxi-canvas://asset/<projectId>/<assetId>。
 * 只允许读取项目画板里引用、且真实路径位于该项目 assets 内的文件。
 * 旧格式 lingxi-canvas://asset/<assetId> 已移除（避免跨项目读取），统一返回 404。
 */
export async function handleCanvasProtocol(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url)
    if (url.protocol !== `${CANVAS_PROTOCOL}:` || url.host.toLowerCase() !== 'asset') {
      return notFoundResponse()
    }

    // 只接受「项目 + 素材」两段式路径，没有项目信息的旧 URL 一律 404
    const scoped = /^\/([A-Za-z0-9_-]{1,80})\/([A-Za-z0-9_-]{1,80})$/.exec(url.pathname)
    if (!scoped) return notFoundResponse()
    const projectId = scoped[1] ?? ''
    const assetId = scoped[2] ?? ''
    if (!projectExists(projectId)) return notFoundResponse()
    const paths = projectPaths(projectId)
    const board = peekBoard(paths)
    if (!board) return notFoundResponse()
    const found = locateAsset(board, paths, assetId)
    if (!found.ok) return notFoundResponse()

    const upstream = await net.fetch(pathToFileURL(found.value.abs).toString(), {
      headers: request.headers
    })
    // 不直接透传 file:// 的响应头：显式声明素材类型并禁止嗅探，
    // 其余头（Content-Length / Content-Range / Accept-Ranges 等）保留，Range 请求仍可用。
    const headers = new Headers(upstream.headers)
    headers.set('Content-Type', mimeForExt(found.value.asset.ext))
    headers.set('X-Content-Type-Options', 'nosniff')
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers
    })
  } catch (err) {
    logError('画布素材协议处理失败', err)
    return notFoundResponse()
  }
}

export function studioCanvasFile(projectId:string,id:string){
 const paths=projectPaths(projectId)
 const r=findAsset(paths,id)
 if(!r.ok||r.value.asset.kind!=='image')throw Error('找不到画布图片')
 return r.value.abs
}
