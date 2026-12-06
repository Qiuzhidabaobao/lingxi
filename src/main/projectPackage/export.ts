// 2026-12-07 · 1.2.0 项目包导出：把项目文件、元数据、画布、品牌、报价与对账流式打包成 zip。
// 包内布局与安全校验统一走 ./shared 与 @/util/security，导入端按同一契约还原。
import { app, dialog } from 'electron'
import {
  createWriteStream,
  existsSync,
  lstatSync,
  readFileSync,
  rmSync,
  statSync
} from 'fs'
import { promises as fsp } from 'fs'
import type { Dirent, Stats } from 'fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path'
import { ZipArchive } from 'archiver'
import type {
  BrandAsset,
  BrandAssetVersion,
  BrandReference,
  CanvasBoard,
  FileVersion,
  Project,
  ProjectFile,
  ProjectPackageCounts,
  ProjectPackageExportResult,
  ProjectPackageManifest,
  ProjectPackageScope,
  Quotation
} from '@shared/types'
import type { Customer, CustomerOrder } from '@shared/accounting'
import { store } from '@/store'
import { EXPORT_MARKER_NAME } from '@/export'
import { toPosix } from '@/util/paths'
import {
  isPathInside,
  isProjectRegularFile,
  isUnlinkedPath,
  isValidFileId,
  validateOutputDir
} from '@/util/security'
import {
  PACKAGE_FORMAT,
  PACKAGE_FORMAT_VERSION,
  PACKAGE_PATHS,
  emptyCounts,
  normalizeZipEntry,
  safeProjectFolderName
} from './shared'

/** 遍历项目根目录时整棵跳过的目录（统一小写比较）。 */
const SKIP_DIR_NAMES = new Set(['.git', '.svn', 'node_modules', '__macosx'])
/** 遍历项目根目录时跳过的系统垃圾文件（统一小写比较）。 */
const SKIP_FILE_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])
/** 项目元数据目录：只额外带上「项目信息.txt」，其余内容不入包。 */
const PROJECT_INFO_DIR = '.designfm'
const PROJECT_INFO_FILE = '项目信息.txt'
/** 品牌资产根目录内的相对路径前缀。 */
const BRAND_ASSETS_PREFIX = 'assets/'
/** 版本快照缺失时的兜底提示前缀。 */
const VERSION_DIR_NAME = 'versions'

/** zip 内的 JSON 条目。 */
interface ZipJsonEntry {
  kind: 'json'
  name: string
  data: string
}

/** zip 内的来源文件条目：打包时由 archiver 流式读取，避免整块进内存。 */
interface ZipFileEntry {
  kind: 'file'
  name: string
  path: string
}

type ZipEntry = ZipJsonEntry | ZipFileEntry

