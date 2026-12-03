// 2026-12-01 · 0.29.0 增加客户对账渠道与报价明细字段。
// 2026-12-01 · 0.28.2 补充 0.28.2 版本确认和导出信息。
// =====================================================================
// 灵析管理 —— 共享类型与 IPC 契约
// 主进程(main) 与 渲染进程(renderer) 均从此文件导入类型与通道常量。
// 子代理实现的每个功能模块必须严格遵守此契约，不得自行改道。
// =====================================================================

import type { AiPreviewCheck } from './aiPlaceholder'

// .ai 缩略图判定结果（占位页识别）也归在共享类型里，调用方统一从 @shared/types 取。
export type { AiPreviewCheck } from './aiPlaceholder'

// ---------------- 标注 ----------------
export type LabelKind = 'system' | 'custom'

export interface Label {
  id: string
  name: string
  color: string // 十六进制色值，如 "#52c41a"
  kind: LabelKind
  description?: string
  order: number
}

// ---------------- 分类（树形，用户自定义） ----------------
export interface Category {
  id: string
  projectId: string
  name: string
  parentId: string | null
  order: number
  /** system = 扫描时按文件类型自动创建的分类；custom = 用户手动创建。 */
  kind?: 'system' | 'custom'
}

// ---------------- 项目属性条 ----------------
export interface ProjectProperties {
  projectId: string
  name: string // 项目名称
  leader: string // 项目总负责人
  contact: string // 对接人
  members: string[] // 参与人员
  client?: string // 客户 / 品牌
  deadline?: string // 交付时间（YYYY-MM-DD）
  notes?: string // 备注
  custom: Record<string, string> // 自定义字段
}

// ---------------- 链接资源 / AI 解析 ----------------
export type LinkedAssetType = 'image' | 'font' | 'other'

export interface LinkedAsset {
  path: string // AI 文件里记录的原始路径
  type: LinkedAssetType
  exists: boolean
  resolvedPath?: string
}

/** 文件色彩模式：AI / PDF / PSD 可识别 CMYK、RGB、灰度或混用。 */
export type ColorMode = 'CMYK' | 'RGB' | 'GRAY' | 'MIXED' | 'UNKNOWN'

/** 从 AI / PS / PDF 内容中提取的色值。 */
export interface DetectedColor {
  hex: string
  rgb: [number, number, number]
  cmyk?: [number, number, number, number]
  /** 该色值在文件里出现的次数，用于排序。 */
  count: number
}

export interface AiParseResult {
  linkedAssets: LinkedAsset[]
  fonts: string[]
  metadata: Record<string, string>
  colorMode?: ColorMode
  colors?: DetectedColor[]
}

/** 某个被链接文件被一份 .ai 使用的记录（按「.ai 文件」聚合，count = 该 .ai 里引用它的次数）。 */
export interface AiLinkUsage {
  fileId: string
  fileName: string
  relativePath: string
  count: number
}

/** 项目链接索引里的「项目外 / 无法映射到 fileId」链接。 */
export interface ExternalLinkedFile {
  /** AI 里记录的原始路径。 */
  path: string
  fileName: string
  /** 能定位时的绝对路径（正斜杠）。 */
  resolvedPath?: string
  exists: boolean
  /** 是否在项目根目录之外。 */
  outsideProject: boolean
  usage: AiLinkUsage[]
}

/** 项目级「链接图使用索引」：一次算出项目里所有 .ai 引用了哪些文件。 */
export interface ProjectLinkIndex {
  /** key = 被链接文件的 fileId（项目内）。 */
  usages: Record<string, AiLinkUsage[]>
  /** 项目外 / 无法定位的链接。 */
  external: ExternalLinkedFile[]
  scannedAt: number
  /** 解析失败 / 超限 / 文件缺失而被跳过的 .ai 数量。 */
  skipped: number
}

/** 删除文件被 AI 链接引用拦截时返回的数据（IpcResult 失败分支的 data）。 */
export interface FileDeleteBlocked {
  usages: AiLinkUsage[]
}

/**
 * 主进程缩略图生成结果。
 * 图片类由主进程用 nativeImage 缩放生成（dataUrl 很小），避免把原图整块传进渲染进程；
 * unsupported=true 表示主进程不支持该格式（如 PSD/PDF/SVG/TIFF），需渲染端自行处理。
 */
