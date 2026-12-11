import type { VectorDesign, VectorNode, VectorPaint } from '../../shared/vectorDesign'

/** Serialized to run inside Illustrator's ES3 ExtendScript engine. Keep all runtime helpers local. */
export function collectIllustratorInventory(source: string, IllustratorFile: new (path: string) => { fsName: string },
  appearanceCopy?: string, marker?: string): string {
  // ExtendScript supplies these host objects and uses File rather than the browser File class.
  var host = app
  var file = new IllustratorFile(source)
  var previousLevel = host.userInteractionLevel
  var document: IllustratorDocument | undefined
  var openedHere = false
  var records: string[] = []
  var count = 0
  var sequence = 0

  function emit(fields: (string | number)[]) {
    count += 1
    if (count > 100000) throw new Error('文档对象或锚点超过盘点上限')
    var encoded = []
    for (var i = 0; i < fields.length; i++) encoded.push(encodeURIComponent(String(fields[i])))
    records.push(encoded.join('|'))
  }

  function paint(color: IllustratorColor | undefined): string {
    if (!color || color.typename === 'NoColor') return 'none'
    if (color.typename === 'SpotColor' && String(color.spot.colorType) === 'ColorModel.SPOT') {
      return ['spot', encodeURIComponent(color.spot.name), color.tint, paint(color.spot.color)].join('|')
    }
    if (color.typename === 'RGBColor') return ['rgb', color.red, color.green, color.blue].join(',')
    if (color.typename === 'LabColor') return ['lab', color.l, color.a, color.b].join(',')
    if (color.typename === 'GrayColor') return ['gray', color.gray].join(',')
    if (color.typename === 'CMYKColor') return ['cmyk', color.cyan, color.magenta, color.yellow, color.black].join(',')
    return color.typename
  }

  function readItem(item: IllustratorItem, parentId: string, depth: number) {
    if (depth > 128) throw new Error('对象嵌套超过盘点上限')
    var id = String(++sequence)
    emit(['ITEM', id, parentId, item.typename, item.name || '', item.hidden ? 1 : 0, item.locked ? 1 : 0])
    try {
      if (typeof item.opacity !== 'number' || typeof item.zOrderPosition !== 'number') throw new Error('缺少不透明度或堆叠顺序')
      emit(['APPEARANCE', id, item.opacity, String(item.blendingMode),
        item.typename === 'GroupItem' && item.clipped ? 1 : 0, item.zOrderPosition])
    } catch (error) {
      emit(['ISSUE', id, '无法读取外观：' + String(error)])
    }
    if (item.typename === 'PathItem') {
      emit(['PATH', id, item.closed ? 1 : 0, item.clipping ? 1 : 0, item.filled ? 1 : 0, item.stroked ? 1 : 0])
      try {
        var dashed = false
        if (item.stroked) {
          for (var key in item.strokeDashes) if (/^[0-9]+$/.test(key)) { dashed = true; break }
        }
        if (item.stroked && (typeof item.strokeWidth !== 'number' || typeof item.strokeMiterLimit !== 'number')) throw new Error('缺少描边宽度或斜接限制')
        emit(['PAINT', id, paint(item.filled ? item.fillColor : undefined), paint(item.stroked ? item.strokeColor : undefined),
          item.stroked ? item.strokeWidth : 0, item.stroked ? String(item.strokeCap) : '',
          item.stroked ? String(item.strokeJoin) : '', item.stroked ? item.strokeMiterLimit : 4,
          dashed ? 1 : 0, item.evenodd ? 1 : 0,
          (item.stroked && item.strokeOverprint) || (item.filled && item.fillOverprint) ? 1 : 0])
      } catch (error) {
        emit(['ISSUE', id, '无法读取路径外观：' + String(error)])
      }
      for (var i = 0; i < item.pathPoints.length; i++) {
        var point = item.pathPoints[i]
        emit(['POINT', id, point.anchor[0], point.anchor[1], point.leftDirection[0], point.leftDirection[1],
          point.rightDirection[0], point.rightDirection[1], String(point.pointType)])
      }
    } else if (item.typename === 'TextFrame') {
      try {
        var range = item.textRange
        var attributes = range.characterAttributes
        var textKind = String(item.kind)
        var area = textKind === 'TextType.AREATEXT'
        var onPath = textKind === 'TextType.PATHTEXT'
        var pointText = textKind === 'TextType.POINTTEXT'
        var supported = (pointText || area || onPath) && item.story.textFrames.length === 1 &&
          String(item.orientation) === 'TextOrientation.HORIZONTAL' && item.contents.length > 0 &&
          String(range.paragraphAttributes.justification) === 'Justification.LEFT' &&
          (area || onPath || (item.matrix.mValueA === 1 && item.matrix.mValueB === 0 &&
            item.matrix.mValueC === 0 && item.matrix.mValueD === 1))
        var runRecords: (string | number)[][] = []
        var end = 0
        for (var character = 0; supported && character < range.characters.length; character++) {
          var characterRange = range.characters[character]
          var current = characterRange.characterAttributes
          var count = characterRange.contents.length
          supported = count > 0 && current.textFont && current.size > 0 &&
            paint(current.strokeColor) === 'none' && (current.tracking || 0) === 0 &&
            (current.baselineShift || 0) === 0 && (current.rotation || 0) === 0 &&
            (current.horizontalScale === undefined || current.horizontalScale === 100) &&
            (current.verticalScale === undefined || current.verticalScale === 100)
          if (supported) runRecords.push(['RUN', id, end, end + count, current.textFont.name, current.size, paint(current.fillColor)])
          end += count
        }
        supported = supported && end === item.contents.length
        var textPath = area || onPath ? item.textPath : undefined
        if (textPath && !textPath.pathPoints.length) supported = false
        var anchor = textPath && textPath.pathPoints.length ? textPath.pathPoints[0].anchor : item.anchor
        if (!anchor || typeof anchor[0] !== 'number' || typeof anchor[1] !== 'number') throw new Error('缺少文字锚点')
        emit(['TEXT', id, supported ? 1 : 0, item.contents, anchor[0], anchor[1],
          attributes.textFont ? attributes.textFont.name : '', attributes.size || 0, paint(attributes.fillColor)])
        if (supported && textPath) {
          if (area) emit(['TEXTAREA', id, textPath.closed ? 1 : 0, item.rowCount, item.columnCount,
            item.rowGutter, item.columnGutter, item.spacing])
          else emit(['TEXTPATH', id, textPath.closed ? 1 : 0, item.startTValue, item.endTValue])
          for (var p = 0; p < textPath.pathPoints.length; p++) {
            var pathPoint = textPath.pathPoints[p]
            emit(['TEXTPOINT', id, pathPoint.anchor[0], pathPoint.anchor[1],
              pathPoint.leftDirection[0], pathPoint.leftDirection[1],
              pathPoint.rightDirection[0], pathPoint.rightDirection[1], String(pathPoint.pointType)])
          }
        }
        if (supported) for (var i = 0; i < runRecords.length; i++) emit(runRecords[i])
      } catch (error) {
        emit(['ISSUE', id, '无法读取文字属性：' + String(error)])
      }
    } else if (item.typename === 'GroupItem') {
      readItems(item, id, depth + 1)
    } else if (item.typename === 'CompoundPathItem') {
      for (var i = 0; i < item.pathItems.length; i++) readItem(item.pathItems[i], id, depth + 1)
    }
    if (appearanceCopy && marker && item.typename === 'PathItem') item.name = marker + id
  }

  function readItems(container: IllustratorLayer | IllustratorItem, id: string, depth: number) {
    for (var i = 0; i < container.pageItems.length; i++) {
      var item = container.pageItems[i]
      if (item.parent == container) readItem(item, id, depth)
    }
  }

  function readLayer(layer: IllustratorLayer, parentId: string, depth: number) {
    if (depth > 128) throw new Error('图层嵌套超过盘点上限')
    var id = String(++sequence)
    emit(['LAYER', id, parentId, layer.name, layer.visible ? 1 : 0, layer.locked ? 1 : 0])
    for (var i = 0; i < layer.layers.length; i++) readLayer(layer.layers[i], id, depth + 1)
    readItems(layer, id, depth + 1)
  }

  try {
    host.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS
    var sourceName = file.fsName.toLowerCase()
    for (var i = 0; i < host.documents.length; i++) {
      var opened = host.documents[i]
      try {
        if (opened.fullName.fsName.toLowerCase() === sourceName) throw new Error('LINGXI_ALREADY_OPEN')
      } catch (error) {
        if (String(error).indexOf('LINGXI_ALREADY_OPEN') >= 0) return 'ERROR|' + encodeURIComponent('请先关闭该文档，盘点只读取磁盘上的版本')
      }
    }
    document = host.open(file)
    openedHere = true
    emit(['LINGXI_ILLUSTRATOR_1', host.version, String(document.documentColorSpace)])
    for (var i = 0; i < document.artboards.length; i++) {
      var board = document.artboards[i]
      var rect = board.artboardRect
      emit(['BOARD', board.name, rect[0], rect[1], rect[2], rect[3]])
    }
    for (var i = 0; i < document.swatches.length; i++) {
      var swatch = document.swatches[i]
      try {
        var ink = swatch.color
        if (ink.typename === 'NoColor') continue
        if (ink.typename === 'SpotColor') {
          if (String(ink.spot.colorType) === 'ColorModel.REGISTRATION') {
            emit(['SWATCH_UNSUPPORTED', swatch.name, '套准色'])
          } else if (String(ink.spot.colorType) === 'ColorModel.SPOT') {
            emit(['SWATCH', swatch.name, paint(ink.spot.color), ink.spot.name, ink.tint])
          } else {
            // Illustrator stores global process swatches as SpotColor objects.
            if (ink.tint !== 100) emit(['SWATCH_UNSUPPORTED', swatch.name, '全局印刷色网点'])
            else emit(['SWATCH', swatch.name, paint(ink.spot.color), '', ''])
          }
        } else {
          emit(['SWATCH', swatch.name, paint(ink), '', ''])
        }
      } catch (error) {
        emit(['SWATCH_UNSUPPORTED', swatch.name, String(error)])
      }
    }
    for (var i = 0; i < document.layers.length; i++) readLayer(document.layers[i], '', 0)
    // Document.pageItems also sees native objects nested in groups. Reject an incomplete traversal.
    var itemCount = 0
    for (var i = 0; i < records.length; i++) if (records[i].indexOf('ITEM|') === 0) itemCount += 1
    if (document.pageItems.length !== itemCount) throw new Error('图层遍历与文档对象计数不一致')
    if (appearanceCopy) {
      var options = new IllustratorSaveOptions()
      options.pdfCompatible = false
      options.compressed = false
      document.saveAs(new IllustratorFile(appearanceCopy), options)
    }
    return records.join('\n')
  } catch (error) {
    return 'ERROR|' + encodeURIComponent(String(error))
  } finally {
    try {
      if (openedHere && document) document.close(SaveOptions.DONOTSAVECHANGES)
    } finally {
      host.userInteractionLevel = previousLevel
    }
  }
}

