import type { Color } from 'ag-psd'
import type { EditorEdit } from '@shared/designEditor'
import type { VectorNode,VectorBezierPoint,VectorPaint,VectorPoint } from '@shared/vectorDesign'
import type { RasterLayer } from '@shared/rasterDesign'

export type Item = RasterLayer | VectorNode
export type Curve = { points:VectorBezierPoint[]; closed:boolean }
export type Handle = { curve:number; index:number; part:'anchor'|'left'|'right' }
export const isVector=(i:Item):i is VectorNode=>'appearance' in i
export const textOf=(i:Item)=>isVector(i)?i.type==='text'?i.text:undefined:i.text?.text
export const label=(i:Item)=>textOf(i)!==undefined?'文字':
  !isVector(i)&&(i.documentPath||i.vectorFill)?(i.documentPath?'路径':'形状'):
  ({group:'组',layer:'图层',pixels:'像素',smart:'智能对象',adjustment:'调整',compound:'复合路径',path:'路径',text:'文字'})[i.type]
export function tree(items:Item[]){
  const children=new Map<string,Item[]>()
  const locked=new Set<string>()
  const parents=new Map(items.map(n=>[n.id,n]))
  for(const item of items){
    const seen=new Set<string>()
    for(let p:Item|undefined=item;p&&!seen.has(p.id);p=parents.get(p.parentId)){
      if(p.locked||locked.has(p.id)){locked.add(item.id);break}
      seen.add(p.id)
    }
    const group=children.get(item.parentId)??[]
    group.push(item)
    children.set(item.parentId,group)
  }
  for(const group of children.values())group.sort((a,b)=>
    a.type==='layer'&&b.type==='layer'?b.order-a.order:a.order-b.order)
  return {children,locked}
}
function flip({anchor,left,right,smooth}:VectorBezierPoint):VectorBezierPoint {
  const y=([x,v]:VectorPoint):VectorPoint=>[x,-v]
  return {anchor:y(anchor),left:y(left),right:y(right),smooth}
}
export function curves(i:Item):Curve[] {
  if(isVector(i)){
    const p=i.type==='path'?i:i.type==='text'?i.layout:undefined
    return p?[p,...(i.type==='path'?i.subpaths??[]:[])].map(c=>({points:c.points.map(flip),closed:c.closed})):[]
  }
  return (i.vectorMask?.paths??[]).map(p=>({closed:!p.open,points:p.knots.map(({linked,points:q})=>({
    anchor:[q[2],q[3]],left:[q[0],q[1]],right:[q[4],q[5]],smooth:linked
  }))}))
}
export function changeCurve(i:Item,paths:Curve[]):EditorEdit {
  const id=i.id
  if(i.type==='path')return {type:'path',id,points:paths[0].points.map(flip),closed:paths[0].closed,subpaths:paths.slice(1).map(c=>({points:c.points.map(flip),closed:c.closed}))}
  if(i.type==='text'&&i.layout)return {type:'text-layout',id,layout:{...i.layout,points:paths[0].points.map(flip),closed:paths[0].closed}}
  if(!isVector(i)&&i.vectorMask)return {type:'vector-mask',id,value:{...i.vectorMask,
    paths:paths.map(({points,closed},n)=>({...i.vectorMask!.paths[n],open:!closed,
      knots:points.map(p=>({linked:p.smooth,points:[...p.left,...p.anchor,...p.right]}))}))}}
  throw new Error('对象没有可编辑路径')
}
export function dragPoint(source:Curve[],h:Handle,dx:number,dy:number){
  const result=structuredClone(source)
  const p=result[h.curve].points[h.index]
  const shift=([x,y]:VectorPoint):VectorPoint=>[x+dx,y+dy]
  if(h.part==='anchor'){
    p.anchor=shift(p.anchor)
    p.left=shift(p.left)
    p.right=shift(p.right)
  } else {
    const other=h.part==='left'?'right':'left'
    const [x,y]=p.anchor
    const length=Math.hypot(p[other][0]-x,p[other][1]-y)
    const [a,b]=p[h.part]=shift(p[h.part])
    const scale=length/Math.hypot(a-x,b-y)
    if(p.smooth&&Number.isFinite(scale))p[other]=[x-(a-x)*scale,y-(b-y)*scale]
  }
  return result
}
export function pathData({points,closed}:Curve) {
  if(!points.length)return ''
  let d='M'+points[0].anchor
  for(let n=1;n<points.length+Number(closed);n++){
    const to=points[n%points.length]
    d+=' C'+points[n-1].right+' '+to.left+' '+to.anchor
  }
  return d+(closed?' Z':'')
}

const rgb=(...values:number[])=>'#'+values.map(v=>Math.round(Math.max(0,Math.min(255,v))).toString(16).padStart(2,'0')).join('')
export function paint(p?:VectorPaint,tint=1):string {
  if(!p)return 'none'
  if(p.model==='spot')return paint(p.alternate,p.tint/100)
  const c=p.channels
  const values=p.model==='rgb'?c:c.slice(0,3).map(v=>255*(1-v/100)*(1-p.channels[3]/100))
  return rgb(...values.map(v=>255-(255-v)*tint))
}
export function psColor(c?:Color){
  if(c&&typeof c==='object'){
    if('r' in c)return rgb(c.r,c.g,c.b)
    if('fr' in c)return rgb(c.fr*255,c.fg*255,c.fb*255)
    if('c' in c)return rgb(...[c.c,c.m,c.y].map(v=>(255-v)*(1-c.k/255)))
    if('k' in c)return rgb(c.k,c.k,c.k)
  }
  return '#000000'
}
