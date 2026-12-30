import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { extname } from 'node:path'
import type { VectorAppearance, VectorDesign, VectorNode, VectorPaint, VectorTextRun } from '../../shared/vectorDesign'
import { readBounded } from './localFiles'
import { nativeDesignDocumentCodec } from './codec'
import type { IllustratorInventory } from './illustrator'
import { parseNativeAI } from './illustratorNative'
import { createVectorDocument } from './vector'

function paint(value: string): VectorPaint | undefined {
  if (value.startsWith('spot|')) {
    const [, code, rawTint, alternateValue] = value.split('|')
    const tint = Number(rawTint)
    const alternate = alternateValue && paint(alternateValue)
    const name = decodeURIComponent(code)
    if (!name.trim() || !Number.isFinite(tint) || tint < 0 || tint > 100 ||
        !alternate || alternate.model === 'spot') throw new Error('专色身份或替代颜色无效')
    return { model: 'spot', name, tint, alternate }
  }
  const [model, ...raw] = value.split(',')
  const channels = raw.map(Number)
  if (model === 'none' && !channels.length) return undefined
  if (channels.some(n => !Number.isFinite(n) || n < 0)) throw new Error('颜色数值无效')
  const [a, b, c, d] = channels
  if (model === 'rgb' && channels.length === 3 && channels.every(n => n <= 255)) return { model, channels: [a, b, c] }
  if (model === 'cmyk' && channels.length === 4 && channels.every(n => n <= 100)) return { model, channels: [a, b, c, d] }
  if (model === 'gray' && channels.length === 1 && a <= 100) {
    const gray = 255 * (1 - a / 100)
    return { model: 'rgb', channels: [gray, gray, gray] }
  }
  throw new Error(`不支持的填充或描边：${model}`)
}

