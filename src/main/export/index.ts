// 一键导出模块 —— 实现「定稿文件」打包导出。
// 将标注为「定稿」的 .ai 文件及其链接图片 / 字体 / 版本快照整理到目标目录，
// 可选生成定稿清单（xlsx）并打包为 zip。
import { ipcMain, dialog, BrowserWindow } from 'electron'
import { join, relative, basename, extname } from 'path'
import { ensureDirSync, copySync, existsSync, readdirSync, statSync } from 'fs-extra'
import { createWriteStream } from 'fs'
import archiver from 'archiver'
import ExcelJS from 'exceljs'
import {
  CH,
  type IpcResult,
  type ExportOptions,
  type ExportResult,
  type AiParseResult
} from '@shared/types'
import { store, FINAL_LABEL_NAME } from '@/store'
import { parseAiFile } from '../ai'

/** 生成不存在冲突的目标文件路径：name.ext -> name(1).ext -> name(2).ext ... */
function uniquePath(dir: string, fileName: string): string {
  const ext = extname(fileName)
  const base = basename(fileName, ext)
  let candidate = join(dir, fileName)
  let i = 1
  while (existsSync(candidate)) {
    candidate = join(dir, `${base}(${i})${ext}`)
    i += 1
  }
  return candidate
}

/** 生成不存在冲突的目标目录名：name -> name(1) -> name(2) ... */
function uniqueDir(parent: string, name: string): string {
  let candidate = join(parent, name)
  let i = 1
  while (existsSync(candidate)) {
    candidate = join(parent, `${name}(${i})`)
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
      isDir = statSync(p).isDirectory()
    } catch {
      continue
    }
    if (isDir) {
      if (p === excludeDir) continue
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

async function runExport(options: ExportOptions): Promise<ExportResult> {
  const project = store.data.projects.find((p) => p.id === options.projectId)
  if (!project) throw new Error('项目不存在或已被删除，请重新选择项目')

  // 1. 判定「定稿」文件集合
  const finalFiles = store.data.files.filter(
    (f) =>
      f.projectId === options.projectId &&
      f.labelIds.some((id) => store.data.labels.find((l) => l.id === id)?.name === FINAL_LABEL_NAME)
  )
  if (finalFiles.length === 0) throw new Error('该项目没有标注为「定稿」的文件')

  // 2. 目标目录（必填）
  const targetDir = options.targetDir
  if (!targetDir) throw new Error('请选择导出目录')

  const projectRoot = project.rootPath
  const finalDir = join(targetDir, '定稿文件')
  const imagesDir = join(targetDir, '链接图')
  const fontsDir = join(targetDir, '字体')
  const othersDir = join(targetDir, '其他文件')
  const versionsDir = join(targetDir, '版本快照')

  ensureDirSync(targetDir)
  ensureDirSync(finalDir)
  if (options.includeLinkedImages) {
    ensureDirSync(imagesDir)
    ensureDirSync(othersDir)
  }
  if (options.includeFonts) ensureDirSync(fontsDir)
  if (options.includeVersions) ensureDirSync(versionsDir)

  const exportedFiles: string[] = []
  const missingAssets: string[] = []
  const missingSet = new Set<string>()
  const copiedKeys = new Set<string>()

  const rel = (p: string): string => relative(targetDir, p).replace(/\\/g, '/')
  const pushMissing = (p: string): void => {
    if (!missingSet.has(p)) {
      missingSet.add(p)
      missingAssets.push(p)
    }
  }
  /** 复制资源到目标目录（按 dedupKey 去重），返回相对路径；不存在返回 null。 */
  const copyAsset = (src: string, destDir: string, dedupKey: string): string | null => {
    if (copiedKeys.has(dedupKey)) return null
    if (!existsSync(src)) return null
    copiedKeys.add(dedupKey)
    const dest = uniquePath(destDir, basename(src))
    copySync(src, dest)
    return rel(dest)
  }

  // AI 解析结果缓存（同一文件仅解析一次）
  const aiCache = new Map<string, AiParseResult | null>()

  // 3~6. 逐文件复制
  for (const f of finalFiles) {
    const absPath = join(projectRoot, f.relativePath)

    // 定稿文件
    if (existsSync(absPath)) {
      const dest = uniquePath(finalDir, f.name)
      copySync(absPath, dest)
      exportedFiles.push(rel(dest))
    } else {
      pushMissing(absPath)
    }

    // AI 解析（缓存；不存在则跳过）
    let ai: AiParseResult | null = null
    if (existsSync(absPath)) {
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
            if (out) exportedFiles.push(out)
          } else {
            pushMissing(asset.path)
          }
        } else if (asset.type === 'other' && options.includeLinkedImages) {
          if (asset.exists && src) {
            const out = copyAsset(src, othersDir, src)
            if (out) exportedFiles.push(out)
          } else {
            pushMissing(asset.path)
          }
        } else if (asset.type === 'font' && options.includeFonts) {
          if (asset.exists && src) {
            const out = copyAsset(src, fontsDir, `font:${basename(src)}`)
            if (out) exportedFiles.push(out)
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
          if (v.snapshotPath && existsSync(v.snapshotPath)) {
            const dest = uniquePath(groupDir, basename(v.snapshotPath))
            copySync(v.snapshotPath, dest)
            exportedFiles.push(rel(dest))
          } else if (v.snapshotPath) {
            pushMissing(v.snapshotPath)
          }
        }
      }
    }
  }

  // 5. 递归扫描项目根目录下的字体文件
  if (options.includeFonts) {
    const fontFiles: string[] = []
    collectFontFiles(projectRoot, fontFiles, targetDir)
    for (const p of fontFiles) {
      const out = copyAsset(p, fontsDir, `font:${basename(p)}`)
      if (out) exportedFiles.push(out)
    }
  }

  // 7. 生成定稿清单 xlsx
  let tablePath: string | undefined
  if (options.includeTable) {
    tablePath = join(targetDir, '定稿清单.xlsx')
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('定稿清单')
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

    finalFiles.forEach((f, idx) => {
      const ai = aiCache.get(f.id) ?? null
      const categoryName = store.data.categories.find((c) => c.id === f.categoryId)?.name ?? ''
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
    zipPath = targetDir + '.zip'
    await zipDirectory(targetDir, zipPath)
  } catch {
    zipPath = undefined
  }

  // 9. 返回结果
  return {
    success: true,
    targetDir,
    zipPath,
    tablePath,
    exportedFiles,
    missingAssets,
    message: `已导出 ${finalFiles.length} 个定稿文件`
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
      return { ok: true, data: r.canceled ? null : (r.filePaths[0] ?? null) }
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
