// 2026-12-01 · 0.29.0 增加客户对账渠道与报价明细字段。
// 2026-12-01 · 0.28.2 补充 0.28.2 版本确认和导出信息。
// =====================================================================
// 灵析管理 —— 共享类型与 IPC 契约
// 主进程(main) 与 渲染进程(renderer) 均从此文件导入类型与通道常量。
// 子代理实现的每个功能模块必须严格遵守此契约，不得自行改道。
// =====================================================================

import type { AiPreviewCheck } from './aiPlaceholder'
import type { Industry, PickVerdictStrategy } from './industry'

// 行业与裁决策略也归在共享契约里，调用方统一从 @shared/types 取。
export type { Industry, PickVerdictStrategy } from './industry'

// .ai 缩略图判定结果（占位页识别）也归在共享类型里，调用方统一从 @shared/types 取。
export type { AiPreviewCheck } from './aiPlaceholder'

// ---------------- 标注 ----------------
export type LabelKind = 'system' | 'custom'

/**
 * 标注的语义角色：业务判定只认角色，不认标注名。
 * final = 定稿（导出范围）/ printDelivery = 印刷交付（CMYK 检查）/ selected = 选片中的成片。
 * 角色名由行业 profile.roleBindings 绑定，两行业可以不同名。
 */
export type LabelRole = 'final' | 'printDelivery' | 'selected'

/** 报价单列定义：品牌版（材质/尺寸/工艺）与摄影版（套系/时长/精修张数）共用。 */
export interface QuotationColumnDef {
  /** 对应 QuotationRow 上承载值的键（name / material / size / process / deliverable / unitPrice / quantity）。 */
  key: string
  label: string
  kind?: 'text' | 'number' | 'money'
  width?: number
}

export interface Label {
  id: string
  name: string
  color: string // 十六进制色值，如 "#52c41a"
  kind: LabelKind
  description?: string
  order: number
}

// ---------------- 分类（树形，用户自定义） ----------------
export const CATEGORY_MODES = ['folder', 'mixed', 'type', 'manual'] as const
export type CategoryMode = (typeof CATEGORY_MODES)[number]

export interface CategoryPlan {
  current: CategoryMode
  mode: CategoryMode
  changed: number
  created: number
  manual: number
  offline: number
  examples: { path: string; before: string; after: string }[]
}

export interface Category {
  id: string
  projectId: string
  name: string
  parentId: string | null
  order: number
  /** system = 自动创建的分类；custom = 用户手动创建。 */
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
  /** true = 因「原片保护」被拦下，需要二次确认后以 force 重试。 */
  rawOriginal?: boolean
}

/**
 * 主进程缩略图生成结果。
 * 图片在独立的离屏进程中缩放（dataUrl 很小），避免把原图整块传进渲染进程；
 * unsupported=true 表示主进程不支持该格式（如 PSD/PDF/SVG/TIFF），需渲染端自行处理。
 */
export interface ThumbResult {
  dataUrl?: string
  width?: number
  height?: number
  unsupported?: boolean
}

/** 选片台原图的本地只读地址。 */
export interface PhotoPreviewResult {
  url: string
}

/** 打开 RAW 的结果：app = ask 时返回 needsChoice，由渲染端弹选择框。 */
export interface RawOpenResult {
  opened: boolean
  needsChoice?: boolean
  /** 实际使用的打开方式。 */
  openedWith?: 'photoshop' | 'lightroom' | 'default'
  /** 实际打开的 RAW 绝对路径。 */
  path?: string
  /** 与当前 JPG 配对的 RAW 文件名。 */
  rawName?: string
}

/** 摄影版一键导出范围。 */
export type PhotoExportScope = 'all' | 'session' | 'selected' | 'backup' | 'final'

export interface PhotoExportWatermark {
  text: string
  position: 'center' | 'tile' | 'bottom-right'
  opacity?: number
}

