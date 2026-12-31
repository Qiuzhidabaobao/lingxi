export type P=[number,number]
export type Curve={p:P[];closed:boolean}
export type Mark={lines:Curve[];fill:string;stroke:string;w:number;dash?:number[]}
export type Box={x:number;y:number;w:number;h:number}
export type Net={cols:number;rows:number;points:P[];colors:string[]}
export const seq=<T>(n:number,f:(i:number)=>T)=>Array.from({length:n},(_,i)=>f(i))
export const clamp=(v:number,b=1)=>Math.min(Math.max(0,v),b)
export const mix=(a:number,b:number,t:number)=>a+(b-a)*t
export const lerp=(a:P,b:P,t:number):P=>[mix(a[0],b[0],t),mix(a[1],b[1],t)]
export const dist=(a:P,b:P)=>Math.hypot(a[0]-b[0],a[1]-b[1])
export const rgb=(c:string)=>[1,3,5].map(i=>parseInt(c.slice(i,i+2),16))
export const hex=(v:number[])=>'#'+v.map(k=>Math.round(clamp(k,255)).toString(16).padStart(2,'0')).join('')
export const shade=(a:string,b:string,t:number)=>hex(rgb(a).map((c,i)=>mix(c,rgb(b)[i],t)))
export const mark=(p:P[],fill='',stroke='',w=1,closed=!!fill):Mark=>({lines:[{p,closed}],fill,stroke,w})
export function mapMark(m:Mark,f:(v:P)=>P):Mark{return {...m,lines:m.lines.map(l=>({...l,p:l.p.map(f)}))}}
export function box(ps:P[]):Box{
  let x=Infinity,y=x,r=-x,b=r
  for(const [u,v] of ps){x=Math.min(x,u);r=Math.max(r,u);y=Math.min(y,v);b=Math.max(b,v)}
  return {x,y,w:Math.max(1,r-x),h:Math.max(1,b-y)}
}
export function corners({x,y,w,h}:Box):P[]{return [[x,y],[x+w,y],[x+w,y+h],[x,y+h]]}
export function grid(cols:number,rows:number,style='平直',a=.32):Net{
  const points=seq((cols+1)*(rows+1),(i):P=>{
    const x=(i%(cols+1)/cols-.5)*2,y=(Math.floor(i/(cols+1))/rows-.5)*2
    let u=x,v=y
    if(style==='波浪')v+=a*Math.sin(x*Math.PI*.85)
    if(style==='拱形')v+=a*(x*x-1)
    if(style==='膨胀'){u*=1+a*(1-y*y);v*=1+a*(1-x*x)}
    if(style==='透视')u*=1+a*y
    if(style==='扭转'){
      const t=a*(2-x*x-y*y)
      u=x*Math.cos(t)-y*Math.sin(t);v=y*Math.cos(t)+x*Math.sin(t)
    }
    return [(u+1)/2,(v+1)/2]
  })
  return {cols,rows,points,colors:points.map((_,i)=>shade(shade('#283ad9','#00c8b2',i%(cols+1)/cols),shade('#e34986','#ffcd66',i%(cols+1)/cols),Math.floor(i/(cols+1))/rows))}
}
// Interpolating tensor product. Linear extension at the four edges keeps a flat net affine.
function spline(a:number,b:number,c:number,d:number,t:number){
  return b+.5*t*(c-a+t*(2*a-5*b+4*c-d+t*(3*(b-c)+d-a)))
}
export function surface(g:Net,values:number[]){
  const {cols,rows}=g,stride=cols+1
  return (u:number,v:number)=>{
    const x=clamp(Math.floor(u*cols),cols-1),y=clamp(Math.floor(v*rows),rows-1)
    const row=(j:number)=>{
      const i=j*stride+x,b=values[i],c=values[i+1]
      return spline(x?values[i-1]:2*b-c,b,c,x+1<cols?values[i+2]:2*c-b,u*cols-x)
    }
    const b=row(y),c=row(y+1)
    return spline(y?row(y-1):2*b-c,b,c,y+1<rows?row(y+2):2*c-b,v*rows-y)
  }
}
export function mapping(g:Net,b:Box){
  const X=surface(g,g.points.map(p=>p[0])),Y=surface(g,g.points.map(p=>p[1]))
  return (u:number,v:number):P=>[b.x+X(u,v)*b.w,b.y+Y(u,v)*b.h]
}
export function wires(g:Net,b:Box){
  const f=mapping(g,b)
  return [...seq(g.rows+1,j=>seq(g.cols*16+1,i=>f(i/(16*g.cols),j/g.rows))),
    ...seq(g.cols+1,i=>seq(g.rows*16+1,j=>f(i/g.cols,j/(16*g.rows))))]
}
export function warp(m:Mark,g:Net,b:Box){
  const f=mapping(g,b)
  return {...m,lines:m.lines.map(({p,closed})=>({closed,p:p.flatMap((a,i)=>{
    const end=p[(i+1)%p.length],n=!closed&&i===p.length-1?1:Math.min(128,Math.ceil(Math.hypot((end[0]-a[0])/b.w*g.cols,(end[1]-a[1])/b.h*g.rows)*10)+1)
    return seq(n,k=>{const [x,y]=lerp(a,end,k/n);return f((x-b.x)/b.w,(y-b.y)/b.h)})
  })}))}
}
// Invert small four-sided patches. Every sample uses the same two coordinates for
// texture and color, including at shared edges. There is no diagonal subdivision.
export function pixels(g:Net,b:Box,width:number,height:number,src?:ImageData){
  const out=new Uint8ClampedArray(width*height*4)
  const f=mapping(g,b),nx=g.cols*12,ny=g.rows*12
  const colors=[0,1,2].map(i=>surface(g,g.colors.map(c=>rgb(c)[i])))
  let top=seq(nx+1,i=>f(i/nx,0))
  for(let j=0;j<ny;j++){
    const bottom=seq(nx+1,i=>f(i/nx,(j+1)/ny))
    for(let i=0;i<nx;i++){
      const a=top[i],b1=top[i+1],c=bottom[i],d=bottom[i+1],bounds=box([a,b1,c,d])
      const ex=b1[0]-a[0],ey=b1[1]-a[1],fx=c[0]-a[0],fy=c[1]-a[1],gx=d[0]-c[0]-ex,gy=d[1]-c[1]-ey
      for(let y=Math.max(0,Math.floor(bounds.y));y<Math.min(height,bounds.y+bounds.h);y++)
      for(let x=Math.max(0,Math.floor(bounds.x));x<Math.min(width,bounds.x+bounds.w);x++){
        let s=.5,t=.5
        for(let k=0;k<5;k++){
          const rx=x+.5-a[0]-ex*s-fx*t-gx*s*t,ry=y+.5-a[1]-ey*s-fy*t-gy*s*t
          const h=ex+gx*t,l=ey+gy*t,r=fx+gx*s,m=fy+gy*s,det=h*m-l*r
          if(Math.abs(det)<1e-10){s=-1;break}
          s+=(rx*m-ry*r)/det;t+=(ry*h-rx*l)/det
          if(Math.abs(rx)+Math.abs(ry)<1e-6)break
        }
        if(!(s>=-1e-6&&s<=1.000001&&t>=-1e-6&&t<=1.000001))continue
        const u=clamp((i+s)/nx),v=clamp((j+t)/ny),o=4*(y*width+x)
        if(src){
          const X=u*(src.width-1),Y=v*(src.height-1),left=Math.floor(X),up=Math.floor(Y)
          const l=4*(up*src.width+left),r=l+(left<src.width-1?4:0),delta=up<src.height-1?4*src.width:0
          for(let k=0;k<4;k++)out[o+k]=mix(mix(src.data[l+k],src.data[r+k],X-left),mix(src.data[l+k+delta],src.data[r+k+delta],X-left),Y-up)
        }else{for(let k=0;k<3;k++)out[o+k]=colors[k](u,v);out[o+3]=255}
      }
    }
    top=bottom
  }
  return out
}

