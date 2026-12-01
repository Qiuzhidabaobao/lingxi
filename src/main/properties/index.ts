// 2026-12-01 · 0.28.2 在文件访问入口校验具名路径与真实边界。
import { handleIpc } from '@/util/ipc'
// 项目属性条模块 —— IPC 注册 + 存档文件外部双向同步
// 存档文件位于项目源目录下的 .designfm/项目信息.txt（纯文本，一行一个字段），
// 软件内编辑与外部记事本编辑通过 chokidar 双向同步。
import { shell, BrowserWindow } from 'electron'
import { watch, type FSWatcher } from 'chokidar'
import { mkdirSync, lstatSync, writeFileSync, readFileSync, existsSync, renameSync, rmSync } from 'fs'
import { randomUUID } from 'crypto'
import { CH, type IpcResult, type ProjectProperties } from '@shared/types'
import { store } from '@/store'
import {
  projectMetaDir,
  projectPropertiesPath,
  legacyProjectPropertiesPath
} from '@/util/paths'
import { logError } from '@/util/logger'
import { isUnlinkedPath, isProjectRegularFile } from '@/util/security'

/** 旧版 JSON 和当前文本共用同一边界，只有首次写入可以创建元数据目录。 */
function safePropertyFile(rootPath: string, legacy = false, createDirectory = false): string {
  if (!isUnlinkedPath(rootPath, 'directory')) throw new Error('项目目录离线或包含目录联接')
  const directory = projectMetaDir(rootPath)
  if (!lstatSync(directory, { throwIfNoEntry: false }) && createDirectory) {
    mkdirSync(directory)
  }
  if (lstatSync(directory, { throwIfNoEntry: false }) && !isUnlinkedPath(directory, 'directory')) {
    throw new Error('项目属性目录必须是项目内的普通目录')
  }
  const file = legacy ? legacyProjectPropertiesPath(rootPath) : projectPropertiesPath(rootPath)
  if (lstatSync(file, { throwIfNoEntry: false }) && !isProjectRegularFile(rootPath, file)) {
    throw new Error('项目属性存档必须是项目内的普通文件')
  }
  return file
}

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

/** 参与人员分隔符：中文顿号、逗号、分号，兼容用户在记事本里手写。 */
const MEMBER_SPLIT = /[、,，;；]+/

/** 拆一行「键：值」：中英文冒号都支持，冒号前的键为空则忽略该行。 */
function splitPropLine(line: string): [string, string] | null {
  const idx = line.search(/[：:]/)
  if (idx <= 0) return null
  const key = line.slice(0, idx).trim()
  if (!key) return null
  return [key, line.slice(idx + 1).trim()]
}

/** 序列化成「项目信息.txt」：固定字段顺序，一行一个，换行统一用 CRLF 方便记事本。 */
function propsToText(props: ProjectProperties): string {
  const members = (props.members ?? []).map((m) => m.trim()).filter(Boolean)
  const lines: string[] = [
    '项目名：' + (props.name ?? ''),
    '总负责人：' + (props.leader ?? ''),
    '对接人：' + (props.contact ?? ''),
    '参与人员：' + members.join('、')
  ]
  if (props.client) lines.push('客户/品牌：' + props.client)
  if (props.deadline) lines.push('交付时间：' + props.deadline)
  if (props.notes) lines.push('备注：' + props.notes.replace(/\r?\n/g, ' '))
  // 其余键值按自定义字段原样写出，读回时仍进 custom
  for (const [key, value] of Object.entries(props.custom ?? {})) {
    if (!key.trim()) continue
    lines.push(`${key.trim()}：${(value ?? '').replace(/\r?\n/g, ' ')}`)
  }
  return lines.join('\r\n') + '\r\n'
}

