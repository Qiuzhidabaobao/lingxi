import { RASTER_BLEND_MODES, type RasterAdjustment, type RasterDesign, type RasterSmartFilters } from '../../shared/rasterDesign'
import { digest, MAX_MANIFEST_BYTES, parseManifest, type DesignDocument } from './document'

export const RASTER_STRIDE = { rgba8: 4, cmyka8: 5, graya8: 2, rgba16: 8, cmyka16: 10, graya16: 4,
  rgba32f: 16, graya32f: 8 } as const

function validSmartFilterParameters(filter: RasterSmartFilters['filters'][number]): boolean {
  const nonnegative = (value: number) => Number.isFinite(value) && value >= 0
  switch (filter.type) {
    case 'average': case 'blur': case 'blur more': case 'despeckle':
    case 'sharpen': case 'sharpen edges': case 'sharpen more':
      return true
    case 'box blur': case 'gaussian blur': case 'median': return nonnegative(filter.radius)
    case 'motion blur': return Number.isFinite(filter.angle) && nonnegative(filter.distance)
    case 'surface blur': case 'dust and scratches': return nonnegative(filter.radius) && nonnegative(filter.threshold)
    case 'unsharp mask': return nonnegative(filter.radius) && nonnegative(filter.amount) && nonnegative(filter.threshold)
    case 'radial blur': return nonnegative(filter.amount) && ['spin', 'zoom'].includes(filter.method) &&
      ['draft', 'good', 'best'].includes(filter.quality)
    case 'smart blur': return nonnegative(filter.radius) && nonnegative(filter.threshold) &&
      ['low', 'medium', 'high'].includes(filter.quality) && ['normal', 'edge only', 'overlay edge'].includes(filter.mode)
    case 'add noise': return nonnegative(filter.amount) && ['uniform', 'gaussian'].includes(filter.distribution) &&
      typeof filter.monochromatic === 'boolean' && Number.isSafeInteger(filter.randomSeed)
    default: return false
  }
}

export function sampleBytes(format: RasterDesign['pixelFormat']): number {
  return format.endsWith('32f') ? 4 : format.endsWith('16') ? 2 : 1
}

export function validateRasterAdjustment(value: unknown): asserts value is RasterAdjustment {
  const adjustment = value as Record<string, unknown> | null
  if (!adjustment) throw new Error('缺少调整参数')
  const type = adjustment.type
  const numeric = type === 'brightness/contrast' ? ['brightness', 'contrast', 'meanValue']
    : type === 'exposure' ? ['exposure', 'offset', 'gamma', 'presetKind']
      : type === 'levels' || type === 'curves' ? ['presetKind'] : []
  const bool = type === 'brightness/contrast' ? ['useLegacy', 'labColorOnly', 'auto'] : []
  const preset = type === 'levels' || type === 'curves' || type === 'exposure'
  const extra = type === 'levels' ? ['channels'] : type === 'curves' ? ['channels', 'values'] : []
  if (preset) extra.push('presetFileName')
  const boundedNumber = (n: unknown, min = 0, max = 65535) =>
    typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max
  const channels = adjustment.channels
  const values = adjustment.values
  if (!['invert', 'brightness/contrast', 'exposure', 'levels', 'curves'].includes(String(type)) ||
      Object.keys(adjustment).some(key => key !== 'type' && !numeric.includes(key) && !bool.includes(key) && !extra.includes(key)) ||
      numeric.some(key => adjustment[key] !== undefined && !Number.isFinite(adjustment[key])) ||
      bool.some(key => adjustment[key] !== undefined && typeof adjustment[key] !== 'boolean') ||
      (adjustment.presetFileName !== undefined && typeof adjustment.presetFileName !== 'string') ||
      (typeof adjustment.gamma === 'number' && adjustment.gamma <= 0) ||
      (channels !== undefined && (!Array.isArray(channels) || channels.length > 32 || channels.some(channel => {
        if (type === 'levels') return !channel || !['shadowInput', 'highlightInput', 'shadowOutput', 'highlightOutput']
          .every(key => boundedNumber(channel[key])) || !boundedNumber(channel.midtoneInput, 0.01, 100)
        return !Array.isArray(channel) || channel.length > 4096 || channel.some(point =>
          !point || !boundedNumber(point.input, -32768) || !boundedNumber(point.output, -32768))
      }))) ||
      (values !== undefined && (!Array.isArray(values) || values.length > 32 || values.some(row =>
        !Array.isArray(row) || row.length > 4096 || !Array.from(row).every(n => boundedNumber(n, -32768)))))) {
    throw new Error('调整类型或参数不受支持')
  }
}