export interface ThumbResult {
  dataUrl?: string
  width?: number
  height?: number
  unsupported?: boolean
}

// ---------------- 文件版本 ----------------
/** 原位置复制的两种模式：增加版本号 / 增加分支。 */
export type FileCopyMode = 'version' | 'branch'

export interface FileVersion {
  id: string
  fileId: string
  versionNo: number
  /** 快照文件路径：相对数据目录（正斜杠）；兼容旧数据的绝对路径。 */
  snapshotPath: string
  labelIds: string[]
  note?: string
  size: number
  createdAt: number
}

// ---------------- 项目文件 ----------------
export interface ProjectFile {
  id: string
  projectId: string
  name: string
  relativePath: string // 相对项目根目录（正斜杠）
  ext: string // 小写扩展名，含点，如 ".ai"
  categoryIds: string[]
  /**
   * @deprecated 旧版单分类字段，仅用于读取旧 db 时兼容迁移；新数据只使用 categoryIds。
   */
  categoryId?: string | null
  /**
   * 用户是否手动设置过分类。
   * true 时重新扫描项目也不会覆盖 categoryIds（包括用户主动选择「不分类」）；
   * 缺省 / false 表示仍按文件夹自动分类。
   */
  categoryManual?: boolean
  labelIds: string[]
  /** 文件负责人（可多人）。 */
  owners?: string[]
  currentVersionId: string | null
  versionCount: number
  isFinal: boolean // 是否已标注「定稿」
  /** 0.28.2 起，定稿关联不可变版本。旧标注需要在文件库确认一次。 */
  approvedVersion?: {
    versionId: string
    sha256: string
    sourceMtime: number
    size: number
    confirmedAt: number
  }
  size: number
  mtime: number
  /** 缩略图路径：相对数据目录（正斜杠）；兼容旧数据的绝对路径。 */
  thumbnailPath?: string
  /**
   * .ai 缩略图判定结果（0.29.3 起落盘，避免每次滚动都重新解析）：
   * - 缺省 = 还没用新逻辑判定过（旧数据），磁盘缩略图不可信，需要重新解析一次；
   * - ok = 第 1 页可正常渲染；
   * - aiNoPdfCompat / aiNoPdfCompatXmp = Illustrator 占位页（未勾选「创建 PDF 兼容文件」）。
   * 只有 aiPreviewCheckMtime 与当前 mtime 一致时才认为判定仍有效（文件被重新保存后会重判）。
   */
  aiPreviewCheck?: AiPreviewCheck
  /** 做出 aiPreviewCheck 判定时的文件 mtime（毫秒），用于文件内容变化后失效重判。 */
  aiPreviewCheckMtime?: number
  /** 扫描时磁盘上找不到该文件：保留记录与历史版本，不自动删除快照。 */
  offline?: boolean
  /** 最近一次解析出的色彩模式；详情页 / 列表用于标注 CMYK / RGB。 */
  colorMode?: ColorMode
  /**
   * .ai 文件里记录的原始链接路径（按字符串去重）。
   * 链接图索引的落盘缓存：mtime 不变时直接复用，避免每次打开都重新解析几十 MB 的 .ai。
   */
  linkedPaths?: string[]
  /** 解析 linkedPaths 时的文件 mtime（毫秒）；与当前 mtime 不一致时重新解析。 */
  linkedPathsMtime?: number
  /** 母本文件 id：本文件是由哪个文件「复制（增加版本号）/ 复制（增加分支）」产生的。 */
  originFileId?: string
  /** 与母本的关系：版本副本 / 分支。 */
  relationKind?: 'version' | 'branch'
}

// ---------------- 外部文件导入 ----------------
/** 从软件外部拖入并复制到项目根目录的文件。 */
export interface ExternalImportItem {
  name: string
  /** 相对项目根目录的路径（正斜杠）。 */
  relativePath: string
  size: number
}

/** 被拒绝导入的外部文件及原因（危险类型 / 敏感位置 / 超大等）。 */
export interface ExternalImportFailure {
  name: string
  reason: string
}

export interface ExternalImportResult {
  imported: ExternalImportItem[]
  failed: ExternalImportFailure[]
}

// ---------------- 项目 ----------------
export interface Project {
  id: string
  name: string
  rootPath: string // 源文件目录（绝对路径）
  description?: string
  createdAt: number
  updatedAt: number
}

