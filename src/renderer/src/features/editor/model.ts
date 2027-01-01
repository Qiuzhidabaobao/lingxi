export type Kind = 'image' | 'text' | 'rect' | 'ellipse' | 'stroke' | 'line'
export type Tool = 'quick'|'bucket'| 'select' | 'hand' | 'brush' | 'pen' | 'rect' | 'ellipse' | 'text' | 'line' | 'pick' | 'zoom' | 'crop' | 'marquee'
export type Point = { x: number; y: number }
export type Box = Point & { w: number; h: number }
export type Layer = Box & {
  id: string
  kind: Kind
  name: string
  angle: number
  opacity: number
  group?:string
  hidden?: boolean
  locked?: boolean
  flipX?: boolean
  flipY?: boolean
  color: string
  outline: string
  weight: number
  points?: Point[]
  text?: string
  font?: string
  bold?: boolean
  src?: string
  blend?:import('@shared/paintModes').Mix
  side?:import('@shared/paintModes').Side
}
import {coverFor} from './coverGuide'
export type Sheet = { cover?:string; precision?:import('@shared/precision').Precision; origin?:Point; name: string; w: number; h: number; bg: string; layers: Layer[] }
export const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n))
export const imageAccept = 'image/jpeg,image/png,image/webp,image/bmp,image/avif'
export const supported = (ext: string) => /^\.?(jpe?g|jfif|png|webp|bmp|avif)$/i.test(ext)
export const empty = (w = 1080, h = 1920, name = '未命名画板'): Sheet => ({ name, w, h, bg: '#ffffff', layers: [] })
export const layer = (kind: Kind, props: Partial<Layer>): Layer => ({
  id: crypto.randomUUID(), kind, name: { image: '图片', text: '文字', rect: '矩形', ellipse: '椭圆', line: '直线', stroke: '画笔' }[kind],
  x: 0, y: 0, w: 1, h: 1, angle: 0, opacity: 100, color: '#ffffff', outline: 'none', weight: 0, ...props
})

export function imageSheet(filename: string, src: string, w: number, h: number): Sheet {
  const name = filename.replace(/\.[^.]+$/, '')
  return { ...empty(w, h, name), layers: [layer('image', { name, src, w, h })] }
}

export function box(a: Point, b: Point): Box {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.max(1, Math.abs(b.x - a.x)), h: Math.max(1, Math.abs(b.y - a.y)) }
}
export function layerBounds(i:Layer){
  const a=i.angle*Math.PI/180
  const width=Math.abs(i.w*Math.cos(a))+Math.abs(i.h*Math.sin(a))
  const height=Math.abs(i.h*Math.cos(a))+Math.abs(i.w*Math.sin(a))
  return {x:i.x+(i.w-width)/2,y:i.y+(i.h-height)/2,width,height}
}
export function localPoint(item: Layer, p: Point): Point {
  const a = -item.angle * Math.PI / 180
  const x = p.x - item.x - item.w / 2, y = p.y - item.y - item.h / 2
  return { x: (x * Math.cos(a) - y * Math.sin(a)) * (item.flipX ? -1 : 1) + item.w / 2,
    y: (x * Math.sin(a) + y * Math.cos(a)) * (item.flipY ? -1 : 1) + item.h / 2 }
}
let sample:CanvasRenderingContext2D | undefined
export function hit(item: Layer, p: Point, tolerance: number, images?: Map<string, HTMLImageElement>): boolean {
  if (item.hidden || item.locked) return false
  const { x, y } = localPoint(item, p)
  const { w, h } = item
  if (item.kind === 'image' && images) {
    if(x<0||y<0||x>=w||y>=h||item.opacity===0)return false
    const image=images.get(item.src!)
    if(!image)return false
    if(!sample){
      const c=document.createElement('canvas')
      c.width=c.height=1
      sample=c.getContext('2d',{willReadFrequently:true})!
    }
    sample.clearRect(0,0,1,1)
    sample.drawImage(image,Math.floor(x*image.naturalWidth/w),Math.floor(y*image.naturalHeight/h),1,1,0,0,1,1)
    return sample.getImageData(0,0,1,1).data[3]>0
  }
  if (item.kind === 'ellipse') return (2*x/w-1)**2 + (2*y/h-1)**2 <= 1
  if (item.points) {
    const limit = item.weight / 2 + tolerance
    return item.points.some((b, i, points) => {
      const a = points[i-1] ?? b
      const dx = (b.x-a.x)*w, dy = (b.y-a.y)*h
      const px = x-a.x*w, py = y-a.y*h
      const t = clamp((dx*px+dy*py)/(dx*dx+dy*dy || 1),0,1)
      return Math.hypot(px-dx*t,py-dy*t) <= limit
    })
  }
  return x >= 0 && y >= 0 && x <= w && y <= h
}

