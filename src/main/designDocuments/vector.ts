import type { VectorDesign, VectorPaint } from '../../shared/vectorDesign'
import { createDesignDocument, digest, MAX_MANIFEST_BYTES, parseManifest, type DesignDocument } from './document'

function numbers(value: unknown, count: number): value is number[] {
  return Array.isArray(value) && value.length === count && Array.from(value).every(Number.isFinite)
}

function validPaint(paint: VectorPaint | undefined, allowSpot = true): boolean {
  if (paint === undefined) return true
  if (!paint) return false
  if (paint.model === 'spot') return allowSpot && typeof paint.name === 'string' && Boolean(paint.name.trim()) &&
    Number.isFinite(paint.tint) && paint.tint >= 0 && paint.tint <= 100 &&
    Boolean(paint.alternate) && validPaint(paint.alternate, false)
  return (paint.model === 'rgb' || paint.model === 'cmyk') &&
    numbers(paint.channels, paint.model === 'rgb' ? 3 : 4) &&
    paint.channels.every(value => value >= 0 && value <= (paint.model === 'rgb' ? 255 : 100))
}

function validateVector(vector: VectorDesign): void {
  if (vector?.format !== 'lingxi.vector' || vector.version !== 1 || vector.units !== 'pt' ||
      vector.coordinates !== 'y-up' || !Array.isArray(vector.artboards) || !vector.artboards.length ||
      !Array.isArray(vector.nodes)) throw new Error('矢量文档结构无效或版本不受支持')
  for (const artboard of vector.artboards) {
    if (!artboard || typeof artboard.name !== 'string' || !numbers(artboard.rect, 4) ||
        artboard.rect[2] <= artboard.rect[0] || artboard.rect[1] <= artboard.rect[3]) {
      throw new Error('矢量画板范围无效')
    }
  }
  const nodes = new Map<string, string>()
  for (const node of vector.nodes) {
    if (!node || typeof node.id !== 'string' || !node.id || nodes.has(node.id) ||
        typeof node.parentId !== 'string' || typeof node.name !== 'string' ||
        typeof node.visible !== 'boolean' || typeof node.locked !== 'boolean' || !Number.isFinite(node.order) ||
        !['layer', 'group', 'compound', 'path', 'text'].includes(node.type) ||
        !node.appearance || !Number.isFinite(node.appearance.opacity) ||
        node.appearance.opacity < 0 || node.appearance.opacity > 1) {
      throw new Error('矢量图层或对象无效')
    }
    if (node.parentId ? !['layer', 'group', 'compound'].includes(nodes.get(node.parentId) ?? '') : node.type !== 'layer') {
      throw new Error('矢量对象层级无效')
    }
    nodes.set(node.id, node.type)
    const effects = node.appearance.effects
    if (effects !== undefined && (node.type !== 'path' || !Array.isArray(effects) || effects.length > 32 ||
        Array.from(effects).some(effect => !effect || (effect.type === 'round-corners'
          ? !Number.isFinite(effect.radius) || effect.radius < 0 || effect.radius > 10000
          : effect.type !== 'offset-path' || !Number.isFinite(effect.offset) || Math.abs(effect.offset) > 10000 ||
            ![0, 1, 2].includes(effect.join) || !Number.isFinite(effect.miterLimit) ||
            effect.miterLimit < 1 || effect.miterLimit > 1000)))) throw new Error('矢量实时效果参数无效')
    const stroke = node.appearance.stroke
    if (!validPaint(node.appearance.fill) || !validPaint(stroke?.paint)) throw new Error('矢量颜色无效')
    if (stroke && (!stroke.paint || !Number.isFinite(stroke.width) || stroke.width < 0 ||
        !Number.isFinite(stroke.miterLimit) || stroke.miterLimit < 1 ||
        !['butt', 'round', 'square'].includes(stroke.cap) || !['miter', 'round', 'bevel'].includes(stroke.join))) {
      throw new Error('矢量描边无效')
    }
    if (node.type === 'path' && (typeof node.closed !== 'boolean' ||
        !['nonzero', 'evenodd'].includes(node.fillRule) || !Array.isArray(node.points) || !node.points.length ||
        node.points.some(point => !point || !numbers(point.anchor, 2) || !numbers(point.left, 2) ||
          !numbers(point.right, 2) || typeof point.smooth !== 'boolean'))) throw new Error('矢量路径无效')
    if (node.type === 'text') {
      if (typeof node.text !== 'string' || typeof node.font !== 'string' || !node.font ||
          !Number.isFinite(node.size) || node.size <= 0 || !numbers(node.anchor, 2)) throw new Error('矢量文字无效')
      const layout = node.layout
      if (layout && (typeof layout.closed !== 'boolean' || !Array.isArray(layout.points) || !layout.points.length ||
          layout.points.some(point => !point || !numbers(point.anchor, 2) ||
            !numbers(point.left, 2) || !numbers(point.right, 2) || typeof point.smooth !== 'boolean') ||
          (layout.kind === 'area' ? (![layout.rows, layout.columns].every(n => Number.isSafeInteger(n) && n > 0) ||
            ![layout.rowGutter, layout.columnGutter, layout.spacing].every(Number.isFinite))
            : layout.kind !== 'path' || !Number.isFinite(layout.start) || !Number.isFinite(layout.end)))) {
        throw new Error('文字框或沿路径文字结构无效')
      }
      if (node.runs !== undefined) {
        if (!Array.isArray(node.runs)) throw new Error('文字样式范围无效')
        let end = 0
        for (const run of node.runs) {
          if (!run || run.start !== end || !Number.isSafeInteger(run.end) || run.end <= end ||
              typeof run.font !== 'string' || !run.font || !Number.isFinite(run.size) || run.size <= 0 ||
              !validPaint(run.fill)) throw new Error('文字样式范围无效')
          end = run.end
        }
        if (end !== node.text.length) throw new Error('文字与样式的长度不一致')
      }
    }
  }
}

function payload(vector: VectorDesign): Buffer {
  validateVector(vector)
  const data = Buffer.from(JSON.stringify(vector))
  if (data.length > MAX_MANIFEST_BYTES) throw new Error('矢量文档超过编解码大小上限')
  return data
}

export function createVectorDocument(documentId: string, vector: VectorDesign): DesignDocument {
  return createDesignDocument({ documentId, kind: 'vector', schemaVersion: 1 }, new Map([['document', payload(vector)]]))
}

export function readVectorDocument(document: DesignDocument): VectorDesign {
  const part = document.manifest.parts.find(item => item.key === 'document')
  const raw = part && document.blobs.get(part.sha256)
  if (document.manifest.kind !== 'vector' || document.manifest.schemaVersion !== 1 ||
      !raw || raw.length > MAX_MANIFEST_BYTES) throw new Error('矢量文档格式不受支持')
  const vector = JSON.parse(raw.toString('utf8')) as VectorDesign
  validateVector(vector)
  return vector
}

/** Change the editable payload without removing embedded colours or other document resources. */
export function setVectorDocument(document: DesignDocument, vector: VectorDesign): DesignDocument {
  readVectorDocument(document)
  const data = payload(vector)
  const sha256 = digest(data)
  const parts = document.manifest.parts.map(part => part.key === 'document'
    ? { key: 'document', sha256, size: data.length } : part)
  const blobs = new Map<string, Buffer>()
  for (const part of parts) {
    const bytes = part.sha256 === sha256 ? data : document.blobs.get(part.sha256)
    if (!bytes) throw new Error('矢量文档资源缺失')
    blobs.set(part.sha256, bytes)
  }
  return { manifest: parseManifest({ ...document.manifest, parts }), blobs }
}
