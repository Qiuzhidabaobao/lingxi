import {toolCursor} from './toolCursor'
import {useState,useRef,useEffect,useMemo,type PointerEvent,type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import {CheckOutlined,CloseOutlined,UndoOutlined,RedoOutlined,DeleteOutlined,ImportOutlined,SaveOutlined,EyeOutlined,EyeInvisibleOutlined,ReloadOutlined,ScissorOutlined,PlusOutlined,MinusOutlined,SwapOutlined,LinkOutlined,BorderOutlined,BranchesOutlined,FormatPainterOutlined,HighlightOutlined,AimOutlined,AppstoreOutlined,ExpandOutlined,EditOutlined,PartitionOutlined,RadiusSettingOutlined,GatewayOutlined,BgColorsOutlined} from '@ant-design/icons'
import {clamp,seq,corners,grid,box,wires,pixels,warp,dist,lerp,foot,cross,split,offset,simplify,trace,outline,fillFrom,mark,mapMark,shade,type Net,type Box,type Mark,type P} from './drawing'
import {boundsOf,type Result,type Seed} from './drawingBridge'
import './drawing.css'

function canvas(w:number,h:number){
  const node=document.createElement('canvas')
  node.width=Math.max(1,Math.round(w));node.height=Math.max(1,Math.round(h))
  return node.getContext('2d',{willReadFrequently:true})!
}
function linePath(m:Mark){
  const p=new Path2D()
  for(const {p:points,closed} of m.lines){
    if(!points.length)continue
    p.moveTo(...points[0])
    for(let i=1;i<points.length;i++)p.lineTo(...points[i])
    if(closed)p.closePath()
  }
  return p
}
function draw(ctx:CanvasRenderingContext2D,m:Mark){
  const p=linePath(m)
  if(m.fill){ctx.fillStyle=m.fill;ctx.fill(p,'evenodd')}
  if(m.stroke&&m.w>0){
    ctx.strokeStyle=m.stroke;ctx.lineWidth=m.w;ctx.lineJoin=ctx.lineCap='round';ctx.setLineDash(m.dash??[]);ctx.stroke(p)
  }
}
function fit(b:Box,max:number){
  const scale=max/Math.max(1,b.w,b.h),c=canvas(b.w*scale,b.h*scale)
  c.scale(c.canvas.width/b.w,c.canvas.height/b.h);c.translate(-b.x,-b.y)
  return c
}
function read(c:CanvasRenderingContext2D){return c.getImageData(0,0,c.canvas.width,c.canvas.height)}
function pad(b:Box,x:number,y=x):Box{return {x:b.x-x,y:b.y-y,w:b.w+x*2,h:b.h+y*2}}
export function flatten(marks:Mark[]){
  const bounds=pad(boundsOf(marks),marks.reduce((s,m)=>Math.max(s,m.w),1)),c=fit(bounds,Math.min(4096,Math.max(512,bounds.w,bounds.h)))
  marks.forEach(m=>draw(c,m))
  return {bounds,image:c.canvas.toDataURL()}
}
function stamp(p:P,r:number,color:string,ratio=1,angle=0){
  return mark(seq(24,i=>{
    const x=r*Math.cos(i*Math.PI/12),y=r*ratio*Math.sin(i*Math.PI/12)
    return [p[0]+x*Math.cos(angle)-y*Math.sin(angle),p[1]+x*Math.sin(angle)+y*Math.cos(angle)]
  }),color)
}
function repeat(m:Mark,c:P,count:number,mirror:boolean){
  return seq(count,i=>mapMark(m,([x,y])=>{
    const a=i*2*Math.PI/count,u=x-c[0],v=y-c[1]
    return mirror&&i%2?[2*c[0]-x,y]:[c[0]+u*Math.cos(a)-v*Math.sin(a),c[1]+v*Math.cos(a)+u*Math.sin(a)]
  }))
}
function build(mode:string,style:string,src:Mark[],frame:Box,net:Net,ink:string,w:number,count:number,amount:number){
  const {x,y,w:a,h:b}=frame,c:P=[x+a/2,y+b/2],result:Mark[]=[]
  const rule=(p:P[],color=ink,dash=false)=>result.push({...mark(p,'',color,w),dash:dash?[w*5,w*3]:undefined})
  if(mode==='网格'){
    if(style==='包络')return src.map(m=>warp(m,net,frame))
    return []
  }
  if(mode==='构造'){
    if(style==='等距'){
      for(let i=0;i<=count;i++){
        const t=i/count
        rule([[x+t*a,y],[x+t*a,y+b]])
        for(const s of [-1,1])rule([[x,y+t*b],[x+a,y+t*b+s*a/Math.sqrt(3)]])
      }
    }else if(style==='透视'){
      for(let i=0;i<=count;i++){
        const t=i/count
        rule([[c[0],y],[x+a*t,y+b]]);rule([[x+a*(1-t*t)/2,y+b*t*t],[x+a*(1+t*t)/2,y+b*t*t]])
      }
    }else if(style==='刀版'){
      const tab=Math.min(a/12,b/6),h=b-2*tab,d=(a-tab)/4
      rule([[x,y+tab],[x+tab,y+tab],[x+tab,y],[x+a,y],[x+a,y+b],[x+tab,y+b],[x+tab,y+b-tab],[x,y+b-tab],[x,y+tab]],'#d82462')
      for(let i=0;i<4;i++){
        const u=x+tab+i*d
        rule([[u,y+tab],[u,y+tab+h]],'#1267df',true)
        if(i)for(const v of [y,y+b-tab])rule([[u,v],[u,v+tab]],'#d82462')
      }
      for(const v of [y+tab,y+b-tab])rule([[x+tab,v],[x+a,v]],'#1267df',true)
    }else if(style==='尺寸'){
      for(const [start,end] of [[[x,y],[x+a,y]],[[x,y],[x,y+b]]] as [P,P][]){
        rule([start,end])
        for(const [u,v] of [start,end])rule([[u-4*w,v+4*w],[u+4*w,v-4*w]])
      }
    }else{
      const stops=style==='黄金分割'?[0,.382,.618,1]:seq(count+1,i=>i/count)
      for(const t of stops){rule([[x+t*a,y],[x+t*a,y+b]]);rule([[x,y+t*b],[x+a,y+t*b]])}
      if(style==='比例圆')for(const r of [.191,.309,.5])result.push({...stamp(c,Math.min(a,b)*r,''),stroke:ink,w})
    }
    return result
  }
  if(mode==='规范'){
    const space=Math.min(a,b)*amount/100
    const frameMark=mark(corners(pad(frame,space)),'',ink,w,true)
    return [...src,{...frameMark,dash:[4*w,4*w]},...['#111111','#ffffff'].flatMap((color,i)=>{
      const dx=(i+1)*(a+space*3)
      const variant=src.map(m=>({...mapMark(m,([u,v])=>[u+dx,v]),fill:m.fill?color:'',stroke:m.stroke?color:''}))
      if(i)variant.unshift(mark(corners({...pad(frame,space),x:x+dx-space}),'#111111'))
      return variant
    }),...[...new Set(src.flatMap(m=>[m.fill,m.stroke]).filter(Boolean))].map((fill,i)=>mark(corners({x:x+i*a*.14,y:y+b+space*2,w:a*.12,h:b*.12}),fill))]
  }
  if(mode==='重复'){
    if(style==='旋转')return src.flatMap(m=>repeat(m,c,count,false))
    if(style==='镜像')return src.flatMap(m=>repeat(m,c,2,true))
    if(style==='混合'&&src.length>1){
      const l=src[0],r=src.at(-1)!
      return seq(count,i=>{
        const t=i/(count-1)
        return {...l,fill:l.fill&&r.fill?shade(l.fill,r.fill,t):l.fill,stroke:l.stroke&&r.stroke?shade(l.stroke,r.stroke,t):l.stroke,
          w:l.w*(1-t)+r.w*t,lines:l.lines.map(({p,closed},k)=>{
            const q=r.lines[k]?.p??p
            return {closed,p:p.map((v,j)=>lerp(v,q[Math.floor(j*q.length/p.length)],t))}
          })}
      })
    }
    return seq(style==='平铺'?count*count:count,i=>src.map(m=>mapMark(m,([u,v])=>[u+(i%count)*a*(1+amount/100),v+Math.floor(i/count)*b*(1+amount/100)]))).flat()
  }
  if(mode==='外观')return src.flatMap(m=>{
    const base=mapMark(m,([u,v])=>[u+amount,v+amount])
    if(style==='投影')return [{...base,fill:m.fill?ink:'',stroke:m.stroke?ink:''},m]
    if(style==='叠描边')return [{...m,stroke:ink,w:m.w+2*w},m]
    if(style==='虚线')return [{...m,stroke:ink,w,dash:[Math.max(1,amount),w*2]}]
    return [m,...seq(count,i=>({...m,fill:'',stroke:shade(ink,m.fill||'#ffffff',i/count),w,lines:m.lines.map(l=>({...l,p:offset(l,amount*(i+1)/count)}))}))]
  })
  return src
}
const modes={
  网格:['包络','渐变','图片'],路径:['钢笔','曲率','剪刀','刻刀','橡皮','节点'],
  笔刷:['压感','书法','散点','图案','艺术'],生成器:['合并','减去','相交','异或','涂色'],
  描摹:['黑白','彩色','轮廓'],构造:['黄金分割','比例圆','等距','透视','尺寸','刀版'],
  重复:['直线','旋转','镜像','平铺','混合'],外观:['投影','叠描边','虚线','轮廓渐变'],规范:['保护区与反白'],换色:['全局色板']
}
type Mode=keyof typeof modes
const icons=[<AppstoreOutlined/>,<EditOutlined/>,<HighlightOutlined/>,<GatewayOutlined/>,<BranchesOutlined/>,<RadiusSettingOutlined/>,<PartitionOutlined/>,<FormatPainterOutlined/>,<ExpandOutlined/>,<BgColorsOutlined/>]
const id=(p:P)=>p.map(v=>v.toFixed(2)).join(' × ')
function icon(label:string,graphic:ReactNode,run:()=>void,disabled=false,active=false){
  return <button type="button" title={label} aria-label={label} aria-pressed={active} disabled={disabled} onClick={run}>{graphic}</button>
}
export function Lab({seed,commit,vector=false,disabled=false}:{seed:()=>Seed;commit:(result:Result)=>Promise<void>;vector?:boolean;disabled?:boolean}){
  const [source,open]=useState<Seed>()
  return <>{icon('绘图工作台 · 四边网格、包络、描摹与路径',<AppstoreOutlined/>,()=>open(seed()),disabled)}
    {source&&createPortal(<Workspace seed={source} vector={vector} close={()=>open(undefined)} commit={commit}/>,document.body)}</>
}
function Workspace({seed,vector,close,commit}:{seed:Seed;vector:boolean;close:()=>void;commit:(r:Result)=>Promise<void>}){
  const old=seed.recipe
  const frame=old?.frame??seed.bounds
  const [mode,setMode]=useState<Mode>((old?.mode as Mode)??'网格'),[style,setStyle]=useState(old?.style??(seed.image?'图片':seed.marks.length?'包络':'渐变'))
  const [net,setNet]=useState(old?.net??grid(4,4)),[index,select]=useState(0),[shown,show]=useState(true)
  const [amount,setAmount]=useState(old?.amount??24),[count,setCount]=useState(old?.count??5),[bend,bendTo]=useState('平直')
  const [ink,color]=useState('#176b75'),[w,weight]=useState(Math.max(1,Math.round(Math.min(frame.w,frame.h)/260)))
  const [sym,symmetry]=useState('关闭'),[ease,stabilize]=useState(.42),[snap,magnet]=useState(true)
  const [threshold,level]=useState(150),[white,ignore]=useState(true),[noise,remove]=useState(4),[epsilon,tolerance]=useState(1.1)
  const [source,load]=useState(old?.bitmap??seed.image),[photo,loaded]=useState<HTMLImageElement>()
  const [error,fail]=useState(''),[busy,block]=useState(false)
  const [marks,set]=useState(old?.source??seed.marks)
  const [path,pen]=useState<P[]>([]),[cursor,hover]=useState<P>(),[draft,preview]=useState<Mark[]>([])
  const [zoom,scale]=useState(1)
  type Snap={marks:Mark[];net:Net;path:P[]}
  const [undo,past]=useState<Snap[]>([]),[redo,future]=useState<Snap[]>([])
  const state={marks,net,path}
  function remember(){past([...undo.slice(-39),state]);future([]);fail('')}
  function apply(s:Snap){set(s.marks);setNet(s.net);pen(s.path);select(0)}
  function back(){if(undo.length){future([...redo,state]);apply(undo.at(-1)!);past(undo.slice(0,-1))}}
  function forward(){if(redo.length){past([...undo,state]);apply(redo.at(-1)!);future(redo.slice(0,-1))}}
  const u=Math.max(frame.w,frame.h)/580/zoom
  const center:P=[frame.x+frame.w/2,frame.y+frame.h/2],view={x:center[0]-400*u,y:center[1]-340*u,w:800*u,h:680*u}
  const drawn=useRef<HTMLCanvasElement>(null)
  const drag=useRef<{p:P[];pressure:number[];i:number;mid:number;line:number;time:number;alt:boolean}>()
  const raster=mode==='网格'&&(style==='图片'||style==='渐变')
  const shapes=useMemo(()=>build(mode,style,marks,frame,net,ink,w,count,amount),[mode,style,marks,frame,net,ink,w,count,amount])
  useEffect(()=>{
    loaded(undefined)
    if(!source)return
    const img=new Image()
    img.onload=()=>loaded(img);img.onerror=()=>fail('图片读取失败，请重新选择')
    img.src=source
    return ()=>{img.onload=img.onerror=null}
  },[source])
  function bitmap(max:number){
    const bounds=pad(box(wires(net,frame).flat()),u*.25),c=fit(bounds,max),{width,height}=c.canvas
    const b={x:(frame.x-bounds.x)*width/bounds.w,y:(frame.y-bounds.y)*height/bounds.h,w:frame.w*width/bounds.w,h:frame.h*height/bounds.h}
    let src:ImageData|undefined
    if(style==='图片'&&photo){
      const tmp=fit({x:0,y:0,w:photo.width,h:photo.height},Math.min(max,Math.max(photo.width,photo.height)))
      tmp.drawImage(photo,0,0);src=read(tmp)
    }
    const result=c.createImageData(width,height)
    result.data.set(pixels(net,b,width,height,src));c.putImageData(result,0,0)
    return {bounds,node:c.canvas}
  }
  const texture=useMemo(()=>raster&&(style!=='图片'||photo)?bitmap(520):undefined,[net,photo,style,raster])
  useEffect(()=>{
    const ctx=drawn.current!.getContext('2d')!
    ctx.setTransform(1.5/u,0,0,1.5/u,-1.5*view.x/u,-1.5*view.y/u)
    ctx.clearRect(view.x,view.y,view.w,view.h)
    ctx.fillStyle='#fff';ctx.fillRect(frame.x,frame.y,frame.w,frame.h)
    if(texture){const {bounds:b,node}=texture;ctx.drawImage(node,b.x,b.y,b.w,b.h)}
    if(photo&&mode==='描摹'&&!marks.length)ctx.drawImage(photo,frame.x,frame.y,frame.w,frame.h)
    for(const m of [...shapes,...draft])draw(ctx,m)
    const dot=(p:P,active=false)=>draw(ctx,{...stamp(p,(active?5:3.6)*u,active?'#046b64':'white'),stroke:'#06776f',w:1.45*u})
    if(mode==='网格'&&shown){
      for(const p of wires(net,frame)){
        draw(ctx,mark(p,'','#ffffff9c',2.4*u));draw(ctx,mark(p,'','#15569c',u))
      }
      net.points.forEach(([x,y],i)=>dot([frame.x+x*frame.w,frame.y+y*frame.h],i===index))
    }
    if(mode==='路径'){
      if(style==='节点')for(const m of marks)for(const l of m.lines)l.p.forEach(p=>dot(p))
      if(path.length){draw(ctx,mark([...path,...cursor?[cursor]:[]],'',ink,w));path.forEach(p=>dot(p))}
      if(cursor&&snap)dot(cursor,true)
    }
    if(mode==='笔刷'&&sym!=='关闭')dot(center,true)
  },[shapes,draft,shown,index,texture,zoom,path,cursor,sym,photo,snap])
  function change(next:Mark[]){remember();set(next)}
  function run(f:()=>void){try{fail('');f()}catch(e){fail((e as Error).message)}}
  function turn(m:Mode){
    setMode(m);setStyle(modes[m][0]);fail('');preview([]);hover(undefined)
  }
  function renderTrace(){
    if(!photo)throw Error('请先选择图片')
    const c=fit(frame,640);c.drawImage(photo,frame.x,frame.y,frame.w,frame.h)
    const out=trace(read(c),frame,style==='彩色'?count:0,white,threshold,epsilon,noise)
    if(!out.length)throw Error('未找到轮廓，请调整阈值或去噪')
    change(style==='轮廓'?out.map(m=>({...m,stroke:ink,fill:'',w})):out)
  }
  function maskOps(gesture?:P[],alt=false){
    const b=pad(view,2*u),c=fit(b,1000),{width,height}=c.canvas
    const toIndex=([x,y]:P)=>Math.floor((x-b.x)*width/b.w)+Math.floor((y-b.y)*height/b.h)*width
    const paint=style==='涂色'&&mode==='生成器',erase=mode==='路径'
    const sel=gesture&&!paint&&!erase?marks.filter(m=>{
      const p=linePath(m)
      c.save();c.resetTransform();c.lineWidth=m.w+5*u
      const hit=gesture.some(([x,y])=>c.isPointInPath(p,x,y,'evenodd')||c.isPointInStroke(p,x,y))
      c.restore();return hit
    }):marks
    if(!sel.length)throw Error('请划过要合并或减去的形状')
    sel.forEach((m,i)=>{
      c.globalCompositeOperation=i&&!paint&&!erase?(style==='相交'?'source-in':style==='异或'?'xor':style==='减去'||alt?'destination-out':'source-over'):'source-over'
      draw(c,paint?{...m,fill:'',stroke:'#111111',w:m.w+amount*u/10}:m)
    })
    if(erase&&gesture){
      c.globalCompositeOperation='destination-out'
      draw(c,mark(gesture,'','#111111',w*2));draw(c,stamp(gesture[0],w,'#111111'))
    }
    const data=read(c),mask=new Uint8Array(width*height)
    for(let i=0;i<mask.length;i++)mask[i]=Number(data.data[4*i+3]>=100)
    const region=paint?fillFrom(mask.map(i=>1-i),width,toIndex(gesture![0])):mask
    if(paint&&region[0])throw Error('区域未闭合，请增大间隙容差')
    const lines=outline(region,width,b,.73,2)
    if(!lines.length&&!erase)throw Error('没有生成区域，请检查交叠或闭合情况')
    const rest=paint?marks:marks.filter(m=>!sel.includes(m))
    change([...(lines.length?[{lines,fill:erase?sel[0]?.fill||sel[0]?.stroke||ink:ink,stroke:'',w}]:[]),...rest])
  }
  function snapPoint(v:P):P{
    if(!snap)return v
    let best=u*9,out=v
    const near=(p?:P)=>{if(p&&dist(v,p)<best){best=dist(v,p);out=p}}
    near(center);path.forEach(near)
    const edges:[P,P][]=[]
    for(const m of marks)for(const {p,closed} of m.lines){
      const b=box(p);near([b.x+b.w/2,b.y+b.h/2])
      p.forEach((a,i)=>{
        near(a)
        const end=p[i+1]??(closed?p[0]:undefined)
        if(!end)return
        near(lerp(a,end,.5))
        if(path.length){
          const prev=path.at(-1)!
          near(foot(prev,a,end))
          const dx=end[0]-a[0],dy=end[1]-a[1]
          if(Math.abs((prev[0]-a[0])*dy-(prev[1]-a[1])*dx)<u*dist(a,end))near(foot(v,a,end))
        }
        if(dist(v,foot(v,a,end))<u*10&&edges.length<60){
          for(const [l,r] of edges)near(cross(l,r,a,end))
          edges.push([a,end])
        }
      })
    }
    return out
  }
  function coord(e:PointerEvent):P{
    const r=drawn.current!.getBoundingClientRect()
    return [view.x+(e.clientX-r.left)/r.width*view.w,view.y+(e.clientY-r.top)/r.height*view.h]
  }
  function complete(closed:boolean){
    if(path.length<2)return
    const p=style==='曲率'?path.flatMap((v,i)=>{
      const end=path[i+1]??(closed?path[0]:undefined)
      if(!end)return [v]
      const a=path[i-1]??(closed?path.at(-1)!:v),b=path[i+2]??(closed?path[(i+2)%path.length]:end)
      return seq(12,k=>{
        const t=k/12,s=1-t
        return [0,1].map(j=>v[j]*s*s*(1+2*t)+end[j]*t*t*(1+2*s)+t*s*(s*(end[j]-a[j])-t*(b[j]-v[j]))/2) as P
      })
    }):path
    change([...marks,mark(p,closed?ink:'',closed?'':ink,w,closed)]);pen([])
  }
  function start(e:PointerEvent<HTMLCanvasElement>){
    const v=coord(e)
    if(mode==='路径'&&['钢笔','曲率'].includes(style)){
      const a=snapPoint(v)
      if(path.length>=3&&dist(a,path[0])<8*u){complete(true);return}
      if(!path.length)for(const m of marks)if(m.lines.length===1&&!m.lines[0].closed){
        const p=m.lines[0].p
        if(dist(a,p[0])<8*u||dist(a,p.at(-1)!)<8*u){
          change(marks.filter(n=>n!==m));pen(dist(a,p[0])<8*u?[...p].reverse():p);return
        }
      }
      remember();pen([...path,a]);return
    }
    if(!['网格','路径','生成器','笔刷'].includes(mode))return
    const d={p:[v],pressure:[(e.pressure||.5)*w],i:-1,mid:-1,line:-1,time:e.timeStamp,alt:e.altKey}
    if(mode==='网格'||style==='节点'){
      let best=u*12
      function pick(p:P,i:number,mid=-1,line=-1){if(dist(v,p)<best){best=dist(v,p);d.i=i;d.mid=mid;d.line=line}}
      if(mode==='网格')net.points.forEach(([x,y],i)=>pick([frame.x+x*frame.w,frame.y+y*frame.h],i))
      else marks.forEach((m,k)=>m.lines.forEach((l,j)=>l.p.forEach((p,i)=>pick(p,i,k,j))))
      if(d.i<0)return
      remember();if(mode==='网格')select(d.i)
    }
    drag.current=d;e.currentTarget.setPointerCapture(e.pointerId)
  }
  function move(e:PointerEvent<HTMLCanvasElement>){
    const v=coord(e),d=drag.current
    if(!d){if(mode==='路径')hover(snapPoint(v));return}
    if(mode==='网格'){
      setNet({...net,points:net.points.map((p,i)=>i===d.i?[(v[0]-frame.x)/frame.w,(v[1]-frame.y)/frame.h]:p)});return
    }
    if(style==='节点'){
      set(marks.map((m,i)=>i!==d.mid?m:{...m,lines:m.lines.map((l,j)=>j!==d.line?l:{...l,p:l.p.map((p,k)=>k===d.i?v:p)})}));return
    }
    const a=d.p.at(-1)!,len=dist(a,v)/u
    if(len<1.8)return
    const tip=mode==='笔刷'?lerp(a,v,1-ease):v
    d.p.push(tip)
    const speed=len/Math.max(1,e.timeStamp-d.time)
    d.pressure.push(Math.max(u*.35,w*(e.pointerType==='pen'?e.pressure*(1+Math.abs(e.tiltX)/135):.24+.56/(1+speed))))
    d.time=e.timeStamp
    if(mode==='笔刷'){
      const {p,pressure}=d,l={p,closed:false}
      let list:Mark[]
      if(style==='散点'||style==='图案'){
        list=[]
        for(let i=0;i<p.length;i+=3){
          const [x,y]=p[i],r=pressure[i]
          list.push(style==='散点'?stamp([x+Math.sin(i*6.2)*w,y+Math.cos(i*1.8)*w],r,ink):mark([[x-r,y],[x,y-r],[x+r,y],[x,y+r]],ink))
        }
      }else{
        const side=(sign:number)=>style==='书法'?p.map(([x,y],i):P=>[x+pressure[i]*sign,y-pressure[i]*.64*sign]):
          offset(l,pressure.map((r,i)=>r*sign*(style==='艺术'?Math.sin(i*Math.PI/p.length):1)))
        list=[mark([...side(1),...side(-1).reverse()],ink)]
      }
      preview(sym==='关闭'?list:list.flatMap(m=>repeat(m,center,sym==='镜像'?2:count,sym==='镜像')))
    }else preview([mark(d.p,'',style==='橡皮'?'#b1455166':'#1478dc',style==='橡皮'?w*2:2*u)])
  }
  function stop(){
    const d=drag.current
    if(!d)return
    drag.current=undefined;preview([])
    run(()=>{
      if(mode==='笔刷')change([...marks,...(draft.length?draft:[stamp(d.p[0],w/2,ink)])])
      if(mode==='生成器'||style==='橡皮')maskOps(d.p,d.alt)
      if(mode==='路径'&&(style==='刻刀'||style==='剪刀')){
        const a=d.p[0],b=d.p.at(-1)!
        change(marks.flatMap(m=>m.lines.flatMap(l=>split(l,a,b).map(seg=>seg===l?{...m,lines:[l]}:
          mark(seg.p,style==='刻刀'?m.fill:'',m.stroke||ink,m.w,style==='刻刀'&&l.closed)))))
      }
    })
  }
  function join(){
    const lines=marks.flatMap(m=>m.lines).filter(l=>!l.closed)
    if(lines.length<2)throw Error('至少需要两条开放路径')
    const [a,b]=lines.slice(-2),pairs=[a.p,[...a.p].reverse()].flatMap(p=>[b.p,[...b.p].reverse()].map(q=>({p,q,d:dist(p.at(-1)!,q[0])})))
    const pair=pairs.sort((x,y)=>x.d-y.d)[0]
    change([...marks.map(m=>({...m,lines:m.lines.filter(l=>l!==a&&l!==b)})).filter(m=>m.lines.length),mark([...pair.p,...pair.q.slice(pair.d<.001?1:0)],'',ink,w)])
  }
  async function finish(){
    block(true)
    try{
      if(path.length)throw Error('请先按 Enter 完成路径')
      const name=mode+' · '+style
      let result:Result
      if(raster){
        if(!texture)throw Error('请先选择图片')
        const {node,bounds}=bitmap(Math.max(1024,Math.min(3072,photo?.width??frame.w,4096)))
        result={name,marks:[],image:node.toDataURL(),bounds}
      }else{
        if(!shapes.length)throw Error('请先绘制或选择路径')
        result={name,marks:shapes,bounds:boundsOf(shapes)}
      }
      if(['网格','重复','外观','规范'].includes(mode))result.recipe={net,frame,mode,style,source:marks,bitmap:style==='图片'?source:undefined,amount,count}
      await commit(result);close()
    }catch(err){fail((err as Error).message);block(false)}
  }
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      e.stopImmediatePropagation()
      if(e.key==='Escape'){path.length?pen([]):close();return}
      if(e.target instanceof HTMLInputElement||e.target instanceof HTMLSelectElement)return
      if(e.key==='Enter'){e.preventDefault();if(e.ctrlKey)void finish();else complete(false)}
      if(e.ctrlKey&&e.code==='KeyZ'){e.preventDefault();e.shiftKey?forward():back()}
      if(e.ctrlKey&&e.code==='KeyY')forward()
    }
    window.addEventListener('keydown',key,true);return ()=>window.removeEventListener('keydown',key,true)
  })
  function num(label:string,value:number,fn:(v:number)=>void,min=1,max=100,step=1){
    return <label>{label}<input aria-label={label} type="number" min={min} max={max} step={step} value={+value.toFixed(3)}
      onChange={e=>fn(Math.max(min,Math.min(max,step===1?Math.round(+e.target.value):+e.target.value)))}/></label>
  }
  function menu(label:string,value:string,list:string[],fn:(v:string)=>void){
    return <label>{label}<select aria-label={label} value={value} onChange={e=>fn(e.target.value)}>{list.map(s=><option key={s}>{s}</option>)}</select></label>
  }
  function renew(col=net.cols,row=net.rows,shape=bend,a=amount){
    remember();bendTo(shape);select(0)
    const n=grid(col,row,shape,a/100)
    if(col===net.cols&&row===net.rows)n.colors=net.colors
    setNet(n)
  }
  const file=useRef<HTMLInputElement>(null)
  const swatches=[...new Set(marks.flatMap(m=>[m.fill,m.stroke]).filter(Boolean))]
  const summary=mode==='网格'?'拖动控制点调整包络。辅助线仅用于预览。':mode==='路径'?'点击端点续画，回到起点闭合，Enter 完成。剪刀与刻刀请划过轮廓。':mode==='生成器'?'拖过对象合并，按住 Alt 减去。涂色时点击闭合区域。':mode==='描摹'?'选择图片后点击描摹，再切换到路径调整节点。':mode==='规范'?'按原图比例生成保护区、黑白版、反白版和色样。':'调整参数后确认添加。'
  return <div className="lx-workdrop" onPointerDown={e=>e.stopPropagation()}>
    <section className="lx-work" role="dialog" aria-label="绘图工作台" aria-modal="true">
      <header><b>绘图工作台</b><small>{vector&&!raster?'可编辑路径':'透明图层'}　/　{shapes.length} 个对象</small>
        {icon('撤销 Ctrl+Z',<UndoOutlined/>,back,!undo.length)}
        {icon('重做 Ctrl+Y',<RedoOutlined/>,forward,!redo.length)}
        {icon('缩小',<MinusOutlined/>,()=>scale(Math.max(.05,zoom/1.3)))}
        {icon('居中显示',<AimOutlined/>,()=>scale(1))}
        {icon('放大',<PlusOutlined/>,()=>scale(Math.min(16,zoom*1.3)))}
        <span style={{flex:1}}/>{icon('取消 Esc',<CloseOutlined/>,close,busy)}
        <button className="accept" title="添加到当前画板 Ctrl+Enter" aria-label="添加到当前画板" disabled={busy} onClick={finish}><CheckOutlined/></button>
      </header>
      <nav>{(Object.keys(modes) as Mode[]).map((m,i)=><button key={m} title={m==='网格'?'包络变形与渐变':m} aria-pressed={m===mode} onClick={()=>turn(m)}>{icons[i]}{m==='网格'?'包络':m}</button>)}</nav>
      <main><canvas ref={drawn} width="1200" height="1020" data-tool={mode==='笔刷'?'brush':style==='涂色'?'fill':style==='曲率'?'pencil':style==='钢笔'?'pen':''}
        style={{cursor:mode==='网格'?'move':toolCursor(mode==='笔刷'?'brush':style==='涂色'?'fill':style==='钢笔'?'pen':'pencil')}} onPointerDown={start} onPointerMove={move} onPointerUp={stop}
        onPointerCancel={()=>{drag.current=undefined;preview([])}} onPointerLeave={()=>hover(undefined)}/></main>
      <aside>
        {menu('类型',style,modes[mode],setStyle)}
        <label>绘制颜色<input type="color" value={ink} onChange={e=>color(e.target.value)}/></label>
        {num('线宽 / 笔径',w,weight,.1,2048,.5)}
        {mode==='网格'&&<>
          {num('行数',net.rows,v=>renew(net.cols,v),1,16)}{num('列数',net.cols,v=>renew(v),1,16)}
          {menu('变形',bend,['平直','拱形','膨胀','透视','波浪','扭转'],v=>renew(net.cols,net.rows,v))}
          {num('强度 %',amount,v=>{setAmount(v);renew(net.cols,net.rows,bend,v)},-75,75)}
          {style==='渐变'&&<label>节点 {index+1}<input type="color" value={net.colors[index]} onChange={e=>{remember();setNet({...net,colors:net.colors.map((c,i)=>i===index?e.target.value:c)})}}/></label>}
          <div>{icon('显示或隐藏控制线',shown?<EyeOutlined/>:<EyeInvisibleOutlined/>,()=>show(!shown),false,shown)}
          {icon('重置控制点',<ReloadOutlined/>,()=>renew(net.cols,net.rows,'平直'))}</div>
        </>}
        {(mode==='描摹'||style==='图片')&&<>
          <input type="file" accept="image/png,image/jpeg,image/webp,image/bmp" hidden ref={file} onChange={e=>{
            const f=e.target.files?.[0];if(!f)return
            const r=new FileReader();r.onload=()=>{load(String(r.result));if(mode==='描摹')change([])};r.readAsDataURL(f)
          }}/>
          {icon('选择位图',<ImportOutlined/>,()=>file.current?.click())}
        </>}
        {mode==='描摹'&&<>
          {num('亮度阈值',threshold,level,0,255)}{num('去噪面积',noise,remove,1,500)}
          <label>忽略白色<input type="checkbox" checked={white} onChange={e=>ignore(e.target.checked)}/></label>
          {icon('执行描摹',<BranchesOutlined/>,()=>run(renderTrace),!photo)}
        </>}
        {(mode==='路径'||mode==='描摹')&&num('简化容差',epsilon,tolerance,.1,50,.1)}
        {mode==='路径'&&<>
          <label>智能吸附<input type="checkbox" checked={snap} onChange={e=>magnet(e.target.checked)}/></label>
          <div>
            {icon('完成开放路径 Enter',<CheckOutlined/>,()=>complete(false),path.length<2)}
            {icon('闭合并填色',<BorderOutlined/>,()=>complete(true),path.length<3)}
            {icon('连接末两条开放路径',<LinkOutlined/>,()=>run(join))}
            {icon('简化与清理重复节点',<ScissorOutlined/>,()=>change(marks.map(m=>({...m,lines:m.lines.map(l=>{
              const p=simplify(l.p,epsilon);return p.length<(l.closed?3:2)?l:{...l,p}
            })}))))}
            {icon('偏移路径',<ExpandOutlined/>,()=>change(marks.map(m=>({...m,lines:m.lines.map(l=>({...l,p:offset(l,amount)}))}))))}
          </div>
        </>}
        {mode==='笔刷'&&<>
          {menu('对称',sym,['关闭','镜像','径向'],symmetry)}
          {num('防抖',ease,stabilize,0,.94,.02)}
          <div>{icon('保存笔刷预设',<SaveOutlined/>,()=>localStorage.setItem('lx-brush-v1',JSON.stringify({w,ink,sym,ease,style,count})))}
            {icon('加载笔刷预设',<ReloadOutlined/>,()=>run(()=>{const v=JSON.parse(localStorage.getItem('lx-brush-v1')||'null');if(!v)throw Error('暂无预设')
              weight(v.w);color(v.ink);symmetry(v.sym);stabilize(v.ease);setStyle(v.style);setCount(v.count)}))}</div>
        </>}
        {mode==='生成器'&&style!=='涂色'&&icon('运算全部对象',<GatewayOutlined/>,()=>run(()=>maskOps()),!marks.length)}
        {['笔刷','描摹','重复','构造','外观'].includes(mode)&&num('数量',count,setCount,2,16)}
        {['路径','生成器','重复','规范','外观'].includes(mode)&&num(mode==='规范'?'保护区 %':mode==='生成器'?'间隙容差':mode==='重复'?'间隔 %':'偏移',amount,setAmount,mode==='路径'||mode==='重复'?-99:0,500)}
        {mode==='换色'&&swatches.map(c=><label key={c}>{c}<input type="color" value={c} onChange={e=>change(marks.map(m=>({...m,fill:m.fill===c?e.target.value:m.fill,stroke:m.stroke===c?e.target.value:m.stroke})))}/></label>)}
        <small>尺寸　{id([frame.w,frame.h])}</small>
        <div>
          {icon('将当前结果用于下一步',<SwapOutlined/>,()=>{change(shapes);turn('路径')},!shapes.length||raster)}
          {icon('清空工作台',<DeleteOutlined/>,()=>{change([]);pen([])})}
        </div>
        <p role="status">{error||summary}</p>
      </aside>
    </section>
  </div>
}
