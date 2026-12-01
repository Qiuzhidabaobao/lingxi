// 2026-12-01 · 0.28.2 保护迁移数据与历史备份。
import { handleIpc } from '@/util/ipc'
import { BrowserWindow, dialog } from 'electron'
import { join, resolve } from 'path'
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'fs'
import { CH } from '@shared/types'
import type { IpcResult, StorageInfo } from '@shared/types'
import {
  getConfiguredDataDir,
  getDefaultDataDir,
  isCustomDataDir,
  setConfiguredDataDir
} from '@/config'
import { store } from '@/store'
import { flushLogQueueSync, initLogger, logInfo } from '@/util/logger'
import { isPathInside, isUnlinkedPath, validateOutputDir } from '@/util/security'
import { sha256File } from '@/util/fileDigest'

/** 需要随数据目录一起迁移的条目（相对于数据目录的路径）。 */
const MIGRATION_ENTRIES = [
  'db.json',
  'db.json.bak',
  'branding',
  'thumbs',
  'versions',
  'logs',
  'canvas',
  'brand'
] as const

/** 最近一次由主进程目录对话框选中的存储位置；appSetStorage 只接受这个路径。 */
let dialogPickedStorageDir: string | null = null

const ok = <T>(data: T): IpcResult<T> => ({ ok: true, data })
const fail = (error: string): IpcResult<never> => ({ ok: false, error })
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 当前存储信息，每次读取都取最新配置，避免调用方缓存过期值。 */
function currentStorageInfo(): StorageInfo {
  return {
    dataDir: getConfiguredDataDir(),
    defaultDir: getDefaultDataDir(),
    isCustom: isCustomDataDir()
  }
}

/** 判断两个路径是否指向同一目录（Windows 下盘符/路径大小写不敏感）。 */
function samePath(a: string, b: string): boolean {
  try {
    const left = resolve(a)
    const right = resolve(b)
    return process.platform === 'win32'
      ? left.toLowerCase() === right.toLowerCase()
      : left === right
  } catch {
    return a === b
  }
}

/** 逐项校验普通文件和目录。复制到临时区后逐文件核对 SHA-256。 */
function copyVerified(source: string, target: string): void {
  const stat = lstatSync(source)
  if (stat.isDirectory() && isUnlinkedPath(source, 'directory')) {
    mkdirSync(target)
    for (const entry of readdirSync(source)) copyVerified(join(source, entry), join(target, entry))
    return
  }
  if (!isUnlinkedPath(source, 'file')) throw new Error(`数据包含链接或特殊文件：${source}`)
  copyFileSync(source, target, constants.COPYFILE_EXCL)
  if (sha256File(source) !== sha256File(target)) throw new Error(`数据复制校验失败：${source}`)
}