/**
 * 新建项目时可自动在源文件目录下创建的标准子文件夹。
 * 约定：链接图放 AI 里链接的图片，资料放参考 / 客户资料，设计源文件放 .ai / .psd 等源文件。
 */
export const STANDARD_PROJECT_FOLDERS = ['链接图', '资料', '设计源文件'] as const

/** 标准文件夹名列表（只读数组，供主进程与渲染端共用）。 */
export type StandardProjectFolder = (typeof STANDARD_PROJECT_FOLDERS)[number]

// ---------------- 项目目录索引 ----------------
/** 扫描时记录的项目子目录：让文件库能展示「还没有文件的空文件夹」。 */
export interface ProjectDirectory {
  projectId: string
  /** 相对项目根目录的路径（正斜杠），不含根目录本身。 */
  relativePath: string
  /** 目录名（路径最后一段）。 */
  name: string
}

// ---------------- 应用设置 ----------------
export interface AppSettings {
  /** 项目多少天无操作后自动清理其缩略图缓存；0 = 关闭自动清理。默认 30 天。 */
  thumbAutoCleanDays: number
  /** 上次自动清理的时间戳（毫秒）；缺省表示从未执行。 */
  lastAutoCleanAt?: number
  /** 软件级「我的 LOGO」相对数据目录的路径（报价单默认 LOGO）。 */
  myLogoPath?: string
  /** 无限画布快捷键；缺省项回退到 DEFAULT_CANVAS_SHORTCUTS。 */
  canvasShortcuts?: Partial<CanvasShortcutMap>
}

/** 缓存占用统计（字节）。 */
export interface CacheStats {
  thumbsCount: number
  thumbsBytes: number
  logsBytes: number
  versionsBytes: number
  totalBytes: number
}

/** 手动清理缓存的结果。 */
export interface CacheCleanResult {
  removedThumbs: number
  removedBytes: number
  cleanedLogs: boolean
}

/** 自动清理缩略图的结果。 */
export interface AutoCleanResult {
  /** 是否真正执行了清理（未到执行间隔 / 已关闭时为 false）。 */
  ran: boolean
  /** 被清理的项目数。 */
  projects: number
  /** 被清理的文件数。 */
  files: number
  /** 释放的字节数。 */
  bytes: number
}

// ---------------- 汇总文件夹（虚拟文件夹） ----------------
/**
 * 汇总文件夹：只在应用内把「部分文件」归到一起，不移动 / 不复制磁盘上的源文件。
 * 用于把散落在不同目录的定稿、素材汇总成一叠，便于一键导出与报价单取用。
 */
export interface FileGroup {
  id: string
  projectId: string
  name: string
  note?: string
  /** 归入该文件夹的文件 id（顺序即添加顺序） */
  fileIds: string[]
  createdAt: number
  updatedAt: number
}

// ---------------- 项目统计 ----------------
export interface ProjectStats {
  fileCount: number
  finalCount: number
  versionCount: number
  categoryCount: number
}

// ---------------- 扫描进度（主进程 → 渲染进程 事件） ----------------
// 主进程在扫描过程中分批推送，渲染端可边扫描边展示。
export interface ScanProgress {
  projectId: string
  scanned: number // 已扫描到的文件总数（累计）
  files: ProjectFile[] // 本批次处理过的文件（新增或更新）
}

/** 主进程主动推送的事件通道（渲染端用 window.api.on 订阅）。 */
export const EVT = {
  scanProgress: 'scan:progress',
  propertiesChanged: 'properties:changed',
  /** 截图覆盖层确认后，主进程把裁剪结果推给主窗口。 */
  screenshotResult: 'screenshot:result'
} as const

// ---------------- 导出 ----------------
/**
 * 导出范围（自定义导出）：
 * - final：项目里所有标注「定稿」的文件（旧版行为）
 * - all：项目全部文件
 * - selected：调用方显式指定的文件 id 列表
 * - group：某个「汇总文件夹」里的文件
 */
export type ExportScope = 'final' | 'all' | 'selected' | 'group' | 'label'

