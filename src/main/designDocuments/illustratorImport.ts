import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { inflateSync } from 'node:zlib'
import { sha256File } from '../util/fileDigest'
import type { ColorSwatch, ProcessColor } from '../../shared/designColors'
import type { VectorAppearance, VectorDesign, VectorNode, VectorPaint, VectorPoint, VectorTextRun } from '../../shared/vectorDesign'
import { setDesignColors } from './colors'
import { readBounded } from './localFiles'
import { readIllustratorLiveEffects } from './illustratorEffects'
import { nativeDesignDocumentCodec } from './codec'
import { inspectIllustratorDocument, runIllustratorScript, type IllustratorInventory } from './illustrator'
import { buildCmykProof, renderIllustratorProof } from './illustratorHostScript'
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

function illustratorSwatches(inventory: IllustratorInventory): { swatches: ColorSwatch[]; warnings: string[] } {
  const swatches: ColorSwatch[] = []
  const warnings = [...(inventory.swatchWarnings ?? [])]
  for (const sample of inventory.swatches ?? []) {
    try {
      const values = sample.paint.split(',')
      let color: ProcessColor | undefined
      if (values[0] === 'lab' && values.length === 4) {
        const [l, a, b] = values.slice(1).map(Number)
        if (![l, a, b].every(Number.isFinite) || l < 0 || l > 100 || a < -128 || a > 127 || b < -128 || b > 127) {
          throw new Error('Lab 数值无效')
        }
        color = { model: 'lab', channels: [l, a, b] }
      } else {
        const value = paint(sample.paint)
        if (value?.model === 'spot') throw new Error('色样包含嵌套专色')
        color = value
      }
      if (!color || !sample.name.trim() || sample.name.length > 250 ||
          (sample.spotCode && sample.spotCode.length > 250) ||
          (sample.tint !== undefined && (sample.tint < 0 || sample.tint > 100))) throw new Error('色样参数无效')
      swatches.push({ id: randomUUID(), name: sample.name, color: sample.spotCode
        ? { model: 'spot', library: { provider: 'illustrator', name: '文档专色' },
          code: sample.spotCode, tint: sample.tint, alternate: color }
        : color })
    } catch (error) {
      warnings.push(sample.name + '：' + (error instanceof Error ? error.message : String(error)))
    }
  }
  return { swatches, warnings }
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

function xml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]!)
}

function svgPaint(color?: VectorPaint): string {
  if (!color) return 'none'
  if (color.model !== 'rgb') throw new Error('当前画面对照仅验证 RGB 文档，CMYK 需要印刷色彩渲染')
  return `rgb(${color.channels.map(value => value / 255 * 100 + '%').join(',')})`
}

function point([x, y]: VectorPoint): string { return `${x} ${-y}` }

export function renderVectorProofSvg(vector: VectorDesign, index: number): string {
  const [left, top, right, bottom] = vector.artboards[index].rect
  const width = right - left
  const height = top - bottom
  if (!(width > 0 && height > 0 && width <= 4096 && height <= 4096)) {
    throw new Error('画板尺寸超出当前验证范围')
  }
  const children = new Map<string, VectorNode[]>()
  for (const node of vector.nodes) {
    const entries = children.get(node.parentId) ?? []
    entries.push(node)
    children.set(node.parentId, entries)
  }
  function render(id: string): string {
    return (children.get(id) ?? []).slice().sort((a, b) => {
      if (a.type === 'layer' && b.type === 'layer') return b.order - a.order
      return a.order - b.order
    }).map(node => {
      if (!node.visible) return ''
      const opacity = `opacity="${node.appearance.opacity}"`
      if (node.type === 'layer' || node.type === 'group') return `<g ${opacity}>${render(node.id)}</g>`
      const fill = `fill="${svgPaint(node.appearance.fill)}"`
      if (node.type === 'text') return `<text ${opacity} ${fill} x="${node.anchor[0]}" y="${-node.anchor[1]}" font-family="${xml(node.font)}" font-size="${node.size}" xml:space="preserve">${xml(node.text)}</text>`
      if (node.type !== 'path') throw new Error('矢量校验遇到不支持的对象')
      const { points } = node
      let d = `M ${point(points[0].anchor)}`
      const segments = node.closed ? points.length : points.length - 1
      for (let j = 0; j < segments; j++) {
        const a = points[j]
        const b = points[(j + 1) % points.length]
        d += ` C ${point(a.right)} ${point(b.left)} ${point(b.anchor)}`
      }
      if (node.closed) d += ' Z'
      const stroke = node.appearance.stroke
      const style = stroke ? `stroke="${svgPaint(stroke.paint)}" stroke-width="${stroke.width}" stroke-linecap="${stroke.cap}" stroke-linejoin="${stroke.join}" stroke-miterlimit="${stroke.miterLimit}"` : ''
      return `<path ${opacity} ${fill} ${style} fill-rule="${node.fillRule}" d="${d}"/>`
    }).join('')
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}pt" height="${height}pt" viewBox="${left} ${-top} ${width} ${height}">${render('')}</svg>`
}

