import {useEffect,useState,useRef} from 'react'
import {createPortal} from 'react-dom'
import {BulbOutlined,CheckOutlined,CloseOutlined,BorderOutlined} from '@ant-design/icons'
import {keyLabel} from './editorKeys'
import {Workbench,type Placement,type Target} from './Workbench'
import {icon,useBlockKeys} from './ModelSettings'
import {canvas,img,type Box} from './aiImages'
import {exportStage} from './exportStage'
import {trace} from './drawing'
import {appendDrawing} from './drawingBridge'
import {draw,layer,type Sheet,type Layer} from './model'
type Area=Box&{bits?:Uint8Array}
type Props={disabled:boolean;page:Box;board:number;region?:Area;item?:any;items:any[];fail:(s:string)=>void;project?:string;vector?:boolean;bitmap?:boolean;commit:(r:Placement)=>Promise<void>;capture?:()=>HTMLCanvasElement;title:string}
function Selection({rect,page,initial,done,quit}:{rect:Box;page:Box;initial?:Area;done:(b:Area)=>void;quit:()=>void}){
 const [box,select]=useState<Area|undefined>(initial),start=useRef<{x:number;y:number}>()
 const valid=box&&box.w>=2&&box.h>=2
 const finish=()=>{if(valid)done(box)}
 useBlockKeys(quit,finish,finish)
 function point(e:React.PointerEvent){
   return {x:Math.round(Math.max(0,Math.min(1,(e.clientX-rect.x)/rect.w))*page.w),y:Math.round(Math.max(0,Math.min(1,(e.clientY-rect.y)/rect.h))*page.h)}
 }
 return createPortal(<div className="lai lai-select" onPointerDown={e=>{e.stopPropagation();if(e.button|| (e.target as Element).closest('.lai-row'))return;start.current=point(e);e.currentTarget.setPointerCapture(e.pointerId)}} onPointerMove={e=>{
   const a=start.current,b=point(e);if(!a)return
   select({x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),w:Math.abs(a.x-b.x),h:Math.abs(a.y-b.y)})
 }} onLostPointerCapture={()=>start.current=undefined} onDoubleClick={finish}>
  {box&&<div className="lai-box" style={{left:rect.x+box.x*rect.w/page.w,top:rect.y+box.y*rect.h/page.h,width:box.w*rect.w/page.w,height:box.h*rect.h/page.h}}/>}
  <div className="lai-top lai-row"><strong>AI 选区</strong><small>{valid?box.w+' × '+box.h+'　Enter 确认':'在画板上拖出范围'}</small>
  {icon('使用整张画板',<BorderOutlined/>,()=>select({x:0,y:0,w:page.w,h:page.h}))}
  {icon('确认选区 Enter',<CheckOutlined/>,finish,!valid)}{icon('取消 Esc',<CloseOutlined/>,quit)}</div>
 </div>,document.body)
}
function itemBox(item:any,page:Box):Box{
 if(item.kind)return {x:item.x,y:item.y,w:item.w,h:item.h}
 if(item.bounds)return {x:item.bounds.x,y:item.bounds.y,w:item.bounds.width,h:item.bounds.height}
 const xs=item.points.map((k:any)=>k.anchor[0]-page.x),ys=item.points.map((k:any)=>-k.anchor[1]-page.y)
 return {x:Math.min(...xs),y:Math.min(...ys),w:Math.max(...xs)-Math.min(...xs),h:Math.max(...ys)-Math.min(...ys)}
}
export function AiTool({disabled,page,board,region,item,items,fail,project,vector,bitmap,commit,capture,title}:Props){
 const ref=useRef<HTMLButtonElement>(null)
 const [rect,select]=useState<Box>(),[target,open]=useState<Target>(),[loading,wait]=useState(false)
 function start(existing?:any){
   if(disabled||loading||target||rect||ref.current?.closest('.lx-passive'))return
   const stage=ref.current?.closest('.lx')||document
   const surface=stage.querySelector((bitmap?'canvas':'rect')+'[data-board="'+board+'"]')
   const b=surface?.getBoundingClientRect()
   if(!b?.width||!b.height){fail('请等待画板加载');return}
   const r={x:b.left,y:b.top,w:b.width,h:b.height}
   if(existing?.aiRun)void prepare(r,itemBox(existing,page),existing)
   else select(r)
 }
 async function prepare(r:Box,box:Area,existing?:any){
   wait(true);select(undefined)
   try{
     const screen={x:r.x+box.x*r.w/page.w,y:r.y+box.y*r.h/page.h,w:r.w*box.w/page.w,h:r.h*box.h/page.h}
     if(!capture&&page.w*page.h>48000000)throw Error('当前画板过大，请先缩小画板')
     const c=capture?capture():await createImageBitmap(new Blob([new Uint8Array(await exportStage())],{type:'image/png'}))
     const scale=Math.min(1,2048/Math.max(box.w,box.h)),cut=canvas(box.w*scale,box.h*scale)
     cut.getContext('2d')!.drawImage(c,box.x*c.width/page.w,box.y*c.height/page.h,box.w*c.width/page.w,box.h*c.height/page.h,0,0,cut.width,cut.height)
     if('close' in c)c.close()
     let mask
     if(box.bits){
       const a=canvas(box.w,box.h),ctx=a.getContext('2d')!,d=ctx.createImageData(a.width,a.height)
       box.bits.forEach((v,i)=>{d.data[4*i]=d.data[4*i+1]=d.data[4*i+2]=v?255:0;d.data[4*i+3]=255})
       ctx.putImageData(d,0,0);mask=a.toDataURL()
     }
     const id=await resolveProject(project)
     open({box:{x:box.x+page.x,y:box.y+page.y,w:box.w,h:box.h},screen,src:cut.toDataURL(),mask,project:id,run:existing?.aiRun,anchor:existing?.id,title,vector,
       shared:!!existing&&items.some(n=>n.id!==existing.id&&n.aiRun===existing.aiRun),activeSrc:existing?.src,activeName:existing?.name})
   }catch(e){fail(String(e))}finally{wait(false)}
 }
 useEffect(()=>{
   const key=(e:KeyboardEvent)=>{if(e.ctrlKey&&e.altKey&&e.code==='KeyG'&&!document.querySelector('dialog[open]')&&!disabled&&!ref.current?.closest('.lx-passive')){e.preventDefault();start(item)}}
   const dbl=(e:MouseEvent)=>{
     if(disabled||target||rect||ref.current?.closest('.lx-passive'))return
     const el=document.elementFromPoint(e.clientX,e.clientY)
     if(!el||!ref.current?.closest('.lx')?.contains(el))return
     const id=el.closest('[data-source]')?.getAttribute('data-source')
     const node=id?items.find(n=>n.id===id):item
     if(!node?.aiRun||node.locked||!el.closest('svg.lx-source-stage, .lx-stage, [data-board], .lx-layers, .lx-layer, .lx-source-layers'))return
     e.preventDefault();e.stopImmediatePropagation();start(node)
   }
   window.addEventListener('keydown',key,true);window.addEventListener('dblclick',dbl,true)
   return ()=>{window.removeEventListener('keydown',key,true);window.removeEventListener('dblclick',dbl,true)}
 })
 return <><button ref={ref} className="lai-open" title={'AI 创作 · 框选或编辑 AI 图层 '+keyLabel('Ctrl+Alt+G')} aria-label="AI 创作" aria-keyshortcuts={keyLabel('Ctrl+Alt+G').replace('Ctrl','Control')} disabled={disabled||loading} aria-pressed={!!rect||!!target} onClick={()=>start(item)}><BulbOutlined/></button>
 {rect&&<Selection rect={rect} page={page} initial={region} done={b=>prepare(rect,b)} quit={()=>select(undefined)}/>}
 {target&&<Workbench target={target} close={()=>open(undefined)} commit={commit}/>}</>
}
export function bitmapCapture(sheet:Sheet,images:Map<string,HTMLImageElement>){
 const c=canvas(1,1);draw(c,sheet,images,Math.min(1,4096/Math.max(sheet.w,sheet.h)));return c
}
export async function bitmapPlace(r:Placement,sheet:Sheet,cache:(src:string)=>Promise<unknown>){
 const old=sheet.layers.find(n=>n.id===r.parent)
 if(old?.locked)throw Error('请先解锁图层')
 const layers=sheet.layers.slice(),added:Layer[]=[]
 if(r.action==='detach'){
   if(!old)throw Error('图层不存在')
   const next={...old,name:'图片'};delete (next as any).aiRun;delete (next as any).aiLink
   if(r.sources.length){await cache(r.sources[0]);next.src=r.sources[0]}
   layers[layers.indexOf(old)]=next
   return {layers,id:old.id}
 }
 for(const [i,src] of r.sources.entries()){
   await cache(src)
   const ai={src,aiRun:r.run,name:'AI · '+r.labels[i]}
   if(old&&i===0&&r.action==='place'){
     for(const [j,v] of layers.entries())if(v===old||(!v.locked&&(v as any).aiLink===old.id))layers[j]={...v,...ai}
   }else{
     const n=Object.assign(layer('image',{...r.box,src}),ai,r.action==='link'&&old?{aiLink:old.id}:{})
     added.push(n)
   }
 }
 return {layers:[...layers,...added],id:added.at(-1)?.id||old?.id}
}
export async function sourcePlace(r:Placement,doc:any,board:number,edit:(op:any)=>unknown,select:(ids:string[])=>void){
 const v=doc.format==='lingxi.vector',old=(v?doc.nodes:doc.layers).find((n:any)=>n.id===r.parent)
 if(old?.locked)throw Error('请先解锁图层')
 const b=r.box
 if(!v){
   const edits:any[]=[]
   for(const [i,src] of r.sources.entries()){
     const id=old&&i===0&&!['copy','link'].includes(r.action)?old.id:''
     edits.push(await rasterEdit(src,id,b,board,r.run,r.labels[i]))
   }
   if(r.action==='detach'&&old)edits.push({type:'ai-detach',id:old.id})
   if(edits.length)await edit(edits.length===1?edits[0]:{type:'batch',id:'',edits})
   return
 }
 let next=structuredClone(doc),ids:string[]=[]
 if(old&&r.action==='trace')next.nodes=next.nodes.filter((n:any)=>n.id!==old.id)
 for(const [i,src] of r.sources.entries()){
   if(old&&i===0&&['place','detach'].includes(r.action)){
     const n=next.nodes.find((a:any)=>a.id===old.id)
     n.image=crypto.randomUUID()+'.png';next.images[n.image]=src;n.aiRun=r.run;ids.push(n.id)
     for(const a of next.nodes)if(a.aiLink===old.id&&!a.locked)a.image=n.image
     continue
   }
   const traced=r.action==='trace'
   let marks:ReturnType<typeof trace>=[]
   if(traced){
     const pic=await img(src),s=Math.min(1,1400/Math.max(pic.width,pic.height)),c=canvas(pic.width*s,pic.height*s),ctx=c.getContext('2d')!
     ctx.drawImage(pic,0,0,c.width,c.height)
     marks=trace(ctx.getImageData(0,0,c.width,c.height),b,r.colors,r.white,128,r.simplify,3)
     if(!marks.length)throw Error('未检测到可描摹的轮廓')
   }
   const a=appendDrawing(next,{marks,image:traced?undefined:src,bounds:b,name:traced?'轮廓':'AI · '+r.labels[i]})
   if(!traced)for(const n of a.op.nodes)if(a.ids.includes(n.id))Object.assign(n,{aiRun:r.run,aiLink:r.action==='link'?old?.id:undefined})
   next.nodes=a.op.nodes;next.images=a.op.images;ids.push(...a.ids)
 }
 if(old&&r.action==='detach'){
   const n=next.nodes.find((a:any)=>a.id===old.id)
   delete n.aiRun;delete n.aiLink;n.name='图片'
 }
 if(old?.image&&!next.nodes.some((n:any)=>n.image===old.image))delete next.images[old.image]
 await edit({type:'project-art',id:'',nodes:next.nodes,artboards:next.artboards,images:next.images||{}})
 select(ids)
}
async function resolveProject(project?:string){return project}
async function rasterEdit(src:string,id:string,b:Box,board:number,run:string,label:string){
 if(b.w*b.h>32000000)throw Error('选区过大')
 const c=canvas(b.w,b.h),ctx=c.getContext('2d')!
 ctx.drawImage(await img(src),0,0,c.width,c.height)
 return {type:'ai-pixels',id,x:Math.round(b.x),y:Math.round(b.y),w:c.width,h:c.height,aiRun:run,name:'AI · '+label,data:new Uint8Array(ctx.getImageData(0,0,c.width,c.height).data.buffer)}
}
