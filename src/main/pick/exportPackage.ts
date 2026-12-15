// 2026-12-03 · 1.0.0 选片包导出：生成缩略图 + manifest + 客户端工具，并打包成 zip。
// 包结构严格按协议：index.html、data/manifest.js、data/thumbs/<photoId>.jpg、使用说明.txt。
// 不写原图，也不留任何未加水印的中间图（临时目录在 finally 里整体删除）。
import {
  createWriteStream,
  existsSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync
} from 'fs'
import { ensureDirSync, removeSync, writeFileSync } from 'fs-extra'
import { dirname, extname, isAbsolute, join, resolve as resolvePath } from 'path'
import { BrowserWindow, dialog } from 'electron'
import { ZipArchive } from 'archiver'
import { nanoid } from 'nanoid'
import type {
  PickPackageExportOptions,
  PickPackageExportResult,
  PickPackageGroup,
  PickPackageManifest,
  PickPackagePhoto,
  Project,
  ProjectFile
} from '@shared/types'
import { store } from '@/store'
import { isPathInside, isUncPath, isValidFileId, validateOutputDir } from '@/util/security'
import {
  absOf,
  cleanText,
  clampNumber,
  findProject,
  isConfirmedExportTarget,
  nextRoundNo,
  originalDigest,
  PICK_COUNT_MAX,
  PICK_PRICE_MAX,
  projectPickConfig,
  projectRootOf,
  photoFilesOf,
  rememberExportTarget,
  sessionNameMap,
  statusOrUnmarked,
  summarizeLocalPicks
} from './repository'
import {
  makePickThumb,
  normalizeLongEdge,
  normalizeQuality,
  normalizeWatermarkPosition,
  type PickLongEdge
} from './thumbs'
import { pickClientHtml } from './clientHtml'

/** manifest 上的可选扩展字段（协议允许未知字段被忽略，这里显式声明便于类型检查）。 */
export interface PickManifestWithExtras extends PickPackageManifest {
  /** 客户端工具里是否隐藏加片金额（只显示张数）。 */
  hideAmount?: boolean
  /** 轮次号：客户回传的 selections.round 用它，方便没有批次记录时也能对上。 */
  round?: number
}

/** 导出时最多处理多少张照片：防止一次误选整个超大项目卡死主进程。 */
const MAX_EXPORT_PHOTOS = 5000
/** ZIP 压缩级别（协议要求 zlib.level 6）。 */
const ZIP_LEVEL = 6
/** 预览图编码并发数（协议要求 2）。 */
const ENCODE_CONCURRENCY = 2
/** 默认水印文案：包内绝不出现无水印图。 */
const DEFAULT_WATERMARK = '仅供选片'

/** 归一化后的导出参数（所有字段都已夹取 / 清洗）。 */
interface NormalizedExportOptions {
  projectId: string
  sessionId?: string
  fileIds?: string[]
  longEdge: PickLongEdge
  quality: number
  watermarkText: string
  watermarkPosition: PickPackageImageOptionsPosition
  includedCount: number
  extraPrice: number
  currency: string
  studioName: string
  contact: string
  deadline: string
  message: string
  hideAmount: boolean
  targetPath?: string
}

type PickPackageImageOptionsPosition = PickPackageManifest['images']['watermark']['position']

function msg(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim() ? err.message : fallback
}

/** 导出取消：由 IPC 层翻译成「已取消导出」。 */
export class PickExportCancelled extends Error {
  constructor() {
    super('已取消导出')
    this.name = 'PickExportCancelled'
  }
}

/** 清洗文件名片段：去掉 Windows 非法字符与路径分隔符，压掉首尾点 / 空格。 */
function safeNamePart(text: unknown, fallback: string): string {
  const raw = typeof text === 'string' ? text : ''
  const cleaned = raw
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
  return cleaned.slice(0, 60).trim() || fallback
}

/** YYYYMMDD。 */
function dateStamp(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
}

/** 默认导出文件名：<项目名>-选片包-<场次名>-<YYYYMMDD>.zip（无场次时省略场次段）。 */
export function defaultExportName(projectName: unknown, sessionName: unknown, now = new Date()): string {
  const parts = [safeNamePart(projectName, '项目'), '选片包']
  if (typeof sessionName === 'string' && sessionName.trim()) parts.push(safeNamePart(sessionName, '场次'))
  parts.push(dateStamp(now))
  return `${parts.join('-')}.zip`
}