export function draw(canvas: HTMLCanvasElement, sheet: Sheet, images: Map<string, HTMLImageElement>, scale: number) {
  const width = Math.max(1, Math.round(sheet.w * scale)), height = Math.max(1, Math.round(sheet.h * scale))
  if (canvas.width !== width) canvas.width = width
  if (canvas.height !== height) canvas.height = height
  const ctx = canvas.getContext('2d')!
  ctx.setTransform(width/sheet.w, 0, 0, height/sheet.h, 0, 0)
  ctx.clearRect(0, 0, sheet.w, sheet.h)
  if (sheet.bg !== 'none') {
    ctx.fillStyle = sheet.bg
    ctx.fillRect(0, 0, sheet.w, sheet.h)
  }
  for (const item of sheet.layers) {
    if (item.hidden) continue
    const { x, y, w, h, color, outline, weight, kind } = item
    ctx.save()
    ctx.translate(x + w/2, y + h/2)
    ctx.rotate(item.angle * Math.PI/180)
    ctx.scale(item.flipX ? -1 : 1, item.flipY ? -1 : 1)
    ctx.translate(-w/2, -h/2)
    ctx.globalAlpha = item.opacity / 100
    ctx.globalCompositeOperation = item.blend ?? 'source-over'
    ctx.fillStyle = color === 'none' ? 'transparent' : color
    ctx.strokeStyle = outline === 'none' ? 'transparent' : outline
    ctx.lineWidth = weight || 1
    ctx.lineJoin = ctx.lineCap = 'round'
    if (kind === 'image') {
      const image = images.get(item.src!)
      if (image) ctx.drawImage(image, 0, 0, w, h)
    } else if (kind === 'text') {
      ctx.font = (item.bold ? 'bold ' : '') + '100px "' + (item.font ?? '') + '", sans-serif'
      const str = item.text || ' '
      const metrics = ctx.measureText(str)
      const top = metrics.actualBoundingBoxAscent || 74
      ctx.scale(w / (metrics.width || 1), h / (top + metrics.actualBoundingBoxDescent || 100))
      ctx.fillText(str, 0, top)
      if (weight && outline !== 'none') ctx.strokeText(str, 0, top)
    } else if (item.points) {
      ctx.beginPath()
      ctx.strokeStyle = ctx.fillStyle
      item.points.forEach((p, i) => i ? ctx.lineTo(p.x*w, p.y*h) : ctx.moveTo(p.x*w, p.y*h))
      ctx.stroke()
    } else {
      const path=new Path2D()
      if(kind==='ellipse')path.ellipse(w/2,h/2,w/2,h/2,0,0,Math.PI*2)
      else path.rect(0,0,w,h)
      ctx.fill(path)
      if(weight){
        if(item.side==='inside'){ctx.clip(path);ctx.lineWidth=weight*2}
        if(item.side==='outside'){
          const outside=new Path2D(path)
          outside.rect(-weight*3,-weight*3,w+weight*6,h+weight*6)
          ctx.clip(outside,'evenodd');ctx.lineWidth=weight*2
        }
        ctx.stroke(path)
      }
    }
    ctx.restore()
  }
}

export type LibraryItem={name:string;url:string}
export type ArtFile = {boards:Sheet[];active:number;library?:LibraryItem[]}
export function serialize(file:ArtFile|Sheet): string {
  const {boards,active,library=[]}='boards' in file?file:{boards:[file],active:0}
  const assets = [...new Set([...boards.flatMap(sheet=>sheet.layers.flatMap(item=>item.src?[item.src]:[])),...library.map(a=>a.url)])]
  const indices = new Map(assets.map((src,i)=>[src,i]))
  const data=boards.map(sheet=>({...sheet,layers:sheet.layers.map(item=>item.src?{...item,src:indices.get(item.src)}:item)}))
  const catalog=library.map(a=>({name:a.name,index:indices.get(a.url)}))
  return JSON.stringify({format:'lingxi.art',assets,catalog,...(boards.length===1?{version:1,...data[0]}:{version:2,boards:data,active})})
}