/** 目标必须为空。校验完成再放到正式位置，所有原数据均继续留作恢复副本。 */
function stageMigration(current: string, target: string): () => void {
  if (!isUnlinkedPath(current, 'directory')) throw new Error('原数据目录不可用或包含目录联接')
  if (readdirSync(target).length) throw new Error('目标目录已有文件，请选择空目录')
  const staging = mkdtempSync(join(target, '.lingxi-migrate-'))
  const published: string[] = []
  const undo = (): void => {
    for (const path of published) rmSync(path, { recursive: true, force: true })
  }
  try {
    for (const name of MIGRATION_ENTRIES) {
      const source = join(current, name)
      if (lstatSync(source, { throwIfNoEntry: false })) copyVerified(source, join(staging, name))
    }
    const db: unknown = JSON.parse(readFileSync(join(staging, 'db.json'), 'utf8'))
    if (!db || typeof db !== 'object' || Array.isArray(db)) throw new Error('原数据库格式无效')
    if (readdirSync(target).length !== 1) throw new Error('目标目录发生变化，请重新选择空目录')
    for (const name of readdirSync(staging)) {
      const destination = join(target, name)
      if (lstatSync(destination, { throwIfNoEntry: false })) throw new Error('目标目录发生变化')
      renameSync(join(staging, name), destination)
      published.push(destination)
    }
    return undo
  } catch (err) {
    undo()
    throw err
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

/** 注册存储位置相关 IPC：查询 / 选择目录 / 迁移切换。 */
export function registerStorageIpc(): void {
  handleIpc(CH.appGetStorage, async (): Promise<IpcResult<StorageInfo>> => {
    try {
      return ok(currentStorageInfo())
    } catch (err) {
      return fail(`读取存储位置失败：${errorMessage(err)}`)
    }
  })

  handleIpc(
    CH.appChooseStorage,
    async (e): Promise<IpcResult<string | null>> => {
      try {
        const win = BrowserWindow.fromWebContents(e.sender)
        const options: Electron.OpenDialogOptions = {
          title: '选择数据存储位置',
          defaultPath: getConfiguredDataDir(),
          properties: ['openDirectory', 'createDirectory']
        }
        const r = win
          ? await dialog.showOpenDialog(win, options)
          : await dialog.showOpenDialog(options)
        const chosen = r.canceled ? null : (r.filePaths[0] ?? null)
        // 只允许随后迁移到这次对话框选中的目录，渲染进程无法凭空指定任意路径
        if (chosen) dialogPickedStorageDir = chosen
        return ok(chosen)
      } catch (err) {
        return fail(`选择存储位置失败：${errorMessage(err)}`)
      }
    }
  )

  handleIpc(
    CH.appSetStorage,
    async (_e, args: { dir?: string }): Promise<IpcResult<StorageInfo>> => {
      try {
        const target = typeof args?.dir === 'string' ? args.dir.trim() : ''
        if (!target) return fail('存储位置不能为空')

        const current = getConfiguredDataDir()
        // 目标就是当前目录：无需迁移，直接返回现状
        if (samePath(target, current)) return ok(currentStorageInfo())
        // 迁移目标必须是目录对话框刚刚选中的路径，不能由渲染进程直接指定
        if (!dialogPickedStorageDir || !samePath(target, dialogPickedStorageDir)) {
          return fail('请先通过「选择新位置」按钮选择存储目录')
        }
        const dirError = validateOutputDir(target)
        if (dirError) return fail(dirError)
        if (readdirSync(target).length) return fail('目标目录已有文件，请选择空目录')
        // 数据目录不能与任何项目目录互相包含，避免覆盖项目文件
        for (const p of store.data.projects) {
          const root = (p.rootPath ?? '').trim()
          if (!root) continue
          if (isPathInside(root, target) || isPathInside(target, root)) {
            return fail('存储位置不能与项目目录重叠')
          }
        }
        if (isPathInside(current, target) || isPathInside(target, current)) {
          return fail('不能选择当前数据目录的上级或子目录')
        }
        dialogPickedStorageDir = null

        // 其他主进程请求已由 IPC 层暂停。先完整落盘，再复制和核对。
        store.relativizeStoredPaths()
        store.save()
        await store.flush()
        flushLogQueueSync()

        const targetError = validateOutputDir(target)
        if (targetError) return fail(targetError)
        const undo = stageMigration(current, target)
        setConfiguredDataDir(target)
        if (!samePath(getConfiguredDataDir(), target)) {
          undo()
          return fail('保存存储位置配置失败，已保留原数据')
        }
        try {
          store.reload()
          if (store.loadWarning) throw new Error(store.loadWarning)
        } catch (err) {
          setConfiguredDataDir(current)
          if (samePath(getConfiguredDataDir(), current)) {
            store.reload()
            undo()
          }
          return fail(`加载新库失败，原数据仍在原目录：${errorMessage(err)}`)
        }
        initLogger()
        logInfo('存储位置已切换', { from: current, to: target })
        return ok(currentStorageInfo())
      } catch (err) {
        return fail(`切换存储位置失败：${errorMessage(err)}`)
      }
    }
  )
}
