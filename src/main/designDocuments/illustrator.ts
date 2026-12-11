import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { VectorTextLayout } from '../../shared/vectorDesign'
import { collectIllustratorInventory } from './illustratorHostScript'

const run = promisify(execFile)
const MAX_REPORT_BYTES = 16 * 1024 * 1024

type Pair = [number, number]
type Rect = [number, number, number, number]

export interface IllustratorPathPoint {
  anchor: Pair
  left: Pair
  right: Pair
  pointType: string
}

export interface IllustratorInventory {
  hostVersion: string
  colorSpace: string
  artboards: { name: string; rect: Rect }[]
  layers: { id: string; parentId: string; name: string; visible: boolean; locked: boolean }[]
  objects: { id: string; parentId: string; type: string; name: string; hidden: boolean; locked: boolean }[]
  paths: { objectId: string; closed: boolean; clipping: boolean; filled: boolean; stroked: boolean;
    points: IllustratorPathPoint[] }[]
  swatches?: { name: string; paint: string; spotCode?: string; tint?: number }[]
  swatchWarnings?: string[]
  issues?: Record<string, string>
  appearances?: Record<string, { opacity: number; blend: string; clipped: boolean; order: number }>
  paints?: Record<string, { fill: string; stroke: string; width: number; cap: string; join: string;
    miterLimit: number; dashed: boolean; evenOdd: boolean; overprint: boolean }>
  textLayouts?: Record<string, VectorTextLayout>
  textRuns?: Record<string, { start: number; end: number; font: string; size: number; fill: string }[]>
  texts?: Record<string, { supported: boolean; contents: string; anchor: Pair; font: string; size: number; fill: string }>
  /** A DOM inventory alone never proves that live effects/appearance can be reproduced. */
  appearanceVerified: false
}