/** 一次导出过程中累积的统计、提示与待写入条目。 */
interface BuildState {
  counts: ProjectPackageCounts
  missing: string[]
  warnings: string[]
  missingSeen: Set<string>
  warningSeen: Set<string>
  /** 非清单 JSON：清单最后统一插到最前面。 */
  jsonEntries: ZipEntry[]
  /** 文件条目：统一排在所有 JSON 之后。 */
  fileEntries: ZipEntry[]
  /** 已占用的条目名 → 来源标识；用于去重和发现冲突。 */
  entryNames: Map<string, string>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function createState(): BuildState {
  return {
    counts: emptyCounts(),
    missing: [],
    warnings: [],
    missingSeen: new Set(),
    warningSeen: new Set(),
    jsonEntries: [],
    fileEntries: [],
    entryNames: new Map()
  }
}

/** 缺失项按字符串去重后记录（缺失不阻断导出）。 */
function pushMissing(state: BuildState, value: string): void {
  const text = value.trim()
  if (!text || state.missingSeen.has(text)) return
  state.missingSeen.add(text)
  state.missing.push(text)
}

/** 提示项按字符串去重后记录。 */
function pushWarning(state: BuildState, value: string): void {
  const text = value.trim()
  if (!text || state.warningSeen.has(text)) return
  state.warningSeen.add(text)
  state.warnings.push(text)
}

/** 写 entry 前统一校验：只接受相对路径 + 正斜杠，拒绝 .. / 盘符 / 控制字符。 */
function requireEntryName(rawName: string): string {
  const name = normalizeZipEntry(rawName)
  if (!name) throw new Error(`项目包条目名不合法：${rawName}`)
  return name
}

/** 追加 JSON 条目；同名冲突时记提示并跳过。 */
function addJson(state: BuildState, rawName: string, value: unknown): void {
  const name = requireEntryName(rawName)
  if (state.entryNames.has(name)) {
    pushWarning(state, `项目包条目重名，已跳过：${name}`)
    return
  }
  state.entryNames.set(name, 'json')
  state.jsonEntries.push({ kind: 'json', name, data: `${JSON.stringify(value, null, 2)}\n` })
}

/** 追加来源文件条目；同一来源重复引用时静默去重，不同来源同名时记提示并跳过。 */
function addFile(state: BuildState, rawName: string, sourcePath: string): boolean {
  const name = requireEntryName(rawName)
  const existing = state.entryNames.get(name)
  if (existing !== undefined) {
    if (existing !== sourcePath) pushWarning(state, `项目包条目重名，已跳过：${name}`)
    return false
  }
  state.entryNames.set(name, sourcePath)
  state.fileEntries.push({ kind: 'file', name, path: sourcePath })
  return true
}

/** 项目根内的绝对路径 → 正斜杠相对路径；越界 / 无法表示时返回 null。 */
function projectRelativePath(rootPath: string, absPath: string): string | null {
  try {
    const rel = toPosix(relative(rootPath, absPath))
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
    return rel
  } catch {
    return null
  }
}

/** 统计并登记一个项目物理文件；来源必须仍是项目根内的普通文件。 */
function includeProjectFile(
  rootPath: string,
  absPath: string,
  state: BuildState
): void {
  if (!isPathInside(rootPath, absPath) || !isProjectRegularFile(rootPath, absPath)) return
  const rel = projectRelativePath(rootPath, absPath)
  if (!rel) return
  let size: number
  try {
    size = statSync(absPath).size
  } catch {
    pushWarning(state, `无法读取项目文件，已跳过：${rel}`)
    return
  }
  if (addFile(state, `${PACKAGE_PATHS.projectFilesDir}${rel}`, absPath)) {
    state.counts.files += 1
    state.counts.fileBytes += size
  }
}

/** `.designfm` 目录只保留「项目信息.txt」，其余内容一律跳过。 */
function includeProjectInfo(rootPath: string, designfmDir: string, state: BuildState): void {
  const infoPath = join(designfmDir, PROJECT_INFO_FILE)
  if (!existsSync(infoPath)) return
  includeProjectFile(rootPath, infoPath, state)
}

/**
 * 遍历项目根目录的物理文件（不只依赖 db 记录）。
 * 跳过版本库 / 依赖目录、导出产物目录、符号链接 / 目录联接与系统垃圾文件。
 */
async function collectProjectFiles(rootPath: string, state: BuildState): Promise<void> {
  const root = (rootPath ?? '').trim()
  if (!root) {
    pushWarning(state, '项目目录为空，已跳过项目文件')
    return
  }
  let rootStat: Stats
  try {
    rootStat = statSync(root)
  } catch {
    pushWarning(state, `项目目录不存在，已跳过项目文件：${root}`)
    return
  }
  if (!rootStat.isDirectory()) {
    pushWarning(state, `项目目录不可用，已跳过项目文件：${root}`)
    return
  }

  const walk = async (dir: string): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      pushWarning(state, `无法读取项目目录，已跳过：${dir}`)
      return
    }
    for (const entry of entries) {
      // 符号链接一律不跟随；目录联接在下面用真实路径再做一次校验。
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      const lower = entry.name.toLowerCase()

      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(lower)) continue
        if (lower === PROJECT_INFO_DIR) {
          includeProjectInfo(root, full, state)
          continue
        }
        // 一键导出的产物目录：带隐藏标记文件，整棵子树跳过。
        if (existsSync(join(full, EXPORT_MARKER_NAME))) continue
        if (!isUnlinkedPath(full, 'directory')) continue
        await walk(full)
        continue
      }

      if (!entry.isFile()) continue
      if (entry.name.startsWith('~$')) continue
      if (SKIP_FILE_NAMES.has(lower) || lower === EXPORT_MARKER_NAME) continue
      includeProjectFile(root, full, state)
    }
  }

  await walk(root)
}

