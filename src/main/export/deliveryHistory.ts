import { BrowserWindow, dialog, shell } from 'electron'
import { constants, existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'fs'
import { copyFile, cp, mkdir, mkdtemp, rm } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { CH, type DeliveryBatch, type IpcResult } from '@shared/types'
import { store } from '@/store'
import { sha256File } from '@/util/fileDigest'
import { handleIpc } from '@/util/ipc'
import { isDangerousRealFile, isProjectRegularFile, isUnlinkedPath, validateOutputDir } from '@/util/security'

function archiveRoot(projectId: string): string {
  if (!/^[\w-]+$/.test(projectId) || !store.data.projects.some(project => project.id === projectId)) {
    throw new Error('项目不存在')
  }
  const root = store.resolveDataPath(join('delivery-history', projectId))
  if (existsSync(root) && !isUnlinkedPath(root, 'directory')) throw new Error('交付归档目录不可用')
  return root
}

function readBatch(directory: string): DeliveryBatch {
  const metadata = join(directory, 'batch.json')
  if (!isProjectRegularFile(directory, metadata)) throw new Error('交付记录不可用')
  const batch = JSON.parse(readFileSync(metadata, 'utf8')) as DeliveryBatch
  const sent = join(directory, 'sent.json')
  if (isProjectRegularFile(directory, sent)) batch.deliveredAt = JSON.parse(readFileSync(sent, 'utf8'))
  return batch
}

function batchDirectory(projectId: string, id: string): string {
  if (!/^[\da-f-]{36}$/i.test(id)) throw new Error('交付记录无效')
  return join(archiveRoot(projectId), id)
}

export async function archiveDelivery(batch: DeliveryBatch, source: string): Promise<void> {
  const destination = batchDirectory(batch.projectId, batch.id)
  const root = dirname(destination)
  await mkdir(root, { recursive: true })
  if (!isUnlinkedPath(root, 'directory')) throw new Error('交付归档目录不可用')
  const staging = await mkdtemp(join(root, '.pending-'))
  try {
    const files = join(staging, 'files')
    await cp(source, files, { recursive: true, errorOnExist: true, force: false })
    for (const item of batch.files) {
      const archived = join(files, item.exportedPath)
      if (!isProjectRegularFile(files, archived) || sha256File(archived) !== item.sha256) {
        throw new Error(`归档期间源稿发生变化：${item.sourcePath}`)
      }
    }
    writeFileSync(join(staging, 'batch.json'), JSON.stringify(batch), { flag: 'wx' })
    renameSync(staging, destination)
  } finally {
    if (dirname(staging) === root && basename(staging).startsWith('.pending-') &&
        isUnlinkedPath(staging, 'directory')) {
      await rm(staging, { recursive: true, force: true })
    }
  }
}

async function result<T>(operation: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, data: await operation() }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function registerDeliveryHistoryIpc(): void {
  handleIpc(CH.deliveryHistory, (_event, { projectId }: { projectId: string }) => result(() => {
    const root = archiveRoot(projectId)
    if (!existsSync(root)) return []
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^[\da-f-]{36}$/i.test(entry.name))
      .map(entry => readBatch(join(root, entry.name)))
      .sort((a, b) => b.exportedAt - a.exportedAt)
  }))

  handleIpc(CH.deliveryMarkSent, (_event, { projectId, id }: { projectId: string; id: string }) => result(() => {
    const directory = batchDirectory(projectId, id)
    const batch = readBatch(directory)
    if (batch.deliveredAt) return batch
    const deliveredAt = Date.now()
    writeFileSync(join(directory, 'sent.json'), JSON.stringify(deliveredAt), { flag: 'wx' })
    return { ...batch, deliveredAt }
  }))

  handleIpc(CH.deliveryOpenArchive, (_event, { projectId, id }: { projectId: string; id: string }) => result(async () => {
    const directory = batchDirectory(projectId, id)
    readBatch(directory)
    const files = join(directory, 'files')
    if (!isUnlinkedPath(files, 'directory')) throw new Error('归档文件夹不可用')
    const error = await shell.openPath(files)
    if (error) throw new Error(error)
    return null
  }))

  handleIpc(CH.deliveryCopySource, (event, { projectId, id, fileId }: {
    projectId: string
    id: string
    fileId: string
  }) => result(async () => {
    const directory = batchDirectory(projectId, id)
    const item = readBatch(directory).files.find(file => file.fileId === fileId)
    if (!item) throw new Error('源稿不在本批次中')
    const files = join(directory, 'files')
    const source = join(files, item.exportedPath)
    if (!isProjectRegularFile(files, source) || isDangerousRealFile(source) || sha256File(source) !== item.sha256) {
      throw new Error('归档源稿缺失或已被修改')
    }
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window) throw new Error('窗口不可用')
    const chosen = await dialog.showSaveDialog(window, { defaultPath: basename(item.sourcePath) })
    if (chosen.canceled || !chosen.filePath) return null
    const error = validateOutputDir(dirname(chosen.filePath))
    if (error) throw new Error(error)
    if (isDangerousRealFile(chosen.filePath) || !isProjectRegularFile(files, source) || sha256File(source) !== item.sha256) {
      throw new Error('保存位置或归档源稿不可用')
    }
    await copyFile(source, chosen.filePath, constants.COPYFILE_EXCL)
    return chosen.filePath
  }))
}
