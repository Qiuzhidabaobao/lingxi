// 2026-12-03 · 1.0.0 摄影选片包的 IPC 入口：统一 {ok,data}/{ok,error}，所有入参按不可信处理。
// 通道：pickerData / pickConfigSave / fileSetPicks / fileBulkPicks / pickChooseExportPath /
//       pickExportPackage / pickChooseImport / pickImportPreview / pickImportApply /
//       pickRoundList / pickUndoImport。
import { BrowserWindow, app, dialog, type IpcMainInvokeEvent } from 'electron'
import { basename, join } from 'path'
import { CH } from '@shared/types'
import type {
  IpcResult,
  PickImportApplyResult,
  PickImportPreview,
  PickPackageExportResult,
  PickProjectConfig,
  PickRoundRecord,
  PickerData
} from '@shared/types'
import { handleIpc } from '@/util/ipc'
import { store } from '@/store'
import {
  applyLocalPick,
  cleanText,
  errText,
  fail,
  findProject,
  MAX_BULK_PICKS,
  normalizePickStatus,
  ok,
  photoFilesOf,
  PICK_NOTE_MAX,
  projectPickConfig,
  rememberExportTarget,
  roundsOf,
  savePickConfig,
  sessionsOf,
  verdictPolicyOf
} from './repository'
import { runPickExport } from './exportPackage'
import { applyPickImport, listPickRounds, previewPickImport, undoPickImport } from './importPackage'

/** 统一把 handler 包成 IpcResult；错误信息原样透出（业务层已写中文）。 */
async function run<T>(fallback: string, task: () => Promise<T> | T): Promise<IpcResult<T>> {
  try {
    return ok(await task())
  } catch (err) {
    return fail(errText(err, fallback))
  }
}

/** 入参必须是普通对象。 */
function objectArg(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('参数格式不正确')
  return raw as Record<string, unknown>
}

// ---------------------------------------------------------------------
// 选片台取数 / 配置
// ---------------------------------------------------------------------

function buildPickerData(raw: unknown): PickerData {
  const args = objectArg(raw)
  const project = findProject(args.projectId)
  const sessionId = cleanText(args.sessionId, 200) || undefined
  const files = photoFilesOf(project.id, sessionId)
  // 场次下拉始终给全项目的场次，方便在选片台里切换；照片列表才按场次过滤
  const sessions = sessionsOf(project, sessionId ? photoFilesOf(project.id) : files)
  const config = projectPickConfig(project.id)
  return {
    projectId: project.id,
    categories: store.data.categories.filter(c => c.projectId === project.id),
    files,
    sessions,
    config,
    rounds: roundsOf(project.id),
    verdictPolicy: verdictPolicyOf(project.id)
  }
}

// ---------------------------------------------------------------------
// 单张 / 批量标记（本地轨）
// ---------------------------------------------------------------------

function setSinglePick(raw: unknown): null {
  const args = objectArg(raw)
  const fileId = cleanText(args.fileId, 120)
  if (!fileId) throw new Error('文件 id 无效')
  const status = normalizePickStatus(args.status)
  if (!status) throw new Error('选片状态不合法（只能是 selected / backup / rejected / unmarked）')
  const file = store.data.files.find((item) => item.id === fileId)
  if (!file) throw new Error('文件不存在或已被删除')
  const rawNote = args.note
  if (rawNote !== undefined && typeof rawNote !== 'string') throw new Error('备注格式不正确')
  if (typeof rawNote === 'string' && rawNote.length > PICK_NOTE_MAX * 4) {
    throw new Error(`备注最多 ${PICK_NOTE_MAX} 字`)
  }
  applyLocalPick(file, status, rawNote === undefined ? undefined : rawNote)
  store.save()
  return null
}

function setBulkPicks(raw: unknown): number {
  const args = objectArg(raw)
  if (!Array.isArray(args.fileIds)) throw new Error('请选择要标记的文件')
  if (args.fileIds.length > MAX_BULK_PICKS) {
    throw new Error(`一次最多标记 ${MAX_BULK_PICKS} 个文件，请分批操作`)
  }
  const status = normalizePickStatus(args.status)
  if (!status) throw new Error('选片状态不合法（只能是 selected / backup / rejected / unmarked）')
  const byId = new Map(store.data.files.map((file) => [file.id, file]))
  const seen = new Set<string>()
  let count = 0
  for (const id of args.fileIds) {
    if (typeof id !== 'string' || !id || seen.has(id)) continue
    seen.add(id)
    const file = byId.get(id)
    if (!file) continue
    applyLocalPick(file, status)
    count += 1
  }
  if (count > 0) store.save()
  return count
}

// ---------------------------------------------------------------------
// 对话框
// ---------------------------------------------------------------------

