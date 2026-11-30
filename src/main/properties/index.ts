// 项目属性条模块 —— IPC 注册 + 存档文件外部双向同步
// 存档文件位于项目源目录下的 .designfm/project.properties.json，
// 软件内编辑与外部编辑器编辑通过 chokidar 双向同步。
import { ipcMain, shell, BrowserWindow } from 'electron'
import { watch, type FSWatcher } from 'chokidar'
import { ensureDirSync, writeFileSync, readFileSync, existsSync } from 'fs-extra'
import { CH, type IpcResult, type Project, type ProjectProperties } from '@shared/types'
import { store } from '@/store'
import { projectMetaDir, projectPropertiesPath } from '@/util/paths'

/** 统一为正斜杠，规避 Windows 下 chokidar 返回路径分隔符差异。 */
const norm = (p: string): string => p.replace(/\\/g, '/')

/** 正在「自写」的存档文件路径集合：写完后短暂保留，抑制 chokidar 的自触发事件。 */
const selfWriting = new Set<string>()

/** 每个项目一个 watcher，key 为 projectId。 */
const watchers = new Map<string, FSWatcher>()

/** 生成默认属性：从 store 中取项目名，其余字段留空。 */
function defaultProps(projectId: string): ProjectProperties {
  const p = store.data.projects.find((x) => x.id === projectId)
  return {
    projectId,
    name: p ? p.name : '',
    leader: '',
    contact: '',
    members: [],
    custom: {}
  }
}

/** 容错归一化：把磁盘上的任意 JSON 规整为合法的 ProjectProperties。 */
function normalizeProps(raw: unknown, projectId: string, fallbackName: string): ProjectProperties {
  const d = defaultProps(projectId)
  if (!raw || typeof raw !== 'object') return d
  const o = raw as Record<string, unknown>
  const members = Array.isArray(o.members)
    ? o.members.filter((x): x is string => typeof x === 'string')
    : []
  const custom: Record<string, string> = {}
  if (o.custom && typeof o.custom === 'object') {
    for (const [k, v] of Object.entries(o.custom as Record<string, unknown>)) {
      if (typeof v === 'string') custom[k] = v
    }
  }
  return {
    projectId,
    name: typeof o.name === 'string' && o.name.trim() ? o.name : fallbackName || d.name,
    leader: typeof o.leader === 'string' ? o.leader : '',
    contact: typeof o.contact === 'string' ? o.contact : '',
    members,
    client: typeof o.client === 'string' && o.client ? o.client : undefined,
    deadline: typeof o.deadline === 'string' && o.deadline ? o.deadline : undefined,
    notes: typeof o.notes === 'string' && o.notes ? o.notes : undefined,
    custom
  }
}

/** 读取存档文件；文件缺失或损坏时回退到默认属性。 */
function readProps(rootPath: string, projectId: string): ProjectProperties {
  const p = store.data.projects.find((x) => x.id === projectId)
  const fallbackName = p ? p.name : ''
  try {
    const raw = JSON.parse(readFileSync(projectPropertiesPath(rootPath), 'utf-8'))
    return normalizeProps(raw, projectId, fallbackName)
  } catch {
    return defaultProps(projectId)
  }
}

/** 写盘存档文件，并在写前标记「自写」以抑制 watcher 的自触发通知。 */
function writeProps(rootPath: string, props: ProjectProperties): void {
  ensureDirSync(projectMetaDir(rootPath))
  const file = projectPropertiesPath(rootPath)
  selfWriting.add(norm(file))
  writeFileSync(file, JSON.stringify(props, null, 2), 'utf-8')
  // 写盘后延迟移除标记，覆盖 chokidar 异步触发的 change / add 事件。
  setTimeout(() => selfWriting.delete(norm(file)), 600)
}

/** 读取最新内容并通知渲染端。 */
function notifyChanged(projectId: string, rootPath: string): void {
  const props = readProps(rootPath, projectId)
  const win = BrowserWindow.getAllWindows()[0]
  win?.webContents.send('properties:changed', props)
}

