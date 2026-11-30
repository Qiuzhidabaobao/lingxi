// 一键导出模块 —— 支持自定义导出范围的文件打包导出。
// 按 scope 解析导出文件集合（定稿 / 全部 / 手动选择 / 汇总文件夹），
// 将其链接图片 / 字体 / 版本快照整理到目标目录，可选生成清单（xlsx）并打包为 zip。
import { ipcMain, dialog, BrowserWindow } from 'electron'
import { join, relative, basename, extname, resolve } from 'path'
import { ensureDirSync, copySync, existsSync, readdirSync, lstatSync, statSync } from 'fs-extra'
import { createWriteStream, writeFileSync } from 'fs'
import archiver from 'archiver'
import ExcelJS from 'exceljs'
import {
  CH,
  type IpcResult,
  type ExportBlockedFile,
  type ExportOptions,
  type ExportResult,
  type ExportScope,
  type Project,
  type ProjectFile,
  type AiParseResult
} from '@shared/types'
import { store, FINAL_LABEL_NAME } from '@/store'
import { detectColorMode, parseAiFile } from '../ai'
import {
  isPathInside,
  isRealPathInside,
  resolveProjectFile,
  validateOutputDir
} from '@/util/security'

/**
 * 内置「印刷交付」标注名称：待导出集合里只要包含带该标注的文件，
 * 就必须全部为 CMYK 色彩模式（与本次导出范围无关）。
 */
const PRINT_DELIVERY_LABEL_NAME = '印刷交付'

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

/** 递归收集目录下所有字体文件（.ttf/.otf/.woff/.woff2）。 */
function collectFontFiles(dir: string, out: string[], excludeDir: string): void {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const name of entries) {
    if (name === '.designfm' || name === 'node_modules') continue
    const p = join(dir, name)
    let isDir = false
    try {
      // 用 lstat 判断：目录联接 / 符号链接一律跳过，避免递归到项目外或形成自环
      if (lstatSync(p).isSymbolicLink()) continue
      isDir = lstatSync(p).isDirectory()
    } catch {
      continue
    }
    if (isDir) {
      if (p === excludeDir) continue
      // 历史导出产物目录（带隐藏标记）：不再收集其中的字体，避免把上次导出的包重复打包
      if (existsSync(join(p, EXPORT_MARKER_NAME))) continue
      collectFontFiles(p, out, excludeDir)
    } else if (/\.(ttf|otf|woff|woff2)$/i.test(name)) {
      out.push(p)
    }
  }
}

