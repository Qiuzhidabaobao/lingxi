// 2026-12-01 · 0.28.2 保护迁移数据与历史备份。
import { app } from 'electron'
import { randomUUID } from 'crypto'
import { dirname, join, resolve } from 'path'
import {
  copySync,
  ensureDirSync,
  existsSync,
  readJsonSync,
  removeSync,
  renameSync,
  writeJsonSync
} from 'fs-extra'


/**
 * 存储位置指针文件。
 * 放在 userData 根目录（数据目录之外），这样迁移数据目录时不会被一起复制，
 * 同时删除数据目录也不会丢失「用户选过哪个目录」这一信息。
 */
const LOCATION_FILENAME = 'design-fm-location.json'

/** 数据文件夹名：打包版统一放在 userData 下，避免写安装目录（Program Files 无权限）。 */
const DATA_DIR_NAME = '数据'

/**
 * 旧版本的 userData 目录名（软件改名 / 应用名变化时用于迁移旧配置与旧数据）。
 * Electron 的 userData = <appData>/<app.getName()>，历史版本用过这两个名字。
 */
const LEGACY_USER_DATA_NAMES = ['design-file-manager', '设计文件管理系统']

/** 指针文件内容：只需记录数据目录。 */
interface LocationPointer {
  dataDir: string
}

/**
 * 软件根目录：
 * - 单文件便携版：启动器注入的 PORTABLE_EXECUTABLE_DIR（解压目录会被清理，不能放数据）；
 * - 其它打包形态：exe 所在目录（即安装目录）；
 * - macOS：.app 包内的 Contents/MacOS（只读性强，数据和项目都不要放这里）；
 * - 开发模式：项目目录。
 *
 * 只用于安全边界判断（禁止把安装目录当项目 / 数据目录），不再作为默认数据位置。
 */
export function getAppRootDir(): string {
  const portableDir = process.env['PORTABLE_EXECUTABLE_DIR']
  if (portableDir) return portableDir
  try {
    return app.isPackaged ? dirname(app.getPath('exe')) : app.getAppPath()
  } catch {
    return process.cwd()
  }
}

/**
 * 项目默认创建位置：统一使用系统「文档」目录。
 * 不再默认建在软件安装目录下：安装目录可能在 Program Files，普通用户无写权限，
 * 旧实现为此用 icacls 递归放开 Everyone/Users 权限，属于掩盖问题的危险操作。
 */
export function getDefaultProjectBaseDir(): string {
  try {
    return app.getPath('documents')
  } catch {
    return getAppRootDir()
  }
}

/**
 * 默认数据目录：<userData>/数据。
 * - 安装版：%APPDATA%\<应用名>\数据（不需要管理员权限，卸载 / 覆盖升级不会误删数据）；
 * - 便携版：userData 已被重定向到 <便携目录>/灵析管理-data，数据落在其下的「数据」；
 * - 开发模式：仍用 <userData>/design-fm，避免把测试数据写进真实数据目录。
 */
export function getDefaultDataDir(): string {
  const legacyDir = (): string => {
    try {
      return join(app.getPath('userData'), 'design-fm')
    } catch {
      return join(process.cwd(), 'design-fm')
    }
  }
  if (!app.isPackaged) return legacyDir()
  const dir = join(app.getPath('userData'), DATA_DIR_NAME)
  try {
    ensureDirSync(dir)
    return dir
  } catch {
    return legacyDir()
  }
}

/** 指针文件绝对路径：<userData>/design-fm-location.json。 */
function getLocationFilePath(): string {
  return join(app.getPath('userData'), LOCATION_FILENAME)
}

/**
 * 当前生效的数据目录：指针文件存在且内容合法时用指针里的目录，否则用默认目录。
 * 任何读取/解析异常都静默回退默认目录，保证启动流程绝不因配置损坏而失败。
 */
export function getConfiguredDataDir(): string {
  const fallback = getDefaultDataDir()
  try {
    const file = getLocationFilePath()
    if (!existsSync(file)) return fallback
    const raw: unknown = readJsonSync(file)
    if (!raw || typeof raw !== 'object') return fallback
    const dir = (raw as Partial<LocationPointer>).dataDir
    if (typeof dir !== 'string') return fallback
    const trimmed = dir.trim()
    return trimmed ? trimmed : fallback
  } catch {
    return fallback
  }
}

