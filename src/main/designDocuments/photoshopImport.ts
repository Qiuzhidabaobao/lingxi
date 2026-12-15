import { randomUUID } from 'node:crypto'
import { basename, dirname, extname, join, resolve, win32 } from 'node:path'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { readPsd, type Layer, type LinkedFile } from 'ag-psd'
import { RASTER_BLEND_MODES, type RasterDesign, type RasterLayer, type RasterSmartFilters } from '../../shared/rasterDesign'
import { nativeDesignDocumentCodec } from './codec'
import { setDesignColors } from './colors'
import { createDesignDocument, digest, type DesignDocument } from './document'
import { readBounded } from './localFiles'
import { decodePhotoshopChannel } from './photoshopChannels'
import { readRasterDocument, validateRasterAdjustment } from './raster'
import { packSmartDocument } from './smartDocument'
import { decodeLinkedRaster } from './linkedRaster'

const MAX_PHOTOSHOP_BYTES = 64 * 1024 * 1024
const MAX_PIXELS = 96 * 1024 * 1024
const allowedLayerFields = new Set([
  'name', 'nameSource', 'id', 'version', 'top', 'bottom', 'left', 'right', 'blendMode', 'opacity',
  'hidden', 'locked', 'transparencyProtected', 'protected', 'effectsOpen', 'sectionDivider', 'opened',
  'blendingRanges', 'blendClippendElements', 'blendInteriorElements', 'knockout', 'referencePoint',
  'text', 'vectorFill', 'vectorOrigination', 'vectorStroke',
  'children', 'imageData', 'rawData', 'mask', 'vectorMask', 'adjustment', 'placedLayer', 'vectorMaskAsGlobalMask', 'layerMaskAsGlobalMask', 'layerColor', 'timestamp', 'linkGroup', 'linkGroupEnabled', 'clipping'
])

function unsupportedWarp(placed: NonNullable<Layer['placedLayer']>): boolean {
  const warp = placed.warp
  if (!warp || warp.style === 'none') return false
  const points = warp.customEnvelopeWarp?.meshPoints
  const bounds = warp.bounds
  if (warp.style !== 'custom' || !points || points.length !== 16 || !bounds ||
      warp.uOrder !== 4 || warp.vOrder !== 4 || warp.value || warp.perspective || warp.perspectiveOther) return true
  return points.some((point, index) => {
    const x = bounds.left.value + (bounds.right.value - bounds.left.value) * (index % 4) / 3
    const y = bounds.top.value + (bounds.bottom.value - bounds.top.value) * Math.floor(index / 4) / 3
    return Math.abs(point.x - x) > 1e-6 || Math.abs(point.y - y) > 1e-6
  })
}

function smartFilters(source: NonNullable<Layer['placedLayer']>['filter']): RasterSmartFilters | undefined {
  if (!source) return undefined
  if (source.maskEnabled) throw new Error('智能滤镜蒙版无法迁移')
  return {
    enabled: source.enabled, validAtPosition: source.validAtPosition,
    filters: source.list.map(filter => {
      const blendMode = filter.blendMode as RasterSmartFilters['filters'][number]['blendMode']
      if (blendMode === 'pass through' || !RASTER_BLEND_MODES.includes(blendMode) ||
          !Number.isFinite(filter.opacity) || filter.opacity < 0 || filter.opacity > 1) {
        throw new Error(`滤镜「${filter.name}」的混合参数不受支持`)
      }
      const base = { name: filter.name, enabled: filter.enabled, opacity: filter.opacity, blendMode }
      if (filter.type === 'motion blur' && filter.filter.distance.units === 'Pixels') {
        return { ...base, type: filter.type, angle: filter.filter.angle, distance: filter.filter.distance.value }
      }
      if ((filter.type === 'box blur' || filter.type === 'gaussian blur' || filter.type === 'median') &&
          filter.filter.radius.units === 'Pixels') {
        return { ...base, type: filter.type, radius: filter.filter.radius.value }
      }
      switch (filter.type) {
        case 'average': case 'blur': case 'blur more': case 'despeckle':
        case 'sharpen': case 'sharpen edges': case 'sharpen more':
          return { ...base, type: filter.type }
        case 'radial blur': return { ...base, type: filter.type, ...filter.filter }
        case 'smart blur': return { ...base, type: filter.type, ...filter.filter }
        case 'add noise': return { ...base, type: filter.type, ...filter.filter }
        case 'dust and scratches': return { ...base, type: filter.type, ...filter.filter }
        case 'surface blur':
          if (filter.filter.radius.units === 'Pixels') return { ...base, type: filter.type,
            radius: filter.filter.radius.value, threshold: filter.filter.threshold }
          break
        case 'unsharp mask':
          if (filter.filter.radius.units === 'Pixels') return { ...base, type: filter.type,
            radius: filter.filter.radius.value, amount: filter.filter.amount, threshold: filter.filter.threshold }
          break
      }
      throw new Error(`智能滤镜「${filter.name || filter.type}」无法完整迁移`)
    })
  }
}

