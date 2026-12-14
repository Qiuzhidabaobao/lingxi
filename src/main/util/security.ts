// 2026-12-01 · 0.28.2 在文件访问入口校验具名路径与真实边界。
import { existsSync, lstatSync, realpathSync, statSync } from 'fs'
import { lstat, realpath } from 'fs/promises'

/** Windows 下 Junction 只有 realpathSync.native 才能正确展开；其它平台等价。 */
function realpathNative(target: string): string {
  try {
    return realpathSync.native(target)
  } catch {
    return realpathSync(target)
  }
}

/** 是否为 UNC / 网络路径（兼容 \\server、//server、\/server、/\server 混用分隔符）。 */
export function isUncPath(raw: string): boolean {
  const normalized = (raw ?? '').trim().replace(/\\/g, '/')
  return normalized.startsWith('//')
}
import { dirname, extname, isAbsolute, parse, relative, resolve, sep } from 'path'
import { app } from 'electron'
import { getAppRootDir, getConfiguredDataDir } from '@/config'

/**
 * 安全边界工具：项目目录校验、路径包含判断、危险扩展名等。
 * 设计原则：所有来自渲染进程的路径参数都当成不可信输入，先校验再使用。
 */

/** 不允许用系统默认程序直接“打开”的可执行 / 脚本扩展名。 */
const DANGEROUS_EXTENSIONS = new Set([
  '.exe',
  '.com',
  '.bat',
  '.cmd',
  '.ps1',
  '.psm1',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.wsf',
  '.wsh',
  '.msi',
  '.msp',
  '.msc',
  '.hta',
  '.scr',
  '.cpl',
  '.reg',
  '.lnk',
  '.url',
  '.pif',
  '.application',
  '.jar',
  '.chm',
  '.inf',
  '.gadget',
  '.dll',
  '.sys',
  '.drv',
  '.ocx',
  '.msix',
  '.appx',
  '.appxbundle',
  '.msixbundle'
])

/** 该路径是否属于危险的可执行 / 脚本类型（只看扩展名）。 */
export function isDangerousFile(filePath: string): boolean {
  return DANGEROUS_EXTENSIONS.has(extname(filePath || '').toLowerCase())
}

/**
 * 真实文件是否为危险类型：同时检查链接本身与 realpath 指向的目标，
 * 防止「无害扩展名的符号链接 → .exe」绕过打开限制。
 */
export function isDangerousRealFile(filePath: string): boolean {
  if (isDangerousFile(filePath)) return true
  try {
    return isDangerousFile(realpathNative(filePath))
  } catch {
    return false
  }
}

/** Windows 保留设备名（CON / PRN / AUX / NUL / COM1-9 / LPT1-9，带扩展名也算）。 */
const RESERVED_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/** 文件名是否为 Windows 保留设备名。 */
export function hasReservedDeviceName(name: string): boolean {
  const base = (name || '').split('.')[0]?.trim() ?? ''
  return RESERVED_DEVICE.test(base)
}

/**
 * 文件 id 白名单：数据库 id 由 nanoid 生成（字母 / 数字 / _ / -）。
 * 任何拼接文件名或缓存路径的 IPC 都必须先过这一层，防止 `../../x` 之类的路径穿越。
 */
export function isValidFileId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id)
}

/** child 是否位于 parent 内（含 parent 自身），按字符串解析，不跟随链接。 */
export function isPathInside(parent: string, child: string): boolean {
  try {
    const rel = relative(resolve(parent), resolve(child))
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  } catch {
    return false
  }
}

/** 真实路径（realpath）是否位于 parent 内，用于防止目录联接 / 符号链接越界。 */
export function isRealPathInside(parent: string, target: string): boolean {
  try {
    return isPathInside(realpathNative(parent), realpathNative(target))
  } catch {
    return false
  }
}

/** 验证现有路径没有经过符号链接或目录联接，并且目标是所需类型。 */
export function isUnlinkedPath(target: string, type: 'file' | 'directory'): boolean {
  try {
    const stat = lstatSync(target)
    return (type === 'file' ? stat.isFile() : stat.isDirectory()) &&
      !stat.isSymbolicLink() && normPath(realpathNative(target)) === normPath(target)
  } catch {
    return false
  }
}

export function isProjectRegularFile(root: string, target: string): boolean {
  return isPathInside(root, target) && isUnlinkedPath(target, 'file')
}