async function chooseExportPath(event: IpcMainInvokeEvent, raw: unknown): Promise<string | null> {
  const args = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as { defaultName?: unknown })
    : {}
  const requested = cleanText(args.defaultName, 200)
  // 只取最后一段并去掉 Windows 非法字符：默认名来自渲染进程，不能直接拼进路径
  let defaultName = requested
    ? basename(requested).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').trim()
    : ''
  if (!defaultName) defaultName = '选片包'
  if (!/\.zip$/i.test(defaultName)) defaultName = `${defaultName.replace(/\.+$/, '')}.zip`
  const window = BrowserWindow.fromWebContents(event.sender)
  const options = {
    title: '选择选片包保存位置',
    defaultPath: join(app.getPath('documents'), defaultName),
    filters: [{ name: '选片包', extensions: ['zip'] }]
  }
  const result = window
    ? await dialog.showSaveDialog(window, options)
    : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return null
  // 补上 .zip 扩展名后再登记：保证对话框确认的路径与后续实际写入路径一致
  const picked = /\.zip$/i.test(result.filePath) ? result.filePath : `${result.filePath}.zip`
  // 只有这里确认过的路径才允许导出到项目根之外
  rememberExportTarget(picked)
  return picked
}

async function chooseImportPath(event: IpcMainInvokeEvent): Promise<string | null> {
  const window = BrowserWindow.fromWebContents(event.sender)
  // 文件 / 文件夹在 Windows 上无法同一个对话框里都选，先让用户明确选择回传形态
  const buttons = ['选片包文件（.zip / .lxpick）', '已解压的选片包文件夹', '取消']
  let choice = 0
  if (window) {
    const answer = await dialog.showMessageBox(window, {
      type: 'question',
      title: '导入选片包',
      message: '客户回传的是哪种形式？',
      detail: '可以选客户发回的 zip / .lxpick 文件，也可以选已解压好的选片包文件夹。',
      buttons,
      defaultId: 0,
      cancelId: 2,
      noLink: true
    })
    choice = answer.response
  }
  if (choice === 2) return null

  if (choice === 0) {
    const fileOptions = {
      title: '选择客户回传的选片包',
      properties: ['openFile' as const],
      filters: [{ name: '选片包', extensions: ['zip', 'lxpick', 'json'] }]
    }
    const result = window
      ? await dialog.showOpenDialog(window, fileOptions)
      : await dialog.showOpenDialog(fileOptions)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  }

  const dirOptions = {
    title: '选择已解压的选片包文件夹',
    properties: ['openDirectory' as const]
  }
  const result = window
    ? await dialog.showOpenDialog(window, dirOptions)
    : await dialog.showOpenDialog(dirOptions)
  return result.canceled ? null : (result.filePaths[0] ?? null)
}

// ---------------------------------------------------------------------
// 注册
// ---------------------------------------------------------------------

/** 注册选片包的全部 IPC 通道（由 features.ts 统一调用）。 */
export function registerPickIpc(): void {
  handleIpc(CH.pickerData, async (_e, raw): Promise<IpcResult<PickerData>> =>
    run('读取选片台数据失败', () => buildPickerData(raw)))

  handleIpc(CH.pickConfigSave, async (_e, raw): Promise<IpcResult<PickProjectConfig>> =>
    run('保存选片配置失败', () => {
      const args = objectArg(raw)
      return savePickConfig(args.projectId, args.config)
    }))

  handleIpc(CH.retouchStage,async(_e,raw):Promise<IpcResult<null>>=>run('精修进度更新失败',()=>{
    const q=objectArg(raw)
    if(!['返修','已交付','恢复'].includes(String(q.stage)))throw Error('进度无效')
    const file=store.data.files.find(f=>f.id===q.id&&f.projectId===q.projectId)
    if(!file?.retouch||file.offline)throw Error('当前照片没有精修工程')
    if(q.stage==='已交付'&&!file.retouch.output)throw Error('请先生成精修成片')
    file.retouch.stage=q.stage==='恢复'?undefined:q.stage as '返修'|'已交付'
    store.save()
    return null
  }))
  handleIpc(CH.fileSetPicks, async (_e, raw): Promise<IpcResult<null>> =>
    run('保存选片标记失败', () => setSinglePick(raw)))

  handleIpc(CH.fileBulkPicks, async (_e, raw): Promise<IpcResult<number>> =>
    run('批量标记选片失败', () => setBulkPicks(raw)))

  handleIpc(CH.pickChooseExportPath, async (e, raw): Promise<IpcResult<string | null>> =>
    run('选择保存位置失败', () => chooseExportPath(e, raw)))

  handleIpc(CH.pickExportPackage, async (e, raw): Promise<IpcResult<PickPackageExportResult>> =>
    run('导出选片包失败', async () => {
      const window = BrowserWindow.fromWebContents(e.sender)
      return runPickExport(raw, window)
    }))

  handleIpc(CH.pickChooseImport, async (e): Promise<IpcResult<string | null>> =>
    run('选择选片包失败', () => chooseImportPath(e)))

  handleIpc(CH.pickImportPreview, async (_e, raw): Promise<IpcResult<PickImportPreview>> =>
    run('解析选片包失败', () => previewPickImport(raw)))

  handleIpc(CH.pickImportApply, async (_e, raw): Promise<IpcResult<PickImportApplyResult>> =>
    run('导入选片结果失败', () => applyPickImport(raw)))

  handleIpc(CH.pickRoundList, async (_e, raw): Promise<IpcResult<PickRoundRecord[]>> =>
    run('读取选片批次失败', () => listPickRounds(raw)))

  handleIpc(CH.pickUndoImport, async (_e, raw): Promise<IpcResult<PickRoundRecord>> =>
    run('撤销选片导入失败', () => undoPickImport(raw)))
}
