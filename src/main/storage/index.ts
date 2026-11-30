import { BrowserWindow, dialog, ipcMain } from 'electron'
import { isAbsolute, join, relative, resolve } from 'path'
import { copy, ensureDir, ensureDirSync, existsSync } from 'fs-extra'
import { CH } from '@shared/types'
import type { IpcResult, StorageInfo } from '@shared/types'
import {
  getConfiguredDataDir,
  getDefaultDataDir,
  isCustomDataDir,
  setConfiguredDataDir
} from '@/config'
import { store } from '@/store'
import { initLogger, logInfo } from '@/util/logger'

/** 需要随数据目录一起迁移的条目（相对于数据目录的路径）。 */
const MIGRATION_ENTRIES = ['db.json', 'thumbs', 'versions', 'logs'] as const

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
        return ok(r.canceled ? null : (r.filePaths[0] ?? null))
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
        if (isInside(current, target)) {
          return fail('不能选择当前数据目录的子目录')
        }

        // 目标目录可能还不存在，先创建；创建失败不切换指针
        ensureDirSync(target)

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
        return ok(currentStorageInfo())
      } catch (err) {
        return fail(`切换存储位置失败：${errorMessage(err)}`)
      }
    }
  )
}
