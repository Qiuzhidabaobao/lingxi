import type { VectorDesign, VectorPaint } from '../../shared/vectorDesign'
import { createDesignDocument, MAX_MANIFEST_BYTES, type DesignDocument } from './document'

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
    if (node.parentId ? !['layer', 'group', 'compound','masked'].includes(nodes.get(node.parentId) ?? '') : node.type !== 'layer') {
      throw new Error('矢量对象层级无效')
    }
    if(node.image!==undefined&&(node.type!=='path'||typeof node.image!=='string'||!/^data:image\/(png|jpeg);base64,[a-z0-9+/]+=*$/i.test(vector.images?.[node.image]??'')))throw Error('置入图片无效')
    const mask=node.frameMask
    if(mask!==undefined&&(!mask||mask.generated!==undefined&&typeof mask.generated!=='boolean'||node.type!=='path'||!['fade','clip'].includes(mask.kind)||![mask.angle,mask.start,mask.end].every(Number.isFinite)||mask.start<0||mask.end>100||mask.start>=mask.end||typeof mask.reverse!=='boolean'))throw Error('蒙版参数无效')
    if(node.glyphMatrix!==undefined&&(!Array.isArray(node.glyphMatrix)||node.glyphMatrix.length!==4||!node.glyphMatrix.every(Number.isFinite)))throw Error('文字变换无效')
    nodes.set(node.id,mask?'masked':node.type)
    if(node.type==='path'&&node.subpaths!==undefined&&(!Array.isArray(node.subpaths)||
       node.subpaths.some(c=>!c||typeof c.closed!=='boolean'||!Array.isArray(c.points)||!c.points.length||
         c.points.some(p=>!p||!numbers(p.anchor,2)||!numbers(p.left,2)||!numbers(p.right,2)||typeof p.smooth!=='boolean'))))
      throw new Error('复合路径无效')
    const f=node.appearance.finish, ramp=f?.ramp
    if(f?.dash&&(!Array.isArray(f.dash)||f.dash.length>16||!f.dash.every(n=>Number.isFinite(n)&&n>=0&&n<=10000)))throw Error('虚线参数无效')
    if(ramp&&(!['linear','radial'].includes(ramp.kind)||!numbers(ramp.from,2)||!numbers(ramp.to,2)||!Array.isArray(ramp.stops)||ramp.stops.length>32||
      !ramp.stops.every(s=>s&&Number.isFinite(s.at)&&Number.isFinite(s.opacity)&&/^#[\da-f]{6}$/i.test(s.color))))throw Error('渐变参数无效')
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

const IMAGE_PART='placed/'
function payload(vector:VectorDesign) {
  validateVector(vector)
  const parts=new Map<string,Buffer>()
  const images=vector.images&&Object.fromEntries(Object.entries(vector.images).map(([key,url],i)=>{
    const prefix=/^data:image\/(png|jpeg);base64,/.exec(url)
    if(!prefix)throw Error('图片编码无效')
    const part=IMAGE_PART+i
    parts.set(part,Buffer.from(url.slice(prefix[0].length),'base64'))
    return [key,part+'/'+prefix[1]]
  }))
  const data=Buffer.from(JSON.stringify({...vector,images}))
  if(data.length>MAX_MANIFEST_BYTES)throw Error('矢量文档超过编解码大小上限')
  parts.set('document',data)
  return parts
}

export function createVectorDocument(documentId:string,vector:VectorDesign):DesignDocument {
  return createDesignDocument({documentId,kind:'vector',schemaVersion:1},payload(vector))
}

export function readVectorDocument(document:DesignDocument):VectorDesign {
  const keys=new Map(document.manifest.parts.map(p=>[p.key,p.sha256]))
  const get=(key:string)=>document.blobs.get(keys.get(key)??'')
  const raw=get('document')
  if(document.manifest.kind!=='vector'||document.manifest.schemaVersion!==1||!raw||raw.length>MAX_MANIFEST_BYTES)throw Error('矢量文档格式不受支持')
  const vector=JSON.parse(raw.toString('utf8')) as VectorDesign
  for(const [key,value] of Object.entries(vector.images??{})){
    if(typeof value!=='string')throw Error('图片索引无效')
    if(value.startsWith('data:'))continue
    const match=/^(placed\/\d+)\/(png|jpeg)$/.exec(value)
    const data=match&&get(match[1])
    if(!match||!data)throw Error('图片引用缺失')
    vector.images![key]='data:image/'+match[2]+';base64,'+data.toString('base64')
  }
  validateVector(vector)
  return vector
}

export function setVectorDocument(document:DesignDocument,vector:VectorDesign):DesignDocument {
  const parts=payload(vector)
  for(const p of document.manifest.parts){
    if(p.key==='document'||p.key.startsWith(IMAGE_PART))continue
    const bytes=document.blobs.get(p.sha256)
    if(!bytes)throw Error('矢量文档资源缺失')
    parts.set(p.key,bytes)
  }
  return createDesignDocument({documentId:document.manifest.documentId,kind:'vector',schemaVersion:1},parts)
}