export function parseIllustratorInventory(raw: string): IllustratorInventory {
  const lines = raw.trimEnd().split(/\r?\n/)
  function decode(line: string): string[] { return line.split('|').map(decodeURIComponent) }
  const [marker, hostVersion, colorSpace, ...extra] = decode(lines[0])
  if (marker === 'ERROR') throw new Error(`Illustrator 读取失败：${hostVersion}`)
  if (marker !== 'LINGXI_ILLUSTRATOR_1' || !hostVersion || !colorSpace || extra.length) {
    throw new Error('Illustrator 返回了无法识别的盘点结果')
  }
  const result: IllustratorInventory = {
    hostVersion, colorSpace, artboards: [], layers: [], objects: [], paths: [], appearanceVerified: false
  }
  const ids = new Set<string>()
  const paths = new Map<string, IllustratorInventory['paths'][number]>()
  function addId(id: string, parentId: string) {
    if (!id || ids.has(id) || (parentId && !ids.has(parentId))) throw new Error('Illustrator 对象层级无效')
    ids.add(id)
  }
  function number(value: string): number {
    if (!value || !Number.isFinite(Number(value))) throw new Error('Illustrator 坐标无效')
    return Number(value)
  }
  function bool(value: string): boolean {
    if (value !== '0' && value !== '1') throw new Error('Illustrator 布尔字段无效')
    return value === '1'
  }
  for (const line of lines.slice(1)) {
    const [kind, ...fields] = decode(line)
    if (kind === 'BOARD' && fields.length === 5) {
      const [name, left, top, right, bottom] = fields
      result.artboards.push({ name, rect: [number(left), number(top), number(right), number(bottom)] })
    } else if (kind === 'LAYER' && fields.length === 5) {
      const [id, parentId, name, visible, locked] = fields
      addId(id, parentId)
      result.layers.push({ id, parentId, name, visible: bool(visible), locked: bool(locked) })
    } else if (kind === 'ITEM' && fields.length === 6) {
      const [id, parentId, type, name, hidden, locked] = fields
      addId(id, parentId)
      result.objects.push({ id, parentId, type, name, hidden: bool(hidden), locked: bool(locked) })
    } else if (kind === 'SWATCH' && fields.length === 4) {
      const [name, paint, spotCode, tint] = fields
      const swatches = result.swatches ??= []
      swatches.push({ name, paint, spotCode: spotCode || undefined, tint: tint ? number(tint) : undefined })
    } else if (kind === 'SWATCH_UNSUPPORTED' && fields.length === 2) {
      const warnings = result.swatchWarnings ??= []
      warnings.push(fields.join('：'))
    } else if (kind === 'ISSUE' && fields.length === 2) {
      const [id, message] = fields
      if (result.objects.at(-1)?.id !== id) throw new Error('Illustrator 诊断缺少对应对象')
      const issues = result.issues ??= Object.create(null)
      issues[id] = issues[id] ? issues[id] + '；' + message : message
    } else if (kind === 'APPEARANCE' && fields.length === 5) {
      const [id, opacity, blend, clipped, order] = fields
      if (result.objects.at(-1)?.id !== id) throw new Error('Illustrator 外观缺少对应对象')
      ;(result.appearances ??= Object.create(null))[id] = {
        opacity: number(opacity), blend, clipped: bool(clipped), order: number(order)
      }
    } else if (kind === 'PAINT' && fields.length === 10) {
      const [id, fill, stroke, width, cap, join, miterLimit, dashed, evenOdd, overprint] = fields
      if (!paths.has(id)) throw new Error('Illustrator 填充缺少对应路径')
      ;(result.paints ??= Object.create(null))[id] = {
        fill, stroke, width: number(width), cap, join, miterLimit: number(miterLimit),
        dashed: bool(dashed), evenOdd: bool(evenOdd), overprint: bool(overprint)
      }
    } else if (kind === 'TEXT' && fields.length === 8) {
      const [id, supported, contents, x, y, font, size, fill] = fields
      if (result.objects.at(-1)?.id !== id) throw new Error('Illustrator 文字缺少对应对象')
      ;(result.texts ??= Object.create(null))[id] = {
        supported: bool(supported), contents, anchor: [number(x), number(y)], font, size: number(size), fill
      }
    } else if ((kind === 'TEXTAREA' && fields.length === 7) || (kind === 'TEXTPATH' && fields.length === 4)) {
      const [id, closed, a, b, c, d, e] = fields
      if (!result.texts?.[id] || result.textLayouts?.[id]) throw new Error('Illustrator 文本框缺少对应对象')
      const layouts = result.textLayouts ??= Object.create(null)
      layouts[id] = kind === 'TEXTAREA'
        ? { kind: 'area', closed: bool(closed), points: [], rows: number(a), columns: number(b),
          rowGutter: number(c), columnGutter: number(d), spacing: number(e) }
        : { kind: 'path', closed: bool(closed), points: [], start: number(a), end: number(b) }
    } else if (kind === 'TEXTPOINT' && fields.length === 8) {
      const [id, ax, ay, lx, ly, rx, ry, pointType] = fields
      const layout = result.textLayouts?.[id]
      if (!layout) throw new Error('Illustrator 文本路径锚点缺少对应文本框')
      layout.points.push({ anchor: [number(ax), number(ay)], left: [number(lx), number(ly)],
        right: [number(rx), number(ry)], smooth: pointType === 'PointType.SMOOTH' })
    } else if (kind === 'RUN' && fields.length === 6) {
      const [id, start, end, font, size, fill] = fields
      if (!result.texts?.[id]) throw new Error('Illustrator 文字样式缺少对应对象')
      const runs = result.textRuns ??= Object.create(null)
      ;(runs[id] ??= []).push({ start: number(start), end: number(end), font, size: number(size), fill })
    } else if (kind === 'PATH' && fields.length === 5) {
      const [objectId, closed, clipping, filled, stroked] = fields
      if (result.objects.at(-1)?.id !== objectId || result.objects.at(-1)?.type !== 'PathItem' ||
          paths.has(objectId)) throw new Error('Illustrator 路径缺少对应对象')
      const path = { objectId, closed: bool(closed), clipping: bool(clipping),
        filled: bool(filled), stroked: bool(stroked), points: [] }
      paths.set(objectId, path)
      result.paths.push(path)
    } else if (kind === 'POINT' && fields.length === 8) {
      const [id, ax, ay, lx, ly, rx, ry, pointType] = fields
      const path = paths.get(id)
      if (!path) throw new Error('Illustrator 锚点缺少对应路径')
      path.points.push({ anchor: [number(ax), number(ay)], left: [number(lx), number(ly)],
        right: [number(rx), number(ry)], pointType })
    } else {
      throw new Error('Illustrator 盘点记录格式无效')
    }
  }
  if (!result.artboards.length) throw new Error('Illustrator 文档没有可读取的画板')
  return result
}

/** Reads the native Adobe DOM on Windows. No native Lingxi file is produced by this diagnostic. */
export async function inspectIllustratorDocument(path: string, appearanceCopy?: string, marker?: string): Promise<IllustratorInventory> {
  if (process.platform !== 'win32') throw new Error('Illustrator 宿主盘点目前支持 Windows')
  const source = resolve(path)
  if (extname(source).toLowerCase() !== '.ai' || !(await lstat(source)).isFile()) {
    throw new Error('请选择一个本地 Illustrator .ai 文件')
  }
  const script = `(${collectIllustratorInventory.toString()})(${JSON.stringify(source)
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')}, File, ${JSON.stringify(appearanceCopy ?? '')}, ${JSON.stringify(marker ?? '')})`
  return parseIllustratorInventory(await runIllustratorScript(script))
}

export async function runIllustratorScript(script: string): Promise<string> {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    "if (-not [type]::GetTypeFromProgID('Illustrator.Application')) { throw 'Illustrator COM host is unavailable' }",
    "$illustrator = New-Object -ComObject 'Illustrator.Application'",
    '$illustrator.DoJavaScript($env:LINGXI_ILLUSTRATOR_SCRIPT)'
  ].join('\n')
  const { stdout } = await run('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')
  ], {
    windowsHide: true, timeout: 60_000, maxBuffer: MAX_REPORT_BYTES,
    env: { ...process.env, LINGXI_ILLUSTRATOR_SCRIPT: script }
  })
  return stdout
}