interface PhotoshopSource {
  warnings?: Set<string>
  path?: string
  ancestry?: ReadonlySet<string>
}

function readSiblingSmartSource(parent: PhotoshopSource, reference: LinkedFile): { data: Buffer; source: PhotoshopSource } {
  const name = reference.linkedFile?.name || reference.name
  const extension = extname(name).toLowerCase()
  if (!parent.path || name !== basename(name) || name !== win32.basename(name) || /[:\u0000-\u001f]/.test(name) ||
      !['.psd', '.psb', '.png', '.jpg', '.jpeg'].includes(extension)) {
    throw new Error('需要同目录的 PSD／PSB／PNG／JPEG 链接资源')
  }
  const relative = reference.linkedFile?.relativePath
  if (!relative || relative.replace(/^\.([/\\])/, '') !== name) {
    throw new Error('链接资源没有明确的同目录相对路径')
  }
  const parentDir = dirname(realpathSync(parent.path))
  const path = join(parentDir, name)
  const canonical = realpathSync(path)
  const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical
  if (resolve(path) !== canonical || !lstatSync(path).isFile() || parent.ancestry?.has(key)) {
    throw new Error('链接源不是同目录普通文件或形成循环')
  }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_PHOTOSHOP_BYTES || stat.size < 26) throw new Error('链接源大小无效')
    const data = Buffer.alloc(stat.size)
    for (let offset = 0; offset < data.length;) {
      const count = readSync(fd, data, offset, data.length - offset, offset)
      if (!count) throw new Error('链接源数据不完整')
      offset += count
    }
    const after = fstatSync(fd)
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error('链接源在读取期间发生变化')
    return { data, source: { path, ancestry: new Set([...(parent.ancestry ?? []), key]) } }
  } finally {
    closeSync(fd)
  }
}