/** 把不可信的导出参数逐字段归一化；非法值一律回落默认值，不静默接受可疑输入。 */
function normalizeExportOptions(raw: unknown): NormalizedExportOptions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('导出参数格式不正确')
  const input = raw as PickPackageExportOptions & Record<string, unknown>
  const project = findProject(input.projectId)
  const config = projectPickConfig(project.id)

  const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim()
    ? input.sessionId.trim()
    : undefined

  let fileIds: string[] | undefined
  if (Array.isArray(input.fileIds)) {
    const out: string[] = []
    const seen = new Set<string>()
    for (const id of input.fileIds) {
      if (typeof id !== 'string' || !id || seen.has(id)) continue
      seen.add(id)
      out.push(id)
      if (out.length > MAX_EXPORT_PHOTOS) throw new Error(`一次最多导出 ${MAX_EXPORT_PHOTOS} 张照片`)
    }
    if (!out.length) throw new Error('本次选择没有可导出的照片')
    fileIds = out
  } else if (input.fileIds !== undefined && input.fileIds !== null) {
    throw new Error('要导出的照片列表格式不正确')
  }

  const rawWatermark = cleanText(input.watermarkText, 80)
  const watermarkText = rawWatermark || config.watermarkText || DEFAULT_WATERMARK
  const target = typeof input.targetPath === 'string' ? input.targetPath.trim() : ''

  return {
    projectId: project.id,
    sessionId,
    fileIds,
    longEdge: normalizeLongEdge(input.longEdge),
    quality: normalizeQuality(input.quality),
    watermarkText,
    watermarkPosition: normalizeWatermarkPosition(input.watermarkPosition),
    includedCount: clampNumber(input.includedCount, 0, PICK_COUNT_MAX, config.includedCount ?? 30),
    extraPrice: clampNumber(input.extraPrice, 0, PICK_PRICE_MAX, config.extraPrice ?? 80, 2),
    currency: cleanText(input.currency, 8) || config.currency || 'CNY',
    studioName: input.studioName === undefined ? (config.studioName ?? '') : cleanText(input.studioName, 80),
    contact: input.contact === undefined ? (config.contact ?? '') : cleanText(input.contact, 120),
    deadline: input.deadline === undefined ? (config.deadline ?? '') : cleanText(input.deadline, 20),
    message: input.message === undefined ? (config.message ?? '') : cleanText(input.message, 500),
    hideAmount: input.hideAmount === true,
    targetPath: target || undefined
  }
}

/** 弹保存对话框（未传 targetPath 时）。 */
async function showSaveDialog(
  parent: BrowserWindow | null,
  defaultName: string,
  projectRoot: string
): Promise<string | null> {
  const defaultPath = join(projectRoot, defaultName)
  const options = {
    title: '导出选片包',
    defaultPath,
    filters: [{ name: '选片包', extensions: ['zip'] }],
    properties: ['createDirectory' as const, 'showOverwriteConfirmation' as const]
  }
  const result = parent
    ? await dialog.showSaveDialog(parent, options)
    : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return null
  return result.filePath
}

/**
 * 解析并校验导出目标：
 * - 必须在项目根内，或等于「选择保存位置」对话框确认过的路径；
 * - 父目录必须已存在；扩展名必须是 .zip；
 * - 已存在的文件只允许覆盖对话框确认过的路径。
 */
async function resolveExportTarget(
  rawTarget: string | undefined,
  defaultName: string,
  parent: BrowserWindow | null,
  projectRoot: string
): Promise<string> {
  let picked = rawTarget
  let fromDialog = false
  if (!picked) {
    const chosen = await showSaveDialog(parent, defaultName, projectRoot)
    if (!chosen) throw new PickExportCancelled()
    picked = chosen
    fromDialog = true
  }
  if (!isAbsolute(picked) || isUncPath(picked)) throw new Error('导出路径必须是本地绝对路径')
  let target = resolvePath(picked)
  if (!/\.zip$/i.test(target)) {
    if (extname(target)) throw new Error('选片包导出文件必须是 .zip 格式')
    target = `${target}.zip`
  }
  // 对话框返回的路径在这里补完扩展名后再登记，保证「确认过的路径」与最终写入路径完全一致
  if (fromDialog) rememberExportTarget(target)
  const dir = dirname(target)
  let dirOk = false
  try {
    dirOk = statSync(dir).isDirectory()
  } catch {
    dirOk = false
  }
  if (!dirOk) throw new Error('保存位置不存在，请重新选择')

  const insideProject = isPathInside(projectRoot, target)
  const confirmed = fromDialog || isConfirmedExportTarget(target)
  if (!insideProject && !confirmed) {
    throw new Error('请先通过「选择保存位置」确定导出路径，不能写入未确认的位置')
  }
  const dirError = validateOutputDir(dir)
  if (dirError) throw new Error(dirError)
  if (existsSync(target) && !confirmed) {
    throw new Error('目标文件已存在，请换一个文件名或重新选择保存位置')
  }
  return target
}

