// 2026-12-01 · 0.28.2 校验交付版本、资源与实际文件清单。
import { handleIpc } from '@/util/ipc'
import { randomUUID } from 'crypto'
import { archiveDelivery, registerDeliveryHistoryIpc } from './deliveryHistory'
// 一键导出模块 —— 支持自定义导出范围的文件打包导出。
// 按 scope 解析导出文件集合（定稿 / 全部 / 手动选择 / 汇总文件夹），
// 将其链接图片 / 字体 / 版本快照整理到目标目录，可选生成清单（xlsx）并打包为 zip。
import { dialog, BrowserWindow } from 'electron'
import { join, relative, basename, extname, resolve } from 'path'
import { ensureDirSync } from 'fs-extra'
import {
  constants, copyFileSync, createWriteStream, existsSync, mkdtempSync,
  renameSync, rmSync, statSync, writeFileSync
} from 'fs'
import { ZipArchive } from 'archiver'
import ExcelJS from 'exceljs'
import {
  CH,
  type IpcResult,
  type DeliveryBatch,
  type ExportBlockedFile,
  type ExportOptions,
  type ExportResult,
  type ExportScope,
  type Project,
  type ProjectFile,
  type AiParseResult
} from '@shared/types'
import { store } from '@/store'
import { roleLabelName } from '@shared/industry'
import { projectIndustry, roleLabelIds } from '@/industry/roles'
import { deliveryKey, verifyDelivery } from '@shared/workflow'
import { approvedSnapshot, hasFinalLabel, versionSnapshotPath } from '@/files/approvedVersion'
import { sha256File } from '@/util/fileDigest'
import { confirmExport } from '@/util/exportConfirmation'
import { detectColorMode, parseAiFile } from '../ai'
import {
  isDangerousRealFile,
  isProjectRegularFile,
  isUnlinkedPath,
  resolveProjectFile,
  validateOutputDir
} from '@/util/security'

/**
 * 印刷交付语义角色：待导出集合里只要包含带该角色标注的文件，
 * 就必须全部为 CMYK 色彩模式（与本次导出范围无关）。
 * 品牌版绑定「印刷交付」，摄影版绑定「待交付」，由行业 profile 决定。
 */

/** 最近一次由主进程目录对话框选中的导出位置；导出到项目根以外的路径只接受它。 */
let dialogPickedTargetDir: string | null = null

/**
 * 导出目录的隐藏标记文件名：导出成功后写在导出根目录里。
 * 项目扫描遇到它就跳过整个导出目录，导出到项目根下的包不会被文件库再次索引。
 */
export const EXPORT_MARKER_NAME = '.designfm-export'

/** 两个路径是否指向同一位置：Windows 下大小写不敏感（D:\a 与 d:\A 视为同一个）。 */
function isSamePath(a: string, b: string): boolean {
  try {
    const left = resolve(a)
    const right = resolve(b)
    return process.platform === 'win32'
      ? left.toLowerCase() === right.toLowerCase()
      : left === right
  } catch {
    return false
  }
}

/** 只对这些扩展名做 AI 解析；解析会把文件头部整块读入内存。 */
const AI_PARSE_EXTS = new Set(['.ai', '.eps', '.ps', '.pdf'])
/** AI 解析的文件大小上限（64MB）。 */
const AI_PARSE_MAX_SIZE = 64 * 1024 * 1024

/**
 * 目标文件名清洗：先去掉 Windows 非法字符与路径分隔符（顺带切断 ../ 之类的穿越），
 * 再取最后一段、去掉首尾空格 / 点。db.json 被篡改或异常数据时也不让 join 越界。
 */