/** 版本快照的真实路径：必须在 versions/<fileId> 内且是数据目录里的普通文件。 */
function versionSnapshotAbsolute(fileId: string, version: FileVersion): string | null {
  if (!isValidFileId(fileId)) return null
  if (typeof version.snapshotPath !== 'string' || !version.snapshotPath) return null
  const abs = store.resolveDataPath(version.snapshotPath)
  const fileDir = join(store.getVersionsDir(), fileId)
  if (!isPathInside(fileDir, abs)) return null
  return isProjectRegularFile(store.getDataDir(), abs) ? abs : null
}

/** 版本排序：版本号优先，其次创建时间，最后 id（保证结果稳定）。 */
function compareVersions(a: FileVersion, b: FileVersion): number {
  if (a.versionNo !== b.versionNo) return a.versionNo - b.versionNo
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * 项目元数据：
 * - project.json 始终写（导入端需要完整项目对象）；
 * - scope.files 才写文件库 / 分类 / 标注 / 汇总文件夹 / 目录索引 / 版本。
 * 所有写出的记录都是克隆，绝不移除或修改 store 里的数据。
 */
function prepareProjectMetadata(project: Project, scope: ProjectPackageScope, state: BuildState): void {
  addJson(state, PACKAGE_PATHS.project, structuredClone(project))
  if (!scope.files) return

  const projectFiles = store.data.files.filter((file) => file.projectId === project.id)
  const fileIds = new Set(projectFiles.map((file) => file.id))
  const versionsByFile = new Map<string, FileVersion[]>()
  for (const version of store.data.versions) {
    if (!fileIds.has(version.fileId)) continue
    const list = versionsByFile.get(version.fileId) ?? []
    list.push(version)
    versionsByFile.set(version.fileId, list)
  }

  const preparedFiles: ProjectFile[] = []
  const exportedVersions: FileVersion[] = []

  for (const original of projectFiles) {
    const file = structuredClone(original)
    const kept: FileVersion[] = []
    const ownVersions = (versionsByFile.get(file.id) ?? []).slice().sort(compareVersions)

    for (const version of ownVersions) {
      const snapshotAbs = versionSnapshotAbsolute(file.id, version)
      if (!snapshotAbs) {
        pushMissing(
          state,
          version.snapshotPath ||
            `${VERSION_DIR_NAME}/${file.id}/v${version.versionNo}`
        )
        continue
      }
      const fileName = basename(snapshotAbs)
      const entryName = `${PACKAGE_PATHS.projectVersionsDir}${file.id}/${fileName}`
      if (!addFile(state, entryName, snapshotAbs)) continue
      state.counts.versions += 1
      kept.push({ ...version, snapshotPath: entryName })
    }

    // 缺失快照已从导出集合移除：修正计数 / 当前版本 / 定稿引用。
    // 当前版本仍存在时保持用户原来的选择（可能不是最新版本），只有它被剔除时才回退到最新。
    file.versionCount = kept.length
    const keptIds = new Set(kept.map((version) => version.id))
    file.currentVersionId =
      original.currentVersionId && keptIds.has(original.currentVersionId)
        ? original.currentVersionId
        : kept.length > 0
          ? kept[kept.length - 1].id
          : null
    const approval = file.approvedVersion
    if (approval && !kept.some((version) => version.id === approval.versionId)) {
      delete file.approvedVersion
    }
    // 缩略图属于本机缓存，不入包；清掉路径避免导入后指向不存在的文件。
    delete file.thumbnailPath
    delete file.thumbnailMtime

    preparedFiles.push(file)
    exportedVersions.push(...kept)
  }

  // 标注只带被 files / versions 引用到的 id（去重），避免把整库自定义标注搬走。
  const referencedLabelIds = new Set<string>()
  for (const file of preparedFiles) {
    for (const id of file.labelIds ?? []) referencedLabelIds.add(id)
  }
  for (const version of exportedVersions) {
    for (const id of version.labelIds ?? []) referencedLabelIds.add(id)
  }

  addJson(state, PACKAGE_PATHS.files, preparedFiles)
  addJson(
    state,
    PACKAGE_PATHS.categories,
    store.data.categories.filter((category) => category.projectId === project.id)
  )
  addJson(
    state,
    PACKAGE_PATHS.labels,
    store.data.labels.filter((label) => referencedLabelIds.has(label.id))
  )
  addJson(
    state,
    PACKAGE_PATHS.groups,
    store.data.groups.filter((group) => group.projectId === project.id)
  )
  addJson(
    state,
    PACKAGE_PATHS.directories,
    store.data.directories.filter((directory) => directory.projectId === project.id)
  )
  addJson(state, PACKAGE_PATHS.versions, exportedVersions)
}

/** 画布：board.json 原样入包；素材文件缺失只记 missing，不阻断。 */
function prepareCanvas(projectId: string, state: BuildState): void {
  const dataDir = store.getDataDir()
  const canvasProjectDir = join(dataDir, 'canvas', 'projects', projectId)
  const boardFile = join(canvasProjectDir, 'board.json')

  if (!existsSync(boardFile)) {
    pushWarning(state, `画布数据不存在，已跳过画布：${boardFile}`)
    return
  }
  if (!isProjectRegularFile(canvasProjectDir, boardFile)) {
    pushWarning(state, `画布数据不可用，已跳过画布：${boardFile}`)
    return
  }

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(boardFile, 'utf8'))
  } catch {
    pushWarning(state, `画布数据无法解析，已跳过画布：${boardFile}`)
    return
  }
  if (!isRecord(raw)) {
    pushWarning(state, `画布数据格式不正确，已跳过画布：${boardFile}`)
    return
  }

  const board = raw as unknown as CanvasBoard
  // board.projectId 保持旧值：导入端会按新项目 id 重写。
  addJson(state, PACKAGE_PATHS.canvasBoard, board)

  const assetsDir = join(canvasProjectDir, 'assets')
  const assets = Array.isArray(board.assets) ? board.assets : []
  for (const asset of assets) {
    if (!isRecord(asset)) continue
    const rawPath = typeof asset.relativePath === 'string' ? asset.relativePath : ''
    const normalized = rawPath.trim().replace(/\\/g, '/')
    const relativePath = normalized ? normalizeZipEntry(normalized) : null
    if (!relativePath) {
      pushMissing(state, normalized || '画布素材路径不合法')
      continue
    }
    const abs = resolve(assetsDir, relativePath)
    if (!isPathInside(assetsDir, abs) || !isProjectRegularFile(assetsDir, abs)) {
      pushMissing(state, relativePath)
      continue
    }
    if (addFile(state, `${PACKAGE_PATHS.canvasAssetsDir}${relativePath}`, abs)) {
      state.counts.canvasAssets += 1
    }
  }
}

