// =====================================================================
// 设计文件管理系统 —— 共享类型与 IPC 契约
// 主进程(main) 与 渲染进程(renderer) 均从此文件导入类型与通道常量。
// 子代理实现的每个功能模块必须严格遵守此契约，不得自行改道。
// =====================================================================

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

export interface AiParseResult {
  linkedAssets: LinkedAsset[]
  fonts: string[]
  metadata: Record<string, string>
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
  snapshotPath: string // 快照文件绝对路径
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
  categoryId: string | null
  labelIds: string[]
  /** 文件负责人（可多人）。 */
  owners?: string[]
  currentVersionId: string | null
  versionCount: number
  isFinal: boolean // 是否已标注「定稿」
  size: number
  mtime: number
  thumbnailPath?: string // 缩略图绝对路径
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
  scanProgress: 'scan:progress'
} as const

// ---------------- 导出 ----------------
export interface ExportOptions {
  projectId: string
  includeLinkedImages: boolean
  includeFonts: boolean
  includeVersions: boolean
  includeTable: boolean // 是否按定稿生成清单表格（xlsx）
  targetDir?: string // 导出目标目录；缺省时弹出目录选择
}

export interface ExportResult {
  success: boolean
  targetDir: string
  zipPath?: string
  tablePath?: string
  exportedFiles: string[]
  missingAssets: string[]
  message?: string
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
  size: string // 尺寸
  unitPrice: number // 单价
  quantity: number // 数量
}

export interface Quotation {
  id: string
  projectId: string
  header: QuotationHeader
  rows: QuotationRow[]
  createdAt: number
  updatedAt: number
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
  fileCreateVersion: 'files:createVersion',
  fileListVersions: 'files:listVersions',
  fileRestoreVersion: 'files:restoreVersion',
  fileReveal: 'files:reveal',
  fileOpen: 'files:open',
  fileCopy: 'files:copy',
  fileThumbDataUrl: 'files:thumbDataUrl',
  imageThumb: 'files:imageThumb',
  // AI 解析
  aiParse: 'ai:parse',
  aiReadBytes: 'ai:readBytes',
  aiSaveThumbnail: 'ai:saveThumbnail',
  aiPreviewPs: 'ai:previewPs',
  // 导出
  exportRun: 'export:run',
  exportChooseDir: 'export:chooseDir',
  // 报价单
  quotationList: 'quotation:list',
  quotationSave: 'quotation:save',
  quotationRemove: 'quotation:remove',
  quotationExport: 'quotation:export',
  // 项目属性条
  propGet: 'properties:get',
  propSave: 'properties:save',
  propPath: 'properties:path',
  propOpenFile: 'properties:openFile',
  // GitHub
  githubSearch: 'github:search',
  githubContents: 'github:contents',
  githubDownload: 'github:download',
  // 通用
  dialogOpenFolder: 'dialog:openFolder',
  dialogOpenFile: 'dialog:openFile',
  appPaths: 'app:paths',
  appOpenLogs: 'app:openLogs',
  appGetStorage: 'app:getStorage',
  appChooseStorage: 'app:chooseStorage',
  appSetStorage: 'app:setStorage'
} as const

export type Channel = (typeof CH)[keyof typeof CH]
