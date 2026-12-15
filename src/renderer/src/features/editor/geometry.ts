import type { VectorPoint as XY, VectorBezierPoint as Knot } from '@shared/vectorDesign'
import type { Curve,Item } from './sourceModel'
import { curves } from './sourceModel'

export const grips=[
  [-1,-1,'nwse'],[0,-1,'ns'],[1,-1,'nesw'],[1,0,'ew'],
  [1,1,'nwse'],[0,1,'ns'],[-1,1,'nesw'],[-1,0,'ew']
] as const
export const corner=(anchor:XY):Knot=>({anchor,left:anchor,right:anchor,smooth:false})
export const toRgb=(hex:string)=>hex.slice(1).match(/../g)!.map(n=>parseInt(n,16))
export function constrain([x,y]:XY,[u,v]:XY):XY{
  const d=Math.hypot(u-x,v-y)
  const angle=Math.round(Math.atan2(v-y,u-x)*4/Math.PI)*Math.PI/4
  return [x+d*Math.cos(angle),y+d*Math.sin(angle)]
}
export function shape(kind:string,a:XY,b:XY,shift:boolean,center:boolean):Curve{
  if(kind==='直线')return {closed:false,points:[corner(a),corner(shift?constrain(a,b):b)]}
  let dx=b[0]-a[0],dy=b[1]-a[1]
  if(shift){
    const extent=Math.max(Math.abs(dx),Math.abs(dy))
    dx=Math.sign(dx||1)*extent
    dy=Math.sign(dy||1)*extent
  }
  const x=a[0]-(center?dx:0),y=a[1]-(center?dy:0),r=a[0]+dx,t=a[1]+dy
  if(kind==='椭圆'){
    const cx=(x+r)/2,cy=(y+t)/2,rx=(r-x)/2,ry=(t-y)/2,k=4*(Math.SQRT2-1)/3
    return {closed:true,points:[[0,-1],[1,0],[0,1],[-1,0]].map(([u,v]):Knot=>{
      const X=cx+rx*u,Y=cy+ry*v
      return {anchor:[X,Y],left:[X+v*rx*k,Y-u*ry*k],right:[X-v*rx*k,Y+u*ry*k],smooth:true}
    })}
  }
  return {closed:true,points:[corner([x,y]),corner([r,y]),corner([r,t]),corner([x,t])]}
}

export type Bounds={x:number;y:number;width:number;height:number}
export function union(boxes:Bounds[]):Bounds{
  let x=Infinity,y=Infinity,r=-Infinity,t=-Infinity
  for(const b of boxes){x=Math.min(x,b.x);y=Math.min(y,b.y);r=Math.max(r,b.x+b.width);t=Math.max(t,b.y+b.height)}
  return {x,y,width:r-x,height:t-y}
}
export const identity=[1,0,0,1,0,0]
export function compose([a,b,c,d,e,f]:number[],[g,h,i,j,k,l]:number[]){
  return [a*g+c*h,b*g+d*h,a*i+c*j,b*i+d*j,a*k+c*l+e,b*k+d*l+f]
}
export function mapPoint([a,b,c,d,e,f]:number[],[x,y]:XY):XY{
  return [a*x+c*y+e,b*x+d*y+f]
}
export function mapBounds(box:Bounds,m:number[]):Bounds{
  const {x,y,width:w,height:h}=box
  return union([[x,y],[x+w,y],[x,y+h],[x+w,y+h]].map(([u,v])=>{
    const [a,b]=mapPoint(m,[u,v])
    return {x:a,y:b,width:0,height:0}
  }))
}
export function bounds(node:SVGGElement,item:Item):Bounds{
  const raw=localBounds(node,item)
  return 'placement' in item&&item.placement?mapBounds(raw,item.placement):raw
}
function localBounds(node:SVGGElement,item:Item):Bounds{
  // A PSD solid fill is a document-sized rectangle clipped to a path.
  if(item.type==='pixels'&&item.vectorMask&&!item.vectorMask.disable&&!item.vectorMask.invert&&(item.vectorFill||item.vectorMask.paths.length===1)){
    const points=curves(item).flatMap(p=>p.points.map(({anchor:[x,y]})=>({x,y,width:0,height:0})))
    if(points.length)return union(points)
  }
  return node.getBBox()
}
export function dragMatrix(box:Bounds,grip:number,a:XY,b:XY,shift:boolean,center:boolean){
  const {x,y,width:w,height:h}=box
  const cx=x+w/2,cy=y+h/2
  const [hx,hy]=grips[grip]??[0,0]
  const px=center?cx:cx-hx*w/2,py=center?cy:cy-hy*h/2
  let sx=hx&&w?1+(b[0]-a[0])*hx*(center?2:1)/w:1
  let sy=hy&&h?1+(b[1]-a[1])*hy*(center?2:1)/h:1
  let angle=0
  if(grip===8){
    angle=Math.atan2(b[1]-cy,b[0]-cx)-Math.atan2(a[1]-cy,a[0]-cx)
    if(shift)angle=Math.round(angle*12/Math.PI)*Math.PI/12
  }else if(shift&&hx&&hy){
    sx=sy=Math.abs(sx-1)>Math.abs(sy-1)?sx:sy
  }
  const cos=Math.cos(angle),sin=Math.sin(angle)
  if(Math.abs(sx)<.001)sx=.001
  if(Math.abs(sy)<.001)sy=.001
  return [cos*sx,sin*sx,-sin*sy,cos*sy,px-px*cos*sx+py*sin*sy,py-px*sin*sx-py*cos*sy]
}
export function transformCurves(paths:Curve[],box:Bounds,grip:number,a:XY,b:XY,shift:boolean,center:boolean){
  return mapCurves(paths,dragMatrix(box,grip,a,b,shift,center))
}
export function mapCurves(paths:Curve[],matrix:number[]){
  const map=(p:XY)=>mapPoint(matrix,p)
  return paths.map(c=>({...c,points:c.points.map(p=>({...p,anchor:map(p.anchor),left:map(p.left),right:map(p.right)}))}))
}
export const movable=(i:Item)=>i.type==='text'||i.type==='path'||(i.type==='pixels'&&!i.documentPath)
export const canCopy=(i:Item)=>i.type==='text'||i.type==='path'||(i.type==='pixels'&&!i.documentPath)