function pngRender(data: Buffer): Buffer {
  const chunks: Buffer[] = []
  let header: Buffer | undefined
  for (let offset = 8; offset + 12 <= data.length;) {
    const size = data.readUInt32BE(offset)
    const end = offset + 12 + size
    if (end > data.length) throw new Error('Illustrator 渲染文件损坏')
    const type = data.toString('ascii', offset + 4, offset + 8)
    if (type === 'IHDR') header = data.subarray(offset + 8, end - 4)
    if (type === 'IDAT') chunks.push(data.subarray(offset + 8, end - 4))
    offset = end
  }
  if (!header || !chunks.length) throw new Error('Illustrator 未生成 PNG 渲染结果')
  return Buffer.concat([header, inflateSync(Buffer.concat(chunks), { maxOutputLength: 70 * 1024 * 1024 })])
}

async function verifyIllustratorRendering(source: string, vector: VectorDesign, nativeProof: boolean): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'lingxi-ai-proof-'))
  try {
    const candidates = vector.artboards.map((_, index) => join(directory, nativeProof ? 'vector.json' : `vector-${index}.svg`))
    const originals = vector.artboards.map((_, index) => join(directory, `original-${index}`))
    const outputs = vector.artboards.map((_, index) => join(directory, `rendered-${index}`))
    if (nativeProof) {
      for (const { rect: [left, top, right, bottom] } of vector.artboards) {
        if (!(right - left > 0 && right - left <= 4096 && top - bottom > 0 && top - bottom <= 4096)) {
          throw new Error('画板尺寸超出当前验证范围')
        }
      }
      await writeFile(candidates[0], JSON.stringify(vector).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029'), 'utf8')
    } else {
      for (const [index, path] of candidates.entries()) await writeFile(path, renderVectorProofSvg(vector, index), 'utf8')
    }
    const args = [resolve(source), candidates, originals, outputs].map(value => JSON.stringify(value)
      .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029'))
    const builder = nativeProof ? ', ' + buildCmykProof.toString() : ''
    const script = `var proofHost = app; var nativeProofHost = app; (${renderIllustratorProof.toString()})(${args.join(',')}, File${builder})`
    const result = await runIllustratorScript(script)
    if (result.trim() !== 'OK') throw new Error('Illustrator 未完成画面对照')
    for (const [index, original] of originals.entries()) {
      const before = pngRender(await readFile(original + '.png'))
      const after = pngRender(await readFile(outputs[index] + '.png'))
      if (!before.equals(after)) throw new Error(`画板「${vector.artboards[index].name}」渲染不一致，已终止迁移`)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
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

export async function readIllustratorEditable(source: string, documentId = randomUUID()) {
  const revision = sha256File(source)
  const inventory = await inspectIllustratorDocument(source)
  const vector = illustratorToVector(inventory)
  const cmyk = inventory.colorSpace === 'DocumentColorSpace.CMYK'
  if (!cmyk && inventory.colorSpace !== 'DocumentColorSpace.RGB') throw new Error('Illustrator 文档颜色模式不受支持')
  const { swatches, warnings } = illustratorSwatches(inventory)
  vector.sourceColorMode = cmyk ? 'cmyk' : 'rgb'
  if (warnings.length) vector.sourceColorWarnings = warnings
  const nativeProof = cmyk || vector.nodes.some(node => node.appearance.fill?.model === 'spot' ||
    node.appearance.stroke?.paint.model === 'spot' || (node.type === 'text' && Boolean(node.layout || node.runs?.length || /[\r\n]/.test(node.text))))
  try {
    await verifyIllustratorRendering(source, vector, nativeProof)
  } catch (verificationError) {
    const temp = await mkdtemp(join(tmpdir(), 'lingxi-ai-effects-'))
    try {
      const snapshot = join(temp, 'appearance.ai')
      const marker = 'LingxiEffect' + randomUUID().replace(/-/g, '') + 'X'
      const marked = await inspectIllustratorDocument(source, snapshot, marker)
      const effects = readIllustratorLiveEffects(await readBounded(snapshot, 128 * 1024 * 1024), marker)
      if (!effects.size || JSON.stringify(marked.objects) !== JSON.stringify(inventory.objects)) throw verificationError
      for (const [id, stack] of effects) {
        const node = vector.nodes.find(node => node.id === id)
        if (node?.type !== 'path') throw new Error(`对象 [${id}] 的实时效果未关联到可编辑路径`)
        node.appearance.effects = stack
      }
      createVectorDocument(documentId, vector)
      await verifyIllustratorRendering(source, vector, true)
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
  if (sha256File(source) !== revision) throw new Error('原稿在迁移期间发生变化')
  const document = createVectorDocument(documentId, vector)
  return swatches.length ? setDesignColors(document, { version: 1, profiles: [],
    palettes: [{ id: 'illustrator-swatches', name: 'Illustrator 文档色板', swatches }] }) : document
}
