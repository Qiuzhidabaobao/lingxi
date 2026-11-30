import { BrowserWindow, dialog, ipcMain } from 'electron'
import { isAbsolute, join, relative, resolve } from 'path'
import { rmdirSync } from 'fs'
import { copy, ensureDir, ensureDirSync, existsSync, remove } from 'fs-extra'
import { CH } from '@shared/types'
import type { IpcResult, StorageInfo } from '@shared/types'
import {
  getConfiguredDataDir,
  getDefaultDataDir,
  isCustomDataDir,
  setConfiguredDataDir
} from '@/config'
import { store } from '@/store'
import { initLogger, logInfo, logWarn } from '@/util/logger'
import { isPathInside, validateOutputDir } from '@/util/security'

/** 需要随数据目录一起迁移的条目（相对于数据目录的路径）。 */
const MIGRATION_ENTRIES = [
  'db.json',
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

/** child 是否位于 parent 目录内部（用于拦截把数据目录迁移到自身子目录）。 */
function isInside(parent: string, child: string): boolean {
  try {
    const rel = relative(resolve(parent), resolve(child))
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
  } catch {
    return false
  }
}

/**
 * 把旧数据目录中的 db.json、thumbs、versions、logs（存在才处理）复制到新目录。
 * 不存在或为空的新目录同样可用；任一条目复制失败即抛出，调用方据此放弃切换。
 */
async function migrateData(fromDir: string, toDir: string): Promise<void> {
  await ensureDir(toDir)
  for (const name of MIGRATION_ENTRIES) {
    const src = join(fromDir, name)
    if (!existsSync(src)) continue
    try {
      await copy(src, join(toDir, name), { overwrite: true, errorOnExist: false })
    } catch (err) {
      throw new Error(`${name} 复制失败：${errorMessage(err)}`)
    }
  }
}

/**
 * 迁移并成功切换后清理旧数据目录：删除已经复制到新目录的条目
 * （db.json / thumbs / versions / logs），旧目录变空时一并删掉。
 * 清理失败不影响切换结果（新目录数据完整），只写日志。
 */
async function cleanupOldData(fromDir: string): Promise<void> {
  const removed: string[] = []
  for (const name of MIGRATION_ENTRIES) {
    const src = join(fromDir, name)
    if (!existsSync(src)) continue
    try {
      await remove(src)
      removed.push(name)
    } catch (err) {
      logWarn('清理旧数据失败', { path: src, error: errorMessage(err) })
    }
  }
  try {
    // 只删空目录：旧位置若还有用户自己放的文件则保留
    rmdirSync(fromDir)
  } catch {
    /* 目录非空或不存在：忽略 */
  }
  logInfo('已清理旧数据目录', { dir: fromDir, removed })
}

/** 注册存储位置相关 IPC：查询 / 选择目录 / 迁移切换。 */
export function registerStorageIpc(): void {
  ipcMain.handle(CH.appGetStorage, async (): Promise<IpcResult<StorageInfo>> => {
    try {
      return ok(currentStorageInfo())
    } catch (err) {
      return fail(`读取存储位置失败：${errorMessage(err)}`)
    }
  })

  ipcMain.handle(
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

  ipcMain.handle(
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
        // 目标目录已经有一份数据时不切换，避免覆盖 / 混合另一份 db.json
        if (existsSync(join(target, 'db.json'))) {
          return fail('目标目录已有数据（db.json），请选择空目录')
        }
        // 数据目录不能与任何项目目录互相包含，避免覆盖项目文件
        for (const p of store.data.projects) {
          const root = (p.rootPath ?? '').trim()
          if (!root) continue
          if (isPathInside(root, target) || isPathInside(target, root)) {
            return fail('存储位置不能与项目目录重叠')
          }
        }
        if (isInside(current, target)) {
          return fail('不能选择当前数据目录的子目录')
        }
        // 当前目录位于目标内部时同样不允许，避免数据目录嵌套后复制 / 清理关系混乱
        if (isInside(target, current)) {
          return fail('不能选择当前数据目录的上级目录')
        }

        // 目标目录可能还不存在，先创建；创建失败不切换指针
        ensureDirSync(target)

        // 迁移前先把旧目录内的绝对路径转成相对路径，并把防抖中的修改落盘
        await store.relativizeStoredPaths()
        await store.flush()

        // 先迁移数据，迁移全部成功后才切换指针
        try {
          await migrateData(current, target)
        } catch (err) {
          return fail(`迁移数据失败，存储位置未切换：${errorMessage(err)}`)
        }

        setConfiguredDataDir(target)
        // 指针写入是静默失败（不抛异常），这里回读校验，避免「提示成功但实际没切」
        if (!samePath(getConfiguredDataDir(), target)) {
          setConfiguredDataDir(current)
          return fail('保存存储位置配置失败，存储位置未切换')
        }
        try {
          // 从新目录重新加载 db.json
          store.reload()
        } catch (err) {
          // 新目录加载失败：回滚指针并恢复原目录，避免半切换状态
          setConfiguredDataDir(current)
          try {
            store.reload()
          } catch {
            /* 回滚也失败时保持现状，错误照常返回 */
          }
          return fail(`切换存储位置失败，已保留原目录：${errorMessage(err)}`)
        }
        initLogger()
        logInfo('存储位置已切换', { from: current, to: target })
        // 切换成功后再清理旧位置：数据已完整复制到新目录，旧文件不再需要
        await cleanupOldData(current)
        return ok(currentStorageInfo())
      } catch (err) {
        return fail(`切换存储位置失败：${errorMessage(err)}`)
      }
    }
  )
}