/** 惰性确保某个项目已有 watcher 监听其存档文件。 */
function ensurePropertiesWatch(projectId: string, rootPath: string): void {
  if (watchers.has(projectId)) return
  // 先确保元数据目录存在，让 chokidar 精确监听该文件而非递归整个项目根目录。
  ensureDirSync(projectMetaDir(rootPath))
  const file = projectPropertiesPath(rootPath)
  const watcher = watch(file, { ignoreInitial: true, persistent: true })
  const onEvent = (p: string): void => {
    if (selfWriting.has(norm(p))) return
    notifyChanged(projectId, rootPath)
  }
  watcher.on('change', onEvent)
  watcher.on('add', onEvent)
  watchers.set(projectId, watcher)
}

/** 为指定项目建立外部编辑监听（新增项目时也可复用）。 */
function registerPropertiesWatch(project: Project): void {
  if (!project.id || !project.rootPath) return
  ensurePropertiesWatch(project.id, project.rootPath)
}

export function registerPropertiesIpc(): void {
  ipcMain.handle(
    CH.propGet,
    async (_e, args: { projectId?: string }): Promise<IpcResult<ProjectProperties>> => {
      try {
        const projectId = args?.projectId
        if (!projectId) return { ok: false, error: '缺少项目 ID' }
        const rootPath = store.getProjectRoot(projectId)
        if (!rootPath) return { ok: false, error: '项目不存在或已被删除' }
        ensurePropertiesWatch(projectId, rootPath)
        const file = projectPropertiesPath(rootPath)
        if (!existsSync(file)) {
          const d = defaultProps(projectId)
          writeProps(rootPath, d)
          return { ok: true, data: d }
        }
        return { ok: true, data: readProps(rootPath, projectId) }
      } catch (err) {
        return { ok: false, error: `读取项目属性失败：${(err as Error).message}` }
      }
    }
  )

  ipcMain.handle(
    CH.propSave,
    async (
      _e,
      args: { projectId?: string; props?: ProjectProperties }
    ): Promise<IpcResult<ProjectProperties>> => {
      try {
        const projectId = args?.projectId
        const props = args?.props
        if (!projectId) return { ok: false, error: '缺少项目 ID' }
        if (!props) return { ok: false, error: '缺少属性数据' }
        const rootPath = store.getProjectRoot(projectId)
        if (!rootPath) return { ok: false, error: '项目不存在或已被删除' }
        ensurePropertiesWatch(projectId, rootPath)
        const next: ProjectProperties = { ...props, projectId }
        writeProps(rootPath, next)
        return { ok: true, data: next }
      } catch (err) {
        return { ok: false, error: `保存项目属性失败：${(err as Error).message}` }
      }
    }
  )

  ipcMain.handle(
    CH.propPath,
    async (_e, args: { projectId?: string }): Promise<IpcResult<string>> => {
      try {
        const projectId = args?.projectId
        if (!projectId) return { ok: false, error: '缺少项目 ID' }
        const rootPath = store.getProjectRoot(projectId)
        if (!rootPath) return { ok: false, error: '项目不存在或已被删除' }
        return { ok: true, data: projectPropertiesPath(rootPath) }
      } catch (err) {
        return { ok: false, error: `获取属性存档路径失败：${(err as Error).message}` }
      }
    }
  )

  ipcMain.handle(
    CH.propOpenFile,
    async (_e, args: { projectId?: string }): Promise<IpcResult<null>> => {
      try {
        const projectId = args?.projectId
        if (!projectId) return { ok: false, error: '缺少项目 ID' }
        const rootPath = store.getProjectRoot(projectId)
        if (!rootPath) return { ok: false, error: '项目不存在或已被删除' }
        ensurePropertiesWatch(projectId, rootPath)
        const file = projectPropertiesPath(rootPath)
        if (!existsSync(file)) writeProps(rootPath, defaultProps(projectId))
        const errMsg = await shell.openPath(file)
        if (errMsg) return { ok: false, error: `打开存档文件失败：${errMsg}` }
        return { ok: true, data: null }
      } catch (err) {
        return { ok: false, error: `打开存档文件失败：${(err as Error).message}` }
      }
    }
  )

  // 模块加载时，为已存在项目建立外部编辑监听。
  for (const p of store.data.projects) registerPropertiesWatch(p)
}