export interface ExportOptions {
  projectId: string
  includeLinkedImages: boolean
  includeFonts: boolean
  includeVersions: boolean
  includeTable: boolean // 是否按导出范围生成清单表格（xlsx）
  targetDir?: string // 导出目标目录；缺省时弹出目录选择
  /** 导出范围；缺省按 final 处理，保证旧调用行为不变。 */
  scope?: ExportScope
  /** scope = selected 时必填：要导出的文件 id。 */
  fileIds?: string[]
  /** scope = group 时必填：汇总文件夹 id。 */
  groupId?: string
  /** scope = label 时必填：文件标注 id。 */
  labelId?: string
  /** 导出文件夹名称：默认按文件标注生成，用户可修改；非法字符由主进程清洗。 */
  exportFolderName?: string
}

/** 印刷交付导出时被色彩模式检查拦截的文件。 */
export interface ExportBlockedFile {
  fileId: string
  name: string
  relativePath: string
  colorMode?: ColorMode
}

export interface ExportResult {
  success: boolean
  cancelled?: boolean
  targetDir: string
  zipPath?: string
  tablePath?: string
  exportedFiles: string[]
  missingAssets: string[]
  message?: string
  blockedFiles?: ExportBlockedFile[]
}

// ---------------- 报价单 ----------------
export interface QuotationHeader {
  projectName: string // XXXX 项目
  companyName: string // XXXX 公司
  date: string // 显示用，如 2025年06月01日
  logoDataUrl?: string // 公司 logo（data URL）
}

export interface QuotationRow {
  id: string
  fileId?: string // 关联的定稿文件（可空 = 手动行）
  name: string // 项目
  material: string // 材质
  process?: string // 工艺
  totalPrice?: number // 手填总价，缺省时按单价与数量计算
  size: string // 尺寸
  unitPrice: number // 单价
  quantity: number // 数量
  /** 该行的文件链接：报价单导出时随 Excel 一起导出对应文件。 */
  links?: QuotationFileLink[]
}

/** 报价单文件链接的三种来源。 */
export type QuotationLinkKind = 'file' | 'path' | 'url'

/**
 * 报价单行上的文件链接：
 * - file：文件库里的文件（存 fileId，导出时按项目根目录解析绝对路径）
 * - path：任意本地文件绝对路径（导出时直接复制）
 * - url：网页链接（只记录，不参与文件复制）
 */
export interface QuotationFileLink {
  id: string
  kind: QuotationLinkKind
  fileId?: string
  /** kind = path 时为绝对路径；kind = url 时为链接地址。 */
  value?: string
  /** 显示名；缺省时用文件名 / 链接地址。 */
  label?: string
}

export interface Quotation {
  id: string
  projectId: string
  header: QuotationHeader
  rows: QuotationRow[]
  /** 仅由主进程列表附加，原始报价数据无需改变。 */
  confirmation?: { orderId: string; confirmedOn: string }
  createdAt: number
  updatedAt: number
}

/** 报价单导出参数。 */
export interface QuotationExportOptions {
  id: string
  /** 是否把行上的文件链接一起复制到 Excel 同目录的「<名称>-附件」文件夹。 */
  includeLinks?: boolean
}

/** 报价单导出结果：Excel 路径 + 附件导出情况。 */
export interface QuotationExportResult {
  /** 导出的 xlsx 绝对路径。 */
  path: string
  /** 附件目录（没有导出附件时为 undefined）。 */
  attachmentDir?: string
  /** 已复制的附件相对附件目录的路径。 */
  attachments: string[]
  /** 缺失 / 无法复制的链接说明。 */
  missing: string[]
}

// ---------------- 存储位置 ----------------
export interface StorageInfo {
  dataDir: string
  defaultDir: string
  isCustom: boolean
}

// ---------------- GitHub ----------------
export interface GitHubFileEntry {
  name: string
  path: string
  type: 'file' | 'dir'
  size?: number
  downloadUrl?: string
  ext?: string
}

export interface GitHubSearchResult {
  fullName: string
  htmlUrl: string
  description?: string
  stars?: number
  defaultBranch?: string
}

// ---------------- 无限画布 ----------------
/** 画布素材类型（文档类只展示卡片，双击用系统程序打开）。 */
export type CanvasAssetKind = 'image' | 'video' | 'audio' | 'document'
/** 画布节点类型：素材节点 / 文本 / 分组。 */
export type CanvasNodeKind = CanvasAssetKind | 'text' | 'group'
/** 素材落点方式：自由 / 网格吸附 / 下一次点击位置。 */
export type CanvasPlacementMode = 'free' | 'grid' | 'click'