/** 小并发池：按 ENCODE_CONCURRENCY 并行处理，失败由单张回调自己吞掉。 */
async function runPool<T>(items: T[], limit: number, worker: (item: T, index: number) => Promise<void>): Promise<void> {
  let cursor = 0
  const size = Math.max(1, Math.min(limit, items.length))
  const runners: Promise<void>[] = []
  for (let i = 0; i < size; i++) {
    runners.push((async () => {
      for (;;) {
        const index = cursor
        cursor += 1
        if (index >= items.length) return
        await worker(items[index], index)
      }
    })())
  }
  await Promise.all(runners)
}

/** 把 manifest 写成 `window.PHOTO_MANIFEST = <JSON>`（UTF-8 无 BOM）。 */
function manifestScript(manifest: PickManifestWithExtras): string {
  const json = JSON.stringify(manifest)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
  return `window.PHOTO_MANIFEST = ${json}\n`
}

/** 使用说明.txt 内容（纯文本，客户用记事本就能看）。 */
function instructionsText(manifest: PickManifestWithExtras): string {
  const lines = [
    '灵析管理 · 摄影选片包 使用说明',
    '',
    '一、怎么选片',
    '1. 把整个 zip 解压到一个文件夹（不要在压缩包里直接打开）。',
    '2. 用 Chrome 或 Edge 浏览器打开文件夹里的 index.html。',
    '3. 点缩略图看大图：滚轮缩放，← / → 翻页，按 1 已选、2 备选、3 不采用、0 未标，也可以点按钮。',
    '4. 需要说明的照片可以在下方备注框写一句话（最多 500 字）。',
    '5. 选完点「完成选片」。',
    '',
    '二、怎么回传（二选一）',
    '1. 推荐：把整个选片包文件夹重新压缩成 zip，原样发回工作室。',
    '2. 或者：把生成的 ' + manifest.packageId + '.lxpick 文件发回工作室。',
    '   浏览器支持直接写回时，结果会保存到选片包内的 data/selections.json，',
    '   同时保留历史副本 data/selections-<保存时间>.json。',
    '',
    '三、隐私说明',
    '选片工具完全离线运行：不联网、不上传、不统计，所有标记只存在你自己的电脑上。',
    '包内只有加了水印的小图，没有原始照片。',
    '',
    '四、常见问题',
    '· 打开后提示「无法读取选片包」：请确认 index.html 与 data 文件夹在同一层，并换 Chrome / Edge 打开。',
    '· 点完成没有反应：请允许浏览器下载文件，或换 Chrome / Edge。',
    '· 想重新选：重新打开 index.html 会从空白开始；之前的 selections.json 不会被自动读取。',
    '',
    '选片截止：' + (manifest.studio.deadline || '以工作室通知为准'),
    '联系方式：' + (manifest.studio.contact || '见工作室通知')
  ]
  return `${lines.join('\r\n')}\r\n`
}

/** 单个 zip 条目：用 archiver 的 file() 逐个写入，保证目录结构与协议一致。 */
function zipDirectory(srcDir: string, target: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    // 先写到同目录临时文件，成功后再改名：中途失败不会留下半个 zip
    const temp = `${target}.part-${nanoid(6)}`
    const output = createWriteStream(temp, { flags: 'wx' })
    const archive = new ZipArchive({ zlib: { level: ZIP_LEVEL } })
    let settled = false
    const cleanupTemp = (): void => {
      try {
        unlinkSync(temp)
      } catch {
        /* 临时文件可能已经被改名或不存在 */
      }
    }
    const onError = (err: unknown): void => {
      if (settled) return
      settled = true
      archive.abort()
      output.destroy()
      cleanupTemp()
      reject(new Error(msg(err, '生成 zip 失败')))
    }
    output.on('close', () => {
      if (settled) return
      settled = true
      try {
        renameSync(temp, target)
        resolvePromise()
      } catch (err) {
        cleanupTemp()
        reject(new Error(`保存选片包失败：${msg(err, '无法写入目标文件')}`))
      }
    })
    output.on('error', onError)
    archive.on('error', onError)
    archive.on('warning', onError)
    archive.pipe(output)
    archive.directory(srcDir, false)
    void archive.finalize().catch(onError)
  })
}

/** 上次崩溃 / 强制退出留下的临时目录，超过这个时间就清掉。 */
const STALE_TEMP_MS = 24 * 60 * 60 * 1000