/** 平台相关的大小写归一化。 */
function normPath(p: string): string {
  const abs = resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

function samePath(a: string, b: string): boolean {
  return normPath(a) === normPath(b)
}

/** 安全读取环境变量里的目录。 */
function envDir(name: string): string | null {
  const v = process.env[name]
  return v && v.trim() ? resolve(v) : null
}

/** 可执行文件所在目录（安装目录 / 便携版解压目录）；取不到时返回 null。 */
function executableDir(): string | null {
  try {
    return resolve(dirname(app.getPath('exe')))
  } catch {
    return null
  }
}

/** 已知的系统目录（项目根 / 导出目录都不允许落在这些目录里）。 */
function systemDirs(): Array<{ label: string; dir: string }> {
  const list: Array<{ label: string; dir: string }> = []
  const push = (label: string, p: string | null): void => {
    if (p) list.push({ label, dir: resolve(p) })
  }
  push('Windows 系统目录', envDir('WINDIR'))
  push('Program Files', envDir('ProgramFiles'))
  push('Program Files (x86)', envDir('ProgramFiles(x86)'))
  push('ProgramData', envDir('ProgramData'))
  return list
}

/** 允许作为“项目根”的目录才有必要继续判断；这里返回错误文案，null 表示通过。 */
export function validateProjectRoot(raw: string, allowNewFolder = false): string | null {
  const input = (raw ?? '').trim()
  if (!input) return '项目目录不能为空'
  if (!isAbsolute(input)) return '项目目录必须是绝对路径'
  let abs: string
  try {
    abs = resolve(input)
  } catch {
    return '项目目录不合法'
  }
  if (abs === parse(abs).root) return '不能把磁盘根目录作为项目目录'
  try {
    const st = lstatSync(abs, { throwIfNoEntry: false })
    if (!st && (!allowNewFolder || !isUnlinkedPath(dirname(abs), 'directory'))) {
      return '项目目录不存在或上层目录不可用'
    }
    if (st && !isUnlinkedPath(abs, 'directory')) {
      return '项目目录必须是普通目录，不能包含符号链接或目录联接'
    }
  } catch {
    return '项目目录不可访问'
  }

  const appRoot = resolve(getAppRootDir())
  const dataDir = resolve(getConfiguredDataDir())
  const exeDir = executableDir()
  if (samePath(abs, appRoot)) return '不能把软件安装目录作为项目目录'
  if (samePath(abs, dataDir)) return '不能把数据目录作为项目目录'
  if (exeDir && samePath(abs, exeDir)) return '不能把软件安装目录作为项目目录'
  // 项目目录不能是软件目录 / 数据目录本身或父目录，也不能位于它们内部：
  // 否则删除项目会连带删掉软件 / 数据，或让数据被安装包覆盖升级误删。
  if (isPathInside(abs, appRoot) || isPathInside(abs, dataDir)) {
    return '该目录包含软件或数据，不能作为项目目录'
  }
  if (isPathInside(appRoot, abs) || isPathInside(dataDir, abs)) {
    return '不能把软件安装目录或数据目录的子目录作为项目目录'
  }
  // 便携版单文件启动时 getAppRootDir() 指向外层目录，exe 实际在临时解压目录：
  // 这里再按真实 exe 目录兜底，禁止把安装 / 解压目录及其子目录当项目。
  if (exeDir) {
    if (isPathInside(abs, exeDir)) return '该目录包含软件安装文件，不能作为项目目录'
    if (isPathInside(exeDir, abs)) return '不能把软件安装目录的子目录作为项目目录'
  }
  for (const { label, dir } of systemDirs()) {
    if (samePath(abs, dir) || isPathInside(dir, abs)) {
      return `不能把${label}或其子目录作为项目目录`
    }
  }
  // 用户主目录 / 桌面 / 文档 / 下载：既不允许这些目录本身，也不允许它们的父目录，
  // 避免一次误操作把整个用户目录 / 桌面移入回收站。其子目录（真正的项目文件夹）允许。
  const homeOrShell: Array<{ label: string; get: () => string }> = [
    { label: '用户主目录', get: () => app.getPath('home') },
    { label: '桌面', get: () => app.getPath('desktop') },
    { label: '文档', get: () => app.getPath('documents') },
    { label: '下载', get: () => app.getPath('downloads') }
  ]
  for (const { label, get } of homeOrShell) {
    try {
      const dir = get()
      if (!dir) continue
      if (samePath(abs, dir)) return `不能把${label}本身作为项目目录`
      if (isPathInside(abs, dir)) return `不能把包含${label}的上级目录作为项目目录`
    } catch {
      /* 个别平台没有该路径，忽略 */
    }
  }
  return null
}

/** 导出 / 迁移等“写入目标目录”的通用校验：必须是已存在的绝对目录，且不在系统目录内。 */
export function validateOutputDir(raw: string): string | null {
  const input = (raw ?? '').trim()
  if (!input) return '目标目录不能为空'
  if (!isAbsolute(input) || isUncPath(input)) return '目标目录必须是本地绝对路径'
  const abs = resolve(input)
  if (abs === parse(abs).root) return '不能使用磁盘根目录'
  try {
    if (!statSync(abs).isDirectory()) return '目标路径不是文件夹'
    if (lstatSync(abs).isSymbolicLink()) return '目标目录不能是符号链接 / 目录联接'
    if (normPath(realpathNative(abs)) !== normPath(abs)) {
      return '目标目录路径包含符号链接 / 目录联接，请选择真实文件夹'
    }
  } catch {
    return '目标目录不存在'
  }
  for (const { label, dir } of systemDirs()) {
    if (samePath(abs, dir) || isPathInside(dir, abs)) return `不能使用${label}作为目标目录`
  }
  const appRoot = resolve(getAppRootDir())
  const dataDir = resolve(getConfiguredDataDir())
  if (samePath(abs, appRoot) || isPathInside(appRoot, abs)) {
    return '不能使用软件安装目录或其子目录作为目标目录'
  }
  if (samePath(abs, dataDir) || isPathInside(dataDir, abs)) {
    return '不能使用数据目录或其子目录作为目标目录'
  }
  const exeDir = executableDir()
  if (exeDir && (samePath(abs, exeDir) || isPathInside(exeDir, abs))) {
    return '不能使用软件安装目录或其子目录作为目标目录'
  }
  return null
}

/**
 * 把项目内的相对路径解析成绝对路径；越界、含 `..`、绝对路径、链接跳出项目根都返回 null。
 * 用于替代直接 join(root, relativePath)。
 */
function projectPath(root: string, relativePath: string): string | null {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.includes('\u0000')) return null
  if (isAbsolute(relativePath)) return null
  const normalized = relativePath.replace(/\\/g, '/')
  if (normalized.split('/').some((part) => part === '..' || part === '')) return null
  let abs: string
  try {
    abs = resolve(root, relativePath)
  } catch {
    return null
  }
  return isPathInside(root, abs) ? abs : null
}