export const validSize = (w: number, h: number) => Number.isInteger(w) && Number.isInteger(h)
  && w >= 1 && h >= 1 && Number.isSafeInteger(w*h*16)

export function parseSheet(content: string): ArtFile {
  const raw = JSON.parse(content)
  const validColor = (color: string) => typeof color === 'string' && /^(none|#[\da-f]{6})$/i.test(color)
  const validNumber = (n: number) => Number.isFinite(n)
  const bad = new Error('文件损坏或版本不支持，请打开灵析画板 .lxart')
  if(raw?.format!=='lingxi.art'||!Array.isArray(raw.assets))throw bad
  const boards=raw.version===1?[raw]:raw.version===2?raw.boards:null
  const active=raw.version===1?0:raw.active
  if(!Array.isArray(boards)||!boards.length||!Number.isInteger(active)||active<0||active>=boards.length)throw bad
  for (const src of raw.assets) {
    if (typeof src !== 'string' || !/^data:image\/(jpeg|png|bmp|webp|avif);base64,/i.test(src)) throw bad
  }
  if(raw.catalog!=null&&!Array.isArray(raw.catalog))throw bad
  const library=(raw.catalog??[]).map((a:{name:string;index:number})=>{
    if(!a||typeof a.name!=='string'||!Number.isInteger(a.index)||!raw.assets[a.index])throw bad
    return {name:a.name,url:raw.assets[a.index]}
  })
  return {active,library,boards:boards.map(board=>{
    if(board?.origin!=null&&(!Number.isFinite(board.origin.x)||!Number.isFinite(board.origin.y)||Math.max(Math.abs(board.origin.x),Math.abs(board.origin.y))>1e8))throw bad
    if (!board || !validSize(board.w,board.h) || typeof board.name !== 'string' || !validColor(board.bg)
        || !Array.isArray(board.layers)) throw bad
    return parseBoard(board,raw.assets)
  })}

  function parseBoard(board:Omit<Sheet,'layers'>&{layers:(Omit<Layer,'src'>&{src?:number})[]},assets:string[]):Sheet {
    const ids = new Set<string>()
    const layers = board.layers.map(entry => {
      const asset=entry?.src??-1
      if (!entry || (entry.group!=null&&typeof entry.group!=='string') || typeof entry.id !== 'string' || ids.has(entry.id) || typeof entry.name !== 'string' ||
        !['rect','text','ellipse','image','line','stroke'].includes(entry.kind) ||
        ![entry.x, entry.y, entry.w, entry.h, entry.opacity, entry.angle, entry.weight].every(validNumber)
        || entry.w <= 0 || entry.h <= 0 || entry.opacity < 0 || entry.opacity > 100 || entry.weight < 0
        || !validColor(entry.color) || !validColor(entry.outline)
        || (entry.kind === 'text' && (typeof entry.text !== 'string' || (entry.font != null && typeof entry.font !== 'string')))
        || (entry.points != null && (!Array.isArray(entry.points) || !entry.points.every(p => p && validNumber(p.x) && validNumber(p.y))))
        || (entry.kind === 'image' && (!Number.isInteger(entry.src) || !assets[asset]))) throw bad
      ids.add(entry.id)
      return { ...entry, src: entry.kind === 'image' ? assets[asset] : undefined }
    })
    return { ...(coverFor(board.cover)?{cover:board.cover}:{}),...(board.origin?{origin:{x:board.origin.x,y:board.origin.y}}:{}),name: board.name, w: board.w, h: board.h, bg: board.bg, layers }
  }
}

export function loadImage(src: string): Promise<HTMLImageElement> {
  const image = new Image()
  image.src = src
  return image.decode().then(() => image)
}

export async function fileData(blob: Blob): Promise<string> {
  if (!blob.size || !imageAccept.split(',').includes(blob.type)) throw new Error('请使用有效的 JPG、PNG、WebP、BMP 或 AVIF 图片')
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('图片读取失败，请检查文件完整性和可用内存'))
    reader.readAsDataURL(blob)
  })
}