interface IllustratorColor {
  typename: string
  l: number
  a: number
  b: number
  spot: { colorType: unknown; name: string; color: IllustratorColor }
  tint: number
  red: number
  green: number
  blue: number
  gray: number
  cyan: number
  magenta: number
  yellow: number
  black: number
}
interface IllustratorTextAttributes {
  textFont: { name: string }
  size: number
  fillColor: IllustratorColor
  strokeColor: IllustratorColor
  tracking?: number
  baselineShift?: number
  rotation?: number
  horizontalScale?: number
  verticalScale?: number
}
interface IllustratorItem {
  typename: string
  name: string
  hidden: boolean
  locked: boolean
  parent: unknown
  closed: boolean
  clipping: boolean
  filled: boolean
  stroked: boolean
  opacity: number
  blendingMode: unknown
  clipped: boolean
  zOrderPosition: number
  fillColor: IllustratorColor
  strokeColor: IllustratorColor
  strokeWidth: number
  strokeCap: unknown
  strokeJoin: unknown
  strokeMiterLimit: number
  strokeDashes: Record<string, number>
  evenodd: boolean
  strokeOverprint: boolean
  fillOverprint: boolean
  kind: unknown
  story: { textFrames: IllustratorItem[] }
  orientation: unknown
  textPath: { closed: boolean; pathPoints: IllustratorItem['pathPoints'] }
  rowCount: number
  columnCount: number
  rowGutter: number
  columnGutter: number
  spacing: number
  startTValue: number
  endTValue: number
  contents: string
  anchor: number[]
  matrix: { mValueA: number; mValueB: number; mValueC: number; mValueD: number }
  textRange: { characterAttributes: IllustratorTextAttributes; paragraphAttributes: { justification: unknown };
    characters: { contents: string; characterAttributes: IllustratorTextAttributes }[] }
  pathItems: IllustratorItem[]
  pageItems: IllustratorItem[]
  pathPoints: { anchor: number[]; leftDirection: number[]; rightDirection: number[]; pointType: unknown }[]
}