/** 清理 pick-tmp 下超过 24 小时的残留目录（正常导出会自己删干净）。 */
function cleanStalePickTemp(root: string): void {
  try {
    if (!existsSync(root)) return
    const now = Date.now()
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(root, entry.name)
      try {
        if (now - statSync(dir).mtimeMs < STALE_TEMP_MS) continue
        removeSync(dir)
      } catch {
        /* 单个目录清理失败不影响本次导出 */
      }
    }
  } catch {
    /* pick-tmp 不可读时忽略 */
  }
}

interface PendingPhoto {
  file: ProjectFile
  photo: PickPackagePhoto
}

/**
 * 导出选片包主流程（由 IPC 层调用）。
 * 抛出的都是可直接展示的中文错误。
 */
export async function runPickExport(raw: unknown, parent: BrowserWindow | null): Promise<PickPackageExportResult> {
  const options = normalizeExportOptions(raw)
  const project = findProject(options.projectId)
  const projectRoot = projectRootOf(project)
  const sessionNames = sessionNameMap(project)
  const sessionName = options.sessionId
    ? (sessionNames.get(options.sessionId) ?? options.sessionId)
    : undefined

  // 1. 选出要导出的照片：项目内图片 / RAW，按相对路径排序
  let files = photoFilesOf(project.id, options.sessionId)
  if (options.fileIds) {
    const allowed = new Set(options.fileIds)
    files = files.filter((file) => allowed.has(file.id))
    if (files.length !== allowed.size) throw new Error('选片范围已变化，请刷新后重新核对')
  }
  if (files.length === 0) {
    throw new Error(options.sessionId ? '该场次下没有可导出的照片' : '项目里没有可导出的照片')
  }
  if (files.length > MAX_EXPORT_PHOTOS) {
    throw new Error(`一次最多导出 ${MAX_EXPORT_PHOTOS} 张照片，请先筛选场次或手动选择`)
  }

  // 2. 目标路径（对话框确认 / 项目根内允许，其余一律拒绝）
  const defaultName = defaultExportName(project.name, sessionName)
  const target = await resolveExportTarget(options.targetPath, defaultName, parent, projectRoot)

  const packageId = `pk_${nanoid()}`
  const tempRoot = join(store.getDataDir(), 'pick-tmp', packageId)
  const dataDir = join(tempRoot, 'data')
  const thumbsDir = join(dataDir, 'thumbs')
  const generatedAt = Date.now()
  const skipped: PickPackageExportResult['skipped'] = []
  const pending: Array<PendingPhoto | null> = new Array(files.length).fill(null)

  let packageBytes = 0
  // 轮次号在写 manifest 前定下来，保证包内 round 与批次记录一致
  const roundNo = nextRoundNo(project.id)
  // 顺手清掉上次崩溃留下的临时目录（正常导出在 finally 里已删除）
  cleanStalePickTemp(join(store.getDataDir(), 'pick-tmp'))
  try {
    try {
      ensureDirSync(thumbsDir)
    } catch (err) {
      throw new Error(`创建临时目录失败：${msg(err, '数据目录不可写')}`)
    }

    // 3. 逐张编码预览图（并发 2），失败记 skipped 继续
    await runPool(files, ENCODE_CONCURRENCY, async (file, index) => {
      if (!isValidFileId(file.id)) {
        skipped.push({ fileId: file.id, name: file.name, reason: '文件 id 不合法，无法写入选片包' })
        return
      }
      let sourcePath: string
      try {
        sourcePath = absOf(file, projectRoot)
      } catch (err) {
        skipped.push({ fileId: file.id, name: file.name, reason: msg(err, '文件路径不在项目目录内') })
        return
      }
      let encoded: Awaited<ReturnType<typeof makePickThumb>>
      try {
        encoded = await makePickThumb({
          srcPath: sourcePath,
          name: file.name,
          longEdge: options.longEdge,
          quality: options.quality,
          watermarkText: options.watermarkText,
          watermarkPosition: options.watermarkPosition
        })
      } catch (err) {
        skipped.push({ fileId: file.id, name: file.name, reason: msg(err, '生成预览图失败') })
        return
      }
      let digest: string
      try {
        digest = originalDigest(file)
      } catch (err) {
        skipped.push({ fileId: file.id, name: file.name, reason: msg(err, '无法计算原图摘要') })
        return
      }
      try {
        writeFileSync(join(thumbsDir, `${file.id}.jpg`), encoded.buffer)
      } catch (err) {
        skipped.push({ fileId: file.id, name: file.name, reason: `写入预览图失败：${msg(err, '磁盘写入失败')}` })
        return
      }
      const local = file.picks?.local
      const photo: PickPackagePhoto = {
        id: file.id,
        seq: 0, // 编码成功后再按原始顺序统一编号
        file: `thumbs/${file.id}.jpg`,
        name: file.name,
        width: file.exif?.width ?? encoded.width,
        height: file.exif?.height ?? encoded.height,
        digest,
        star: 0,
        pickState: local
          ? {
              status: statusOrUnmarked(local.status),
              updatedAt: typeof local.updatedAt === 'number' ? local.updatedAt : 0,
              ...(local.note ? { note: local.note } : {})
            }
          : { status: 'unmarked', updatedAt: 0 }
      }
      if (typeof file.exif?.takenAt === 'number') photo.takenAt = file.exif.takenAt
      const groupId = file.sessionId ?? options.sessionId
      if (groupId) photo.groupId = groupId
      pending[index] = { file, photo }
    })

    const ready = pending.filter((item): item is PendingPhoto => item !== null)
    if (ready.length === 0) {
      const first = skipped[0]?.reason
      throw new Error(first ? `没有可导出的照片：${first}` : '没有可导出的照片')
    }

    // 4. 统一编号 + 汇总分组
    const photos: PickPackagePhoto[] = []
    const groups: PickPackageGroup[] = []
    const groupSeen = new Set<string>()
    ready.forEach((item, index) => {
      item.photo.seq = index + 1
      photos.push(item.photo)
      const groupId = item.photo.groupId
      if (groupId && !groupSeen.has(groupId)) {
        groupSeen.add(groupId)
        groups.push({ id: groupId, name: sessionNames.get(groupId) ?? sessionIdValueName(groupId) })
      }
    })

    // 5. manifest
    const manifest: PickManifestWithExtras = {
      formatVersion: 1,
      packageId,
      projectId: project.id,
      generatedAt,
      studio: {
        name: options.studioName,
        ...(options.contact ? { contact: options.contact } : {}),
        ...(options.deadline ? { deadline: options.deadline } : {}),
        ...(options.message ? { message: options.message } : {})
      },
      quota: {
        included: options.includedCount,
        extraPrice: options.extraPrice,
        currency: options.currency
      },
      images: {
        longEdge: options.longEdge,
        quality: options.quality,
        watermark: { text: options.watermarkText, position: options.watermarkPosition }
      },
      groups,
      photos,
      hideAmount: options.hideAmount,
      round: roundNo
    }
    if (options.sessionId) {
      manifest.sessionId = options.sessionId
      manifest.sessionName = sessionName
    }

    // 6. 写包内文件
    try {
      writeFileSync(join(tempRoot, 'index.html'), pickClientHtml(JSON.stringify(manifest)), 'utf8')
      writeFileSync(join(dataDir, 'manifest.js'), manifestScript(manifest), 'utf8')
      writeFileSync(join(tempRoot, '使用说明.txt'), instructionsText(manifest), 'utf8')
    } catch (err) {
      throw new Error(`写入选片包失败：${msg(err, '磁盘空间不足或没有写入权限')}`)
    }

    // 7. 打包
    await zipDirectory(tempRoot, target)
    try {
      packageBytes = statSync(target).size
    } catch {
      packageBytes = 0
    }
    if (packageBytes <= 0) throw new Error('选片包写入失败：生成的文件为空')

    // 8. 批次记录（导出失败 / 取消时不会留下记录）
    store.data.pickRounds.push({
      id: nanoid(),
      packageId,
      projectId: project.id,
      exportedAt: Date.now(),
      status: 'exported',
      round: roundNo,
      summary: summarizeLocalPicks(ready.map((item) => item.file)),
      ...(options.sessionId ? { sessionId: options.sessionId } : {})
    })
    store.save()

    return {
      zipPath: target,
      packageId,
      photoCount: photos.length,
      bytes: packageBytes,
      skipped
    }
  } finally {
    // 不留任何未加水印的中间图：整个临时目录删干净
    try {
      removeSync(tempRoot)
    } catch {
      /* 清理失败不影响导出结果 */
    }
    try {
      const parentDir = dirname(tempRoot)
      if (existsSync(parentDir) && readdirSync(parentDir).length === 0) rmdirSync(parentDir)
    } catch {
      /* 目录可能已被其它导出任务清理 */
    }
  }
}

/** 分组名兜底：没有场次名时用 id 的最后一段，避免 manifest 里出现空名称。 */
function sessionIdValueName(groupId: string): string {
  const tail = groupId.split(/[\\/]/).filter(Boolean).pop()
  return tail || groupId
}
