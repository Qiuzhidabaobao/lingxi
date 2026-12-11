import { app, BrowserWindow, dialog } from 'electron'
import { readFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import type { EditorEdit, EditorResource } from '@shared/designEditor'
import type { SwatchImportOptions } from './swatches'
import { CH } from '@shared/types'
import { store } from '@/store'
import { handleIpc } from '@/util/ipc'
import { isProjectRegularFile, resolveProjectFile, validateOutputDir } from '@/util/security'
import { DesignEditorSessions } from './editorSessions'
import { readBounded } from './localFiles'

const sessions = new DesignEditorSessions()

async function response<T>(action: () => T | Promise<T>) {
  try {
    return { ok: true as const, data: await action() }
  } catch (error) {
    return { ok: false as const, error: error instanceof Error ? error.message : '编辑操作失败' }
  }
}

export function registerDesignEditorIpc(): void {
  handleIpc(CH.designEditorOpen, (_event, id: string) => response(async () => {
    const file = store.data.files.find(candidate => candidate.id === id)
    const root = file && store.getProjectRoot(file.projectId)
    const source = root && file && resolveProjectFile(root, file.relativePath)
    if (!root || !source || !isProjectRegularFile(root, source)) throw new Error('项目源稿不存在或不受信任')
    return sessions.open(source)
  }))
  handleIpc(CH.designEditorGet, (_event, id: string) => response(() => sessions.get(id)))
  handleIpc(CH.designEditorEdit, (_event, id: string, revision: number, edit: EditorEdit) =>
    response(() => sessions.edit(id, revision, edit)))
  handleIpc(CH.designEditorReadPixels, (_event, id: string, layerId: string, resource?: EditorResource) =>
    response(() => sessions.readPixels(id, layerId, resource)))
  handleIpc(CH.designEditorReplacePixels, (_event, id: string, revision: number, layerId: string, pixels: Uint8Array, resource?: EditorResource) =>
    response(() => sessions.replacePixels(id, revision, layerId, pixels, resource)))
  handleIpc(CH.designEditorOpenSmart, (_event, id: string, layerId: string) =>
    response(() => sessions.openSmart(id, layerId)))
  handleIpc(CH.designEditorApplySmart, (_event, id: string, revision: number, childId: string, childRevision: number) =>
    response(() => sessions.applySmart(id, revision, childId, childRevision)))
  handleIpc(CH.designEditorSaveAs, (event, id: string, revision: number) => response(async () => {
    const current = sessions.get(id)
    const suffix = current.document.format === 'lingxi.vector' ? 'lxvt' : 'lxpx'
    const parent = BrowserWindow.fromWebContents(event.sender)
    const options = { title: '另存可编辑源稿', filters: [{ name: '灵析源稿', extensions: [suffix] }] }
    const dialogResult = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options)
    if (dialogResult.canceled || !dialogResult.filePath) return null
    const path = extname(dialogResult.filePath) ? dialogResult.filePath : dialogResult.filePath + '.' + suffix
    const error = validateOutputDir(dirname(path))
    if (error) throw new Error(error)
    return { path, session: await sessions.saveAs(id, revision, path) }
  }))
  handleIpc(CH.designEditorImportSwatches, (event, id: string, revision: number,
    library?: SwatchImportOptions['library'], spotDefinitions?: SwatchImportOptions['spotDefinitions']) => response(async () => {
    const parent = BrowserWindow.fromWebContents(event.sender)
    const options = { title: '导入色板', filters: [{ name: 'Adobe 色板', extensions: ['ase', 'aco'] }] }
    const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths[0]) return null
    const path = result.filePaths[0]
    const format = extname(path).toLowerCase().slice(1)
    if (format !== 'ase' && format !== 'aco') throw new Error('不支持的色板格式')
    return sessions.importSwatches(id, revision, await readBounded(path, 8 * 1024 * 1024),
      { format, name: basename(path, extname(path)), library, spotDefinitions })
  }))
  handleIpc(CH.designEditorAddIcc, (event, id: string, revision: number, assignWorking: boolean) => response(async () => {
    const parent = BrowserWindow.fromWebContents(event.sender)
    const options = { title: '导入 ICC 配置', filters: [{ name: 'ICC 配置', extensions: ['icc', 'icm'] }] }
    const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths[0]) return null
    const path = result.filePaths[0]
    return sessions.addIcc(id, revision, basename(path), await readBounded(path, 16 * 1024 * 1024), assignWorking === true)
  }))
  handleIpc(CH.designEditorConvertPalette, (_event, id: string, revision: number, paletteId: string, profileId: string,
    assumeSrgb: boolean) => response(async () => {
    const location = app.isPackaged
      ? join(process.resourcesPath, 'color', 'lcms.wasm')
      : join(app.getAppPath(), 'node_modules', 'lcms-wasm', 'dist', 'lcms.wasm')
    return sessions.convertPalette(id, revision, paletteId, profileId,
      { assumeSrgb: assumeSrgb === true, wasmBinary: await readFile(location) })
  }))
  handleIpc(CH.designEditorClose, (_event, id: string) => response(() => {
    sessions.close(id)
    return null
  }))
}
