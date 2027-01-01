import {projectLocation} from '../localAI'
import {installedFamilies} from '../installedFamilies'
import { app, BrowserWindow, dialog } from 'electron'
import { canRetouch } from '@shared/workflow'
import { libraryRetouchOrder, resolveRetouchOrder } from '@/pick/repository'
import { projectLink } from './projectLink'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { StudioProject } from '@shared/studio'
import { findStudioExecutable, registeredStudioFolder } from './studioLauncher'
import { readFile, writeFile, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join, relative } from 'node:path'
import type { EditorEdit, EditorResource } from '@shared/designEditor'
import type { SwatchImportOptions } from './swatches'
import { EDITABLE_SOURCES } from '@shared/designDocuments'
import { CH } from '@shared/types'
import { store } from '@/store'
import { handleIpc } from '@/util/ipc'
import { isProjectRegularFile, resolveProjectFile, validateOutputDir } from '@/util/security'
import { DesignEditorSessions } from './editorSessions'
import { readBounded } from './localFiles'
import { approvedSnapshot, versionSnapshotPath } from '@/files/approvedVersion'
import { runMedia } from '@/media/process'

const sessions = new DesignEditorSessions(async path => {
  const { manifest, blobs,preview,compatibility } = await runMedia('openAdobe', path)
  return {preview,compatibility,document:manifest?{ manifest, blobs: new Map(blobs.map(([hash, data]) =>
    [hash, Buffer.from(data.buffer, data.byteOffset, data.byteLength)])) }:undefined }
})

async function response<T>(action: () => T | Promise<T>) {
  try {
    return { ok: true as const, data: await action() }
  } catch (error) {
    return { ok: false as const, error: error instanceof Error ? error.message : '编辑操作失败' }
  }
}

function snapshot(id: string, versionId: string) {
  const file = store.data.files.find(f => f.id === id)
  const version = store.data.versions.find(v => v.fileId === id && v.id === versionId)
  if (!file || !version) throw new Error('未找到该文件的历史版本')
  const path = file.approvedVersion?.versionId === version.id ? approvedSnapshot(file) : versionSnapshotPath(file,version)
  if (!path) throw new Error('版本文件缺失或校验失败')
  return path
}