/** 品牌库容错读取：文件不存在 / 解析失败时按空库继续，绝不阻断整包导出。 */
function readBrandLibrary(
  brandDir: string,
  state: BuildState
): { assets: BrandAsset[]; references: BrandReference[] } {
  const libraryFile = join(brandDir, 'library.json')
  if (!existsSync(libraryFile)) {
    pushWarning(state, '品牌库不存在，已按空库导出')
    return { assets: [], references: [] }
  }
  if (!isProjectRegularFile(brandDir, libraryFile)) {
    pushWarning(state, `品牌库文件不可用，已按空库导出：${libraryFile}`)
    return { assets: [], references: [] }
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(libraryFile, 'utf8'))
  } catch {
    pushWarning(state, `品牌库文件无法解析，已按空库导出：${libraryFile}`)
    return { assets: [], references: [] }
  }
  if (!isRecord(raw)) {
    pushWarning(state, `品牌库文件格式不正确，已按空库导出：${libraryFile}`)
    return { assets: [], references: [] }
  }
  const assets = Array.isArray(raw.assets)
    ? (raw.assets.filter(isRecord) as unknown as BrandAsset[])
    : []
  const references = Array.isArray(raw.references)
    ? (raw.references.filter(isRecord) as unknown as BrandReference[])
    : []
  return { assets, references }
}

/**
 * 把品牌版本里的相对路径解析成 brand/assets 下的真实文件。
 * 兼容「相对品牌根（assets/…）」与「相对数据目录（brand/assets/…）」两种历史写法。
 */
function resolveBrandAssetFile(
  rawPath: unknown,
  brandDir: string,
  assetsRoot: string,
  dataDir: string
): string | null {
  if (typeof rawPath !== 'string') return null
  const normalized = rawPath.trim().replace(/\\/g, '/')
  if (!normalized || normalized.includes('\u0000')) return null
  if (isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) return null
  if (normalized.split('/').some((part) => !part || part === '.' || part === '..')) return null

  for (const candidate of [resolve(brandDir, normalized), resolve(dataDir, normalized)]) {
    if (!isPathInside(assetsRoot, candidate)) continue
    if (isProjectRegularFile(assetsRoot, candidate)) return candidate
  }
  return null
}