export interface PhotoExportOptions {
  expectedDelivery?: string[]
  projectId: string
  scope: PhotoExportScope
  sessionId?: string
  /** 导出目录；缺省弹目录选择。 */
  targetDir?: string
  /**
   * 兼容保留：高清交付图恒为原图逐字节复制，主进程只校验取值、不再据此转码。
   * 保留是为了不破坏旧版渲染端 / 调用方的 IPC 契约。
   */
  format: 'jpeg' | 'png' | 'original'
  /** 兼容保留：交付图不缩放；主进程只校验取值范围，不再使用该值。 */
  longEdge: number
  /** 预览图 JPEG 质量 60–80；只影响预览图，不影响交付图。 */
  quality: number
  /** 水印；null / 空文字 = 不加水印。 */
  watermark?: PhotoExportWatermark | null
  /** 是否生成低清带水印预览图。 */
  includePreview: boolean
  /** 是否生成高清交付图（原图复制并改名，不缩放、不转码、不加水印）。 */
  includeDelivery: boolean
  finishedOnly?:boolean
  /** 兼容保留：交付图不做色彩转换，主进程不再使用该字段。 */
  toSrgb: boolean
  /** 文件命名模板，占位符 {project} {session} {seq} {name}。 */
  naming: string
  /** 是否生成 xlsx 交付清单。 */
  includeManifest: boolean
}

export interface PhotoExportSkipped {
  fileId: string
  name: string
  reason: string
}

export interface PhotoExportResult {
  success: boolean
  cancelled?: boolean
  targetDir: string
  /** 实际写出的文件（绝对路径）。 */
  files: string[]
  previewCount: number
  deliveryCount: number
  manifestPath?: string
  skipped: PhotoExportSkipped[]
  totalBytes: number
  message?: string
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
  retouch?: {source:string;work:string;output?:string;revision:string;published?:string;stage?:'返修'|'已交付'}
  finishId?:string
  finishStage?:string
  generatedPhoto?:boolean
  reviews?:{id:string;revision:string;board:number;name:string;state:string;note?:string;x?:number;y?:number;date:number;price?:number;accepted?:boolean}[]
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
   * false 表示按项目方案自动分类。缺省时兼容旧版手动自定义分类。
   */
  categoryManual?: boolean
  /** 外部导入时自动分配的分类名，应用新的分类方案时清除。 */
  importCategory?: string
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
  /** 缩略图生成时的文件 mtime（毫秒）；与当前 mtime 不一致时视为过期，重新生成。 */
  thumbnailMtime?: number
  /** 扫描 / 分析时计算的原文件 sha256（十六进制）；用于精确去重与选片包对账。 */
  digest?: string
  /** 计算 digest 时的文件 mtime（毫秒）。 */
  digestMtime?: number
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
  aiColorRevision?: number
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
  /** 摄影：EXIF 摘要（扫描时解析并落盘，mtime 不变直接复用）。 */
  exif?: ExifData
  /** 摄影：EXIF 解析时的文件 mtime（毫秒），用于失效重判。 */
  exifMtime?: number
  /** 摄影：64 位感知哈希（16 位十六进制），用于相似检索 / 连拍组 / 去重。 */
  phash?: string
  /** 摄影：质量体检分数（清晰度 / 过曝 / 欠曝）。 */
  scores?: PhotoScores
  /** 摄影：拍摄场次 id（按目录 + EXIF 时间自动归组，可手动调整）。 */
  sessionId?: string
  /**
   * 摄影：选片三轨数据。local 为摄影端本地标记（导入永不覆盖）；
   * client 为客户回传结果（按轮次覆盖）；effective 为裁决后的终选（报价 / 交付只认它）。
   */
  picks?: PickTracks
  /** 摄影：本地修图备注（与客户备注分开保存）。 */
  pickNote?: string
  /** 摄影：原片保护标记（删除需二次确认；RAW 天然视为原片）。 */
  isRawOriginal?: boolean
  /**
   * 摄影模式：同目录同名 RAW + JPG 折叠展示时，代表文件附带的配对文件 id。
   * 仅由列表接口在返回时附带，不写入数据库。
   */
  companionFileId?: string
  /** 配对文件的扩展名（通常为 .cr2/.nef/.arw 等 RAW）。 */
  companionExt?: string
  /** 只用于折叠后的图片筛选，不改变代表文件本身的分类。 */
  companionCategoryIds?: string[]
}

// ---------------- 外部文件导入 ----------------
/** 被拒绝导入的外部文件及原因（危险类型 / 敏感位置 / 超大等）。 */
export interface ExternalImportFailure {
  name: string
  reason: string
}

export interface ExternalImportResult {
  imported: number
  directories: number
  scanError?: string
  failed: ExternalImportFailure[]
}

