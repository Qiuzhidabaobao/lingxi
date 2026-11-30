// 渲染进程的类型化 IPC 客户端。
// 子代理的功能组件统一通过 window.api / 本文件调用主进程，不要自行拼通道字符串。
import {
  CH,
  type IpcResult,
  type Project,
  type ProjectStats,
  type Category,
  type Label,
  type ProjectFile,
  type FileVersion,
  type AiParseResult,
  type ExportOptions,
  type ExportResult,
  type ProjectProperties,
  type GitHubFileEntry,
  type GitHubSearchResult,
  type ThumbResult,
  type FileCopyMode,
  type Quotation,
  type StorageInfo
} from '@shared/types'

// IPC 边界本身是动态的，这里统一视为 any 以适配各方法声明的 IpcResult<T> 返回类型。
const invoke = window.api.invoke as (channel: string, ...args: unknown[]) => Promise<any>

export const api = {
  projects: {
    list: (): Promise<IpcResult<Project[]>> => invoke(CH.projectList),
    get: (id: string): Promise<IpcResult<Project>> => invoke(CH.projectGet, { id }),
    create: (input: {
      name: string
      rootPath: string
      description?: string
    }): Promise<IpcResult<Project>> => invoke(CH.projectCreate, input),
    update: (id: string, patch: Partial<Project>): Promise<IpcResult<Project>> =>
      invoke(CH.projectUpdate, { id, patch }),
    remove: (id: string): Promise<IpcResult<null>> => invoke(CH.projectRemove, { id }),
    stats: (id: string): Promise<IpcResult<ProjectStats>> => invoke(CH.projectStats, { id }),
    scan: (id: string): Promise<IpcResult<ProjectStats>> => invoke(CH.projectScan, { id })
  },
  categories: {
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
    setLabels: (id: string, labelIds: string[]): Promise<IpcResult<ProjectFile>> =>
      invoke(CH.fileSetLabels, { id, labelIds }),
    setCategory: (id: string, categoryId: string | null): Promise<IpcResult<ProjectFile>> =>
      invoke(CH.fileSetCategory, { id, categoryId }),
    createVersion: (id: string, note?: string): Promise<IpcResult<FileVersion>> =>
      invoke(CH.fileCreateVersion, { id, note }),
    listVersions: (id: string): Promise<IpcResult<FileVersion[]>> =>
      invoke(CH.fileListVersions, { id }),
    restoreVersion: (fileId: string, versionId: string): Promise<IpcResult<ProjectFile>> =>
      invoke(CH.fileRestoreVersion, { fileId, versionId }),
    reveal: (id: string): Promise<IpcResult<null>> => invoke(CH.fileReveal, { id }),
    open: (id: string): Promise<IpcResult<null>> => invoke(CH.fileOpen, { id }),
    copy: (id: string, mode: FileCopyMode): Promise<IpcResult<ProjectFile>> =>
      invoke(CH.fileCopy, { id, mode }),
    thumbDataUrl: (id: string): Promise<IpcResult<{ dataUrl: string }>> =>
      invoke(CH.fileThumbDataUrl, { id }),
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
      invoke(CH.aiPreviewPs, { id })
  },
  export: {
    run: (options: ExportOptions): Promise<IpcResult<ExportResult>> =>
      invoke(CH.exportRun, options),
    chooseDir: (): Promise<IpcResult<string | null>> => invoke(CH.exportChooseDir)
  },
  quotation: {
    list: (projectId: string): Promise<IpcResult<Quotation[]>> =>
      invoke(CH.quotationList, { projectId }),
    save: (quotation: Quotation): Promise<IpcResult<Quotation>> =>
      invoke(CH.quotationSave, { quotation }),
    remove: (id: string): Promise<IpcResult<null>> => invoke(CH.quotationRemove, { id }),
    export: (id: string): Promise<IpcResult<{ path: string } | null>> =>
      invoke(CH.quotationExport, { id })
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
  common: {
    openFolder: (): Promise<IpcResult<string | null>> => invoke(CH.dialogOpenFolder),
    openFile: (filters?: unknown[]): Promise<IpcResult<string | null>> =>
      invoke(CH.dialogOpenFile, filters),
    paths: (): Promise<IpcResult<{ userData: string; dataDir: string }>> => invoke(CH.appPaths),
    openPath: (p: string): Promise<IpcResult<string>> => invoke('shell:openPath', p),
    openLogs: (): Promise<IpcResult<null>> => invoke(CH.appOpenLogs)
  },
  storage: {
    get: (): Promise<IpcResult<StorageInfo>> => invoke(CH.appGetStorage),
    choose: (): Promise<IpcResult<string | null>> => invoke(CH.appChooseStorage),
    set: (dir: string): Promise<IpcResult<StorageInfo>> => invoke(CH.appSetStorage, { dir })
  }
}
