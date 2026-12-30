// 2026-12-01 · 0.29.0 增加客户对账的类型化接口。
// 2026-12-01 · 0.28.2 补充 0.28.2 版本确认和导出信息。
// 渲染进程的类型化 IPC 客户端。
// 子代理的功能组件统一通过 window.api / 本文件调用主进程，不要自行拼通道字符串。
import type { EditorEdit, EditorResource, EditorSessionView } from '@shared/designEditor'
import {
  CH,
  type IpcResult,
  type Project,
  type ProjectStats,
  type Category,
  type CategoryMode,
  type CategoryPlan,
  type Label,
  type ProjectFile,
  type FileVersion,
  type AiParseResult,
  type AiPreviewCheck,
  type ProjectLinkIndex,
  type FileDeleteBlocked,
  type ExportOptions,
  type ExportResult,
  type DeliveryBatch,
  type ProjectPackageExportOptions,
  type ProjectPackageExportResult,
  type ProjectPackageImportResult,
  type ProjectProperties,
  type GitHubFileEntry,
  type GitHubSearchResult,
  type ThumbResult,
  type PhotoPreviewResult,
  type RawOpenResult,
  type PhotoExportOptions,
  type PhotoExportResult,
  type FileCopyMode,
  type Quotation,
  type QuotationExportOptions,
  type QuotationExportResult,
  type FileGroup,
  type AppSettings,
  type CacheStats,
  type CacheCleanResult,
  type AutoCleanResult,
  type ProjectDirectory,
  type StorageInfo,
  type CanvasBoard,
  type CanvasAsset,
  type ScreenshotSource,
  type ScreenshotResult,
  type BrandLibrary,
  type BrandAsset,
  type BrandAssetKind,
  type BrandReference,
  type BrandReferencesResult,
  type BrandLogoCandidate,
  type AlwaysOnTopState,
  type ExternalImportResult,
  type AppAboutInfo,
  type PhotoSession,
  type PickProjectConfig,
  type PickStatus,
  type PickerData,
  type PickPackageExportOptions,
  type PickPackageExportResult,
  type PickImportPreview,
  type PickImportApplyOptions,
  type PickImportApplyResult,
  type PickRoundRecord,
  type PhotoStats,
  type UpdateInfo,
  type UpdateDownloadResult,
  type McpStatus
} from '@shared/types'
import type { Industry } from '@shared/industry'

import type {
  AccountingData, CustomerOrder, CustomerStatement, OrderLineUpdate,
  QuoteConfirmation, ReceiptInput, StatementQuery
} from '@shared/accounting'

// IPC 边界本身是动态的，这里统一视为 any 以适配各方法声明的 IpcResult<T> 返回类型。
const invoke = window.api.invoke as (channel: string, ...args: unknown[]) => Promise<any>

// 扫描期间的写入需要在本轮结束后再检查，不能让「正在扫描」丢掉最后一次变化。
const scans = new Map<string, Promise<IpcResult<ProjectStats>>>()
async function scanProject(id: string, automatic = false): Promise<IpcResult<ProjectStats>> {
  const previous = scans.get(id)
  const pending = Promise.resolve(previous).catch(() => undefined)
    .then(() => invoke(CH.projectScan, { id, automatic }))
  scans.set(id, pending)
  try {
    return await pending
  } finally {
    if (scans.get(id) === pending) scans.delete(id)
  }
}