/** 缩略图请求来自滚动列表。文件和所有上级目录均不允许是链接，慢盘检查不占用主线程。 */
export async function regularImagePath(root: string, relativePath: string): Promise<string | null> {
  const abs = projectPath(root, relativePath)
  if (!abs) return null
  try {
    const info = await lstat(abs)
    return info.isFile() && !info.isSymbolicLink() && samePath(await realpath(abs), abs) ? abs : null
  } catch {
    return null
  }
}

export function resolveProjectFile(root: string, relativePath: string): string | null {
  const abs = projectPath(root, relativePath)
  if (!abs) return null
  try {
    const realRoot = realpathNative(root)
    const parent = dirname(abs)
    if (existsSync(parent)) {
      if (!isPathInside(realRoot, realpathNative(parent))) return null
    }
    if (existsSync(abs)) {
      if (!isPathInside(realRoot, realpathNative(abs))) return null
    }
  } catch {
    return null
  }
  return abs
}

/** 该路径是否允许交给系统默认程序打开（存在、绝对路径、非 UNC、非可执行 / 脚本）。 */
export function validateOpenPath(raw: string): string | null {
  const input = (raw ?? '').trim()
  if (!input) return '路径不能为空'
  if (input.includes('\u0000')) return '路径不合法'
  if (isUncPath(input)) return '不支持网络路径'
  if (!isAbsolute(input)) return '路径必须是绝对路径'
  const abs = resolve(input)
  if (!existsSync(abs)) return '路径不存在'
  try {
    const st = statSync(abs)
    if (st.isFile() && isDangerousRealFile(abs)) {
      return '该类型文件不能直接用系统程序打开'
    }
  } catch {
    return '路径不可访问'
  }
  return null
}