/** 将目录打包为 zip（内容平铺在压缩包根目录）。 */
function zipDirectory(srcDir: string, outPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const output = createWriteStream(outPath)
    const archive = archiver('zip', { zlib: { level: 9 } })
    output.on('close', () => resolve())
    output.on('error', (err) => reject(err))
    archive.on('error', (err) => reject(err))
    archive.on('warning', () => {
      // 忽略打包告警（如个别文件被移动），不影响整体成功
    })
    archive.pipe(output)
    archive.directory(srcDir, false)
    void archive.finalize()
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

  // final：项目内带「定稿」标注的文件
  const finalFiles = projectFiles.filter((f) =>
    f.labelIds.some((id) => store.data.labels.find((l) => l.id === id)?.name === FINAL_LABEL_NAME)
  )
  if (finalFiles.length === 0) throw new Error('该项目没有标注为「定稿」的文件')
  return { scope: 'final', files: finalFiles, scopeLabel: '定稿文件' }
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
    return '定稿'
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

async function runExport(options: ExportOptions): Promise<ExportResult> {
  const project = store.data.projects.find((p) => p.id === options.projectId)
  if (!project) throw new Error('项目不存在或已被删除，请重新选择项目')

  // 1. 按导出范围解析文件集合
  const { scope, files: exportFiles, scopeLabel } = resolveExportFiles(options)
  const isFinalScope = scope === 'final'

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

  // 印刷交付：按「导出集合的内容」判定，而不是只看本次 scope ——
  // 只要待导出文件里带有「印刷交付」标注的文件，无论 scope 是 label / all / selected /
  // group / final，都必须全部为 CMYK。检查在创建导出目录 / 复制文件之前完成，
  // 不合格时直接返回拦截清单，不创建任何目标文件夹。
  // 按名称取全部同名标注 id：旧数据里可能残留同名标注，只取一个会漏检。
  const printLabelIds = new Set(
    store.data.labels.filter((l) => l.name === PRINT_DELIVERY_LABEL_NAME).map((l) => l.id)
  )
  const printFiles = exportFiles.filter((f) => f.labelIds.some((id) => printLabelIds.has(id)))
  if (printFiles.length > 0) {
    const blockedFiles: ExportBlockedFile[] = []
    for (const f of printFiles) {
      // 重新读盘检测颜色模式：db 里的 colorMode 只是上次扫描的快照，
      // 文件被替换 / 改内容后旧值不可信（也不跟随扫描时「UNKNOWN 不覆盖」的旧值）。
      const absPath = resolveProjectFile(project.rootPath, f.relativePath)
      const colorMode =
        absPath && existsSync(absPath) ? await detectColorMode(absPath) : ('UNKNOWN' as const)
      // 文件不存在 / 无法识别 / 非 CMYK 一律拦截（fail-closed）
      if (colorMode !== 'CMYK') {
        blockedFiles.push({
          fileId: f.id,
          name: f.name,
          relativePath: f.relativePath,
          colorMode
        })
      }
    }
    if (blockedFiles.length > 0) {
      return {
        success: false,
        targetDir,
        exportedFiles: [],
        missingAssets: [],
        blockedFiles,
        message: `印刷交付要求全部文件为 CMYK 模式，当前有 ${blockedFiles.length} 个文件不符合`
      }
    }
  }

  const projectRoot = project.rootPath
  // 每次导出都建独立子目录，避免多次导出互相覆盖，也避免把 targetDir 里已有内容一起打包。
  // 文件夹名默认按文件标注生成（用户可改），重名时由 uniqueDir 追加 (1) / (2) 后缀。
  const folderName = defaultExportFolderName(options, exportFiles, project)
  const exportRoot = uniqueDir(targetDir, folderName)
  // 非定稿范围时主文件夹改名「导出文件」，避免把非定稿文件叫成定稿
  const mainDir = join(exportRoot, isFinalScope ? '定稿文件' : '导出文件')
  const imagesDir = join(exportRoot, '链接图')
  const fontsDir = join(exportRoot, '字体')
  const othersDir = join(exportRoot, '其他文件')
  const versionsDir = join(exportRoot, '版本快照')

  ensureDirSync(exportRoot)
  // 写入隐藏标记文件：项目扫描看到它就跳过整个导出目录，
  // 避免导出到项目根下的包被下次扫描当成项目文件重新索引。
  try {
    writeFileSync(join(exportRoot, EXPORT_MARKER_NAME), `designfm-export ${project.id}\n`, 'utf8')
  } catch {
    /* 标记写入失败不影响本次导出，只是扫描时可能再次索引到导出包 */
  }
  ensureDirSync(mainDir)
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
    if (!existsSync(src)) return null
    // AI 里的链接资源路径来自文件内容（可能是恶意的绝对路径），只复制项目目录内的真实文件
    if (!isRealPathInside(projectRoot, src)) {
      pushMissing(src)
      return null
    }
    copiedKeys.add(dedupKey)
    const dest = uniquePath(destDir, basename(src))
    copySync(src, dest)
    return rel(dest)
  }

  // AI 解析结果缓存（同一文件仅解析一次）
  const aiCache = new Map<string, AiParseResult | null>()

  // 3~6. 逐文件复制（导出集合已由 resolveExportFiles 按范围解析）
  for (const f of exportFiles) {
    const absPath = resolveProjectFile(projectRoot, f.relativePath)
    if (!absPath) {
      pushMissing(f.relativePath)
      continue
    }

    // 导出文件本体
    if (existsSync(absPath)) {
      const dest = uniquePath(mainDir, f.name)
      copySync(absPath, dest)
      copiedFiles.push(rel(dest))
    } else {
      pushMissing(absPath)
    }

    // AI 解析（仅 .ai/.eps/.ps/.pdf 且不超过 64MB；其它类型不读文件内容）
    let ai: AiParseResult | null = null
    if (
      existsSync(absPath) &&
      AI_PARSE_EXTS.has(extname(absPath).toLowerCase()) &&
      f.size <= AI_PARSE_MAX_SIZE
    ) {
      if (!aiCache.has(f.id)) {
        aiCache.set(f.id, await parseAiFile(absPath).catch(() => null))
      }
      ai = aiCache.get(f.id) ?? null
    }

    // 链接资源（图片 / 其他 / 字体）
    if (ai) {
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
            const out = copyAsset(src, fontsDir, `font:${basename(src)}`)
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
          const snapshotAbs = v.snapshotPath ? store.resolveDataPath(v.snapshotPath) : ''
          if (
            snapshotAbs &&
            isPathInside(store.getVersionsDir(), snapshotAbs) &&
            existsSync(snapshotAbs)
          ) {
            const dest = uniquePath(groupDir, basename(snapshotAbs))
            copySync(snapshotAbs, dest)
            copiedFiles.push(rel(dest))
          } else if (v.snapshotPath) {
            pushMissing(v.snapshotPath)
          }
        }
      }
    }
  }

  // 5. 递归扫描项目根目录下的字体文件（排除本次导出的子目录）
  if (options.includeFonts) {
    const fontFiles: string[] = []
    collectFontFiles(projectRoot, fontFiles, exportRoot)
    for (const p of fontFiles) {
      const out = copyAsset(p, fontsDir, `font:${basename(p)}`)
      if (out) copiedFiles.push(out)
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

    exportFiles.forEach((f, idx) => {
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

  // 8. 打包 zip（失败不影响成功）
  let zipPath: string | undefined
  try {
    // 不在已有文件上静默覆盖：重名时生成 xxx(1).zip
    zipPath = uniquePath(targetDir, `${basename(exportRoot)}.zip`)
    await zipDirectory(exportRoot, zipPath)
  } catch {
    zipPath = undefined
  }

  // 9. 返回结果
  return {
    success: true,
    targetDir: exportRoot,
    zipPath,
    tablePath,
    exportedFiles: copiedFiles,
    missingAssets,
    message: `已导出 ${exportFiles.length} 个文件（范围：${scopeLabel}）`
  }
}

export function registerExportIpc(): void {
  ipcMain.handle(CH.exportChooseDir, async (e): Promise<IpcResult<string | null>> => {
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

  ipcMain.handle(
    CH.exportRun,
    async (_e, options: ExportOptions): Promise<IpcResult<ExportResult>> => {
      try {
        return { ok: true, data: await runExport(options) }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  )
}