/** 无限画布 / 截图可配置的快捷键动作。 */
export type CanvasShortcutAction =
  | 'undo'
  | 'redo'
  | 'placementFree'
  | 'placementGrid'
  | 'placementClick'
  | 'addText'
  | 'importAssets'
  | 'screenshot'
  | 'group'
  | 'ungroup'
  | 'fitView'
  | 'resetZoom'
  | 'deleteSelection'
  | 'deleteSelectionAlt'
  | 'cancel'
  | 'screenshotConfirm'

/** 快捷键动作分组，设置页按组展示。 */
export type CanvasShortcutGroup = 'canvas' | 'view' | 'screenshot' | 'general'

/** 每个动作对应一个 Electron accelerator 风格的字符串（如 Ctrl+Shift+Z / F1 / T）。 */
export type CanvasShortcutMap = Record<CanvasShortcutAction, string>

/** 设置页展示用的快捷键定义。 */
export interface CanvasShortcutDefinition {
  action: CanvasShortcutAction
  label: string
  description: string
  defaultAccelerator: string
  /** 是否注册为系统级全局快捷键（软件在后台时也生效）。 */
  global: boolean
  /** 设置页分组，见 CANVAS_SHORTCUT_GROUPS。 */
  group: CanvasShortcutGroup
}

/** 截图覆盖层使用的屏幕原图（data URL + 实际像素尺寸 + 逻辑视口尺寸 + 当前快捷键）。 */
export interface ScreenshotSource {
  dataUrl: string
  width: number
  height: number
  viewportWidth: number
  viewportHeight: number
  /** 覆盖层确认 / 取消等按键；由主进程从设置读取，保证与设置页一致。 */
  shortcuts: CanvasShortcutMap
}

/** 用户在截图覆盖层中确认后的裁剪结果。 */
export interface ScreenshotResult {
  dataUrl: string
  width: number
  height: number
}

export interface CanvasAsset {
  id: string
  name: string
  ext: string
  mime: string
  size: number
  kind: CanvasAssetKind
  /** 相对画布素材目录（正斜杠）。 */
  relativePath: string
  width?: number
  height?: number
  createdAt: number
}

export interface CanvasNode {
  id: string
  kind: CanvasNodeKind
  x: number
  y: number
  width: number
  height: number
  z: number
  rotation?: number
  assetId?: string
  text?: string
  /** group 节点的子节点 id（子节点坐标是画布绝对坐标）。 */
  childIds?: string[]
  name?: string
  createdAt: number
  updatedAt: number
}

export interface CanvasViewport {
  x: number
  y: number
  zoom: number
}

export interface CanvasBoard {
  version: 1
  /** 所属项目：一个项目一块画布，不再全局共用。 */
  projectId: string
  nodes: CanvasNode[]
  assets: CanvasAsset[]
  viewport: CanvasViewport
  updatedAt: number
}

/** 画布素材的自定义协议：lingxi-canvas://asset/<projectId>/<assetId>。 */
export const CANVAS_PROTOCOL = 'lingxi-canvas'

/** 主窗口「始终浮于最顶层」状态（画布右上角置顶开关）。 */
export interface AlwaysOnTopState {
  alwaysOnTop: boolean
}

// ---------------- 应用信息 ----------------
/** 设置「关于」页展示的运行时信息。 */
export interface AppAboutInfo {
  name: string
  version: string
  electron: string
  platform: string
  license: string
  repoUrl: string
  copyright: string
}

// ---------------- 品牌资产库 ----------------
export type BrandAssetKind = 'logo' | 'color' | 'font' | 'layout'

export interface BrandAssetVersion {
  version: number
  fileName?: string
  /** 相对品牌资产目录（正斜杠）。 */
  relativePath?: string
  mime?: string
  size?: number
  /** kind=color 时的十六进制色值。 */
  colorValue?: string
  /** kind=font 时的字体名称。 */
  fontName?: string
  /** LOGO 自动识别出的品牌色（#RRGGBB，按占比排序，最多 6 个）。 */
  palette?: string[]
  /** LOGO 预览图（相对品牌资产目录）；AI/PSD/PDF 用文件库缩略图生成。 */
  previewRelativePath?: string
  note?: string
  createdAt: number
}