/** 登记品牌版本里的一个文件，并把记录里的路径改写成包内统一的 assets/<assetId>/<文件名>。 */
function exportBrandVersionFile(
  assetId: string,
  version: BrandAssetVersion,
  field: 'relativePath' | 'previewRelativePath',
  brandDir: string,
  assetsRoot: string,
  dataDir: string,
  state: BuildState
): void {
  const rawPath = version[field]
  if (typeof rawPath !== 'string' || !rawPath.trim()) return
  const abs = resolveBrandAssetFile(rawPath, brandDir, assetsRoot, dataDir)
  if (!abs) {
    pushMissing(state, rawPath.trim())
    // 缺失的文件不写进 library.json，避免导入端指向不存在的包内路径。
    delete version[field]
    return
  }
  const fileName = basename(abs)
  addFile(state, `${PACKAGE_PATHS.brandAssetsDir}${assetId}/${fileName}`, abs)
  version[field] = `${BRAND_ASSETS_PREFIX}${assetId}/${fileName}`
}

/** 品牌：只带本项目引用的资产 + 来源于本项目的资产，以及它们的主文件和预览图。 */
function prepareBrand(projectId: string, state: BuildState): void {
  const dataDir = store.getDataDir()
  const brandDir = join(dataDir, 'brand')
  const assetsRoot = join(brandDir, 'assets')
  const library = readBrandLibrary(brandDir, state)

  const assetsById = new Map<string, BrandAsset>()
  for (const asset of library.assets) {
    const id = typeof asset.id === 'string' ? asset.id.trim() : ''
    if (!id) continue
    assetsById.set(id, asset)
  }

  const projectReferences = library.references.filter(
    (reference) => reference && reference.projectId === projectId
  )
  const selectedIds = new Set<string>()
  for (const reference of projectReferences) {
    const assetId = typeof reference.assetId === 'string' ? reference.assetId : ''
    if (!assetId) continue
    if (assetsById.has(assetId)) selectedIds.add(assetId)
    else pushWarning(state, `品牌引用指向的资产不存在：${assetId}`)
  }
  for (const [id, asset] of assetsById) {
    if (asset.sourceProjectId === projectId) selectedIds.add(id)
  }

  const outputAssets: BrandAsset[] = []
  for (const id of selectedIds) {
    const asset = assetsById.get(id)
    if (!asset) continue
    if (!isValidFileId(id)) {
      pushWarning(state, `品牌资产标识不合法，已跳过：${id}`)
      continue
    }
    const clone = structuredClone(asset)
    const versions = Array.isArray(clone.versions) ? clone.versions : []
    for (const version of versions) {
      if (!version || typeof version !== 'object') continue
      exportBrandVersionFile(id, version, 'relativePath', brandDir, assetsRoot, dataDir, state)
      exportBrandVersionFile(id, version, 'previewRelativePath', brandDir, assetsRoot, dataDir, state)
    }
    outputAssets.push(clone)
  }

  const outputReferences: BrandReference[] = []
  for (const reference of library.references) {
    if (!reference || reference.projectId !== projectId) continue
    if (!selectedIds.has(reference.assetId)) continue
    outputReferences.push(structuredClone(reference))
  }

  // counts.brandAssets 记「品牌资产条数」（色值 / 字体资产可能没有文件）。
  state.counts.brandAssets += outputAssets.length
  addJson(state, PACKAGE_PATHS.brandLibrary, {
    assets: outputAssets,
    references: outputReferences
  })
}

/** 报价单：按项目过滤；kind='path' 的绝对路径链接不入包，只记 warning。 */
function prepareQuotations(projectId: string, state: BuildState): void {
  const projectQuotations = store.data.quotations.filter(
    (quotation) => quotation.projectId === projectId
  )
  const prepared: Quotation[] = projectQuotations.map((quotation) => {
    const clone = structuredClone(quotation)
    if (!Array.isArray(clone.rows)) return clone
    clone.rows = clone.rows.map((row) => {
      if (!row || !Array.isArray(row.links)) return row
      const links = row.links.filter((link) => {
        if (link && link.kind === 'path' && typeof link.value === 'string' && isAbsolute(link.value)) {
          const title = clone.header?.projectName || clone.id
          pushWarning(
            state,
            `报价单「${title}」中的本地路径链接未随包导出：${link.value}`
          )
          return false
        }
        return true
      })
      return { ...row, links }
    })
    return clone
  })
  state.counts.quotations = prepared.length
  addJson(state, PACKAGE_PATHS.quotations, prepared)
}