interface IllustratorLayer {
  name: string
  visible: boolean
  locked: boolean
  layers: IllustratorLayer[]
  pageItems: IllustratorItem[]
}
interface IllustratorDocument {
  saveAs(file: { fsName: string }, options: { pdfCompatible: boolean; compressed: boolean }): void
  fullName: { fsName: string }
  artboards: { name: string; artboardRect: number[] }[]
  layers: IllustratorLayer[]
  pageItems: IllustratorItem[]
  swatches: { name: string; color: IllustratorColor }[]
  documentColorSpace: unknown
  close(option: number): void
}

declare var app: {
  version: string
  userInteractionLevel: number
  documents: IllustratorDocument[]
  open(file: { fsName: string }): IllustratorDocument
}
declare var UserInteractionLevel: { DONTDISPLAYALERTS: number }
declare var SaveOptions: { DONOTSAVECHANGES: number }

/** Raster proof uses the same version of Illustrator for both renderings. */
export function renderIllustratorProof(
  source: string,
  candidates: string[],
  originals: string[],
  outputs: string[],
  FileClass: new (path: string) => ProofFile,
  buildCandidate?: (file: ProofFile, board: number) => ProofDocument
): string {
  var host = proofHost
  var oldLevel = host.userInteractionLevel
  var original: ProofDocument | undefined
  var candidate: ProofDocument | undefined
  var input = new FileClass(source)
  for (var i = 0; i < host.documents.length; i++) {
    var opened = host.documents[i]
    var openedPath = ''
    try { openedPath = opened.fullName.fsName.toLowerCase() } catch (error) { /* unsaved new document */ }
    if (openedPath === input.fsName.toLowerCase()) {
      throw new Error('请先关闭已打开的源稿')
    }
  }

  function exportBoard(doc: ProofDocument, index: number, output: string) {
    doc.artboards.setActiveArtboardIndex(index)
    var options = new ExportOptionsPNG24()
    options.artBoardClipping = true
    options.transparency = true
    options.antiAliasing = true
    doc.exportFile(new FileClass(output), ExportType.PNG24, options)
  }

  try {
    host.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS
    original = host.open(input)
    for (var board = 0; board < candidates.length; board++) {
      exportBoard(original, board, originals[board])
      var candidateFile = new FileClass(candidates[board])
      candidate = buildCandidate ? buildCandidate(candidateFile, board) : host.open(candidateFile)
      exportBoard(candidate, 0, outputs[board])
      candidate.close(SaveOptions.DONOTSAVECHANGES)
      candidate = undefined
    }
    return 'OK'
  } finally {
    try {
      if (candidate) candidate.close(SaveOptions.DONOTSAVECHANGES)
      if (original) original.close(SaveOptions.DONOTSAVECHANGES)
    } finally {
      host.userInteractionLevel = oldLevel
    }
  }
}