export function illustratorToVector(inventory: IllustratorInventory): VectorDesign {
  const nodes: VectorNode[] = inventory.layers.map((layer, order) => ({
    ...layer, type: 'layer', order, appearance: { opacity: 1 }
  }))
  const paths = new Map(inventory.paths.map(path => [path.objectId, path]))
  const issues: string[] = []
  for (const object of inventory.objects) {
    try {
      const issue = inventory.issues?.[object.id]
      if (issue) throw new Error(issue)
      const style = inventory.appearances?.[object.id]
      if (!style || style.blend !== 'BlendModes.NORMAL' || style.clipped || style.opacity < 0 || style.opacity > 100) {
        throw new Error('缺少外观数据，或包含剪切组／混合模式')
      }
      const appearance: VectorAppearance = { opacity: style.opacity / 100 }
      const base = { id: object.id, parentId: object.parentId, name: object.name,
        visible: !object.hidden, locked: object.locked, order: style.order, appearance }
      if (!base.visible) throw new Error('隐藏对象的外观无法通过画面对照验证')
      if (object.type === 'GroupItem') {
        nodes.push({ ...base, type: 'group' })
      } else if (object.type === 'PathItem') {
        const path = paths.get(object.id)
        const colors = inventory.paints?.[object.id]
        if (!path?.points.length || !colors || path.clipping || colors.dashed || colors.overprint) {
          throw new Error('缺少路径数据，或使用剪切、虚线、叠印')
        }
        appearance.fill = paint(colors.fill)
        const stroke = paint(colors.stroke)
        if (stroke) {
          const cap = new Map([['StrokeCap.BUTTENDCAP', 'butt'], ['StrokeCap.ROUNDENDCAP', 'round'], ['StrokeCap.PROJECTINGENDCAP', 'square']] as const).get(colors.cap as never)
          const join = new Map([['StrokeJoin.MITERENDJOIN', 'miter'], ['StrokeJoin.ROUNDENDJOIN', 'round'], ['StrokeJoin.BEVELENDJOIN', 'bevel']] as const).get(colors.join as never)
          if (!cap || !join || colors.width < 0 || colors.miterLimit < 1) throw new Error('描边参数无法还原')
          appearance.stroke = { paint: stroke, width: colors.width, cap, join, miterLimit: colors.miterLimit }
        }
        nodes.push({ ...base, type: 'path', closed: path.closed,
          fillRule: colors.evenOdd ? 'evenodd' : 'nonzero',
          points: path.points.map(point => ({ anchor: point.anchor, left: point.left, right: point.right,
            smooth: point.pointType === 'PointType.SMOOTH' })) })
      } else if (object.type === 'TextFrame') {
        const text = inventory.texts?.[object.id]
        if (!text?.supported) throw new Error('文字包含不支持的排版或局部样式')
        const runs: VectorTextRun[] = []
        for (const run of inventory.textRuns?.[object.id] ?? []) {
          const fill = paint(run.fill)
          const previous = runs.at(-1)
          if (previous && previous.end === run.start && previous.font === run.font &&
              previous.size === run.size && JSON.stringify(previous.fill) === JSON.stringify(fill)) previous.end = run.end
          else runs.push({ ...run, fill })
        }
        const font = runs[0]?.font ?? text.font
        const size = runs[0]?.size ?? text.size
        if (!font || size <= 0) throw new Error('文字字体或字号无法读取')
        appearance.fill = runs.length ? runs[0].fill : paint(text.fill)
        nodes.push({ ...base, type: 'text', text: text.contents, anchor: text.anchor, font, size,
          ...(runs.length > 1 ? { runs } : {}),
          ...(inventory.textLayouts?.[object.id] ? { layout: inventory.textLayouts[object.id] } : {}) })
      } else {
        throw new Error(`不支持的对象类型：${object.type}`)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      issues.push(`${object.name || object.type} [${object.id}]：${message}`)
    }
  }
  for (const layer of inventory.layers) {
    if (!layer.visible) issues.push(`${layer.name} [${layer.id}]：隐藏图层的外观无法验证`)
  }
  if (issues.length) throw new Error(`无法完整迁移 Illustrator 文档：\n${issues.slice(0, 25).join('\n')}${issues.length > 25 ? `\n另有 ${issues.length - 25} 项` : ''}`)
  return { format: 'lingxi.vector', version: 1, units: 'pt', coordinates: 'y-up', artboards: inventory.artboards, nodes }
}

export async function importIllustratorEditable(source: string, destination: string, documentId = randomUUID()) {
  if (extname(destination).toLowerCase() !== '.lxvt') throw new Error('Illustrator 迁移目标必须为 .lxvt')
  const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (existing) throw new Error('迁移目标已存在，请选择新文件名')
  const document = await readIllustratorEditable(source, documentId)
  await nativeDesignDocumentCodec.writeNew(destination, document)
  return document
}

export async function readIllustratorEditable(source: string, documentId = randomUUID(), warnings?:Set<string>) {
  if (extname(source).toLowerCase() !== '.ai') throw new Error('请选择 AI 源稿')
  const bytes = await readBounded(source)
  try {
    return createVectorDocument(documentId,await parseNativeAI(bytes))
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const pdf=bytes.subarray(0,1024).includes(Buffer.from('%PDF-'))
    try {
      if(!pdf)throw Error('没有 PDF 兼容页')
      const { parseCompatibleAI } = await import('./illustratorPdf')
      const vector=await parseCompatibleAI(bytes,warnings)
      if(warnings?.size)vector.sourceColorWarnings?.push(...warnings)
      return createVectorDocument(documentId,vector)
    } catch (fallback) {
      // Last resort for interactive opening only. A strict conversion must never
      // silently replace unsupported content with partial geometry.
      if(warnings){
        const issues=new Set<string>()
        try{
          const vector=await parseNativeAI(bytes,issues)
          issues.add('AI 原始内容未能完整还原，当前为部分恢复的可编辑副本。')
          vector.sourceColorWarnings=[...issues]
          const doc=createVectorDocument(documentId,vector)
          issues.forEach(s=>warnings.add(s))
          return doc
        }catch{ /* displaySource can still show a preview */ }
      }
      if(!pdf)throw new Error('AI 源稿无法解析。'+reason)
      const detail = fallback instanceof Error ? fallback.message : String(fallback)
      throw new Error('AI 原始对象无法完整读取（' + reason + '）。兼容内容也无法编辑（' + detail + '）。已保留原件。')
    }
  }
}