/** 客户对账：订单按项目过滤；客户只取这些订单引用到的（去重）。 */
function prepareAccounting(projectId: string, state: BuildState): void {
  const accounting = store.data.accounting
  const orders: CustomerOrder[] = (accounting?.orders ?? []).filter(
    (order) => order.projectId === projectId
  )
  const customerIds = new Set(orders.map((order) => order.customerId))
  const customers: Customer[] = (accounting?.customers ?? []).filter((customer) =>
    customerIds.has(customer.id)
  )
  state.counts.orders = orders.length
  state.counts.customers = customers.length
  addJson(state, PACKAGE_PATHS.accounting, { customers, orders })
}

/** 入参 scope：五个布尔字段按 === true 取，至少一项为 true。 */
function normalizeScope(raw: unknown): ProjectPackageScope {
  const record = isRecord(raw) ? raw : {}
  const scope: ProjectPackageScope = {
    canvas: record.canvas === true,
    files: record.files === true,
    quotations: record.quotations === true,
    brand: record.brand === true,
    accounting: record.accounting === true
  }
  if (
    !scope.canvas &&
    !scope.files &&
    !scope.quotations &&
    !scope.brand &&
    !scope.accounting
  ) {
    throw new Error('请至少选择一项要导出的内容')
  }
  return scope
}

/** 文件名时间戳：YYYYMMDD-HHmmss（本地时间）。 */
function timestampForFile(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/** 保存对话框的默认文件名：<项目名安全化>-项目包-YYYYMMDD-HHmmss.zip。 */
function defaultPackageFileName(projectName: unknown): string {
  return `${safeProjectFolderName(projectName)}-项目包-${timestampForFile(new Date())}.zip`
}

/**
 * 校验目标 zip：绝对路径、.zip 结尾、父目录存在且通过导出目录校验，
 * 并且不能落在项目根目录内。
 */
function resolveTargetPath(rawPath: string, project: Project): string {
  const input = rawPath.trim()
  if (!input) throw new Error('请选择项目包保存位置')
  if (input.includes('\u0000')) throw new Error('项目包保存路径不合法')
  if (!isAbsolute(input)) throw new Error('项目包保存路径必须是绝对路径')
  if (!/\.zip$/i.test(input)) throw new Error('项目包文件必须以 .zip 结尾')

  const target = resolve(input)
  const parent = dirname(target)
  let parentStat: Stats
  try {
    parentStat = statSync(parent)
  } catch {
    throw new Error('项目包保存目录不存在')
  }
  if (!parentStat.isDirectory()) throw new Error('项目包保存目录不存在')

  const dirError = validateOutputDir(parent)
  if (dirError) throw new Error(dirError)

  if (project.rootPath && isPathInside(project.rootPath, target)) {
    throw new Error('项目包不能保存到项目目录内')
  }

  let existing: Stats | null = null
  try {
    existing = lstatSync(target)
  } catch {
    existing = null
  }
  if (existing) {
    if (existing.isDirectory()) throw new Error('项目包保存路径不能是文件夹')
    if (existing.isSymbolicLink()) throw new Error('项目包保存路径不能是符号链接')
  }
  return target
}

/** 流式写 zip：清单 / JSON 先在内存里，文件由 archiver 逐个读取。 */
async function writeZipFile(targetPath: string, entries: ZipEntry[]): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const output = createWriteStream(targetPath)
    const archive = new ZipArchive({ zlib: { level: 9 } })
    let settled = false

    const fail = (err: unknown): void => {
      if (settled) return
      settled = true
      try {
        archive.abort()
      } catch {
        /* 忽略中断异常 */
      }
      try {
        output.destroy()
      } catch {
        /* 忽略流销毁异常 */
      }
      rejectPromise(err instanceof Error ? err : new Error(String(err)))
    }

    output.on('close', () => {
      if (settled) return
      settled = true
      resolvePromise()
    })
    output.on('error', fail)
    archive.on('error', fail)
    archive.on('warning', fail)
    archive.pipe(output)

    for (const entry of entries) {
      if (entry.kind === 'json') archive.append(entry.data, { name: entry.name })
      else archive.file(entry.path, { name: entry.name })
    }
    void archive.finalize().catch(fail)
  })
}