function safeTargetName(name: string): string {
  const cleaned = basename(
    String(name ?? '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
  )
    .replace(/^[.\s]+|[.\s]+$/g, '')
    // 保留扩展名前提下的长度上限，避免超出文件系统限制
    .slice(0, 180)
  return cleaned || '未命名'
}

/** 生成不存在冲突的目标文件路径：name.ext -> name(1).ext -> name(2).ext ... */
function uniquePath(dir: string, fileName: string): string {
  const safe = safeTargetName(fileName)
  const ext = extname(safe)
  const base = basename(safe, ext)
  let candidate = join(dir, safe)
  let i = 1
  while (existsSync(candidate)) {
    candidate = join(dir, `${base}(${i})${ext}`)
    i += 1
  }
  return candidate
}

/** 生成不存在冲突的目标目录名：name -> name(1) -> name(2) ... */
function uniqueDir(parent: string, name: string): string {
  // 目录名同样来自标注名 / 文件夹名 / 用户输入，统一走清洗，避免异常数据拼出越界路径
  const safe = safeTargetName(name)
  let candidate = join(parent, safe)
  let i = 1
  while (existsSync(candidate)) {
    candidate = join(parent, `${safe}(${i})`)
    i += 1
  }
  return candidate
}

/** 时间戳格式化为 YYYY-MM-DD HH:mm:ss。 */
function formatTime(ms: number): string {
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

const FONT_FILE = /\.(ttf|otf|woff|woff2)$/i

/** 文档字体元数据与文件名精确匹配。遇到重名时由缺失清单提示人工处理。 */
function fontKey(name: string): string {
  return name.replace(/^[A-Z]{6}\+/, '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

function zipDirectory(srcDir: string, outPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const output = createWriteStream(outPath, { flags: 'wx' })
    const archive = new ZipArchive({ zlib: { level: 9 } })
    const onError = (err: Error): void => {
      archive.abort()
      output.destroy()
      reject(err)
    }
    output.on('close', () => resolve())
    output.on('error', onError)
    archive.on('error', onError)
    archive.on('warning', onError)
    archive.pipe(output)
    archive.directory(srcDir, false)
    void archive.finalize().catch(onError)
  })
}

/** 允许的导出范围白名单：渲染进程传入非法值时直接报错，不再静默回落到 final。 */
const EXPORT_SCOPES: readonly ExportScope[] = ['final', 'all', 'selected', 'group', 'label']

/**
 * 按 options.scope 解析要导出的文件集合（缺省按 final 处理，保持旧行为）。
 * selected 保持调用方传入的顺序；group 保持文件夹内 fileIds 的顺序。
 */
function resolveExportFiles(options: ExportOptions): {
  scope: ExportScope
  files: ProjectFile[]
  scopeLabel: string
} {
  const rawScope = options.scope ?? 'final'
  if (!EXPORT_SCOPES.includes(rawScope)) throw new Error('不支持的导出范围')
  const scope: ExportScope = rawScope
  const projectFiles = store.data.files.filter((f) => f.projectId === options.projectId)

  if (scope === 'all') {
    if (projectFiles.length === 0) throw new Error('该项目还没有文件')
    return { scope, files: projectFiles, scopeLabel: '全部文件' }
  }

  if (scope === 'selected') {
    const byId = new Map<string, ProjectFile>()
    for (const f of projectFiles) byId.set(f.id, f)
    const files: ProjectFile[] = []
    const seen = new Set<string>()
    // 去重 + 只保留属于当前项目的文件，顺序沿用传入的 fileIds
    for (const id of options.fileIds ?? []) {
      if (seen.has(id)) continue
      const f = byId.get(id)
      if (!f) continue
      seen.add(id)
      files.push(f)
    }
    if (files.length === 0) throw new Error('请至少选择一个要导出的文件')
    return { scope, files, scopeLabel: '手动选择' }
  }

  if (scope === 'group') {
    const group = store.data.groups.find(
      (g) => g.id === options.groupId && g.projectId === options.projectId
    )
    if (!group) throw new Error('汇总文件夹不存在或已被删除')
    const byId = new Map<string, ProjectFile>()
    for (const f of projectFiles) byId.set(f.id, f)
    const files: ProjectFile[] = []
    const seen = new Set<string>()
    for (const id of group.fileIds) {
      if (seen.has(id)) continue
      const f = byId.get(id)
      if (!f) continue
      seen.add(id)
      files.push(f)
    }
    if (files.length === 0) throw new Error('该文件夹里还没有文件')
    return { scope, files, scopeLabel: `文件夹「${group.name}」` }
  }

  if (scope === 'label') {
    if (!options.labelId) throw new Error('请选择要导出的标注')
    const label = store.data.labels.find((l) => l.id === options.labelId)
    if (!label) throw new Error('标注不存在或已被删除')
    const files = projectFiles.filter((f) => f.labelIds.includes(label.id))
    if (files.length === 0) throw new Error('该标注下还没有文件')
    return { scope, files, scopeLabel: `标注「${label.name}」` }
  }

  // final：项目内带当前行业 final 角色标注的文件
  const finalFiles = projectFiles.filter(hasFinalLabel)
  const finalName = roleLabelName('final', projectIndustry(options.projectId)) ?? '定稿'
  if (finalFiles.length === 0) throw new Error(`该项目没有标注为「${finalName}」的文件`)
  return { scope: 'final', files: finalFiles, scopeLabel: `${finalName}文件` }
}

/**
 * 导出文件夹名称：用户改过的名称优先，否则按导出范围 / 文件标注自动生成。
 * 返回值统一经过 safeTargetName 清洗，避免异常标注名 / 用户输入拼出越界路径。
 */
function defaultExportFolderName(
  options: ExportOptions,
  exportFiles: ProjectFile[],
  project: Project
): string {
  // 用户在界面上改过的名称：去掉首尾空白后优先使用
  const custom = String(options.exportFolderName ?? '').trim()
  if (custom) return safeTargetName(custom)

  const scope = options.scope ?? 'final'
  if (scope === 'label') {
    // 按标注导出：直接用标注名
    const label = store.data.labels.find((l) => l.id === options.labelId)
    if (label?.name) return safeTargetName(label.name)
  } else if (scope === 'group') {
    // 汇总文件夹导出：用文件夹名
    const group = store.data.groups.find(
      (g) => g.id === options.groupId && g.projectId === project.id
    )
    if (group?.name) return safeTargetName(group.name)
  } else if (scope === 'final') {
    return safeTargetName(roleLabelName('final', projectIndustry(project.id)) ?? '定稿')
  } else if (scope === 'all') {
    return '全部文件'
  } else if (scope === 'selected') {
    // 手动选择：统计选中文件的标注，取出现次数最多的标注；
    // 该标注覆盖全部或多数（严格过半）选中文件时才用它命名，否则各文件标注不一致
    const counts = new Map<string, number>()
    for (const f of exportFiles) {
      for (const id of f.labelIds) {
        // 已删除的标注不参与命名
        if (!store.data.labels.some((l) => l.id === id)) continue
        counts.set(id, (counts.get(id) ?? 0) + 1)
      }
    }
    let bestId = ''
    let bestCount = 0
    // Map 保持插入顺序，并列时取最先出现的标注，保证命名稳定
    for (const [id, count] of counts) {
      if (count > bestCount) {
        bestId = id
        bestCount = count
      }
    }
    if (bestId && bestCount * 2 > exportFiles.length) {
      const label = store.data.labels.find((l) => l.id === bestId)
      if (label?.name) return safeTargetName(label.name)
    }
  }
  // 推断不出合适名称时的兜底
  return '导出文件'
}

async function runExport(options: ExportOptions, window: BrowserWindow): Promise<ExportResult> {
  const project = store.data.projects.find((p) => p.id === options.projectId)
  if (!project) throw new Error('项目不存在或已被删除，请重新选择项目')

  // 1. 按导出范围解析文件集合
  const { scope, files: exportFiles, scopeLabel } = structuredClone(resolveExportFiles(options))
  const isFinalScope = scope === 'final'
  verifyDelivery(options.expectedDelivery, exportFiles.map(file => deliveryKey(file, hasFinalLabel(file))), false)

  // 2. 目标目录：缺省（一键导出）默认是项目根目录，也可以来自主进程的目录对话框。
  // 项目根目录由项目记录确定，不需要对话框确认；项目内的其它目录、项目外的任意目录，
  // 仍必须等于目录对话框刚返回的路径（Windows 下按大小写不敏感比较）。
  const targetDir = (options.targetDir ?? '').trim() || project.rootPath
  if (!targetDir) throw new Error('请选择导出目录')
  const isProjectRoot = isSamePath(targetDir, project.rootPath)
  if (!isProjectRoot) {
    if (!dialogPickedTargetDir || !isSamePath(targetDir, dialogPickedTargetDir)) {
      throw new Error('请重新选择导出位置')
    }
  }
  const dirError = validateOutputDir(targetDir)
  if (dirError) throw new Error(dirError)

  const projectRoot = project.rootPath
  const printLabelIds = new Set(roleLabelIds('printDelivery', projectIndustry(project.id)))
  const blockedFiles: ExportBlockedFile[] = []
  const needsReview = exportFiles.filter((file) => hasFinalLabel(file) && !file.approvedVersion)
  if (needsReview.length) {
    const names = needsReview.slice(0, 8).map((file) => file.name).join('、')
    throw new Error(`有 ${needsReview.length} 个旧定稿需要先在文件库确认版本：${names}`)
  }

  const staging = mkdtempSync(join(targetDir, '.lingxi-export-'))
  try {
    const exportRoot = join(staging, '交付')
    const folderName = defaultExportFolderName(options, exportFiles, project)
    const mainDir = join(exportRoot, isFinalScope ? '定稿文件' : '导出文件')
    const imagesDir = join(exportRoot, '链接图')
    const fontsDir = join(exportRoot, '字体')
    const othersDir = join(exportRoot, '其他文件')
    const versionsDir = join(exportRoot, '版本快照')
    ensureDirSync(mainDir)
    writeFileSync(join(exportRoot, EXPORT_MARKER_NAME), `designfm-export ${project.id}\n`, 'utf8')
    if (options.includeLinkedImages) {
      ensureDirSync(imagesDir)
      ensureDirSync(othersDir)
    }
    if (options.includeFonts) ensureDirSync(fontsDir)
    if (options.includeVersions) ensureDirSync(versionsDir)

    // 已复制到目标目录的文件（相对路径），最终作为 ExportResult.exportedFiles 返回
    const copiedFiles: string[] = []
    const missingAssets: string[] = []
    const missingSet = new Set<string>()
    const copiedKeys = new Set<string>()
    const linkedFontKeys = new Set<string>()
    const fontReferences = new Set<string>()
    const deliveredFiles: ProjectFile[] = []
    const archivedFiles: DeliveryBatch['files'] = []

    const rel = (p: string): string => relative(exportRoot, p).replace(/\\/g, '/')
    const pushMissing = (p: string): void => {
      if (!missingSet.has(p)) {
        missingSet.add(p)
        missingAssets.push(p)
      }
    }
    /** 复制资源到目标目录（按 dedupKey 去重），返回相对路径；不存在或越界返回 null。 */
    const copyAsset = (src: string, destDir: string, dedupKey: string): string | null => {
      if (copiedKeys.has(dedupKey)) return null
      if (!isProjectRegularFile(projectRoot, src) || isDangerousRealFile(src)) {
        pushMissing(src)
        return null
      }
      const dest = uniquePath(destDir, basename(src))
      copyFileSync(src, dest, constants.COPYFILE_EXCL)
      copiedKeys.add(dedupKey)
      return rel(dest)
    }

    // AI 解析结果缓存（同一文件仅解析一次）
    const aiCache = new Map<string, AiParseResult | null>()

    // 3~6. 逐文件复制（导出集合已由 resolveExportFiles 按范围解析）
    for (const f of exportFiles) {
      const workingPath = resolveProjectFile(projectRoot, f.relativePath)
      const final = hasFinalLabel(f)
      const source = final ? approvedSnapshot(f) : workingPath
      if (final && !source) throw new Error(`定稿快照缺失或内容已变化，请复核并重新确认：${f.name}`)

      const forPrint = f.labelIds.some((id) => printLabelIds.has(id))
      if (!source || (!final && !isProjectRegularFile(projectRoot, source)) || isDangerousRealFile(source)) {
        if (forPrint) blockedFiles.push({ fileId: f.id, name: f.name, relativePath: f.relativePath, colorMode: 'UNKNOWN' })
        pushMissing(f.relativePath)
        continue
      }
      const dest = uniquePath(mainDir, f.name)
      copyFileSync(source, dest, constants.COPYFILE_EXCL)
      const sha256 = sha256File(dest)
      if (final && sha256 !== f.approvedVersion?.sha256) {
        throw new Error(`定稿快照在导出期间变化：${f.name}`)
      }
      copiedFiles.push(rel(dest))
      deliveredFiles.push(f)
      archivedFiles.push({
        fileId: f.id,
        sourcePath: f.relativePath,
        versionId: final ? f.approvedVersion?.versionId : undefined,
        exportedPath: rel(dest),
        sha256
      })

      if (forPrint) {
        const colorMode = await detectColorMode(dest)
        if (colorMode !== 'CMYK') {
          blockedFiles.push({ fileId: f.id, name: f.name, relativePath: f.relativePath, colorMode })
        }
      }

      let ai: AiParseResult | null = null
      if ((options.includeLinkedImages || options.includeFonts || options.includeTable) &&
          AI_PARSE_EXTS.has(extname(dest).toLowerCase()) && statSync(dest).size <= AI_PARSE_MAX_SIZE) {
        ai = await parseAiFile(dest, {
          originalPath: workingPath ?? join(projectRoot, f.relativePath),
          projectRoot
        }).catch(() => null)
        aiCache.set(f.id, ai)
      }

      // 链接资源（图片 / 其他 / 字体）
      if (ai) {
        if (options.includeFonts) {
          for (const font of ai.fonts) fontReferences.add(font)
        }
        for (const asset of ai.linkedAssets) {
          const src = asset.resolvedPath || asset.path
          if (asset.type === 'image' && options.includeLinkedImages) {
            if (asset.exists && src) {
              const out = copyAsset(src, imagesDir, src)
              if (out) copiedFiles.push(out)
            } else {
              pushMissing(asset.path)
            }
          } else if (asset.type === 'other' && options.includeLinkedImages) {
            if (asset.exists && src) {
              const out = copyAsset(src, othersDir, src)
              if (out) copiedFiles.push(out)
            } else {
              pushMissing(asset.path)
            }
          } else if (asset.type === 'font' && options.includeFonts) {
            if (asset.exists && src) {
              const out = copyAsset(src, fontsDir, src)
              if (out || copiedKeys.has(src)) linkedFontKeys.add(fontKey(basename(src, extname(src))))
              if (out) copiedFiles.push(out)
            } else {
              pushMissing(asset.path)
            }
          }
        }
      }

      // 版本快照（按文件名分组）
      if (options.includeVersions) {
        const versions = store.data.versions.filter((v) => v.fileId === f.id)
        if (versions.length > 0) {
          const groupDir = uniqueDir(versionsDir, f.name)
          ensureDirSync(groupDir)
          for (const v of versions) {
            // 快照路径可能是旧数据的绝对路径，先按当前数据目录解析，再限制在 versions 目录内
            const snapshotAbs = versionSnapshotPath(f, v)
            if (snapshotAbs && !isDangerousRealFile(snapshotAbs)) {
              const dest = uniquePath(groupDir, basename(snapshotAbs))
              copyFileSync(snapshotAbs, dest, constants.COPYFILE_EXCL)
              copiedFiles.push(rel(dest))
            } else if (v.snapshotPath) {
              pushMissing(v.snapshotPath)
            }
          }
        }
      }
    }

    if (blockedFiles.length) {
      return {
        success: false,
        targetDir,
        exportedFiles: [],
        missingAssets: [],
        blockedFiles,
        message: `印刷交付要求全部文件为 CMYK 模式，当前有 ${blockedFiles.length} 个文件不符合`
      }
    }
    if (!deliveredFiles.length) throw new Error('没有可导出的普通项目文件')

    if (options.includeFonts && fontReferences.size) {
      const candidates = new Map<string, string[]>()
      for (const file of store.data.files) {
        if (file.projectId !== project.id || file.offline || !FONT_FILE.test(file.name)) continue
        const key = fontKey(basename(file.name, extname(file.name)))
        const path = resolveProjectFile(projectRoot, file.relativePath)
        if (!key || !path || !isProjectRegularFile(projectRoot, path)) continue
        const matches = candidates.get(key) ?? []
        matches.push(path)
        candidates.set(key, matches)
      }
      for (const font of fontReferences) {
        const key = fontKey(font)
        if (linkedFontKeys.has(key)) continue
        const matches = candidates.get(key)
        if (matches?.length === 1) {
          const path = matches[0]
          const out = copyAsset(path, fontsDir, path)
          if (out) copiedFiles.push(out)
        } else {
          pushMissing(`字体需人工确认：${font}`)
        }
      }
    }

    // 7. 生成清单 xlsx（仅定稿范围用「定稿清单」，其余范围含标注导出统一用「导出清单」）
    let tablePath: string | undefined
    if (options.includeTable) {
      const tableName = isFinalScope ? '定稿清单' : '导出清单'
      tablePath = uniquePath(exportRoot, `${tableName}.xlsx`)
      const wb = new ExcelJS.Workbook()
      const ws = wb.addWorksheet(tableName)
      ws.columns = [
        { header: '序号', key: 'no', width: 8 },
        { header: '文件名', key: 'name', width: 28 },
        { header: '分类', key: 'category', width: 16 },
        { header: '标注', key: 'labels', width: 24 },
        { header: '版本数', key: 'versionCount', width: 10 },
        { header: '大小(KB)', key: 'sizeKb', width: 12 },
        { header: '修改时间', key: 'mtime', width: 20 },
        { header: '相对路径', key: 'relativePath', width: 40 },
        { header: '链接图数', key: 'imageCount', width: 10 },
        { header: '字体数', key: 'fontCount', width: 10 }
      ]

      deliveredFiles.forEach((f, idx) => {
        const ai = aiCache.get(f.id) ?? null
        // 一个文件可属于多个分类：分类名去重后用「、」连接，没有分类时留空
        const categoryName = [
          ...new Set(
            f.categoryIds
              .map((id) => store.data.categories.find((c) => c.id === id)?.name)
              .filter((n): n is string => Boolean(n))
          )
        ].join('、')
        const labelNames = f.labelIds
          .map((id) => store.data.labels.find((l) => l.id === id)?.name)
          .filter((n): n is string => Boolean(n))
          .join('、')
        ws.addRow({
          no: idx + 1,
          name: f.name,
          category: categoryName,
          labels: labelNames,
          versionCount: f.versionCount,
          sizeKb: Number((f.size / 1024).toFixed(1)),
          mtime: formatTime(f.mtime),
          relativePath: f.relativePath,
          imageCount: ai ? ai.linkedAssets.filter((a) => a.type === 'image').length : 0,
          fontCount: ai ? ai.linkedAssets.filter((a) => a.type === 'font').length : 0
        })
      })

      const headerRow = ws.getRow(1)
      headerRow.font = { bold: true }
      headerRow.alignment = { vertical: 'middle' }

      await wb.xlsx.writeFile(tablePath)
    }

    const items = [...copiedFiles, ...(tablePath ? [rel(tablePath)] : [])]
    const listing = items.map((path) => path.replace(/[\r\n]/g, ' ')).join('\n')
    const manifest = join(exportRoot, '交付文件清单.txt')
    writeFileSync(manifest, `实际交付文件\n${listing}\n\n缺失或待确认项数：${missingAssets.length}\n`, 'utf8')

    const previewLimit = 45
    const detail = [
      ...items.slice(0, previewLimit).map((path) => path.replace(/[\r\n]/g, ' ')),
      ...(items.length > previewLimit ? [`另有 ${items.length - previewLimit} 项，完整清单随包提供`] : []),
      ...(missingAssets.length ? [`另有 ${missingAssets.length} 个缺失或待确认的资源`] : []),
      ...(options.includeFonts ? ['继续前请确认所列字体允许外发。'] : [])
    ].join('\n')
    if (!await confirmExport(window, '确认交付文件',
      `将导出 ${deliveredFiles.length} 个主文件，随附交付清单`, detail, manifest)) {
      return { success: false, cancelled: true, targetDir, exportedFiles: [], missingAssets: [] }
    }

    const targetError = validateOutputDir(targetDir)
    if (targetError || !isUnlinkedPath(staging, 'directory')) {
      throw new Error(targetError ?? '交付临时目录不可用')
    }
    const finalExportDir = uniqueDir(targetDir, folderName)
    let zipPath: string | undefined
    const stagedZip = join(staging, '交付.zip')
    let zipWarning = ''
    try {
      await zipDirectory(exportRoot, stagedZip)
    } catch (err) {
      zipWarning = `，ZIP 未生成：${err instanceof Error ? err.message : String(err)}`
    }

    // 用户确认后发布已预览的字节。ZIP 失败时保留完整文件夹并单独提示。
    renameSync(exportRoot, finalExportDir)
    if (!zipWarning) {
      const destination = uniquePath(targetDir, `${basename(finalExportDir)}.zip`)
      try {
        renameSync(stagedZip, destination)
        zipPath = destination
      } catch (err) {
        zipWarning = `，ZIP 未发布：${err instanceof Error ? err.message : String(err)}`
      }
    }
    let archiveWarning = ''
    if (archivedFiles.length) {
      try {
        await archiveDelivery({
          id: randomUUID(),
          projectId: project.id,
          name: basename(finalExportDir),
          exportedAt: Date.now(),
          files: archivedFiles
        }, finalExportDir)
      } catch (error) {
        archiveWarning = `交付记录未保存：${error instanceof Error ? error.message : String(error)}`
      }
    }
    return {
      success: true,
      targetDir: finalExportDir,
      zipPath,
      tablePath: tablePath ? join(finalExportDir, basename(tablePath)) : undefined,
      exportedFiles: copiedFiles,
      missingAssets,
      archiveWarning: archiveWarning || undefined,
      message: `已导出 ${deliveredFiles.length} 个主文件（范围：${scopeLabel}）${zipWarning}`
    }
  } finally {
    if (isUnlinkedPath(staging, 'directory')) rmSync(staging, { recursive: true, force: true })
  }
}

export function registerExportIpc(): void {
  registerDeliveryHistoryIpc()
  handleIpc(CH.exportChooseDir, async (e): Promise<IpcResult<string | null>> => {
    try {
      const win = BrowserWindow.fromWebContents(e.sender)
      const r = win
        ? await dialog.showOpenDialog(win, {
            properties: ['openDirectory', 'createDirectory']
          })
        : { canceled: true, filePaths: [] as string[] }
      const picked = r.canceled ? null : (r.filePaths[0] ?? null)
      // 只记录目录对话框真实选中的路径，导出时据此校验
      if (picked) dialogPickedTargetDir = picked
      return { ok: true, data: picked }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '选择目录失败' }
    }
  })

  handleIpc(
    CH.exportRun,
    async (e, options: ExportOptions): Promise<IpcResult<ExportResult>> => {
      try {
        const window = BrowserWindow.fromWebContents(e.sender)
        if (!window) return { ok: false, error: '窗口不可用' }
        return { ok: true, data: await runExport(options, window) }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  )
}