/** 解析「项目信息.txt」：未知的键归入自定义字段，空行与 # 注释行跳过。 */
function textToProps(text: string, projectId: string, fallbackName: string): ProjectProperties {
  const props = defaultProps(projectId)
  props.name = fallbackName || props.name
  const custom: Record<string, string> = {}
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  for (const rawLine of normalized.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const pair = splitPropLine(line)
    if (!pair) continue
    const [key, value] = pair
    // 去掉空格与斜杠后再匹配，兼容「客户 / 品牌」这类写法
    const name = key.replace(/[\s/]/g, '')
    switch (name) {
      case '项目名':
      case 'name':
        if (value) props.name = value
        break
      case '总负责人':
      case 'leader':
        props.leader = value
        break
      case '对接人':
      case 'contact':
        props.contact = value
        break
      case '参与人员':
      case 'members':
        props.members = value
          .split(MEMBER_SPLIT)
          .map((item) => item.trim())
          .filter(Boolean)
        break
      case '客户品牌':
      case '客户':
      case '品牌':
      case 'client':
        props.client = value || undefined
        break
      case '交付时间':
      case 'deadline':
        props.deadline = value || undefined
        break
      case '备注':
      case 'notes':
        props.notes = value || undefined
        break
      default:
        custom[key] = value
    }
  }
  props.custom = custom
  return props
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

/** 读取「项目信息.txt」；文件缺失或损坏时回退到旧版 JSON，再回退默认属性。 */
function readProps(rootPath: string, projectId: string): ProjectProperties {
  const p = store.data.projects.find((x) => x.id === projectId)
  const fallbackName = p ? p.name : ''
  const file = safePropertyFile(rootPath)
  try {
    const text = readFileSync(file, 'utf-8')
    return textToProps(text, projectId, fallbackName)
  } catch {
    // 升级兼容：0.16.x 及更早版本把属性存在 project.properties.json 里
    const oldFile = safePropertyFile(rootPath, true)
    try {
      const legacy = readFileSync(oldFile, 'utf-8')
      return normalizeProps(JSON.parse(legacy), projectId, fallbackName)
    } catch {
      return defaultProps(projectId)
    }
  }
}

/** 写盘「项目信息.txt」，并在写前标记「自写」以抑制 watcher 的自触发通知。 */
function writeProps(rootPath: string, props: ProjectProperties): void {
  const file = safePropertyFile(rootPath, false, true)
  const temporary = `${file}.${randomUUID()}.tmp`
  selfWriting.add(norm(file))
  try {
    writeFileSync(temporary, propsToText(props), { encoding: 'utf8', flag: 'wx' })
    renameSync(temporary, safePropertyFile(rootPath))
  } finally {
    if (isProjectRegularFile(rootPath, temporary)) rmSync(temporary, { force: true })
    setTimeout(() => selfWriting.delete(norm(file)), 600)
  }
}

/** 读取最新内容并通知渲染端。 */
function notifyChanged(projectId: string, rootPath: string): void {
  try {
    const props = readProps(rootPath, projectId)
    BrowserWindow.getAllWindows()[0]?.webContents.send('properties:changed', props)
  } catch (err) {
    closePropertiesWatch(projectId)
    logError('读取外部项目属性失败，已关闭监听', { projectId, error: err })
  }
}

/** 惰性确保某个项目已有 watcher 监听其存档文件。 */
function ensurePropertiesWatch(projectId: string, rootPath: string): void {
  if (watchers.has(projectId)) return
  // 项目目录可能位于已拔出的 U 盘 / 断开的 NAS：不创建目录、不建立监听，直接跳过。
  if (!rootPath || !existsSync(rootPath)) return
  try {
    // 先确保元数据目录存在，让 chokidar 精确监听该文件而非递归整个项目根目录。
    const file = safePropertyFile(rootPath)
    const watcher = watch(file, {
      ignoreInitial: true,
      followSymlinks: false,
      persistent: true,
      // 必须用轮询：Windows 原生文件监听会持有项目目录句柄，
      // 导致用户在资源管理器里重命名 / 删除整个项目文件夹时报「访问被拒绝」。
      usePolling: true,
      // 3 秒足够感知记事本保存，同时避免项目多时每秒轮询磁盘。
      interval: 3000
    })
    const onEvent = (p: string): void => {
      if (selfWriting.has(norm(p))) return
      notifyChanged(projectId, rootPath)
    }
    watcher.on('change', onEvent)
    watcher.on('add', onEvent)
    watcher.on('error', (err) => {
      // 目录被拔出 / 权限变化时 chokidar 会报错：关闭该 watcher，不拖垮主进程
      logError('项目属性监听失败，已停止该项目的监听', { projectId, error: err })
      closePropertiesWatch(projectId)
    })
    watchers.set(projectId, watcher)
  } catch (err) {
    // 单个项目不可访问（离线盘 / 权限不足）只影响该项目，绝不能阻断应用启动
    logError('建立项目属性监听失败', { projectId, rootPath, error: err })
  }
}

/**
 * 关闭某个项目的属性文件监听。
 * 删除项目 / 更换项目目录前调用：避免继续轮询已经不存在的文件，也避免持有旧路径。
 */
export function closePropertiesWatch(projectId: string): void {
  const watcher = watchers.get(projectId)
  if (!watcher) return
  watchers.delete(projectId)
  void watcher.close().catch(() => undefined)
}

/** 退出前关闭全部监听，避免轮询定时器拖住进程。 */
export function closeAllPropertiesWatch(): void {
  for (const id of [...watchers.keys()]) closePropertiesWatch(id)
}

export function registerPropertiesIpc(): void {
  handleIpc(
    CH.propGet,
    async (_e, args: { projectId?: string }): Promise<IpcResult<ProjectProperties>> => {
      try {
        const projectId = args?.projectId
        if (!projectId) return { ok: false, error: '缺少项目 ID' }
        const rootPath = store.getProjectRoot(projectId)
        if (!rootPath) return { ok: false, error: '项目不存在或已被删除' }
        ensurePropertiesWatch(projectId, rootPath)
        const file = safePropertyFile(rootPath)
        if (!existsSync(file)) {
          // 首次访问：旧版 JSON 存档（如果有）转成 项目信息.txt，没有旧文件就写默认内容
          const initial = readProps(rootPath, projectId)
          writeProps(rootPath, initial)
          return { ok: true, data: initial }
        }
        return { ok: true, data: readProps(rootPath, projectId) }
      } catch (err) {
        return { ok: false, error: `读取项目属性失败：${(err as Error).message}` }
      }
    }
  )

  handleIpc(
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

  handleIpc(
    CH.propPath,
    async (_e, args: { projectId?: string }): Promise<IpcResult<string>> => {
      try {
        const projectId = args?.projectId
        if (!projectId) return { ok: false, error: '缺少项目 ID' }
        const rootPath = store.getProjectRoot(projectId)
        if (!rootPath) return { ok: false, error: '项目不存在或已被删除' }
        return { ok: true, data: safePropertyFile(rootPath) }
      } catch (err) {
        return { ok: false, error: `获取属性存档路径失败：${(err as Error).message}` }
      }
    }
  )

  handleIpc(
    CH.propOpenFile,
    async (_e, args: { projectId?: string }): Promise<IpcResult<null>> => {
      try {
        const projectId = args?.projectId
        if (!projectId) return { ok: false, error: '缺少项目 ID' }
        const rootPath = store.getProjectRoot(projectId)
        if (!rootPath) return { ok: false, error: '项目不存在或已被删除' }
        ensurePropertiesWatch(projectId, rootPath)
        const file = safePropertyFile(rootPath)
        if (!existsSync(file)) writeProps(rootPath, readProps(rootPath, projectId))
        const errMsg = await shell.openPath(safePropertyFile(rootPath))
        if (errMsg) return { ok: false, error: `打开存档文件失败：${errMsg}` }
        return { ok: true, data: null }
      } catch (err) {
        return { ok: false, error: `打开存档文件失败：${(err as Error).message}` }
      }
    }
  )

  // 不在启动时遍历所有项目建立监听：离线项目 / 网络盘会让启动流程变慢甚至抛错。
  // 监听改为「打开某个项目的属性条时才初始化」（见 propGet / propSave）。
}