/** 系统英文错误补中文前缀；业务层已写中文时原样抛出。 */
function toExportError(err: unknown): Error {
  const text = err instanceof Error ? err.message.trim() : String(err ?? '').trim()
  if (!text) return new Error('导出项目包失败')
  return new Error(/[\u4e00-\u9fff]/.test(text) ? text : `导出项目包失败：${text}`)
}

/** 包体积文案：与摄影导出保持一致，保留两位小数。 */
function formatMegabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(2)
}

/**
 * 项目包导出入口（由 projectPackage/index.ts 的 IPC 调用）。
 * 依次完成：入参校验 → 选择目标 zip → 收集文件与元数据 → 流式打包 → 返回统计。
 */
export async function runProjectPackageExport(
  raw: unknown
): Promise<ProjectPackageExportResult> {
  if (!isRecord(raw)) throw new Error('项目包导出参数不合法')

  const projectId = typeof raw.projectId === 'string' ? raw.projectId.trim() : ''
  if (!projectId) throw new Error('项目标识不能为空')
  if (!isValidFileId(projectId)) throw new Error('项目标识不合法')

  const project = store.data.projects.find((item) => item.id === projectId)
  if (!project) throw new Error('项目不存在或已被删除')

  const scope = normalizeScope(raw.scope)

  const requestedPath = typeof raw.targetPath === 'string' ? raw.targetPath.trim() : ''
  let targetPath: string
  if (requestedPath) {
    targetPath = resolveTargetPath(requestedPath, project)
  } else {
    const picked = await dialog.showSaveDialog({
      title: '导出项目包',
      defaultPath: join(app.getPath('documents'), defaultPackageFileName(project.name)),
      filters: [{ name: '项目包', extensions: ['zip'] }],
      properties: ['createDirectory', 'showOverwriteConfirmation']
    })
    if (picked.canceled || !picked.filePath) {
      return {
        success: false,
        cancelled: true,
        bytes: 0,
        counts: emptyCounts(),
        missing: [],
        warnings: []
      }
    }
    targetPath = resolveTargetPath(picked.filePath, project)
  }

  const state = createState()
  let writeAttempted = false
  try {
    if (scope.files) await collectProjectFiles(project.rootPath, state)
    prepareProjectMetadata(project, scope, state)
    if (scope.canvas) prepareCanvas(project.id, state)
    if (scope.brand) prepareBrand(project.id, state)
    if (scope.quotations) prepareQuotations(project.id, state)
    if (scope.accounting) prepareAccounting(project.id, state)

    const exportedAt = Date.now()
    const manifest: ProjectPackageManifest = {
      format: PACKAGE_FORMAT,
      formatVersion: PACKAGE_FORMAT_VERSION,
      appVersion: app.getVersion(),
      exportedAt,
      project: {
        id: project.id,
        name: project.name,
        ...(project.industry ? { industry: project.industry } : {}),
        ...(project.description ? { description: project.description } : {})
      },
      scope,
      counts: state.counts
    }

    const manifestEntry: ZipEntry = {
      kind: 'json',
      name: requireEntryName(PACKAGE_PATHS.manifest),
      data: `${JSON.stringify(manifest, null, 2)}\n`
    }

    // 清单必须排在最前面；其后是 JSON，最后是项目文件 / 版本 / 素材。
    const entries: ZipEntry[] = [
      manifestEntry,
      ...state.jsonEntries,
      ...state.fileEntries
    ]

    writeAttempted = true
    await writeZipFile(targetPath, entries)
    const bytes = statSync(targetPath).size

    return {
      success: true,
      zipPath: targetPath,
      bytes,
      counts: state.counts,
      missing: state.missing,
      warnings: state.warnings,
      message: `项目包已导出：${state.counts.files} 个文件 / ${formatMegabytes(bytes)} MB`
    }
  } catch (err) {
    // 只删除本次写了一半的 zip；入参 / 预览阶段的错误不碰目标位置已有文件。
    if (writeAttempted) {
      try {
        rmSync(targetPath, { force: true })
      } catch {
        /* 半成品删除失败不影响抛出原始错误 */
      }
    }
    throw toExportError(err)
  }
}
