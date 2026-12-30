import { PNG } from 'pngjs'
import { createHash } from 'node:crypto'
import { Util, type PDFPageProxy } from 'pdfjs-dist'
import {availableBytes} from './localFiles'
import type { VectorAppearance, VectorPoint, VectorDesign, VectorBezierPoint } from '../../shared/vectorDesign'

type Bitmap={width:number;height:number;kind:number;data:Uint8Array|Uint8ClampedArray}
type Tile={x:number;y:number;w:number;h:number}
type Ramp=NonNullable<NonNullable<VectorAppearance['finish']>['ramp']>
type Shading=['RadialAxial','axial'|'radial',unknown,[number,string][],VectorPoint,VectorPoint,number,number]
export function resource<T>(page:PDFPageProxy,id:string):Promise<T>{
  const objs=id.startsWith('g_')?page.commonObjs:page.objs
  if(objs.has(id))return Promise.resolve(objs.get(id))
  // PDF.js may deliver the decoded pixels after its operator list.
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('图片或渐变数据未就绪')),8000)
    objs.get(id,(value:T)=>{clearTimeout(timer);resolve(value)})
  })
}

export function placeImage(v:VectorDesign,image:Bitmap,tile?:Tile){
  const {width,height,kind,data}=image
  const {x,y,w,h}=tile??{x:0,y:0,w:width,h:height}
  if(!data||![width,height,x,y,w,h].every(Number.isSafeInteger)||x<0||y<0||w<1||h<1||
      x+w>width||y+h>height||w*h*12>availableBytes())throw Error('内嵌图像尺寸无效或内存不足')
  const stride=kind===1?Math.ceil(width/8):kind===2?width*3:kind===3?width*4:0
  if(!stride||data.length!==stride*height)throw Error('内嵌图像编码不支持')
  const pixels=Buffer.allocUnsafe(4*w*h)
  let dst=0
  for(let j=y;j<y+h;j++)for(let i=x;i<x+w;i++){
    if(kind===1){
      const level=data[j*stride+(i>>3)]&(128>>(i&7))?255:0
      pixels[dst++]=level;pixels[dst++]=level;pixels[dst++]=level;pixels[dst++]=255
    }else{
      const src=j*stride+i*(kind+1)
      pixels[dst++]=data[src];pixels[dst++]=data[src+1];pixels[dst++]=data[src+2];pixels[dst++]=kind===3?data[src+3]:255
    }
  }
  const id='pdf-'+w+'-'+h+'-'+createHash('sha256').update(pixels).digest('hex')
  v.images??={}
  v.images[id]??='data:image/png;base64,'+PNG.sync.write({width:w,height:h,data:pixels},{deflateLevel:3}).toString('base64')
  return id
}
export type Gradient={ir:Shading;matrix:number[]}
export async function shading(page:PDFPageProxy,id:string,matrix:number[]):Promise<Gradient>{
  const ir=await resource<Shading>(page,id)
  if(!ir||ir[0]!=='RadialAxial')throw Error('网格渐变仅可预览')
  return {ir,matrix}
}
export function gradient({ir,matrix}:Gradient,paths:{points:VectorBezierPoint[]}[],warn:(s:string)=>void):Ramp|undefined{
  let left=Infinity,right=-Infinity,top=-Infinity,bottom=Infinity
  for(const path of paths)for(const {anchor:[x,y]} of path.points){
    left=Math.min(left,x);right=Math.max(right,x);top=Math.max(top,y);bottom=Math.min(bottom,y)
  }
  if(!(right>left&&top>bottom))return
  const relative=(point:VectorPoint):VectorPoint=>{
    const [x,y]=Util.applyTransform(point,matrix)
    return [(x-left)/(right-left),(top-y)/(top-bottom)]
  }
  const [,mode,,colors,start,end,inner,outer]=ir
  let from=relative(start),to=relative(end)
  if(mode==='radial'){
    if(inner!==0||start[0]!==end[0]||start[1]!==end[1]||Math.abs(right-left-(top-bottom))>.01)
      warn('偏心或非等比径向渐变已近似处理')
    from=relative(end);to=relative([end[0]+outer,end[1]])
  }
  if([...from,...to].some(n=>!Number.isFinite(n)||Math.abs(n)>5)){
    warn('渐变范围过大，请对照原稿');return
  }
  const count=Math.min(colors.length,32)
  if(count<2)return
  if(colors.length>32)warn('复杂渐变已采样为 32 个色标')
  const stops=Array.from({length:count},(_,index)=>{
    const [at,color]=colors[Math.round(index*(colors.length-1)/(count-1))]
    return {at:Math.min(100,Math.max(0,at*100)),color:color==='transparent'?'#000000':color,opacity:color==='transparent'?0:100}
  })
  return {kind:mode==='radial'?'radial':'linear',pitch:10,from,to,stops}
}