/** 只允许 http / https（以及 mailto）交给系统浏览器打开。 */
export function isSafeExternalUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:'
  } catch {
    return false
  }
}

/** 回收站 / 系统卷信息目录名：任意盘符下都存在，按路径分段匹配。 */
const SYSTEM_VOLUME_SEGMENTS = new Set(['$recycle.bin', 'system volume information'])

/** 用户主目录下的凭据 / 敏感配置目录：导入外部文件时禁止作为来源。 */
const SENSITIVE_HOME_DIRS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.dsh',
  '.azure',
  '.password-store'
])

/** 用户主目录下的凭据 / 系统文件：导入外部文件时禁止作为来源。 */
const SENSITIVE_HOME_FILES = new Set([
  '.npmrc',
  '.pypirc',
  '.netrc',
  'ntuser.dat',
  'ntuser.ini'
])

/** 路径中是否包含回收站 / 系统卷信息目录分段（大小写不敏感）。 */
function hasSystemVolumeSegment(absPath: string): boolean {
  const segments = absPath.replace(/\\/g, '/').split('/')
  return segments.some((segment) => SYSTEM_VOLUME_SEGMENTS.has(segment.toLowerCase()))
}

/**
 * 外部文件导入：来源是否位于系统 / 软件安装 / 数据配置 / 回收站等敏感位置；
 * 返回中文错误，null 表示允许。
 * 调用方需保证 absPath 已解析为本地真实路径（UNC / 符号链接已单独拦截）。
 * 桌面 / 文档 / 下载等普通用户目录不受影响。
 */
export function validateImportSourceLocation(absPath: string): string | null {
  const abs = resolve(absPath)

  // 1）Windows 系统目录、Program Files、Program Files (x86)、ProgramData 及其子目录
  for (const { label, dir } of systemDirs()) {
    if (samePath(abs, dir) || isPathInside(dir, abs)) {
      return `该文件位于 ${label}，禁止导入`
    }
  }

  // 2）软件根目录、exe 所在目录、当前数据目录及其子目录
  const appRoot = resolve(getAppRootDir())
  if (samePath(abs, appRoot) || isPathInside(appRoot, abs)) {
    return '该文件位于软件安装目录，禁止导入'
  }
  const exeDir = executableDir()
  if (exeDir && (samePath(abs, exeDir) || isPathInside(exeDir, abs))) {
    return '该文件位于软件安装目录，禁止导入'
  }
  const dataDir = resolve(getConfiguredDataDir())
  if (samePath(abs, dataDir) || isPathInside(dataDir, abs)) {
    return '该文件位于软件数据 / 配置目录，禁止导入'
  }

  // 3）用户配置目录：Windows 下 %APPDATA% 的父目录（...\AppData）同时覆盖 Roaming / Local；
  // 其它平台该父目录可能是整个用户主目录，不能整目录禁用，只校验 appData 本身。
  try {
    const appData = resolve(app.getPath('appData'))
    const configRoot = process.platform === 'win32' ? dirname(appData) : appData
    if (samePath(abs, configRoot) || isPathInside(configRoot, abs)) {
      return '该文件位于系统用户配置目录，禁止导入'
    }
  } catch {
    /* 个别平台没有 appData，忽略 */
  }
  try {
    const userData = resolve(app.getPath('userData'))
    if (samePath(abs, userData) || isPathInside(userData, abs)) {
      return '该文件位于软件配置 / 数据目录，禁止导入'
    }
  } catch {
    /* 个别平台没有 userData，忽略 */
  }

  // 4）任意盘的回收站 / 系统卷信息目录
  if (hasSystemVolumeSegment(abs)) {
    return '该文件位于回收站 / 系统卷信息目录，禁止导入'
  }

  // 5）用户主目录下的凭据 / 敏感配置（SSH 私钥、云凭据、DSH 凭据等）
  try {
    const home = resolve(app.getPath('home'))
    const rel = relative(home, abs)
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      const normalized = rel.replace(/\\/g, '/')
      const first = normalized.split('/')[0].toLowerCase()
      if (SENSITIVE_HOME_DIRS.has(first)) {
        return '该文件位于用户凭据 / 敏感配置目录，禁止导入'
      }
      if (!normalized.includes('/') && SENSITIVE_HOME_FILES.has(first)) {
        return '该文件是用户凭据 / 系统配置文件，禁止导入'
      }
    }
  } catch {
    /* 个别平台没有 home，忽略 */
  }

  return null
}