interface ProofFile { fsName: string; encoding: string; open(mode: string): boolean; read(): string; close(): void }
interface ProofDocument {
  saved: boolean
  fullName: ProofFile
  artboards: { setActiveArtboardIndex(index: number): void }
  close(option: number): void
  exportFile(file: ProofFile, kind: number, options: object): void
}
declare var proofHost: {
  documents: ProofDocument[]
  userInteractionLevel: number
  open(file: ProofFile): ProofDocument
}
declare var ExportType: { PNG24: number }
declare var ExportOptionsPNG24: new () => { artBoardClipping: boolean; transparency: boolean; antiAliasing: boolean }

/** Rebuild a CMYK proof from native process values. No RGB approximation is used. */
export function buildCmykProof(file: ProofFile, board: number): ProofDocument {
  file.encoding = 'UTF-8'
  if (!file.open('r')) throw new Error('无法读取 CMYK 校验文档')
  var source: string
  try { source = file.read() } finally { file.close() }
  // This file is created from the validated native model in a private temporary directory.
  var vector = new Function('return (' + source + ')')() as VectorDesign
  var rect = vector.artboards[board].rect
  var document = nativeProofHost.documents.add(vector.sourceColorMode === 'cmyk' ? DocumentColorSpace.CMYK : DocumentColorSpace.RGB, rect[2] - rect[0], rect[1] - rect[3])
  function color(paint?: VectorPaint): NativeProofColor {
    if (!paint) return new NoColor()
    if (paint.model === 'spot') {
      var spot
      try { spot = document.spots.getByName(paint.name) } catch (error) {
        spot = document.spots.add()
        spot.name = paint.name
        spot.colorType = ColorModel.SPOT
        spot.color = color(paint.alternate)
      }
      var ink = new SpotColor()
      ink.spot = spot
      ink.tint = paint.tint
      return ink
    }
    if (paint.model === 'cmyk') {
      var ink = new CMYKColor()
      ink.cyan = paint.channels[0]
      ink.magenta = paint.channels[1]
      ink.yellow = paint.channels[2]
      ink.black = paint.channels[3]
      return ink
    }
    var rgb = new RGBColor()
    rgb.red = paint.channels[0]
    rgb.green = paint.channels[1]
    rgb.blue = paint.channels[2]
    return rgb
  }
  function addChildren(parentId: string, container: NativeProofContainer) {
    var children: VectorNode[] = []
    for (var i = 0; i < vector.nodes.length; i++) {
      if (vector.nodes[i].parentId === parentId) children.push(vector.nodes[i])
    }
    children.sort(function (a, b) {
      if (a.type === 'layer' && b.type === 'layer') return b.order - a.order
      return a.order - b.order
    })
    for (var i = 0; i < children.length; i++) {
      var node = children[i]
      if (!node.visible) continue
      if (node.type === 'layer' || node.type === 'group') {
        var group = container.groupItems.add()
        group.opacity = node.appearance.opacity * 100
        addChildren(node.id, group)
      } else if (node.type === 'path') {
        var path = container.pathItems.add()
        var points: number[][] = []
        for (var j = 0; j < node.points.length; j++) points.push(node.points[j].anchor)
        path.setEntirePath(points)
        for (var j = 0; j < node.points.length; j++) {
          var point = node.points[j]
          path.pathPoints[j].pointType = point.smooth ? PointType.SMOOTH : PointType.CORNER
          path.pathPoints[j].leftDirection = point.left
          path.pathPoints[j].rightDirection = point.right
        }
        path.closed = node.closed
        path.evenodd = node.fillRule === 'evenodd'
        path.opacity = node.appearance.opacity * 100
        path.filled = Boolean(node.appearance.fill)
        if (node.appearance.fill) path.fillColor = color(node.appearance.fill)
        var stroke = node.appearance.stroke
        path.stroked = Boolean(stroke)
        if (stroke) {
          path.strokeColor = color(stroke.paint)
          path.strokeWidth = stroke.width
          path.strokeMiterLimit = stroke.miterLimit
          path.strokeCap = stroke.cap === 'round' ? StrokeCap.ROUNDENDCAP
            : stroke.cap === 'square' ? StrokeCap.PROJECTINGENDCAP : StrokeCap.BUTTENDCAP
          path.strokeJoin = stroke.join === 'round' ? StrokeJoin.ROUNDENDJOIN
            : stroke.join === 'bevel' ? StrokeJoin.BEVELENDJOIN : StrokeJoin.MITERENDJOIN
        }
        var effects = node.appearance.effects || []
        for (var e = 0; e < effects.length; e++) {
          var effect = effects[e]
          var xml = effect.type === 'round-corners'
            ? '<LiveEffect name="Adobe Round Corners"><Dict data="R radius ' + effect.radius + ' "/></LiveEffect>'
            : '<LiveEffect name="Adobe Offset Path"><Dict data="R ofst ' + effect.offset + ' I jntp ' +
              effect.join + ' R mlim ' + effect.miterLimit + ' "/></LiveEffect>'
          path.applyEffect(xml)
        }
      } else if (node.type === 'text') {
        var layout = node.layout
        var text
        if (layout) {
          var textPath = container.pathItems.add()
          var anchors: number[][] = []
          for (var j = 0; j < layout.points.length; j++) anchors.push(layout.points[j].anchor)
          textPath.setEntirePath(anchors)
          for (var j = 0; j < layout.points.length; j++) {
            var knot = layout.points[j]
            textPath.pathPoints[j].pointType = knot.smooth ? PointType.SMOOTH : PointType.CORNER
            textPath.pathPoints[j].leftDirection = knot.left
            textPath.pathPoints[j].rightDirection = knot.right
          }
          textPath.closed = layout.closed
          textPath.filled = false
          textPath.stroked = false
          if (layout.kind === 'area') {
            text = container.textFrames.areaText(textPath)
            text.rowCount = layout.rows
            text.columnCount = layout.columns
            text.rowGutter = layout.rowGutter
            text.columnGutter = layout.columnGutter
            text.spacing = layout.spacing
          } else {
            text = container.textFrames.pathText(textPath)
            text.startTValue = layout.start
            text.endTValue = layout.end
          }
        } else {
          text = container.textFrames.pointText(node.anchor)
        }
        text.contents = node.text
        text.opacity = node.appearance.opacity * 100
        text.textRange.characterAttributes.textFont = nativeProofHost.textFonts.getByName(node.font)
        text.textRange.characterAttributes.size = node.size
        text.textRange.characterAttributes.fillColor = color(node.appearance.fill)
        text.textRange.characterAttributes.strokeColor = new NoColor()
        if (node.runs) {
          var offset = 0
          var r = 0
          for (var j = 0; j < text.textRange.characters.length; j++) {
            while (r < node.runs.length && offset >= node.runs[r].end) r++
            var character = text.textRange.characters[j]
            var run = node.runs[r]
            if (!run || offset + character.contents.length > run.end) throw new Error('文字样式与原生字符边界不一致')
            character.characterAttributes.textFont = nativeProofHost.textFonts.getByName(run.font)
            character.characterAttributes.size = run.size
            character.characterAttributes.fillColor = color(run.fill)
            character.characterAttributes.strokeColor = new NoColor()
            offset += character.contents.length
          }
        }
      } else {
        throw new Error('无法重建 CMYK 校验对象')
      }
    }
  }
  try {
    document.artboards[0].artboardRect = rect
    addChildren('', document)
    return document
  } catch (error) {
    document.close(SaveOptions.DONOTSAVECHANGES)
    throw error
  }
}