export interface BrandAsset {
  id: string
  kind: BrandAssetKind
  name: string
  description?: string
  currentVersion: number
  /** 历史版本只追加不覆盖，防止 LOGO 被就地改版后项目里引用错乱。 */
  versions: BrandAssetVersion[]
  /** 自动识别来源：文件库文件 id / 所属项目 id，用于避免重复导入。 */
  sourceFileId?: string
  sourceProjectId?: string
  createdAt: number
  updatedAt: number
}

/** 文件库中自动识别出的 LOGO 候选文件。 */
export interface BrandLogoCandidate {
  fileId: string
  projectId: string
  projectName: string
  name: string
  ext: string
  size: number
  mtime: number
  /** 已导入过时返回对应品牌资产 id；未导入为空。 */
  importedAssetId?: string
}

export interface BrandReference {
  id: string
  projectId: string
  assetId: string
  /** 引用时绑定的资产版本。 */
  assetVersion: number
  /** 引用位置说明，如「项目封面」「包装版式」。 */
  label?: string
  createdAt: number
  updatedAt: number
}

export interface BrandLibrary {
  assets: BrandAsset[]
  references: BrandReference[]
}

export interface BrandOutdatedReference extends BrandReference {
  assetName: string
  assetKind: BrandAssetKind
  currentVersion: number
}

export interface BrandReferencesResult {
  references: BrandReference[]
  outdated: BrandOutdatedReference[]
}

/** 品牌资产的自定义协议：lingxi-brand://asset/<assetId>@<version>。 */
export const BRAND_PROTOCOL = 'lingxi-brand'

// ---------------- 统一结果包装 ----------------
export interface IpcResult<T = unknown> {
  ok: boolean
  data?: T
  error?: string
}

