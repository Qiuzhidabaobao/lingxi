import { app } from 'electron'
import { dirname, join, resolve } from 'path'
import { ensureDirSync, existsSync, readJsonSync, writeJsonSync } from 'fs-extra'

/**
 * 存储位置指针文件。
 * 放在 userData 根目录（数据目录之外），这样迁移数据目录时不会被一起复制，
 * 同时删除数据目录也不会丢失「用户选过哪个目录」这一信息。
 */
const LOCATION_FILENAME = 'design-fm-location.json'

/** 指针文件内容：只需记录数据目录。 */
interface LocationPointer {
  dataDir: string
}

/** 指针文件绝对路径：<userData>/design-fm-location.json。 */
function getLocationFilePath(): string {
  return join(app.getPath('userData'), LOCATION_FILENAME)
}

/** 默认数据目录：<userData>/design-fm。取不到 userData 时退化为当前工作目录。 */
export function getDefaultDataDir(): string {
  try {
    return join(app.getPath('userData'), 'design-fm')
  } catch {
    return join(process.cwd(), 'design-fm')
  }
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
  try {
    const file = getLocationFilePath()
    ensureDirSync(dirname(file))
    const pointer: LocationPointer = { dataDir: dir }
    writeJsonSync(file, pointer, { spaces: 2 })
  } catch {
    /* 指针写入失败：不抛出，调用方继续使用当前目录 */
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