export function foot(v:P,a:P,b:P){
  const x=b[0]-a[0],y=b[1]-a[1]
  return lerp(a,b,clamp(((v[0]-a[0])*x+(v[1]-a[1])*y)/(x*x+y*y||1)))
}
export function simplify(p:P[],t:number){
  const stack=[[0,p.length-1]],keep=new Set([0,p.length-1])
  while(stack.length){
    const [a,b]=stack.pop()!
    let best=t,at=0
    for(let i=a+1;i<b;i++){
      const d=dist(p[i],foot(p[i],p[a],p[b]))
      if(d>best){best=d;at=i}
    }
    if(at){keep.add(at);stack.push([a,at],[at,b])}
  }
  return p.filter((_,i)=>keep.has(i))
}
export function offset({p,closed}:Curve,amount:number|number[]):P[]{
  const n=p.length,sign=closed&&p.reduce((s,[x,y],i)=>s+x*p[(i+1)%n][1]-y*p[(i+1)%n][0],0)<0?-1:1
  function normal(a:P,b:P):P{
    const d=dist(a,b)||1
    return [(b[1]-a[1])/d,(a[0]-b[0])/d]
  }
  return p.map((v,i)=>{
    const prev=normal(p[(i+n-1)%n],v),next=normal(v,p[(i+1)%n])
    const a=!closed&&!i?next:prev,b=!closed&&i===n-1?prev:next
    const d=sign*(typeof amount==='number'?amount:amount[i])/Math.max(.33,1+a[0]*b[0]+a[1]*b[1])
    return [v[0]+d*(a[0]+b[0]),v[1]+d*(a[1]+b[1])]
  })
}
export function cross(a:P,b:P,c:P,d:P){
  const u=b[0]-a[0],v=b[1]-a[1],h=d[0]-c[0],k=d[1]-c[1],det=u*k-v*h
  if(!det)return
  const t=((c[0]-a[0])*k-(c[1]-a[1])*h)/det,s=((c[0]-a[0])*v-(c[1]-a[1])*u)/det
  if(t>=0&&t<=1&&s>=0&&s<=1)return lerp(a,b,t)
}
export function split(line:Curve,a:P,b:P){
  const p=line.p,parts:P[][]=[[p[0]]]
  for(let i=1;i<p.length+Number(line.closed);i++){
    const v=p[i%p.length],hit=cross(p[i-1],v,a,b)
    if(hit&&dist(hit,p[i-1])>1e-7){parts.at(-1)!.push(hit);parts.push([hit])}
    if(!hit||dist(hit,v)>1e-7)parts.at(-1)!.push(v)
  }
  if(parts.length===1)return [line]
  if(line.closed)parts[0]=[...parts.pop()!,...parts[0].slice(1)]
  return parts.filter(path=>path.length>1).map(path=>({p:path,closed:false}))
}
export function fillFrom(mask:Uint8Array,w:number,start:number){
  const out=new Uint8Array(mask.length)
  if(!mask[start])return out
  const todo=[start];out[start]=1
  while(todo.length){
    const i=todo.pop()!
    for(const j of [i-w,i+w,i%w?i-1:-1,i%w<w-1?i+1:-1]){
      if(mask[j]&&!out[j]){out[j]=1;todo.push(j)}
    }
  }
  return out
}
// Directed outlines keep inner rings separate for even-odd fills.
export function outline(mask:Uint8Array,w:number,b:Box,tolerance=.8,minArea=1):Curve[]{
  const stride=w+1,h=mask.length/w,edges=new Map<number,number[]>(),lines:Curve[]=[]
  function edge(a:number,z:number){
    const old=edges.get(a)
    if(old)old.push(z);else edges.set(a,[z])
    if(edges.size>160000)throw Error('边缘过多，请降低描摹精度或颜色数量')
  }
  for(let i=0;i<mask.length;i++)if(mask[i]){
    const x=i%w,a=x+Math.floor(i/w)*stride,c=a+stride
    if(!mask[i-w])edge(a,a+1)
    if(x===w-1||!mask[i+1])edge(a+1,c+1)
    if(!mask[i+w])edge(c+1,c)
    if(!x||!mask[i-1])edge(c,a)
  }
  for(const start of edges.keys())while(edges.has(start)){
    let at=start,area=0
    const raw:P[]=[]
    do{
      const q=edges.get(at)!,next=q.pop()!
      if(!q.length)edges.delete(at)
      const x=at%stride,y=Math.floor(at/stride)
      raw.push([x,y]);area+=x*Math.floor(next/stride)-y*(next%stride);at=next
    }while(at!==start)
    if(Math.abs(area)<minArea*2)continue
    raw.push(raw[0])
    const path=simplify(raw,tolerance).slice(0,-1)
    if(path.length>=3)lines.push({p:path.map(([x,y])=>[b.x+x*b.w/w,b.y+y*b.h/h]),closed:true})
    if(lines.length>4000)throw Error('轮廓太多，请提高去噪阈值')
  }
  return lines
}
export function trace(image:ImageData,b:Box,count:number,white:boolean,threshold:number,tolerance:number,min:number){
  const {data,width}=image,colors:number[][]=[]
  const visible=(i:number)=>data[i+3]>=100&&(!white||Math.min(data[i],data[i+1],data[i+2])<245)
  const nearest=(i:number)=>{
    let d=Infinity,at=0
    for(let j=0;j<colors.length;j++){
      const c=colors[j],q=(data[i]-c[0])**2+(data[i+1]-c[1])**2+(data[i+2]-c[2])**2
      if(d>q){d=q;at=j}
    }
    return at
  }
  if(!count)colors.push([0,0,0],[255,255,255])
  else{
    const samples:number[]=[]
    for(let i=0;i<data.length;i+=4)if(visible(i))samples.push(i)
    if(!samples.length)return []
    samples.sort((a,b)=>data[a]+data[a+1]+data[a+2]-data[b]-data[b+1]-data[b+2])
    for(let j=0;j<count;j++){
      const i=samples[Math.floor((j+.5)*samples.length/count)]
      colors.push([data[i],data[i+1],data[i+2]])
    }
    for(let k=0;k<6;k++){
      const sums=colors.map(()=>[0,0,0,0])
      for(let j=0;j<samples.length;j+=Math.ceil(samples.length/24000)){
        const i=samples[j],s=sums[nearest(i)]
        s[0]+=data[i];s[1]+=data[i+1];s[2]+=data[i+2];s[3]++
      }
      sums.forEach((s,j)=>{if(s[3])colors[j]=s.slice(0,3).map(x=>x/s[3])})
    }
  }
  const ids=new Uint8Array(data.length/4)
  for(let i=0;i<data.length;i+=4)if(visible(i))
    ids[i/4]=count?nearest(i)+1:(data[i]*.299+data[i+1]*.587+data[i+2]*.114<threshold?1:white?0:2)
  return colors.map((c,j):Mark=>({fill:hex(c),stroke:'',w:1,lines:outline(ids.map(x=>Number(x===j+1)),width,b,tolerance,min)})).filter(m=>m.lines.length)
}