// ---------------- IPC 通道常量 ----------------
export const CH = {
  // 项目
  projectList: 'projects:list',
  projectGet: 'projects:get',
  projectCreate: 'projects:create',
  projectUpdate: 'projects:update',
  projectRemove: 'projects:remove',
  projectStats: 'projects:stats',
  projectScan: 'projects:scan',
  // 分类
  categoryList: 'categories:list',
  categoryCreate: 'categories:create',
  categoryUpdate: 'categories:update',
  categoryRemove: 'categories:remove',
  // 汇总文件夹（虚拟文件夹）
  groupList: 'groups:list',
  groupCreate: 'groups:create',
  groupUpdate: 'groups:update',
  groupRemove: 'groups:remove',
  groupSetFiles: 'groups:setFiles',
  groupAddFiles: 'groups:addFiles',
  groupRemoveFile: 'groups:removeFile',
  // 标注
  labelList: 'labels:list',
  labelCreate: 'labels:create',
  labelUpdate: 'labels:update',
  labelRemove: 'labels:remove',
  labelResetDefaults: 'labels:resetDefaults',
  // 文件
  fileList: 'files:list',
  fileGet: 'files:get',
  fileUpdate: 'files:update',
  fileSetLabels: 'files:setLabels',
  fileSetCategory: 'files:setCategory',
  /** 一次设置多个分类（一个文件可属于多个分类）。 */
  fileSetCategories: 'files:setCategories',
  fileCreateVersion: 'files:createVersion',
  fileListVersions: 'files:listVersions',
  fileRestoreVersion: 'files:restoreVersion',
  fileReveal: 'files:reveal',
  fileOpen: 'files:open',
  fileCopy: 'files:copy',
  fileRename: 'files:rename',
  fileMove: 'files:move',
  fileDelete: 'files:delete',
  /** 把项目外链接的源文件复制到 <项目根>/链接图（只复制，不改 .ai 链接）。 */
  filesCopyExternal: 'files:copyExternal',
  /** 读取项目的目录索引（含空文件夹）。 */
  fileDirs: 'files:dirs',
  /** 在资源管理器中打开项目根目录。 */
  fileOpenProjectDir: 'files:openProjectDir',
  /** 从软件外部（资源管理器等）拖入文件并复制到项目根目录。 */
  fileImportExternal: 'files:importExternal',
  fileThumbDataUrl: 'files:thumbDataUrl',
  fileThumbSmall: 'files:thumbSmall',
  imageThumb: 'files:imageThumb',
  // AI 解析
  aiParse: 'ai:parse',
  aiReadBytes: 'ai:readBytes',
  aiSaveThumbnail: 'ai:saveThumbnail',
  aiPreviewPs: 'ai:previewPs',
  /** 读取 .ai / .pdf 内嵌的 XMP 缩略图（base64 JPEG，纯 JS，不依赖 Ghostscript）。 */
  aiXmpThumbnail: 'ai:xmpThumbnail',
  /** 落盘 .ai 第一页占位页判定结果，并清掉占位页生成的旧缩略图。 */
  aiSetPreviewCheck: 'ai:setPreviewCheck',
  /** 项目级链接图使用索引：所有 .ai 引用了哪些文件（含项目外链接）。 */
  aiLinkIndex: 'ai:linkIndex',
  // 导出
  exportRun: 'export:run',
  exportChooseDir: 'export:chooseDir',
  // 报价单
  quotationList: 'quotation:list',
  quotationSave: 'quotation:save',
  quotationRemove: 'quotation:remove',
  quotationExport: 'quotation:export',
  accountingList: 'accounting:list',
  accountingConfirm: 'accounting:confirm',
  accountingUpdateLine: 'accounting:updateLine',
  accountingAddReceipt: 'accounting:addReceipt',
  accountingReverseReceipt: 'accounting:reverseReceipt',
  accountingStatement: 'accounting:statement',
  accountingExportStatement: 'accounting:exportStatement',
  // 项目属性条
  propGet: 'properties:get',
  propSave: 'properties:save',
  propPath: 'properties:path',
  propOpenFile: 'properties:openFile',
  // GitHub
  githubSearch: 'github:search',
  githubContents: 'github:contents',
  githubDownload: 'github:download',
  // 无限画布
  canvasLoad: 'canvas:load',
  canvasSave: 'canvas:save',
  canvasChooseFiles: 'canvas:chooseFiles',
  canvasImportFiles: 'canvas:importFiles',
  canvasImportDataUrl: 'canvas:importDataUrl',
  canvasCaptureScreen: 'canvas:captureScreen',
  canvasClipboardImage: 'canvas:clipboardImage',
  canvasOpenAsset: 'canvas:openAsset',
  // 截图覆盖层
  screenshotTake: 'screenshot:take',
  screenshotReady: 'screenshot:ready',
  screenshotComplete: 'screenshot:complete',
  screenshotCancel: 'screenshot:cancel',
  /** 设置页录制快捷键时临时注销系统级截图键，避免录制时被全局快捷键抢走。 */
  shortcutCapture: 'shortcuts:setCapture',
  // 品牌资产库
  brandList: 'brand:list',
  brandDiscoverLogos: 'brand:discoverLogos',
  brandImportLogo: 'brand:importLogo',
  brandCreate: 'brand:create',
  brandAddVersion: 'brand:addVersion',
  brandUpdate: 'brand:update',
  brandRemove: 'brand:remove',
  brandReference: 'brand:reference',
  brandUnreference: 'brand:unreference',
  brandReferences: 'brand:references',
  brandSyncReference: 'brand:syncReference',
  brandExportPdf: 'brand:exportPdf',
  brandAssetDataUrl: 'brand:assetDataUrl',
  // 窗口
  windowGetAlwaysOnTop: 'window:getAlwaysOnTop',
  windowSetAlwaysOnTop: 'window:setAlwaysOnTop',
  // 通用
  dialogOpenFolder: 'dialog:openFolder',
  dialogOpenFile: 'dialog:openFile',
  settingsGet: 'settings:get',
  settingsSave: 'settings:save',
  cacheStats: 'cache:stats',
  cacheClean: 'cache:clean',
  cacheAutoClean: 'cache:autoClean',
  appPaths: 'app:paths',
  appAbout: 'app:about',
  appOpenLogs: 'app:openLogs',
  appOpenPath: 'shell:openPath',
  appGetMyLogo: 'app:getMyLogo',
  appUploadMyLogo: 'app:uploadMyLogo',
  appClearMyLogo: 'app:clearMyLogo',
  appGetStorage: 'app:getStorage',
  appChooseStorage: 'app:chooseStorage',
  appSetStorage: 'app:setStorage'
} as const

export type Channel = (typeof CH)[keyof typeof CH]
