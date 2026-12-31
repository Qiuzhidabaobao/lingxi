import type {VectorNode,VectorDesign,VectorPoint as P} from '@shared/vectorDesign'
import type {Layer} from './model'
import type {Precision,Guide} from '@shared/precision'

export type GridSpec={rows:number;cols:number;gx:number;gy:number;w:number;h:number;guides:boolean}
export type Rectangle={x:number;y:number;w:number;h:number;angle:number}
export function pathRect(n:VectorNode):Rectangle|undefined{
  if(n.type!=='path'||n.image||n.locked||!n.closed||n.frameMask||n.subpaths?.length)return
  const p=n.points.map(k=>[k.anchor[0],-k.anchor[1]] as P)
  if(p.length===5&&p[0].every((x,i)=>Math.abs(x-p[4][i])<1e-6))p.pop()
  if(p.length!==4)return
  const dx=p[1][0]-p[0][0],dy=p[1][1]-p[0][1],vx=p[3][0]-p[0][0],vy=p[3][1]-p[0][1]
  const a=Math.hypot(dx,dy),b=Math.hypot(vx,vy)
  if(!a||!b||Math.abs(dx*vx+dy*vy)>a*b*.00001||Math.hypot(p[2][0]-p[1][0]-vx,p[2][1]-p[1][1]-vy)>.0001)return
  for(let i=0;i<4;i++){
    const j=(i+1)%4,u=p[j][0]-p[i][0],v=p[j][1]-p[i][1]
    for(const [x,y] of [n.points[i].right,n.points[(i+1)%n.points.length].left]){
      if(Math.abs((x-p[i][0])*v+(y+p[i][1])*u)>1e-5*Math.hypot(u,v))return
    }
  }
  const swap=Math.abs(dx)<Math.abs(dy),w=swap?b:a,h=swap?a:b
  const angle=Math.atan2(swap?vy:dy,swap?vx:dx)*180/Math.PI
  return {x:(p[0][0]+p[2][0]-w)/2,y:(p[0][1]+p[2][1]-h)/2,w,h,angle:angle>90?angle-180:angle< -90?angle+180:angle}
}
export function dimensions(s:GridSpec){
  const w=(s.w-s.gx*(s.cols-1))/s.cols,h=(s.h-s.gy*(s.rows-1))/s.rows
  const ok=[s.rows,s.cols].every(n=>Number.isInteger(n)&&n>=1&&n<=100)&&s.rows*s.cols<=2500&&s.rows*s.cols>1&&
    [s.gx,s.gy,s.w,s.h].every(v=>Number.isFinite(v)&&v>=0&&v<=1e6)&&w>=.01&&h>=.01
  return {w,h,ok}
}
export function cells(rect:Rectangle,s:GridSpec){
  const {w,h,ok}=dimensions(s)
  if(!ok)throw Error('请检查行列数、尺寸与间距')
  const a=rect.angle*Math.PI/180,c=Math.cos(a),d=Math.sin(a)
  const cx=rect.x+rect.w/2,cy=rect.y+rect.h/2
  return Array.from({length:s.rows*s.cols},(_,i)=>{
    const u=i%s.cols*(w+s.gx)-rect.w/2+w/2,v=Math.floor(i/s.cols)*(h+s.gy)-rect.h/2+h/2
    const x=cx+c*u-d*v,y=cy+d*u+c*v
    const points=([[-1,-1],[1,-1],[1,1],[-1,1]] as P[]).map(([r,t])=>{
      const anchor:P=[x+(c*r*w-d*t*h)/2,-y-(d*r*w+c*t*h)/2]
      return {anchor,left:anchor,right:anchor,smooth:false}
    })
    return {x:x-w/2,y:y-h/2,w,h,points}
  })
}
function guides(p:Precision|undefined,rect:Rectangle,s:GridSpec,origin?:P):Precision|undefined{
  if(!s.guides)return p
  const lines:Guide[]=[...p?.lines??[]]
  for(const {points} of cells(rect,s))for(const {anchor:[x,y]} of [points[0],points[2]]){
    for(const axis of ['x','y'] as const){
      const at=axis==='x'?x-(origin?.[0]??0):-y+(origin?.[1]??0)
      if(!lines.some(g=>g.axis===axis&&Math.abs(g.at-at)<1e-6))lines.push({axis,at})
      if(lines.length>512||Math.abs(at)>1e6)throw Error('参考线超限，请减少行列数或关闭添加参考线')
    }
  }
  return {unit:origin?'pt':'px',rulers:true,snap:true,locked:false,grid:false,step:origin?18:32,layout:false,columns:3,gutter:12,margin:24,...p,lines,guides:true}
}
export function splitVector(doc:VectorDesign,n:VectorNode,s:GridSpec,board:number){
  const rect=pathRect(n)
  if(!rect||n.type!=='path')throw Error('请先选中未锁定的矩形路径')
  const [x,y]=doc.artboards[board].rect,precision=guides(doc.precision,rect,s,[x,y])
  const parts=cells(rect,s).map(({points},i)=>({...n,points,id:i?crypto.randomUUID():n.id,name:n.name+' '+(i+1),order:n.order+i}))
  const nodes=doc.nodes.flatMap((v):VectorNode[]=>v.id===n.id?parts:[v.parentId===n.parentId&&v.order>n.order&&!v.locked?{...v,order:v.order+parts.length-1}:v])
  if(nodes.length>50000)throw Error('拆分后对象数量超过限制')
  return {nodes,precision,ids:parts.map(p=>p.id)}
}
export function splitLayer(n:Layer,s:GridSpec,prior?:Precision){
  if(n.locked||n.kind!=='rect')throw Error('请先选中未锁定的矩形')
  const layers=cells(n,s).map(({x,y,w,h},i)=>({...n,x,y,w,h,id:i?crypto.randomUUID():n.id,name:n.name+' '+(i+1)}))
  return {layers,precision:guides(prior,n,s)}
}