// ---------------- 项目 ----------------
export interface Project {
  lastOpenedAt?: number
  id: string
  name: string
  rootPath: string // 源文件目录（绝对路径）
  description?: string
  createdAt: number
  updatedAt: number
  /** 项目所属行业；缺省 / 非法值按 'brand' 解析，保证存量数据零迁移。 */
  industry?: Industry
  /** 缺省沿用一级文件夹，切换方案不移动磁盘文件。 */
  categoryMode?: CategoryMode
  /** 摄影：拍摄场次（按目录 + EXIF 时间自动归组，可手动改名 / 调整）。 */
  sessions?: PhotoSession[]
  /** 摄影：选片与套餐额度配置（项目级，缺省取行业默认值）。 */
  pickConfig?: PickProjectConfig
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
  /** 新建项目的默认行业；缺省 'brand'。 */
  defaultIndustry?: Industry
  /** 首启向导是否已完成（仅首次启动弹出）。 */
  onboardingDone?: boolean
  /** 启动时是否自动检查 GitHub 新版本；缺省 true。 */
  autoCheckUpdates?: boolean
  /** 用户点过「跳过此版本」的版本号；该版本不再主动提示。 */
  skippedUpdateVersion?: string
  /** 摄影：默认水印文字（选片包导出时预填）。 */
  photoWatermarkText?: string
  /** 摄影：默认工作室名 / 联系方式（选片包 manifest 预填）。 */
  photoStudioName?: string
  photoContact?: string
  /** 摄影：默认套餐含精修张数与加片单价。 */
  photoQuotaIncluded?: number
  photoExtraPrice?: number
  /** 打开 RAW 时使用的软件：ask = 每次询问，default = 系统默认程序。 */
  rawOpenApp?: 'ask' | 'photoshop' | 'lightroom' | 'default'
  /** 是否启用本机 MCP 只读服务；缺省关闭。 */
  mcpEnabled?: boolean
  /** 本机 MCP 服务端口；缺省 38765，仅监听 127.0.0.1。 */
  mcpPort?: number
  /** 本机 MCP 访问令牌；仅由主进程生成和重置。 */
  mcpToken?: string
}