export function replaceDocumentParts(document: DesignDocument, replacements: ReadonlyMap<string, Buffer>): DesignDocument {
  const blobs = new Map<string, Buffer>()
  const parts = document.manifest.parts.map(part => {
    if (!replacements.has(part.key)) {
      const existing = document.blobs.get(part.sha256)
      if (!existing) throw new Error('设计资源缺失')
      blobs.set(part.sha256, existing)
      return part
    }
    const bytes = replacements.get(part.key)!
    const sha256 = digest(bytes)
    blobs.set(sha256, bytes)
    return { key: part.key, sha256, size: bytes.length }
  })
  return { manifest: parseManifest({ ...document.manifest, parts }), blobs }
}

export function readRasterDocument(document: DesignDocument): RasterDesign {
  const parts = new Map(document.manifest.parts.map(part => [part.key, part]))
  const part = parts.get('document')
  const raw = part && document.blobs.get(part.sha256)
  if (document.manifest.kind !== 'raster' || document.manifest.schemaVersion !== 1 ||
      !raw || raw.length > MAX_MANIFEST_BYTES) throw new Error('位图文档格式不受支持')
  const raster = JSON.parse(raw.toString('utf8')) as RasterDesign
  if (raster?.format !== 'lingxi.raster' || raster.version !== 1 || !Object.hasOwn(RASTER_STRIDE, raster.pixelFormat) ||
      !Number.isSafeInteger(raster.width) || raster.width < 1 || !Number.isSafeInteger(raster.height) || raster.height < 1 ||
      !Array.isArray(raster.layers)) throw new Error('位图文档结构无效')
  const groups = new Set<string>()
  const ids = new Set<string>()
  const pixelKeys = new Set<string>()
  for (const layer of raster.layers) {
    if (!layer || typeof layer.id !== 'string' || !layer.id || ids.has(layer.id) ||
        typeof layer.name !== 'string' || typeof layer.visible !== 'boolean' ||
        !Number.isFinite(layer.opacity) || layer.opacity < 0 || layer.opacity > 1 ||
        !Number.isSafeInteger(layer.order) || layer.order < 0 ||
        (layer.parentId !== '' && !groups.has(layer.parentId))) throw new Error('位图图层结构无效')
    if ((layer.blendMode !== undefined && !RASTER_BLEND_MODES.includes(layer.blendMode)) ||
        (layer.blendMode === 'pass through' && layer.type !== 'group') ||
        (layer.clipping !== undefined && typeof layer.clipping !== 'boolean')) throw new Error('位图混合方式无效')
    if (layer.placement !== undefined && (layer.type !== 'pixels' || !Array.isArray(layer.placement) ||
        layer.placement.length !== 6 || !layer.placement.every(n => Number.isFinite(n) && Math.abs(n) <= 1e8))) {
      throw new Error('位图变换矩阵无效')
    }
    const text = layer.text
    if (text !== undefined && (!text || layer.type !== 'pixels' || typeof text.text !== 'string' ||
        (text.transform !== undefined && (!Array.isArray(text.transform) || text.transform.length !== 6 ||
          !text.transform.every(Number.isFinite))) ||
        [text.styleRuns, text.paragraphStyleRuns].some(runs => runs !== undefined && (!Array.isArray(runs) ||
          runs.some(run => !run || !Number.isSafeInteger(run.length) || run.length < 0 || !run.style))))) {
      throw new Error('文字图层数据无效')
    }
    if (layer.documentPath !== undefined && (!['saved','work'].includes(layer.documentPath) ||
        !layer.vectorMask || layer.type !== 'pixels' || layer.pixels)) throw new Error('文档路径无效')
    if (layer.vectorFill !== undefined && (layer.vectorFill?.type !== 'color' || !layer.vectorFill.color ||
        typeof layer.vectorFill.color !== 'object')) throw new Error('形状填充无效')
    const mask = layer.mask
    if (mask && (![mask.x, mask.y, mask.width, mask.height, mask.defaultColor].every(Number.isSafeInteger) ||
        mask.width < 0 || mask.height < 0 || mask.defaultColor < 0 || mask.defaultColor > 255 ||
        typeof mask.enabled !== 'boolean' || typeof mask.relative !== 'boolean' ||
        (mask.density !== undefined && (!Number.isFinite(mask.density) || mask.density < 0 || mask.density > 1)) ||
        (mask.feather !== undefined && (!Number.isFinite(mask.feather) || mask.feather < 0)) ||
        (mask.pixels ? parts.get(mask.pixels)?.size !== mask.width * mask.height * sampleBytes(raster.pixelFormat)
          : mask.width * mask.height > 0))) throw new Error('像素蒙版无效')
    const vectorMask = layer.vectorMask
    if (vectorMask && (!Array.isArray(vectorMask.paths) ||
        [vectorMask.invert, vectorMask.notLink, vectorMask.disable, vectorMask.fillStartsWithAllPixels]
          .some(value => value !== undefined && typeof value !== 'boolean') ||
        (vectorMask.density !== undefined && (!Number.isFinite(vectorMask.density) || vectorMask.density < 0 || vectorMask.density > 1)) ||
        (vectorMask.feather !== undefined && (!Number.isFinite(vectorMask.feather) || vectorMask.feather < 0)) ||
        vectorMask.paths.some(path => !path || typeof path.open !== 'boolean' ||
          !['even-odd', 'non-zero'].includes(path.fillRule) ||
          (path.operation !== undefined && !['exclude', 'combine', 'subtract', 'intersect'].includes(path.operation)) ||
          !Array.isArray(path.knots) || path.knots.some(knot => !knot || typeof knot.linked !== 'boolean' ||
            !Array.isArray(knot.points) || knot.points.length !== 6 || !Array.from(knot.points).every(Number.isFinite))))) {
      throw new Error('矢量蒙版几何或运算无效')
    }
    ids.add(layer.id)
    if (layer.type === 'group') groups.add(layer.id)
    else if (layer.type === 'adjustment') validateRasterAdjustment(layer.adjustment)
    else if (layer.type === 'smart') {
      if (!layer.smart || !parts.has(layer.smart.documentPart) || !Array.isArray(layer.smart.transform) ||
          layer.smart.transform.length !== 8 || !Array.from(layer.smart.transform).every(Number.isFinite)) {
        throw new Error('智能对象缺少可编辑子文档或变换数据')
      }
      const stack = layer.smart.filters
      if (stack && (typeof stack.enabled !== 'boolean' || typeof stack.validAtPosition !== 'boolean' ||
          !Array.isArray(stack.filters) || stack.filters.some(filter => !filter || typeof filter.enabled !== 'boolean' ||
            typeof filter.name !== 'string' || !Number.isFinite(filter.opacity) || filter.opacity < 0 || filter.opacity > 1 ||
            !RASTER_BLEND_MODES.includes(filter.blendMode) || filter.blendMode === 'pass through' ||
            !validSmartFilterParameters(filter)))) {
        throw new Error('智能滤镜数据无效')
      }
    } else if (layer.type === 'pixels') {
      const bounds = layer.bounds
      const key = layer.pixels
      if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isSafeInteger) ||
          bounds.width < 0 || bounds.height < 0 || (bounds.width * bounds.height === 0 ? key !== undefined :
            !key || pixelKeys.has(key) || parts.get(key)?.size !== bounds.width * bounds.height * RASTER_STRIDE[raster.pixelFormat])) {
        throw new Error(`图层「${layer.name}」的像素资源无效`)
      }
      if (key) pixelKeys.add(key)
    } else throw new Error('位图图层类型无效')
  }
  return raster
}

export function setRasterDocument(document: DesignDocument, raster: RasterDesign): DesignDocument {
  const bytes = Buffer.from(JSON.stringify(raster))
  if (bytes.length > MAX_MANIFEST_BYTES) throw new Error('位图文档超过编解码大小上限')
  const next = replaceDocumentParts(document, new Map([['document', bytes]]))
  readRasterDocument(next)
  return next
}
