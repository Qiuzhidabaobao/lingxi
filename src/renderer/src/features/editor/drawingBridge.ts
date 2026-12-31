import type {VectorDesign,VectorNode,VectorPaint,VectorBezierPoint} from '@shared/vectorDesign'
import type {Layer} from './model'
import {box,hex,rgb,seq,mix,mark,corners,mapMark,dist,clamp,type Box,type Mark,type P,type Net} from './drawing'

export type Recipe={net:Net;frame:Box;mode:string;source:Mark[];bitmap?:string;amount:number;count:number;style:string}
export type Result={marks:Mark[];image?:string;bounds:Box;name:string;recipe?:Recipe}
export type Seed={marks:Mark[];image?:string;bounds:Box;recipe?:Recipe}
export const boundsOf=(marks:Mark[])=>box(marks.flatMap(m=>m.lines.flatMap(l=>l.p)))
export function paintColor(c?:VectorPaint):string{
  if(!c)return ''
  if(c.model==='spot')return hex(rgb(paintColor(c.alternate)).map(k=>mix(255,k,clamp(c.tint))))
  if(c.model==='rgb')return hex(c.channels)
  const scale=c.channels.some(x=>x>1)?100:1
  return hex(c.channels.slice(0,3).map(k=>255*(1-k/scale)*(1-c.channels[3]/scale)))
}
function poly(points:VectorBezierPoint[],closed:boolean):P[]{
  return points.flatMap(({anchor:a,right:b},i):P[]=>{
    if(i===points.length-1&&!closed)return [[a[0],-a[1]]]
    const {anchor:d,left:c}=points[(i+1)%points.length]
    const n=dist(a,b)+dist(c,d)<.0001?1:Math.max(6,Math.min(72,Math.ceil((dist(a,b)+dist(b,c)+dist(c,d))/4)))
    return seq(n,j=>{
      const t=j/n,s=1-t
      const f=(k:number)=>s**3*a[k]+3*s*s*t*b[k]+3*s*t*t*c[k]+t**3*d[k]
      return [f(0),-f(1)] as P
    })
  })
}
export function fromVector(doc:VectorDesign,board:number,ids:string[]):Seed{
  const [x,y,r,d]=doc.artboards[board].rect,marks:Mark[]=[]
  let image:string|undefined,recipe:Recipe|undefined,bounds:Box|undefined
  for(const n of doc.nodes)if(ids.includes(n.id)&&n.type==='path'&&!n.locked&&n.visible){
    recipe??=(n as {drawingRecipe?:Recipe}).drawingRecipe
    if(n.image){image=doc.images?.[n.image];bounds=box(poly(n.points,n.closed));continue}
    const a=n.appearance
    marks.push({fill:paintColor(a.fill),stroke:paintColor(a.stroke?.paint),w:a.stroke?.width??1,
      lines:[n,...n.subpaths??[]].map(l=>({p:poly(l.points,l.closed),closed:l.closed})).filter(l=>l.p.length>=2)})
  }
  return {marks,image,recipe,bounds:bounds??(marks.some(m=>m.lines.length)?boundsOf(marks):{x,y:-y,w:r-x,h:y-d})}
}
export function fromLayers(items:Layer[],w:number,h:number):Seed{
  const marks:Mark[]=[]
  for(const n of items){
    if(n.kind==='image'||n.kind==='text')continue
    const p:P[]=n.kind==='ellipse'?seq(80,i=>[n.x+n.w*(1+Math.cos(i*Math.PI/40))/2,n.y+n.h*(1+Math.sin(i*Math.PI/40))/2]):
      n.points?.length?n.points.map(v=>[n.x+v.x*n.w,n.y+v.y*n.h]):n.kind==='line'?[[n.x,n.y],[n.x+n.w,n.y+n.h]]:corners(n)
    const line=n.kind==='line'||n.kind==='stroke',theta=n.angle*Math.PI/180,cx=n.x+n.w/2,cy=n.y+n.h/2
    marks.push(mapMark(mark(p,line||n.color==='none'?'':n.color,line?n.color:n.outline==='none'?'':n.outline,n.weight||1,!line),([x,y])=>{
      const u=(x-cx)*(n.flipX?-1:1),v=(y-cy)*(n.flipY?-1:1)
      return [cx+u*Math.cos(theta)-v*Math.sin(theta),cy+u*Math.sin(theta)+v*Math.cos(theta)]
    }))
  }
  const image=items.find(i=>i.kind==='image')
  return {marks,image:image?.src,recipe:(items[0] as {drawingRecipe?:Recipe}|undefined)?.drawingRecipe,
    bounds:image?{x:image.x,y:image.y,w:image.w,h:image.h}:marks.length?boundsOf(marks):{x:0,y:0,w,h}}
}
export const paint=(color:string):VectorPaint=>({model:'rgb',channels:rgb(color) as [number,number,number]})
export function appendDrawing(doc:VectorDesign,result:Result){
  const images={...doc.images},nodes=[...doc.nodes],ids:string[]=[]
  const id=crypto.randomUUID(),image=crypto.randomUUID()+'.png'
  const base={visible:true,locked:false,name:result.name}
  let order=0
  for(const n of nodes)if(!n.parentId)order=Math.min(order,n.order-1)
  nodes.push({...base,id,parentId:'',type:'layer',appearance:{opacity:1},order})
  if(result.image)images[image]=result.image
  const shapes=result.image?[mark(corners(result.bounds),'','',1,true)]:result.marks
  const convert=({p,closed}:Mark['lines'][number])=>({closed,points:p.map(([x,y])=>{
    const anchor:P=[x,-y];return {anchor,left:anchor,right:anchor,smooth:false}
  })})
  shapes.forEach((m,i)=>{
    const [first,...subpaths]=m.lines.filter(l=>l.p.length>=2).map(convert)
    if(!first)return
    const path:VectorNode={...base,parentId:id,id:crypto.randomUUID(),type:'path',order:shapes.length-i,...first,
      subpaths:subpaths.length?subpaths:undefined,fillRule:'evenodd',image:result.image?image:undefined,
      appearance:{opacity:1,fill:m.fill?paint(m.fill):undefined,stroke:m.stroke?{paint:paint(m.stroke),width:m.w,cap:'round',join:'round',miterLimit:4}:undefined}}
    if(i===0&&result.recipe)Object.assign(path,{drawingRecipe:result.recipe})
    if(m.dash?.length)Object.assign(path.appearance,{finish:{dash:m.dash}})
    nodes.push(path);ids.push(path.id)
  })
  if(!ids.length)throw Error('没有可添加的路径')
  return {ids,op:{type:'project-art' as const,id:'' as const,nodes,images,artboards:doc.artboards}}
}