/** 本机 MCP 服务状态（仅主窗口可读取；token 不写日志）。 */
export interface McpStatus {
  enabled: boolean
  running: boolean
  url: string
  port: number
  token?: string
  error?: string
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

export interface DesignThumb { placeholder: boolean; dataUrl?: string }
export type DesignRender = (url: string, ext: string, checkOnly: boolean) => Promise<DesignThumb>

/** 仅用于离屏窗口，主窗口没有这两个 IPC 入口。 */
export interface PhotoRenderJob {
  source: string | Uint8Array
  thumbnail: boolean
  metrics: boolean
  width?: number
  maxHeight?: number
  sampleColors?: boolean
  design?: { ext: string; checkOnly: boolean }
}

export interface PhotoRenderResult {
  png?: Uint8Array
  width?: number
  height?: number
  bitmap?: Uint8Array
  design?: DesignThumb
  phash?: string
  scores?: PhotoScores
  metricsMs: number
  error?: string
}

export interface PhotoProgress {
  projectId: string
  ready: string[]
  analyzed: number
  skipped: number
  failed: number
  total: number
  done: boolean
}

/** 主进程主动推送的事件通道（渲染端用 window.api.on 订阅）。 */
export const EVT = {
  studioBoard:'studio:board',
  studioUsage:'studio:usage',
  scanProgress: 'scan:progress',
  importProgress: 'files:importProgress',
  projectDirty: 'projects:dirty',
  photoProgress: 'photo:progress',
  propertiesChanged: 'properties:changed',
  /** 截图覆盖层确认后，主进程把裁剪结果推给主窗口。 */
  screenshotResult: 'screenshot:result',
  /** 更新包下载进度（主进程 → 渲染进程）。 */
  updateProgress: 'update:progress'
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
  expectedDelivery?: string[]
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

export interface DeliveryBatch {
  id: string
  projectId: string
  name: string
  exportedAt: number
  deliveredAt?: number
  files: {
    fileId: string
    sourcePath: string
    versionId?: string
    exportedPath: string
    sha256: string
  }[]
}

export interface ExportResult {
  archiveWarning?: string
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

// ---------------- 项目包（整项目导出 / 导入） ----------------
/**
 * 项目包导出范围：五类内容可任选。
 * 项目包是「可搬家的完整项目」：解压 / 导入后应恢复文件、画布、报价、品牌引用与对账数据。
 */
export interface ProjectPackageScope {
  /** 无限画布：board.json + 画布素材文件。 */
  canvas: boolean
  /** 文件库：项目目录全部文件 + 分类 / 标注 / 版本快照 / 汇总文件夹 / 目录索引。 */
  files: boolean
  /** 报价单：本项目全部报价单与行文件链接。 */
  quotations: boolean
  /** 品牌资产：本项目引用 / 来源的资产及其文件、预览。 */
  brand: boolean
  /** 客户对账：本项目的订单、客户与收款记录。 */
  accounting: boolean
}

export interface ProjectPackageCounts {
  files: number
  fileBytes: number
  versions: number
  canvasAssets: number
  brandAssets: number
  quotations: number
  orders: number
  customers: number
}

export interface ProjectPackageExportOptions {
  projectId: string
  scope: ProjectPackageScope
  /** 目标 zip 绝对路径；缺省时由主进程弹出保存对话框。 */
  targetPath?: string
}

export interface ProjectPackageExportResult {
  success: boolean
  cancelled?: boolean
  zipPath?: string
  bytes: number
  counts: ProjectPackageCounts
  /** 缺失的源文件 / 素材（仍会继续导出，不中断整包）。 */
  missing: string[]
  warnings: string[]
  message?: string
}

/**
 * 项目包导入结果。
 * isPackage=false 表示这个 zip 不是灵析管理项目包：拖放调用方应按普通文件导入处理。
 */
export interface ProjectPackageImportResult {
  isPackage: boolean
  projectId?: string
  projectName?: string
  rootPath?: string
  counts?: ProjectPackageCounts
  warnings?: string[]
  message?: string
}

/** 包内清单文件（lingxi-project.json）的结构：只用于识别 / 版本校验，完整数据在 project/ 下。 */
export interface ProjectPackageManifest {
  format: 'lingxi-project-package'
  formatVersion: 1
  appVersion: string
  exportedAt: number
  project: {
    id: string
    name: string
    industry?: Industry
    description?: string
  }
  scope: ProjectPackageScope
  counts: ProjectPackageCounts
}

// ---------------- 报价单 ----------------
export interface QuotationHeader {
  projectName: string // XXXX 项目
  companyName: string // XXXX 公司
  date: string // 显示用，如 2025年06月01日
  logoDataUrl?: string // 公司 logo（data URL）
}

export interface QuotationRow {
  artwork?:{source:string;board:number;label:string;revision:string}
  id: string
  fileId?: string // 关联的定稿文件（可空 = 手动行）
  name: string // 项目
  material: string // 材质
  process?: string // 工艺
  totalPrice?: number // 手填总价，缺省时按单价与数量计算
  size: string // 尺寸
  unitPrice: number // 单价
  quantity: number
  /** 摄影版：出片量（品牌版不使用，按可配置列定义承载）。 */
  deliverable?: string // 数量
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
  aiRun?:string
  aiSources?:string[]
  studioLink?:string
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
  studioData?: string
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
  studioAlias?:string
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
  studioFile?:string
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

// ---------------- 摄影：EXIF / 质量 / 场次 ----------------
/** EXIF 摘要：只保留筛选 / 统计 / 展示需要的字段，原始字节不落库。 */
export interface ExifData {
  /** 拍摄时间（毫秒时间戳）。 */
  takenAt?: number
  cameraMake?: string
  cameraModel?: string
  lens?: string
  /** 等效焦距（mm）。 */
  focalLength?: number
  /** 光圈值，如 2.8。 */
  aperture?: number
  /** 快门字符串，如 "1/250"。 */
  shutter?: string
  iso?: number
  /** 原图像素尺寸。 */
  width?: number
  height?: number
  /** EXIF 方向 1–8；表现层按需旋转。 */
  orientation?: number
}

/** 质量体检：清晰度（拉普拉斯方差）+ 过曝 / 欠曝像素占比（0–1）。 */
export interface PhotoScores {
  sharpness?: number
  overexposed?: number
  underexposed?: number
  computedAt?: number
}

/** 拍摄场次：同一项目内按目录 + 拍摄日期自动归组，可手动改名 / 调整。 */
export interface PhotoSession {
  id: string
  name: string
  /** 场次开始 / 结束时间（毫秒），来自该组 EXIF 的最小 / 最大 takenAt。 */
  startAt?: number
  endAt?: number
  /** 归组依据的相对目录（正斜杠），可为空。 */
  folder?: string
  /** 双机位 / 多卡来源标记（同一场次可由多个目录合并）。 */
  sourceFolders?: string[]
  createdAt: number
}

// ---------------- 摄影：选片三轨 ----------------
export type PickStatus = 'selected' | 'backup' | 'rejected' | 'unmarked'

/** 单条选片意见。 */
export interface PickEntry {
  status: PickStatus
  note?: string
  updatedAt: number
  /** 客户轨：第几轮 / 哪个选片包写入。 */
  round?: number
  packageId?: string
}

/** 一条意见的来源（裁决记录用）。 */
export type PickDecisionSource = 'local' | 'client' | 'take-high' | 'manual'

/** 选片三轨：本地 / 客户 / 终选。 */
export interface PickTracks {
  local?: PickEntry
  client?: PickEntry
  effective?: PickEntry & {
    source?: PickDecisionSource
    decidedAt?: number
  }
}

/** 项目级选片配置：套餐额度、裁决默认策略、水印与工作室信息。 */
export interface PickProjectConfig {
  verdictPolicy?: PickVerdictStrategy
  /** 套餐含精修张数。 */
  includedCount?: number
  /** 超出后加片单价（元/张）。 */
  extraPrice?: number
  currency?: string
  studioName?: string
  contact?: string
  /** 默认水印文字。 */
  watermarkText?: string
  /** 选片截止日期（YYYY-MM-DD）。 */
  deadline?: string
  /** 给客户的一句话。 */
  message?: string
}

/** 选片批次记录：一次「导出 → 回传 → 导入」留痕，可撤销。 */
export interface PickRoundRecord {
  id: string
  packageId: string
  projectId: string
  sessionId?: string
  exportedAt: number
  importedAt?: number
  status: 'exported' | 'imported' | 'done'
  /** 导入前的快照（用于撤销）。 */
  undo?: {
    at: number
    /** fileId → 导入前的三轨数据。 */
    picks: Record<string, PickTracks>
  }
  summary?: {
    selected: number
    backup: number
    rejected: number
    unmarked: number
  }
  clientName?: string
  round: number
}

/** 选片台一次性取数结果：照片 + 场次 + 项目配置 + 批次。 */
export interface PickerData {
  projectId: string
  categories: Category[]
  files: ProjectFile[]
  sessions: PhotoSession[]
  config: PickProjectConfig
  rounds: PickRoundRecord[]
  /** 项目最终采用的裁决策略（config 未设置时取行业默认）。 */
  verdictPolicy: PickVerdictStrategy
}

/** 拍摄参数统计（按焦段 / 光圈 / 机身 / 镜头）。 */
export interface PhotoStatBucket {
  key: string
  count: number
}

export interface PhotoStats {
  projectId: string
  total: number
  withExif: number
  byFocal: PhotoStatBucket[]
  byAperture: PhotoStatBucket[]
  byCamera: PhotoStatBucket[]
  byLens: PhotoStatBucket[]
}

// ---------------- 摄影：选片包协议（与《选片包协议规范》v0.1 对齐） ----------------
export interface PickPackageStudio {
  name: string
  logoDataUrl?: string
  contact?: string
  deadline?: string
  message?: string
}

export interface PickPackageQuota {
  included: number
  extraPrice: number
  currency: string
  note?: string
}

export interface PickPackageImageOptions {
  longEdge: 800 | 1200 | 1600
  quality: number
  watermark: { text: string; position: 'center' | 'tile' | 'bottom-right' }
}

export interface PickPackageGroup {
  id: string
  name: string
}

export interface PickPackagePhoto {
  id: string
  seq: number
  file: string
  name: string
  width: number
  height: number
  takenAt?: number
  groupId?: string
  digest: string
  star: 0 | 1 | 2 | 3
  pickState?: PickEntry
}

export interface PickPackageManifest {
  formatVersion: 1
  packageId: string
  projectId: string
  sessionId?: string
  sessionName?: string
  generatedAt: number
  studio: PickPackageStudio
  quota: PickPackageQuota
  images: PickPackageImageOptions
  groups: PickPackageGroup[]
  photos: PickPackagePhoto[]
}

export interface PickSelectionEntry {
  id: string
  status: PickStatus
  note?: string
}

export interface PickSelectionResult {
  formatVersion: 1
  packageId: string
  savedAt: number
  round: number
  status: 'draft' | 'done'
  client?: { name?: string; note?: string }
  photos: PickSelectionEntry[]
  summary?: { selected: number; backup: number; rejected: number; unmarked: number }
}

/** 选片包导出参数。 */
export interface PickPackageExportOptions {
  projectId: string
  /** 场次 id；不传则导出项目内全部照片。 */
  sessionId?: string
  /** 仅导出这些文件 id（选片台多选导出）。 */
  fileIds?: string[]
  /** 预览图长边；默认 1600。 */
  longEdge?: 800 | 1200 | 1600
  quality?: number
  watermarkText?: string
  watermarkPosition?: 'center' | 'tile' | 'bottom-right'
  includedCount?: number
  extraPrice?: number
  currency?: string
  studioName?: string
  contact?: string
  deadline?: string
  message?: string
  /** 是否在客户端工具里隐藏加片金额（只显示张数）。 */
  hideAmount?: boolean
  /** 导出目标 zip 路径；缺省弹保存对话框。 */
  targetPath?: string
}

export interface PickPackageExportResult {
  zipPath: string
  packageId: string
  photoCount: number
  bytes: number
  /** 被跳过的照片（原图缺失 / 编码失败）。 */
  skipped: { fileId: string; name: string; reason: string }[]
}

/** 单张照片的导入对账差异类型。 */
export type PickDiffKind =
  | 'auto-client'
  | 'same'
  | 'conflict'
  | 'local-only'
  | 'missing-in-manifest'
  | 'missing-in-result'
  | 'missing-file'
  | 'digest-mismatch'

export interface PickDiffItem {
  fileId: string
  name: string
  kind: PickDiffKind
  localStatus?: PickStatus
  clientStatus?: PickStatus
  baseStatus?: PickStatus
  localNote?: string
  clientNote?: string
  message?: string
}

/** 导入预览（人工过目后调用 apply）。 */
export interface PickImportPreview {
  packageId: string
  projectId: string
  sessionId?: string
  sessionName?: string
  round: number
  clientName?: string
  clientNote?: string
  exportedAt?: number
  total: number
  autoCount: number
  conflicts: PickDiffItem[]
  warnings: PickDiffItem[]
  /** 预览令牌：apply 时回传，避免预览与写入之间包被替换。 */
  token: string
  /** 导入源（zip / lxpick / 目录）。 */
  sourcePath: string
  summary: { selected: number; backup: number; rejected: number; unmarked: number }
}

/** 单条冲突裁决。 */
export interface PickVerdict {
  fileId: string
  /** adopt-client / keep-local / take-high / reset（都不要，重裁）。 */
  action: 'adopt-client' | 'keep-local' | 'take-high' | 'reset'
}

export interface PickImportApplyOptions {
  token: string
  /** 批量默认策略；个别冲突用 verdicts 覆盖。 */
  strategy?: PickVerdictStrategy
  verdicts?: PickVerdict[]
  /** 是否把批次状态标记为 done（客户点了完成）。 */
  markDone?: boolean
}

export interface PickImportApplyResult {
  round: PickRoundRecord
  applied: number
  conflictsResolved: number
  skipped: number
  /** 本次导入后可撤销。 */
  undoable: boolean
}

// ---------------- 自动更新 ----------------
export interface UpdateAsset {
  name: string
  url: string
  size?: number
  sha256?: string
}

export interface UpdateInfo {
  currentVersion: string
  latestVersion: string
  hasUpdate: boolean
  releaseName?: string
  releaseNotes?: string
  releaseUrl: string
  publishedAt?: string
  assets: UpdateAsset[]
  checkedAt: number
}

/** 更新包下载结果。 */
export interface UpdateDownloadResult {
  version: string
  fileName: string
  path: string
  size: number
}

/** 更新包下载进度（百分比 0–100；total=0 表示服务端未给长度）。 */
export interface UpdateProgress {
  version: string
  received: number
  total: number
  percent: number
}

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
  projectVisited: 'projects:visited',
  projectGet: 'projects:get',
  projectCreate: 'projects:create',
  projectUpdate: 'projects:update',
  projectRemove: 'projects:remove',
  projectStats: 'projects:stats',
  projectScan: 'projects:scan',
  projectWatch: 'projects:watch',
  // 分类
  categoryList: 'categories:list',
  categoryPlan: 'categories:plan',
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
  artboardSave: 'artboard:save',
  artboardWindow: 'artboard:window',
  designVersionImage: 'designEditor:versionImage',
  designEditorLaunchStudio: 'designEditor:launchStudio',
  installedFonts:'designEditor:fonts',
  designEditorChoose: 'designEditor:choose',
  designEditorHistory: 'designEditor:history',
  designEditorOpen: 'designEditor:open',
  designEditorGet: 'designEditor:get',
  designEditorEdit: 'designEditor:edit',
  designEditorReadPixels: 'designEditor:readPixels',
  designEditorReplacePixels: 'designEditor:replacePixels',
  designEditorOpenSmart: 'designEditor:openSmart',
  designEditorApplySmart: 'designEditor:applySmart',
  designEditorSaveAs: 'designEditor:saveAs',
  designEditorImportSwatches: 'designEditor:importSwatches',
  designEditorAddIcc: 'designEditor:addIcc',
  designEditorConvertPalette: 'designEditor:convertPalette',
  designEditorClose: 'designEditor:close',
  fileImportAdobe: 'files:importAdobe',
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
  fileChooseImport: 'files:chooseImport',
  fileImportExternal: 'files:importExternal',
  fileThumbDataUrl: 'files:thumbDataUrl',
  fileThumbSmall: 'files:thumbSmall',
  /** 选片台获取原图协议地址，RAW 使用快速预览。 */
  filePreview: 'files:previewDataUrl',
  /** 用 PS / LR / 系统默认程序打开 RAW（JPG 自动找同名 RAW）。 */
  fileOpenRaw: 'files:openRaw',
  /** 修改单张照片的拍摄场次（sessionId=null 表示取消归组）。 */
  fileSetSession: 'files:setSession',
  imageThumb: 'files:imageThumb',
  designThumb: 'files:designThumb',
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
  deliveryHistory: 'export:deliveryHistory',
  deliveryMarkSent: 'export:deliveryMarkSent',
  deliveryOpenArchive: 'export:deliveryOpenArchive',
  deliveryCopySource: 'export:deliveryCopySource',
  /** 项目包：导出整个项目为 zip / 把拖入的项目包 zip 导入为项目。 */
  projectPackageExport: 'projectPackage:export',
  projectPackageImport: 'projectPackage:import',
  /** 摄影版一键导出：预览图 / 交付图 / 清单。 */
  photoExportRun: 'photoExport:run',
  photoExportChooseDir: 'photoExport:chooseDir',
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
  // 摄影：场次 / 图片分析
  sessionList: 'sessions:list',
  /** 按目录 + EXIF 时间重建场次（扫描后自动调用，也可手动触发）。 */
  sessionRebuild: 'sessions:rebuild',
  sessionUpdate: 'sessions:update',
  /** 按需解析 EXIF / pHash / 质量分（单文件或整个项目）。 */
  photoAnalyze: 'photo:analyze',
  /** 拍摄参数统计：焦段 / 光圈 / 机身 / 镜头。 */
  photoStats: 'photo:stats',
  // 摄影：选片
  retouchStage:'files:retouchStage',
  fileSetPicks: 'files:setPicks',
  fileBulkPicks: 'files:bulkPicks',
  /** 选片台一次性取数：照片 + 场次 + 三轨 + 项目配置 + 批次。 */
  pickerData: 'picker:data',
  pickConfigSave: 'picker:saveConfig',
  pickExportPackage: 'pick:exportPackage',
  pickChooseExportPath: 'pick:chooseExportPath',
  pickChooseImport: 'pick:chooseImport',
  pickImportPreview: 'pick:importPreview',
  pickImportApply: 'pick:importApply',
  pickRoundList: 'pick:roundList',
  pickUndoImport: 'pick:undoImport',
  // 自动更新
  updateCheck: 'update:check',
  updateOpen: 'update:open',
  updateSkip: 'update:skip',
  /** 下载当前版本对应的安装包到临时目录。 */
  updateDownload: 'update:download',
  // 本机 MCP 只读查询
  mcpStatus: 'mcp:status',
  mcpRotateToken: 'mcp:rotateToken',
  /** 启动已下载的安装包并退出软件。 */
  updateInstall: 'update:install',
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
  appLongTask: 'app:longTask',
  appSetStorage: 'app:setStorage'
} as const

export type Channel = (typeof CH)[keyof typeof CH]