export function decodePhotoshopEditable(bytes: Buffer, extension: '.psd' | '.psb', documentId: string, nesting = 0, sourceInfo: PhotoshopSource = {}): DesignDocument {
  if (nesting > 4) throw new Error('嵌套智能对象超过迁移深度')
  if (bytes.length < 26 || bytes.length > MAX_PHOTOSHOP_BYTES || bytes.toString('ascii', 0, 4) !== '8BPS' ||
      bytes.readUInt16BE(4) !== (extension === '.psd' ? 1 : 2)) {
    throw new Error('Photoshop 文件头与后缀不符，或源文件超过大小上限')
  }
  const colorMode = bytes.readUInt16BE(24)
  const depth = bytes.readUInt16BE(22)
  if (![8, 16, 32].includes(depth) || ![1, 3, 4].includes(colorMode) || (depth === 32 && colorMode === 4)) {
    throw new Error('PSD／PSB 支持 8／16 位 RGB、CMYK 和灰度，以及 32 位 RGB 和灰度')
  }
  const pixelFormat = ((colorMode === 4 ? 'cmyka' : colorMode === 1 ? 'graya' : 'rgba') +
    (depth === 32 ? '32f' : depth)) as RasterDesign['pixelFormat']
  const channels = colorMode === 4 ? 5 : colorMode === 1 ? 2 : 4
  const sampleBytes = depth / 8
  const stride = channels * sampleBytes
  if (bytes.readUInt32BE(14) * bytes.readUInt32BE(18) * stride > MAX_PIXELS) {
    throw new Error('Photoshop 画布超过可编辑导入的像素上限')
  }
  const warnings=sourceInfo.warnings
  const psd = readPsd(bytes, {
    skipCompositeImageData: true, skipThumbnail: true, useImageData: true,
    useRawData: true, skipLinkedFilesData: false, totalMemoryLimit: MAX_PIXELS, throwForMissingFeatures: !warnings,
    imageResourcesWhitelist: ['iccProfile', 'alphaChannelNames', 'alphaChannelDisplayInfo', 'savedPaths', 'workPath', 'clippingPath']
  })
  if (psd.artboards || psd.globalLayerMaskInfo) {
    if(!warnings)throw new Error('文件含有暂不支持的 Photoshop 画板或全局蒙版')
    warnings.add('画板边界或全局蒙版仅在合成图中可见')
  }
  const resources = psd.imageResources
  if ((psd.channels ?? channels) > channels || resources?.alphaChannelNames?.some(name => !['Transparency', '透明度'].includes(name)) ||
      resources?.alphaChannelDisplayInfo?.some(channel => channel.kind === 'spot') ||
      resources?.clippingPath || resources?.workPath?.clipboard ||
      resources?.savedPaths?.some(path => path.clipboard || path.symmetryMode || path.vectorOrigination)) {
    throw new Error('Photoshop 文件含有无法完整迁移的附加通道、专色或文档路径')
  }
  if (!psd.children?.length) throw new Error('源稿没有可编辑图层')
  const parts = new Map<string, Uint8Array>()
  const layers: RasterLayer[] = []
  const smartParts = new Map<string, string>()
  let decodedBytes = 0
  function addLayer(layer: Layer, parentId: string, order: number, depth: number) {
    const name = layer.name || `图层 ${layers.length + 1}`
    if (depth > 128 || layers.length >= 8000) throw new Error('Photoshop 图层层级或数量超过上限')
    const range = layer.blendingRanges
    const defaultRange = (value: number[]) => value.length === 4 && value[0] === 0 && value[1] === 0 &&
      value[2] === 255 && value[3] === 255
    const blendIf = range && (!defaultRange(range.compositeGrayBlendSource) ||
      !defaultRange(range.compositeGraphBlendDestinationRange) ||
      range.ranges.some(channel => !defaultRange(channel.sourceRange) || !defaultRange(channel.destRange)))
    const unsupported = Object.keys(layer).filter(key => !allowedLayerFields.has(key))
    if ((layer.blendMode && (!RASTER_BLEND_MODES.includes(layer.blendMode as RasterLayer['blendMode'] & string) ||
        (layer.blendMode === 'pass through' && !layer.children))) ||
        layer.transparencyProtected || (layer.protected && Object.values(layer.protected).some(Boolean)) ||
        (layer.linkGroup ?? 0) > 0 || blendIf || layer.knockout || layer.blendInteriorElements ||
        layer.blendClippendElements === false ||
        layer.vectorMaskAsGlobalMask || layer.layerMaskAsGlobalMask) {
      unsupported.push('混合、全局蒙版、保护或链接')
    }
    if (warnings) {
      const report=(reason:string)=>{
        if(warnings.size<20)warnings.add('「'+name+'」'+reason)
      }
      if(unsupported.length){
        report('部分属性仅在原稿预览显示（'+unsupported.join('、')+'）')
        if (layer.blendMode && !RASTER_BLEND_MODES.includes(layer.blendMode as RasterLayer['blendMode'] & string)) layer.blendMode='normal'
      }
      if(layer.vectorStroke?.strokeEnabled && layer.vectorStroke.content?.type!=='color'){
        report('复杂描边仅在原稿预览显示')
        delete layer.vectorStroke
      }
      if(layer.vectorFill&&layer.vectorFill.type!=='color'){
        report('复杂填充使用图层缓存')
        delete layer.vectorFill
      }
      if(layer.text&&(layer.text.textPath||layer.text.textOnPath||(layer.text.warp?.style&&layer.text.warp.style!=='none'))){
        report('文字保留内容，变形仅在原稿预览显示')
        layer.text={...layer.text,warp:undefined,textPath:undefined,textOnPath:undefined}
      }
      if(layer.adjustment){
        try{validateRasterAdjustment(layer.adjustment)}catch{
          report('调整效果仅在原稿预览显示')
          return
        }
      }
      if(layer.placedLayer){
        report('智能对象使用图层缓存')
        delete layer.placedLayer
      }
    }
    if (!warnings&&unsupported.length) throw new Error(`图层「${name}」包含暂不支持的对象属性：${unsupported.join('、')}`)
    const id = String(layers.length + 1)
    const opacity = layer.opacity ?? 1
    if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) throw new Error(`图层「${name}」的不透明度无效`)
    const common: Omit<RasterLayer, 'type'> = { id, parentId, name, visible: !layer.hidden, opacity, order,
      blendMode: layer.blendMode as RasterLayer['blendMode'], clipping: layer.clipping || undefined,
      referencePoint: layer.referencePoint, text: layer.text, vectorFill: layer.vectorFill,
      vectorOrigination: layer.vectorOrigination, vectorStroke: layer.vectorStroke }
    if (layer.vectorStroke?.strokeEnabled && layer.vectorStroke.content?.type !== 'color') {
      throw new Error('暂不支持非纯色描边「' + name + '」')
    }
    if (layer.vectorFill && layer.vectorFill.type !== 'color') throw new Error('暂不支持渐变或图案填充图层「' + name + '」')
    if (layer.text && (layer.text.textPath || layer.text.textOnPath || (layer.text.warp?.style && layer.text.warp.style !== 'none'))) {
      throw new Error('暂不支持路径或变形文字「' + name + '」')
    }
    const mask = layer.mask
    if (layer.vectorMask) {
      const { paths, invert, notLink, disable, fillStartsWithAllPixels, clipboard } = layer.vectorMask
      if (clipboard) throw new Error(`图层「${name}」含有无法迁移的矢量蒙版剪贴板参数`)
      common.vectorMask = { paths, invert, notLink, disable, fillStartsWithAllPixels,
        density: mask?.vectorMaskDensity, feather: mask?.vectorMaskFeather }
    }
    // Photoshop may store a redundant rasterization of a vector shape in channel -2.
    if (mask && !(mask.fromVectorData && layer.vectorMask)) {
      if (mask.fromVectorData || (!layer.vectorMask &&
          (mask.vectorMaskDensity !== undefined || mask.vectorMaskFeather !== undefined))) {
        throw new Error(`图层「${name}」含有无法分离的蒙版数据`)
      }
      const x = mask.left ?? 0
      const y = mask.top ?? 0
      const width = (mask.right ?? x) - x
      const height = (mask.bottom ?? y) - y
      const size = width * height * sampleBytes
      decodedBytes += size
      if (!Number.isSafeInteger(size) || width < 0 || height < 0 || decodedBytes > MAX_PIXELS) {
        throw new Error(`图层「${name}」的蒙版尺寸无效`)
      }
      const key = size ? `layer/${id}/mask` : undefined
      const plane = layer.rawData?.channels.find(channel => channel.id === -2)
      if (key) {
        if (!plane?.data) throw new Error(`图层「${name}」的蒙版像素缺失`)
        parts.set(key, decodePhotoshopChannel(plane, width, height, layer.rawData!.large, sampleBytes))
      }
      common.mask = { x, y, width, height, pixels: key, defaultColor: mask.defaultColor ?? 0,
        enabled: !mask.disabled, relative: Boolean(mask.positionRelativeToLayer),
        density: mask.userMaskDensity, feather: mask.userMaskFeather }
    }
    if (layer.children) {
      layers.push({ ...common, type: 'group' })
      layer.children.forEach((child, index) => addLayer(child, id, index, depth + 1))
      return
    }
    if (layer.adjustment) {
      try { validateRasterAdjustment(layer.adjustment) }
      catch { throw new Error(`图层「${name}」的 ${layer.adjustment.type} 调整还不能完整迁移`) }
      layers.push({ ...common, type: 'adjustment', adjustment: layer.adjustment })
      return
    }
    if (layer.placedLayer) {
      const placed = layer.placedLayer
      const linked = psd.linkedFiles?.find(file => file.id === placed.id)
      if (!linked ||
          placed.nonAffineTransform || unsupportedWarp(placed) ||
          placed.crop || placed.comp || placed.compInfo || (placed.frameCount ?? 0) > 1 ||
          (placed.pageNumber ?? 1) !== 1 || (placed.totalPages ?? 1) !== 1 ||
          placed.transform.length !== 8 || !placed.transform.every(Number.isFinite)) {
        throw new Error(`图层「${name}」的智能对象仅支持嵌入或同目录链接的 PSD／PSB／PNG／JPEG，以及基础变换`)
      }
      let key = smartParts.get(placed.id)
      if (!key) {
        try {
          const external = placed.external || Boolean(linked.linkedFile)
          const resolved = external ? readSiblingSmartSource(sourceInfo, linked) : undefined
          const bytes = resolved?.data ?? linked.data
          if (!bytes || bytes.byteLength < 26) throw new Error('缺少嵌入或链接的图像')
          const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          const childId = `smart-${digest(source)}`
          const child = source.toString('ascii', 0, 4) === '8BPS'
            ? decodePhotoshopEditable(source, source.readUInt16BE(4) === 2 ? '.psb' : '.psd',
              childId, nesting + 1, resolved?.source ?? sourceInfo)
            : decodeLinkedRaster(source, childId, linked.name || '链接图像')
          const childRaster = readRasterDocument(child)
          if ((placed.width !== undefined && placed.width !== childRaster.width) ||
              (placed.height !== undefined && placed.height !== childRaster.height)) {
            throw new Error('智能对象源图尺寸与放置记录不一致')
          }
          const packed = packSmartDocument(child)
          decodedBytes += packed.length
          if (decodedBytes > MAX_PIXELS) throw new Error('智能对象超过像素预算')
          key = `smart/${id}/document`
          parts.set(key, packed)
          smartParts.set(placed.id, key)
        } catch (error) {
          throw new Error(`图层「${name}」的智能对象：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      try {
        layers.push({ ...common, type: 'smart', smart: { documentPart: key, transform: placed.transform,
          filters: smartFilters(placed.filter), sourceName: placed.external || linked.linkedFile ? linked.name : undefined } })
      } catch (error) {
        throw new Error(`图层「${name}」：${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    const x = layer.left ?? 0
    const y = layer.top ?? 0
    const width = (layer.right ?? x) - x
    const height = (layer.bottom ?? y) - y
    const size = width * height * stride
    decodedBytes += size
    if (!Number.isSafeInteger(size) || width < 0 || height < 0 || decodedBytes > MAX_PIXELS) {
      throw new Error(`图层「${name}」的像素边界无效或超过导入上限`)
    }
    if (!size) {
      if (layer.rawData?.channels.some(channel => channel.id >= -1 && channel.data?.length)) {
        throw new Error(`图层「${name}」的空像素边界与通道不符`)
      }
      layers.push({ ...common, type: 'pixels', bounds: { x, y, width, height } })
      return
    }
    const raw = layer.rawData
    if (!raw || raw.channels.some(channel => channel.id < (mask ? -2 : -1) || channel.id >= channels - 1) ||
        new Set(raw.channels.map(channel => channel.id)).size !== raw.channels.length) {
      throw new Error(`图层「${name}」使用无法完整迁移的通道`)
    }
    const pixels = Buffer.alloc(size)
    for (let channel = 0; channel < channels; channel++) {
      const alpha = channel === channels - 1
      const plane = raw.channels.find(item => item.id === (alpha ? -1 : channel))
      const data = plane?.data ? decodePhotoshopChannel(plane, width, height, raw.large, sampleBytes) : undefined
      if (!data && !alpha) throw new Error(`图层「${name}」缺少颜色通道 ${channel + 1}`)
      for (let i = 0; i < width * height; i++) {
        const target = i * stride + channel * sampleBytes
        if (!data && sampleBytes === 4) pixels.writeFloatBE(1, target)
        else for (let byte = 0; byte < sampleBytes; byte++) {
          const value = data?.[i * sampleBytes + byte] ?? 255
          pixels[target + byte] = colorMode === 4 && !alpha ? 255 - value : value
        }
      }
    }
    const key = `layer/${id}/pixels`
    parts.set(key, pixels)
    layers.push({ ...common, type: 'pixels', pixels: key, bounds: { x, y, width, height } })
  }
  psd.children.forEach((layer, index) => addLayer(layer, '', index, 0))
  function addPath(path: NonNullable<typeof resources>['workPath'], name: string, kind: 'work'|'saved') {
    if (!path) return
    layers.push({ id: String(layers.length + 1), parentId: '', name, type: 'pixels',
      documentPath: kind, order: layers.length, opacity: 1, visible: true,
      bounds: { x: 0, y: 0, width: 0, height: 0 }, vectorMask: path })
  }
  for (const path of resources?.savedPaths ?? []) addPath(path, path.name, 'saved')
  addPath(resources?.workPath, '工作路径', 'work')
  const raster: RasterDesign = { format: 'lingxi.raster', version: 1,
    pixelFormat, width: psd.width, height: psd.height, layers }
  parts.set('document', Buffer.from(JSON.stringify(raster)))
  const icc = psd.imageResources?.iccProfile
  if (icc && colorMode === 1) parts.set('color/source-icc', icc)
  const document = createDesignDocument({ documentId, kind: 'raster', schemaVersion: 1 }, parts)
  if (!icc || colorMode === 1) return document
  const model = colorMode === 4 ? 'cmyk' : 'rgb'
  return setDesignColors(document, {
    version: 1, palettes: [], profiles: [{ id: 'photoshop-source', name: 'Photoshop ICC', model }],
    workingProfileIds: { [model]: 'photoshop-source' }
  }, new Map([['photoshop-source', icc]]))
}

export async function readPhotoshopEditable(source: string, documentId = randomUUID(), warnings?: Set<string>) {
  const extension = extname(source).toLowerCase()
  if (extension !== '.psd' && extension !== '.psb') throw new Error('请选择 PSD 或 PSB 源稿')
  const canonical = realpathSync(source)
  return decodePhotoshopEditable(await readBounded(source, MAX_PHOTOSHOP_BYTES), extension, documentId, 0,
    { path: canonical, warnings, ancestry: new Set([process.platform === 'win32' ? canonical.toLowerCase() : canonical]) })
}

export async function importPhotoshopEditable(source: string, destination: string, documentId = randomUUID()) {
  if (extname(destination).toLowerCase() !== '.lxpx') throw new Error('请选择 .lxpx 保存位置')
  const document = await readPhotoshopEditable(source, documentId)
  await nativeDesignDocumentCodec.writeNew(destination, document)
  return document
}