export const api = {
  designEditor: {
    launchStudio: (id:string,order?:string[],from?:'library'):Promise<IpcResult<void>> => invoke(CH.designEditorLaunchStudio,id,order,from),
    choose: (projectId?:string): Promise<IpcResult<{name:string; session:EditorSessionView; entry?:ProjectFile}|null>> => invoke(CH.designEditorChoose,projectId),
    image: (id:string,versionId:string): Promise<IpcResult<Uint8Array>> => invoke(CH.designVersionImage,id,versionId),
    open: (id:string,versionId?:string): Promise<IpcResult<EditorSessionView>> => invoke(CH.designEditorOpen,id,versionId),
    edit: (id:string, rev:number, change:EditorEdit): Promise<IpcResult<EditorSessionView>> =>
      invoke(CH.designEditorEdit,id,rev,change),
    history: (id:string, rev:number, redo:boolean): Promise<IpcResult<EditorSessionView>> =>
      invoke(CH.designEditorHistory,id,rev,redo),
    pixels: (id:string, layer:string, resource:EditorResource): Promise<IpcResult<Uint8Array>> =>
      invoke(CH.designEditorReadPixels,id,layer,resource),
    save: (id:string, rev:number): Promise<IpcResult<{path:string; session:EditorSessionView}|null>> =>
      invoke(CH.designEditorSaveAs,id,rev),
    close: (id:string): Promise<IpcResult<null>> => invoke(CH.designEditorClose,id)
  },
  artboard: {
    save: (name:string,format:'png'|'lxart',bytes:Uint8Array):Promise<IpcResult<boolean>> =>
      invoke(CH.artboardSave, name, format, bytes),
    window: (action:'minimize'|'maximize'):Promise<void> => invoke(CH.artboardWindow,action)
  },
  projects: {
    list: (): Promise<IpcResult<Project[]>> => invoke(CH.projectList),
    get: (id: string): Promise<IpcResult<Project>> => invoke(CH.projectGet, { id }),
    create: (input: {
      name: string
      /** 留空时主进程会弹窗询问创建位置，并按项目名称自动建文件夹。 */
      rootPath?: string
      description?: string
      /** 新建目录时默认补建行业标准文件夹，绑定已有目录时默认不补建。 */
      createFolders?: boolean
      /** 项目所属行业；缺省取设置里的 defaultIndustry（再缺省 brand）。 */
      industry?: Industry
    }): Promise<IpcResult<Project | null>> => invoke(CH.projectCreate, input),
    update: (id: string, patch: Partial<Project>): Promise<IpcResult<Project>> =>
      invoke(CH.projectUpdate, { id, patch }),
    /** 删除项目；deleteFiles=true 时同时把项目文件夹移入系统回收站。 */
    remove: (id: string, options?: { deleteFiles?: boolean }): Promise<IpcResult<null>> =>
      invoke(CH.projectRemove, { id, deleteFiles: options?.deleteFiles === true }),
    stats: (id: string): Promise<IpcResult<ProjectStats>> => invoke(CH.projectStats, { id }),
    scan: scanProject,
    watch: (id: string, enabled: boolean): Promise<IpcResult<null>> => invoke(CH.projectWatch, { id, enabled })
  },
  categories: {
    plan: (projectId: string, mode?: CategoryMode, apply = false): Promise<IpcResult<CategoryPlan>> =>
      invoke(CH.categoryPlan, { projectId, mode, apply }),
    list: (projectId: string): Promise<IpcResult<Category[]>> =>
      invoke(CH.categoryList, { projectId }),
    create: (input: {
      projectId: string
      name: string
      parentId: string | null
    }): Promise<IpcResult<Category>> => invoke(CH.categoryCreate, input),
    update: (id: string, patch: Partial<Category>): Promise<IpcResult<Category>> =>
      invoke(CH.categoryUpdate, { id, patch }),
    remove: (id: string): Promise<IpcResult<null>> => invoke(CH.categoryRemove, { id })
  },
  groups: {
    list: (projectId: string): Promise<IpcResult<FileGroup[]>> =>
      invoke(CH.groupList, { projectId }),
    create: (input: {
      projectId: string
      name: string
      note?: string
      fileIds?: string[]
    }): Promise<IpcResult<FileGroup>> => invoke(CH.groupCreate, input),
    update: (
      id: string,
      patch: Partial<Pick<FileGroup, 'name' | 'note'>>
    ): Promise<IpcResult<FileGroup>> => invoke(CH.groupUpdate, { id, patch }),
    remove: (id: string): Promise<IpcResult<null>> => invoke(CH.groupRemove, { id }),
    setFiles: (id: string, fileIds: string[]): Promise<IpcResult<FileGroup>> =>
      invoke(CH.groupSetFiles, { id, fileIds }),
    addFiles: (id: string, fileIds: string[]): Promise<IpcResult<FileGroup>> =>
      invoke(CH.groupAddFiles, { id, fileIds }),
    removeFile: (id: string, fileId: string): Promise<IpcResult<FileGroup>> =>
      invoke(CH.groupRemoveFile, { id, fileId })
  },
  labels: {
    list: (): Promise<IpcResult<Label[]>> => invoke(CH.labelList),
    create: (input: {
      name: string
      color: string
      description?: string
    }): Promise<IpcResult<Label>> => invoke(CH.labelCreate, input),
    update: (id: string, patch: Partial<Label>): Promise<IpcResult<Label>> =>
      invoke(CH.labelUpdate, { id, patch }),
    remove: (id: string): Promise<IpcResult<null>> => invoke(CH.labelRemove, { id }),
    resetDefaults: (): Promise<IpcResult<Label[]>> => invoke(CH.labelResetDefaults)
  },
  files: {
    list: (q: {
      projectId: string
      categoryId?: string | null
      labelId?: string | null
      search?: string
    }): Promise<IpcResult<ProjectFile[]>> => invoke(CH.fileList, q),
    get: (id: string): Promise<IpcResult<ProjectFile>> => invoke(CH.fileGet, { id }),
    update: (id: string, patch: Partial<ProjectFile>): Promise<IpcResult<ProjectFile>> =>
      invoke(CH.fileUpdate, { id, patch }),
    setLabels: (id: string, labelIds: string[], confirmFinal = false): Promise<IpcResult<ProjectFile>> =>
      invoke(CH.fileSetLabels, { id, labelIds, confirmFinal }),
    setCategory: (id: string, categoryId: string | null): Promise<IpcResult<ProjectFile>> =>
      invoke(CH.fileSetCategory, { id, categoryId }),
    /** 一次设置多个分类（一个文件可属于多个分类）。 */
    setCategories: (id: string, categoryIds: string[]): Promise<IpcResult<ProjectFile>> =>
      invoke(CH.fileSetCategories, { id, categoryIds }),
    createVersion: (id: string, note?: string): Promise<IpcResult<FileVersion>> =>
      invoke(CH.fileCreateVersion, { id, note }),
    listVersions: (id: string): Promise<IpcResult<FileVersion[]>> =>
      invoke(CH.fileListVersions, { id }),
    restoreVersion: (fileId: string, versionId: string): Promise<IpcResult<ProjectFile>> =>
      invoke(CH.fileRestoreVersion, { fileId, versionId }),
    reveal: (id: string): Promise<IpcResult<null>> => invoke(CH.fileReveal, { id }),
    open: async (id: string): Promise<IpcResult<null>> => {
      const result: IpcResult<{ editorFile: ProjectFile } | null> = await invoke(CH.fileOpen, { id })
      if (result.ok && result.data?.editorFile) {
        window.dispatchEvent(new CustomEvent('lingxi:open-editor', { detail: result.data.editorFile }))
      }
      return { ...result, data: null }
    },
    importAdobe: (id: string): Promise<IpcResult<string | null>> => invoke(CH.fileImportAdobe, { id }),
    copy: (id: string, mode: FileCopyMode): Promise<IpcResult<ProjectFile>> =>
      invoke(CH.fileCopy, { id, mode }),
    /** 重命名磁盘文件（只改文件名，不移动目录）。 */
    rename: (id: string, name: string): Promise<IpcResult<ProjectFile>> =>
      invoke(CH.fileRename, { id, name }),
    /** 移动文件到项目目录内的另一个文件夹；不传 targetDir 时由主进程弹出目录选择。 */
    move: (id: string, targetDir?: string): Promise<IpcResult<ProjectFile | null>> =>
      invoke(CH.fileMove, { id, targetDir }),
    /**
     * 删除文件（移入回收站）并清理索引 / 版本记录 / 缩略图。
     * 被 .ai 链接引用且未传 force=true 时返回 ok=false，data.usages 列出使用方。
     */
    remove: (id: string, force = false): Promise<IpcResult<FileDeleteBlocked | null>> =>
      invoke(CH.fileDelete, { id, force }),
    /** remove 的语义化别名；参数与返回完全一致。 */
    delete: (id: string, force = false): Promise<IpcResult<FileDeleteBlocked | null>> =>
      invoke(CH.fileDelete, { id, force }),
    /** 把项目外链接的源文件复制到 <项目根>/链接图（只复制，不改 .ai 链接）；返回相对项目根的路径。 */
    copyExternal: (
      projectId: string,
      path: string
    ): Promise<IpcResult<{ relativePath: string }>> =>
      invoke(CH.filesCopyExternal, { projectId, path }),
    /** 项目目录索引（含空文件夹），用于文件库的文件夹视图 / 列表视图。 */
    dirs: (projectId: string): Promise<IpcResult<ProjectDirectory[]>> =>
      invoke(CH.fileDirs, { projectId }),
    /** 在资源管理器中打开项目根目录。 */
    openProjectDir: (projectId: string): Promise<IpcResult<null>> =>
      invoke(CH.fileOpenProjectDir, { projectId }),
    chooseImport: (kind: 'files' | 'folders'): Promise<IpcResult<string[]>> =>
      invoke(CH.fileChooseImport, kind),
    /** 复制外部文件和文件夹，完成扫描后返回汇总。 */
    importExternal: (
      projectId: string,
      filePaths: string[]
    ): Promise<IpcResult<ExternalImportResult>> =>
      invoke(CH.fileImportExternal, { projectId, filePaths }),
    thumbDataUrl: (id: string): Promise<IpcResult<{ dataUrl: string }>> =>
      invoke(CH.fileThumbDataUrl, { id }),
    /** 小尺寸缩略图（默认 120px 宽）：供报价单等密集图片列表使用，dataUrl 很小。 */
    thumbSmall: (id: string, size?: number): Promise<IpcResult<{ dataUrl: string }>> =>
      invoke(CH.fileThumbSmall, { id, size }),
    /** 选片台直接读取原图。RAW 使用快速预览。 */
    preview: (id: string): Promise<IpcResult<PhotoPreviewResult>> =>
      invoke(CH.filePreview, { id }),
    /** 用 PS / LR / 系统默认程序打开 RAW；JPG 会自动找同目录同名 RAW。 */
    openRaw: (
      id: string,
      app?: 'ask' | 'photoshop' | 'lightroom' | 'default'
    ): Promise<IpcResult<RawOpenResult>> => invoke(CH.fileOpenRaw, { id, app }),
    /** 修改单张照片的拍摄场次；sessionId=null 表示取消归组。 */
    setSession: (id: string, sessionId: string | null): Promise<IpcResult<ProjectFile>> =>
      invoke(CH.fileSetSession, { id, sessionId }),
    designThumb: (id: string, checkOnly = false): Promise<IpcResult<import('@shared/types').DesignThumb>> =>
      invoke(CH.designThumb, { id, checkOnly }),
    imageThumb: (id: string): Promise<IpcResult<ThumbResult>> => invoke(CH.imageThumb, { id })
  },
  ai: {
    parse: (id: string): Promise<IpcResult<AiParseResult>> => invoke(CH.aiParse, { id }),
    readBytes: (id: string): Promise<IpcResult<{ bytes: Uint8Array; ext: string }>> =>
      invoke(CH.aiReadBytes, { id }),
    saveThumbnail: (
      id: string,
      dataUrl: string
    ): Promise<IpcResult<{ thumbnailPath: string }>> =>
      invoke(CH.aiSaveThumbnail, { id, dataUrl }),
    previewPs: (
      id: string
    ): Promise<IpcResult<{ dataUrl: string; width: number; height: number }>> =>
      invoke(CH.aiPreviewPs, { id }),
    /** 文件内嵌的 XMP 缩略图（base64 JPEG，纯 JS 解码，不依赖 Ghostscript）。 */
    xmpThumbnail: (
      id: string
    ): Promise<IpcResult<{ dataUrl: string; width: number; height: number; format: string }>> =>
      invoke(CH.aiXmpThumbnail, { id }),
    /** 落盘 .ai 第一页判定结果（占位页检测），并清掉占位页生成的旧缩略图。 */
    setPreviewCheck: (
      id: string,
      check: AiPreviewCheck,
      mtime: number
    ): Promise<IpcResult<null>> => invoke(CH.aiSetPreviewCheck, { id, check, mtime }),
    /**
     * 项目级链接图索引：所有 .ai 引用了哪些文件（项目内按 fileId 聚合，项目外单独列出）。
     * refresh=true 跳过整表内存缓存重新聚合；单份 .ai 仍按 mtime 决定是否重新解析。
     */
    linkIndex: (projectId: string, refresh = false): Promise<IpcResult<ProjectLinkIndex>> =>
      invoke(CH.aiLinkIndex, { projectId, refresh })
  },
  export: {
    run: (options: ExportOptions): Promise<IpcResult<ExportResult>> =>
      invoke(CH.exportRun, options),
    chooseDir: (): Promise<IpcResult<string | null>> => invoke(CH.exportChooseDir),
    deliveryHistory: (projectId: string): Promise<IpcResult<DeliveryBatch[]>> =>
      invoke(CH.deliveryHistory, { projectId }),
    markDeliverySent: (projectId: string, id: string): Promise<IpcResult<DeliveryBatch>> =>
      invoke(CH.deliveryMarkSent, { projectId, id }),
    openDeliveryArchive: (projectId: string, id: string): Promise<IpcResult<null>> =>
      invoke(CH.deliveryOpenArchive, { projectId, id }),
    copyDeliverySource: (projectId: string, id: string, fileId: string): Promise<IpcResult<string | null>> =>
      invoke(CH.deliveryCopySource, { projectId, id, fileId })
  },
  projectPackage: {
    /** 导出整个项目为 zip；targetPath 缺省时主进程弹保存对话框。 */
    export: (
      options: ProjectPackageExportOptions
    ): Promise<IpcResult<ProjectPackageExportResult>> =>
      invoke(CH.projectPackageExport, options),
    /** 导入拖入的项目包 zip；isPackage=false 表示普通 zip，调用方按普通文件处理。 */
    import: (zipPath: string): Promise<IpcResult<ProjectPackageImportResult>> =>
      invoke(CH.projectPackageImport, { zipPath })
  },
  photoExport: {
    run: (options: PhotoExportOptions): Promise<IpcResult<PhotoExportResult>> =>
      invoke(CH.photoExportRun, options),
    chooseDir: (): Promise<IpcResult<string | null>> => invoke(CH.photoExportChooseDir)
  },
  quotation: {
    list: (projectId: string): Promise<IpcResult<Quotation[]>> =>
      invoke(CH.quotationList, { projectId }),
    save: (quotation: Quotation): Promise<IpcResult<Quotation>> =>
      invoke(CH.quotationSave, { quotation }),
    remove: (id: string): Promise<IpcResult<null>> => invoke(CH.quotationRemove, { id }),
    export: (
      options: QuotationExportOptions
    ): Promise<IpcResult<QuotationExportResult | null>> => invoke(CH.quotationExport, options)
  },
  accounting: {
    list: (): Promise<IpcResult<AccountingData>> => invoke(CH.accountingList),
    confirm: (args: QuoteConfirmation): Promise<IpcResult<CustomerOrder>> => invoke(CH.accountingConfirm, args),
    updateLine: (args: OrderLineUpdate): Promise<IpcResult<CustomerOrder>> => invoke(CH.accountingUpdateLine, args),
    addReceipt: (args: ReceiptInput): Promise<IpcResult<CustomerOrder>> => invoke(CH.accountingAddReceipt, args),
    reverseReceipt: (orderId: string, receiptId: string): Promise<IpcResult<CustomerOrder>> =>
      invoke(CH.accountingReverseReceipt, { orderId, receiptId }),
    statement: (args: StatementQuery): Promise<IpcResult<CustomerStatement>> => invoke(CH.accountingStatement, args),
    exportStatement: (args: StatementQuery): Promise<IpcResult<string | null>> =>
      invoke(CH.accountingExportStatement, args)
  },
  properties: {
    get: (projectId: string): Promise<IpcResult<ProjectProperties>> =>
      invoke(CH.propGet, { projectId }),
    save: (projectId: string, props: ProjectProperties): Promise<IpcResult<ProjectProperties>> =>
      invoke(CH.propSave, { projectId, props }),
    path: (projectId: string): Promise<IpcResult<string>> => invoke(CH.propPath, { projectId }),
    openFile: (projectId: string): Promise<IpcResult<null>> =>
      invoke(CH.propOpenFile, { projectId })
  },
  github: {
    search: (query: string, kind: 'repos' | 'code'): Promise<IpcResult<GitHubSearchResult[]>> =>
      invoke(CH.githubSearch, { query, kind }),
    contents: (
      owner: string,
      repo: string,
      path?: string
    ): Promise<IpcResult<GitHubFileEntry[]>> => invoke(CH.githubContents, { owner, repo, path }),
    download: (input: {
      projectId: string
      owner: string
      repo: string
      path: string
      name: string
    }): Promise<IpcResult<{ relativePath: string }>> => invoke(CH.githubDownload, input)
  },
  canvas: {
    load: (projectId: string): Promise<IpcResult<CanvasBoard>> =>
      invoke(CH.canvasLoad, { projectId }),
    save: (projectId: string, board: CanvasBoard): Promise<IpcResult<null>> =>
      invoke(CH.canvasSave, { projectId, board }),
    chooseFiles: (): Promise<IpcResult<string[]>> => invoke(CH.canvasChooseFiles),
    importFiles: (projectId: string, filePaths: string[]): Promise<IpcResult<CanvasAsset[]>> =>
      invoke(CH.canvasImportFiles, { projectId, filePaths }),
    importDataUrl: (
      projectId: string,
      dataUrl: string,
      name?: string
    ): Promise<IpcResult<CanvasAsset>> =>
      invoke(CH.canvasImportDataUrl, { projectId, dataUrl, name }),
    captureScreen: (): Promise<
      IpcResult<{ dataUrl: string; width: number; height: number }>
    > => invoke(CH.canvasCaptureScreen),
    clipboardImage: (): Promise<IpcResult<{ dataUrl: string } | null>> =>
      invoke(CH.canvasClipboardImage),
    openAsset: (projectId: string, assetId: string): Promise<IpcResult<null>> =>
      invoke(CH.canvasOpenAsset, { projectId, assetId })
  },
  screenshot: {
    /** 打开截图覆盖层；全局快捷键也走同一个主进程入口。 */
    take: (): Promise<IpcResult<null>> => invoke(CH.screenshotTake),
    /** 覆盖层加载后主动拉取屏幕原图，避免事件早于 React 订阅。 */
    ready: (): Promise<IpcResult<ScreenshotSource>> => invoke(CH.screenshotReady),
    complete: (input: ScreenshotResult): Promise<IpcResult<null>> =>
      invoke(CH.screenshotComplete, input),
    cancel: (): Promise<IpcResult<null>> => invoke(CH.screenshotCancel)
  },
  shortcuts: {
    /** 设置页录制期间临时注销系统级截图键。 */
    setCapture: (active: boolean): Promise<IpcResult<null>> =>
      invoke(CH.shortcutCapture, { active })
  },
  brand: {
    list: (): Promise<IpcResult<BrandLibrary>> => invoke(CH.brandList),
    discoverLogos: (projectId?: string): Promise<IpcResult<BrandLogoCandidate[]>> =>
      invoke(CH.brandDiscoverLogos, { projectId }),
    importLogo: (input: {
      fileId?: string
      filePath?: string
      name?: string
    }): Promise<IpcResult<BrandAsset>> => invoke(CH.brandImportLogo, input),
    create: (input: {
      kind: BrandAssetKind
      name: string
      description?: string
      filePath?: string
      colorValue?: string
      fontName?: string
    }): Promise<IpcResult<BrandAsset>> => invoke(CH.brandCreate, input),
    addVersion: (input: {
      assetId: string
      filePath?: string
      colorValue?: string
      fontName?: string
      note?: string
    }): Promise<IpcResult<BrandAsset>> => invoke(CH.brandAddVersion, input),
    update: (
      assetId: string,
      patch: { name?: string; description?: string }
    ): Promise<IpcResult<BrandAsset>> => invoke(CH.brandUpdate, { assetId, patch }),
    remove: (assetId: string): Promise<IpcResult<null>> => invoke(CH.brandRemove, { assetId }),
    reference: (
      projectId: string,
      assetId: string,
      label?: string
    ): Promise<IpcResult<BrandReference>> =>
      invoke(CH.brandReference, { projectId, assetId, label }),
    unreference: (id: string): Promise<IpcResult<null>> => invoke(CH.brandUnreference, { id }),
    references: (projectId: string): Promise<IpcResult<BrandReferencesResult>> =>
      invoke(CH.brandReferences, { projectId }),
    syncReference: (id: string): Promise<IpcResult<BrandReference>> =>
      invoke(CH.brandSyncReference, { id }),
    exportPdf: (
      projectId?: string
    ): Promise<IpcResult<{ path?: string; canceled?: boolean }>> =>
      invoke(CH.brandExportPdf, { projectId }),
    assetDataUrl: (
      assetId: string,
      version?: number
    ): Promise<IpcResult<{ dataUrl: string }>> =>
      invoke(CH.brandAssetDataUrl, { assetId, version })
  },
  // 主窗口置顶：只对当前窗口生效，画布退出时由渲染端关闭
  window: {
    getAlwaysOnTop: (): Promise<IpcResult<AlwaysOnTopState>> => invoke(CH.windowGetAlwaysOnTop),
    setAlwaysOnTop: (on: boolean): Promise<IpcResult<AlwaysOnTopState>> =>
      invoke(CH.windowSetAlwaysOnTop, { on })
  },
  common: {
    openFolder: (): Promise<IpcResult<string | null>> => invoke(CH.dialogOpenFolder),
    openFile: (filters?: unknown[]): Promise<IpcResult<string | null>> =>
      invoke(CH.dialogOpenFile, filters),
    paths: (): Promise<IpcResult<{ userData: string; dataDir: string }>> => invoke(CH.appPaths),
    about: (): Promise<IpcResult<AppAboutInfo>> => invoke(CH.appAbout),
    openPath: (p: string): Promise<IpcResult<string>> => invoke(CH.appOpenPath, p),
    openLogs: (): Promise<IpcResult<null>> => invoke(CH.appOpenLogs),
    getMyLogo: (): Promise<IpcResult<{ dataUrl: string } | null>> => invoke(CH.appGetMyLogo),
    uploadMyLogo: (): Promise<IpcResult<{ dataUrl: string } | null>> =>
      invoke(CH.appUploadMyLogo),
    clearMyLogo: (): Promise<IpcResult<null>> => invoke(CH.appClearMyLogo)
  },
  storage: {
    get: (): Promise<IpcResult<StorageInfo>> => invoke(CH.appGetStorage),
    choose: (): Promise<IpcResult<string | null>> => invoke(CH.appChooseStorage),
    set: (dir: string): Promise<IpcResult<StorageInfo>> => invoke(CH.appSetStorage, { dir })
  },
  settings: {
    get: (): Promise<IpcResult<AppSettings>> => invoke(CH.settingsGet),
    save: (patch: Partial<AppSettings>): Promise<IpcResult<AppSettings>> =>
      invoke(CH.settingsSave, { patch })
  },
  // 摄影：场次 / EXIF / 质量分析
  sessions: {
    list: (projectId: string): Promise<IpcResult<PhotoSession[]>> =>
      invoke(CH.sessionList, { projectId }),
    /** 按目录 + EXIF 时间重建场次（扫描后自动调用，也可手动触发）。 */
    rebuild: (projectId: string): Promise<IpcResult<PhotoSession[]>> =>
      invoke(CH.sessionRebuild, { projectId }),
    update: (
      id: string,
      patch: Partial<Pick<PhotoSession, 'name' | 'startAt' | 'endAt'>>
    ): Promise<IpcResult<PhotoSession>> => invoke(CH.sessionUpdate, { id, patch })
  },
  photo: {
    /** 解析 EXIF / pHash / 质量分；不传 fileIds 时处理整个项目（已是最新则跳过）。 */
    analyze: (
      projectId: string,
      fileIds?: string[],
      force?: boolean
    ): Promise<IpcResult<{ analyzed: number; skipped: number; failed: number }>> =>
      invoke(CH.photoAnalyze, { projectId, fileIds, force }),
    stats: (projectId: string): Promise<IpcResult<PhotoStats>> => invoke(CH.photoStats, { projectId })
  },
  // 摄影：选片台与选片包
  picker: {
    data: (projectId: string, sessionId?: string): Promise<IpcResult<PickerData>> =>
      invoke(CH.pickerData, { projectId, sessionId }),
    saveConfig: (projectId: string, config: PickProjectConfig): Promise<IpcResult<PickProjectConfig>> =>
      invoke(CH.pickConfigSave, { projectId, config }),
    /** 写本地轨；没有客户轨冲突时同步写终选。 */
    retouchStage:(projectId:string,id:string,stage:string):Promise<IpcResult<null>>=>invoke(CH.retouchStage,{projectId,id,stage}),
    setPick: (
      fileId: string,
      status: PickStatus,
      note?: string
    ): Promise<IpcResult<null>> => invoke(CH.fileSetPicks, { fileId, status, note }),
    bulkPick: (fileIds: string[], status: PickStatus): Promise<IpcResult<number>> =>
      invoke(CH.fileBulkPicks, { fileIds, status }),
    chooseExportPath: (defaultName?: string): Promise<IpcResult<string | null>> =>
      invoke(CH.pickChooseExportPath, { defaultName }),
    exportPackage: (
      options: PickPackageExportOptions
    ): Promise<IpcResult<PickPackageExportResult>> => invoke(CH.pickExportPackage, options),
    chooseImport: (): Promise<IpcResult<string | null>> => invoke(CH.pickChooseImport),
    /** 解析 zip / .lxpick / 目录，返回对账预览（不写库）。 */
    importPreview: (path: string): Promise<IpcResult<PickImportPreview>> =>
      invoke(CH.pickImportPreview, { path }),
    /** 人工确认后写入客户轨；可带裁决策略与逐条裁决。 */
    importApply: (
      options: PickImportApplyOptions
    ): Promise<IpcResult<PickImportApplyResult>> => invoke(CH.pickImportApply, options),
    rounds: (projectId: string): Promise<IpcResult<PickRoundRecord[]>> =>
      invoke(CH.pickRoundList, { projectId }),
    /** 撤销某次导入（恢复导入前的三轨数据）。 */
    undoImport: (roundId: string): Promise<IpcResult<PickRoundRecord>> =>
      invoke(CH.pickUndoImport, { roundId })
  },
  // 软件更新：启动时自动检查，也可手动检查
  update: {
    check: (force?: boolean): Promise<IpcResult<UpdateInfo>> => invoke(CH.updateCheck, { force }),
    /** 下载当前版本对应的安装包（进度通过 EVT.updateProgress 推送）。 */
    download: (version: string): Promise<IpcResult<UpdateDownloadResult>> =>
      invoke(CH.updateDownload, { version }),
    /** 启动已下载的安装包；调用后软件会退出。 */
    install: (): Promise<IpcResult<null>> => invoke(CH.updateInstall),
    open: (url?: string): Promise<IpcResult<null>> => invoke(CH.updateOpen, { url }),
    skip: (version: string): Promise<IpcResult<null>> => invoke(CH.updateSkip, { version })
  },
  mcp: {
    status: (): Promise<IpcResult<McpStatus>> => invoke(CH.mcpStatus),
    rotateToken: (): Promise<IpcResult<McpStatus>> => invoke(CH.mcpRotateToken)
  },
  cache: {
    stats: (): Promise<IpcResult<CacheStats>> => invoke(CH.cacheStats),
    clean: (options?: {
      thumbs?: boolean
      logs?: boolean
    }): Promise<IpcResult<CacheCleanResult>> => invoke(CH.cacheClean, options),
    /** 立即执行一次「长时间无操作项目的缩略图」自动清理。 */
    autoClean: (): Promise<IpcResult<AutoCleanResult>> => invoke(CH.cacheAutoClean)
  }
}