interface NativeProofColor {
  spot?: NativeProofSpot; tint?: number; cyan: number; magenta: number; yellow: number; black: number; red: number; green: number; blue: number
}
interface NativeProofPath {
  applyEffect(xml: string): void
  opacity: number; closed: boolean; evenodd: boolean; filled: boolean; stroked: boolean
  fillColor: NativeProofColor; strokeColor: NativeProofColor; strokeWidth: number; strokeMiterLimit: number
  strokeCap: number; strokeJoin: number; setEntirePath(points: number[][]): void
  pathPoints: { pointType: number; leftDirection: number[]; rightDirection: number[] }[]
}
interface NativeProofTextAttributes {
  textFont: unknown; size: number; fillColor: NativeProofColor; strokeColor: NativeProofColor
}
interface NativeProofText {
  contents: string; opacity: number; rowCount: number; columnCount: number; rowGutter: number;
  columnGutter: number; spacing: number; startTValue: number; endTValue: number;
  textRange: { characterAttributes: NativeProofTextAttributes;
    characters: { contents: string; characterAttributes: NativeProofTextAttributes }[] }
}
interface NativeProofContainer {
  opacity: number
  groupItems: { add(): NativeProofContainer }
  pathItems: { add(): NativeProofPath }
  textFrames: {
    pointText(anchor: number[]): NativeProofText
    areaText(path: NativeProofPath): NativeProofText
    pathText(path: NativeProofPath): NativeProofText
  }
}
interface NativeProofSpot { name: string; colorType: number; color: NativeProofColor }
type NativeProofDocument = ProofDocument & NativeProofContainer & { artboards: { artboardRect: number[] }[];
  spots: { add(): NativeProofSpot; getByName(name: string): NativeProofSpot } }
declare var nativeProofHost: {
  documents: { add(colorSpace: number, width: number, height: number): NativeProofDocument }
  textFonts: { getByName(name: string): unknown }
}
declare var CMYKColor: new () => NativeProofColor
declare var RGBColor: new () => NativeProofColor
declare var NoColor: new () => NativeProofColor
declare var IllustratorSaveOptions: new () => { pdfCompatible: boolean; compressed: boolean }
declare var SpotColor: new () => NativeProofColor
declare var ColorModel: { SPOT: number }
declare var DocumentColorSpace: { CMYK: number; RGB: number }
declare var PointType: { SMOOTH: number; CORNER: number }
declare var StrokeCap: { ROUNDENDCAP: number; PROJECTINGENDCAP: number; BUTTENDCAP: number }
declare var StrokeJoin: { ROUNDENDJOIN: number; BEVELENDJOIN: number; MITERENDJOIN: number }