export function registerDesignEditorIpc(): void {
  handleIpc(CH.artboardWindow, (event, action: string) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    if (action === 'close') { app.quit(); return }
    if (action === 'minimize') win.minimize()
    if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize()
  })
  handleIpc(CH.artboardSave, (event, name: string, format: string, bytes: Uint8Array) => response(async () => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || (format !== 'png' && format !== 'lxart') || typeof name !== 'string' ||
        !(bytes instanceof Uint8Array) || !bytes.length) {
      throw new Error('画板文件无效或过大')
    }
    const png = format === 'png'
    const result = await dialog.showSaveDialog(win, {
      title: png ? '导出 PNG' : '另存分层画板',
      defaultPath: join(await projectLocation(),basename(name).replace(/[\\/:*?"<>|]/g, '-').slice(0,100) + '.' + format),
      filters: [{ name: png ? 'PNG 图片' : '灵析画板', extensions: [format] }]
    })
    if (result.canceled || !result.filePath) return false
    const path = extname(result.filePath) ? result.filePath : result.filePath + '.' + format
    if (extname(path).toLowerCase() !== '.' + format) throw new Error('请使用 .' + format + ' 文件扩展名')
    const error = validateOutputDir(dirname(path))
    if (error) throw new Error(error)
    try {
      await writeFile(path, bytes, { flag: 'wx' })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('已保留原文件，请使用新名称另存')
      throw e
    }
    return true
  }))
  handleIpc(CH.designEditorLaunchStudio, (_event,id:string,order?:string[],from?:'library')=>response(async()=>{
    const selected = store.data.files.find(f => f.id === id)
    if (!selected) throw Error('项目文件不可用')
    if (order !== undefined) {
      if (!Array.isArray(order) || order[0] !== id || order.length > store.data.files.length)
        throw Error('修图顺序无效，请刷新图片管理')
      order = from === 'library' ? libraryRetouchOrder(selected.projectId, order)
        : resolveRetouchOrder(selected.projectId, order)
      id = order[0]
    }
    const file = store.data.files.find(f => f.id === id && f.projectId === selected.projectId)
    const root = store.getProjectRoot(selected.projectId)
    const source = root && file && resolveProjectFile(root, file.relativePath)
    if (!file || !root || !source || !isProjectRegularFile(root, source) ||
        !(canRetouch(extname(source)) || /\.(ai|psd|psb|lxvt|lxpx)$/i.test(source)))
      throw Error('项目文件不可用或格式不支持')
    // The renderer can supply only a managed file ID, never a program path.
    const exe = findStudioExecutable(
      app.isPackaged ? join(dirname(process.execPath), 'LingxiStudio') : join(app.getAppPath(), '..', 'lingxi-studio','release','LingxiStudio-1.7.2'),
      process.platform === 'win32' ? process.env.LOCALAPPDATA : undefined,
      await registeredStudioFolder()
    )
    if (!exe && order) throw Error('未找到灵析编辑器，请先安装支持顺序修图的独立编辑器。')
    if (!exe) throw new Error('未找到灵析编辑器。可以直接选择“快速编辑”，或先安装灵析编辑器。')
    const folder = dirname(exe)
    const project:StudioProject={source,snapshots:[]}
    for(const version of store.data.versions){
      if(version.fileId!==id)continue
      const path=versionSnapshotPath(file,version)
      if(!path||extname(path).toLowerCase()!==extname(source).toLowerCase())continue
      const {versionNo,createdAt,note,size}=version
      const approved=file.approvedVersion
      project.snapshots.push({path,versionNo,createdAt,note,size,
        sha256:approved?.versionId===version.id?approved.sha256:undefined})
    }
    const token=randomUUID()
    const manifest=join(app.getPath('temp'),'lingxi-studio-'+token+'.json')
    if(project.snapshots.length)await writeFile(manifest,JSON.stringify(project),{flag:'wx',mode:0o600})
    const bridge=await projectLink(_event,file.projectId,order)
    const cleanup=()=>{bridge.close();if(project.snapshots.length)void unlink(manifest).catch(()=>{})}
    try{
      await new Promise<void>((resolve,reject)=>{
        const child=spawn(exe,[source],{cwd:folder,detached:true,stdio:'ignore',windowsHide:true,
          env:{...process.env,LINGXI_LINK:bridge.env,LINGXI_PROJECT_TOKEN:project.snapshots.length?token:''}})
        child.once('error',reject)
        child.once('exit',()=>{
          setTimeout(()=>{
            bridge.releaseLauncher()
            if(project.snapshots.length)void unlink(manifest).catch(()=>{})
          },30000).unref()
        })
        child.once('spawn',()=>{child.unref();resolve()})
      })
    }catch(error){cleanup();throw error}
  }))
  handleIpc(CH.installedFonts,()=>response(installedFamilies))
  handleIpc(CH.designEditorChoose, (event, projectId?: string) => response(async () => {
    const parent = BrowserWindow.fromWebContents(event.sender)
    if (!parent) throw new Error('找不到编辑窗口')
    const result = await dialog.showOpenDialog(parent, {
      title: '打开可编辑源稿', defaultPath:await projectLocation(), properties: ['openFile'],
      filters: [{ name: 'AI、PSD、PSB 和灵析源稿', extensions: EDITABLE_SOURCES.map(ext => ext.slice(1)) }]
    })
    const path = result.filePaths[0]
    if (result.canceled || !path) return null
    const root = projectId && store.getProjectRoot(projectId)
    let entry
    if (root && isProjectRegularFile(root,path)) {
      const key = relative(root,path).replaceAll('\\','/').toLowerCase()
      entry = store.data.files.find(f => f.projectId === projectId && f.relativePath.replaceAll('\\','/').toLowerCase() === key)
    }
    return { name: basename(path), session: await sessions.open(path), entry }
  }))
  handleIpc(CH.designEditorHistory, (_event, id: string, revision: number, redo: boolean) =>
    response(() => sessions.history(id, revision, redo)))
  handleIpc(CH.designVersionImage, (_event, id: string, versionId: string) => response(async () => {
    const path = snapshot(id,versionId)
    if (!/\.(jpe?g|jfif|png|webp|bmp|avif)$/i.test(path)) throw new Error('此版本不是支持的画板图片')
    return readBounded(path)
  }))
  handleIpc(CH.designEditorOpen, (_event, id: string, versionId?: string) => response(async () => {
    if (versionId !== undefined) return sessions.open(snapshot(id, versionId))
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
    const options = { title: '另存可编辑源稿', defaultPath:await projectLocation(), filters: [{ name: '灵析源稿', extensions: [suffix] }] }
    const dialogResult = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options)
    if (dialogResult.canceled || !dialogResult.filePath) return null
    const path = extname(dialogResult.filePath) ? dialogResult.filePath : dialogResult.filePath + '.' + suffix
    const error = validateOutputDir(dirname(path))
    if (error) throw new Error(error)
    if (extname(path).toLowerCase() !== '.' + suffix) throw new Error('请使用 .' + suffix + ' 文件扩展名')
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
    return sessions.importSwatches(id, revision, await readBounded(path),
      { format, name: basename(path, extname(path)), library, spotDefinitions })
  }))
  handleIpc(CH.designEditorAddIcc, (event, id: string, revision: number, assignWorking: boolean) => response(async () => {
    const parent = BrowserWindow.fromWebContents(event.sender)
    const options = { title: '导入 ICC 配置', filters: [{ name: 'ICC 配置', extensions: ['icc', 'icm'] }] }
    const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths[0]) return null
    const path = result.filePaths[0]
    return sessions.addIcc(id, revision, basename(path), await readBounded(path), assignWorking === true)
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