/** 写入指针文件，下次启动/重载时生效。写失败时保持原有配置。 */
export function setConfiguredDataDir(dir: string): void {
  const file = getLocationFilePath()
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    ensureDirSync(dirname(file))
    const pointer: LocationPointer = { dataDir: dir }
    // 先写临时文件再原子替换：避免写到一半断电导致指针 JSON 损坏、下次启动回退默认目录
    writeJsonSync(tmp, pointer, { spaces: 2, flag: 'wx' })
    renameSync(tmp, file)
  } catch {
    /* 指针写入失败：不抛出，调用方继续使用当前目录 */
  } finally {
    try { removeSync(tmp) } catch { /* 不影响当前指针 */ }
  }
}

/** 当前数据目录是否已自定义（与默认目录不同）。 */
export function isCustomDataDir(): boolean {
  try {
    return resolve(getConfiguredDataDir()) !== resolve(getDefaultDataDir())
  } catch {
    return false
  }
}

/** 旧版本 userData 目录列表（只取存在的）。 */
function legacyUserDataDirs(): string[] {
  try {
    const appData = app.getPath('appData')
    return LEGACY_USER_DATA_NAMES.map((name) => join(appData, name))
  } catch {
    return []
  }
}

/**
 * 软件改名后，把旧 userData 里的「数据位置指针」复制到当前 userData。
 * 只在当前没有指针时执行，避免覆盖用户已有设置。
 */
export function migrateLegacyPointer(): void {
  try {
    const target = getLocationFilePath()
    if (existsSync(target)) return
    for (const dir of legacyUserDataDirs()) {
      const src = join(dir, LOCATION_FILENAME)
      if (!existsSync(src)) continue
      ensureDirSync(dirname(target))
      copySync(src, target, { overwrite: true })
      return
    }
  } catch {
    /* 指针迁移失败不影响启动：退化为默认数据目录 */
  }
}

/**
 * 启动时把旧默认数据目录搬到新的默认位置（<userData>/数据）：
 * - 0.13.x～0.20.0 的 Windows 默认位置是 <软件根目录>/数据；
 * - 更早版本默认在 <旧 userData>/design-fm。
 * 只有「没有自定义指针 + 新目录还没有 db.json」时才执行。
 *
 * 迁移使用 staging 目录：先完整复制并校验 db.json，再把旧目标改名备份、替换为 staging；
 * 任何一步失败都回滚并保留原数据，绝不先 removeSync(target) 再迁移。
 */
export function migrateLegacyDataDir(): void {
  if (!app.isPackaged) return
  try {
    if (existsSync(getLocationFilePath())) return // 用户已自定义数据位置，尊重其设置
    const target = getDefaultDataDir()
    if (existsSync(join(target, 'db.json'))) return

    const sources: string[] = []
    const oldInstallData = join(getAppRootDir(), DATA_DIR_NAME)
    if (resolve(oldInstallData) !== resolve(target)) sources.push(oldInstallData)
    for (const legacyUserData of legacyUserDataDirs()) {
      sources.push(join(legacyUserData, 'design-fm'))
    }

    for (const src of sources) {
      const sourceDb = join(src, 'db.json')
      if (!existsSync(sourceDb)) continue
      const staging = `${target}.migrating-${Date.now()}`
      try {
        removeSync(staging)
        copySync(src, staging)
        if (!existsSync(join(staging, 'db.json'))) {
          removeSync(staging)
          continue
        }
        ensureDirSync(dirname(target))
        // 旧目标存在但不是有效数据（没有 db.json）：改名备份，失败则放弃本次迁移
        const backup = existsSync(target) ? `${target}.old-${Date.now()}` : ''
        if (backup) renameSync(target, backup)
        try {
          renameSync(staging, target)
        } catch (err) {
          if (backup && existsSync(backup)) renameSync(backup, target)
          throw err
        }
        // 保留旧目录，以便覆盖升级后仍可恢复原始数据。
        return
      } catch (err) {
        try {
          removeSync(staging)
        } catch {
          /* 忽略 */
        }
        // 不用空 catch 静默吞掉：记录到控制台，便于用户日志排查
        console.error('[config] 旧数据目录迁移失败，已保留原数据：', src, err)
      }
    }
  } catch (err) {
    console.error('[config] 旧数据目录迁移异常：', err)
  }
}
