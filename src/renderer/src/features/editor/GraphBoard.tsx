import {useRef,useState} from 'react'
import {allowed,type Graph} from '@shared/localGraph'
import {icon} from './ModelSettings'
import {PlusOutlined,DeleteOutlined,LinkOutlined,RollbackOutlined} from '@ant-design/icons'
import type {Box} from './aiImages'
type Layout=Record<string,Box>
export function GraphBoard({value:g,set,pos,move,report}:{value:Graph;set:(g:Graph)=>void;pos:Layout;move:(p:Layout)=>void;report:(msg:string)=>void}){
 const drag=useRef<{id:string;x:number;y:number}>()
 const [type,choose]=useState('CLIPTextEncode')
 const ids=Object.keys(g),map:Layout={}
 let x=12,y=62
 for(const id of ids){
   const h=56+Object.keys(g[id].inputs).length*34
   if(y+h>innerHeight-80&&y>62){x+=272;y=62}
   map[id]=pos[id]??{x,y,w:246,h}
   y+=h+20
 }
 function change(id:string,key:string,next:any){set({...g,[id]:{...g[id],inputs:{...g[id].inputs,[key]:next}}})}
 const sample:Record<string,any>={CLIPTextEncode:{text:'@positive',clip:['4',1]},LoadImage:{image:'@ref0'},PreviewImage:{images:['8',0]},LoraLoader:{model:['4',0],clip:['4',1],lora_name:'',strength_model:1,strength_clip:1},ImageBlend:{image1:['8',0],image2:['12',0],blend_factor:.5,blend_mode:'normal'},ImageInvert:{image:['8',0]},ImageScaleBy:{image:['8',0],upscale_method:'bicubic',scale_by:2},VAEDecode:{samples:['3',0],vae:['4',2]},CheckpointLoaderSimple:{ckpt_name:''}}
 return <div className="lai-graph">
  <div className="lai-row"><select aria-label="新增节点类型" value={type} onChange={e=>choose(e.target.value)}>{Object.keys(sample).map(s=><option key={s}>{s}</option>)}</select>
  {icon('新增节点',<PlusOutlined/>,()=>set({...g,[Math.max(0,...ids.map(Number))+1]:{class_type:type,inputs:sample[type]}}))}
  {icon('重排节点',<RollbackOutlined/>,()=>move({}))}</div>
  <svg width={Math.max(900,...Object.values(map).map(b=>b.x+300))} height={Math.max(680,...Object.values(map).map(b=>b.y+b.h+60))}>
   {ids.map(id=>Object.values(g[id].inputs).map((v,i)=>{
      if(!Array.isArray(v)||!map[v[0]])return null
      const a=map[v[0]],b=map[id],u=a.x+a.w,w=b.y+51+i*34
      return <path key={id+'-'+i} d={'M'+u+' '+(a.y+24)+' C'+(u+70)+' '+(a.y+24)+' '+(b.x-70)+' '+w+' '+b.x+' '+w} fill="none" stroke="#67dac0" strokeWidth={2}/>
   }))}
  </svg>
  {ids.map(id=>{const node=g[id],b=map[id]
    return <section key={id} style={{left:b.x,top:b.y,width:b.w}}>
     <div className="lai-row" onPointerDown={e=>{if((e.target as Element).closest('button'))return;e.currentTarget.setPointerCapture(e.pointerId);drag.current={id,x:e.clientX-b.x,y:e.clientY-b.y}}}
       onPointerMove={e=>{const a=drag.current;if(a&&a.id===id)move({...pos,[id]:{...b,x:Math.max(0,e.clientX-a.x),y:Math.max(48,e.clientY-a.y)}})}}
       onLostPointerCapture={()=>drag.current=undefined}><b>#{id} {node.class_type}</b>{icon('删除节点 '+id,<DeleteOutlined/>,()=>{const next={...g};delete next[id];set(next)})}</div>
     {Object.entries(node.inputs).map(([key,v])=><label className="lai-row" key={key}><small title={key}>{key}</small>
      {Array.isArray(v)?<><LinkOutlined/><select value={v[0]} aria-label={key+' 上游节点'} onChange={e=>change(id,key,[e.target.value,v[1]])}>{!g[v[0]]&&<option value={v[0]}>断开</option>}{ids.filter(k=>k!==id).map(k=><option key={k}>{k}</option>)}</select><input type="number" min={0} value={v[1]} aria-label="输出序号" onChange={e=>change(id,key,[v[0],+e.target.value])}/></>:typeof v==='boolean'?<input type="checkbox" checked={v} onChange={e=>change(id,key,e.target.checked)}/>:<input type={typeof v==='number'?'number':'text'} value={v} onChange={e=>change(id,key,typeof v==='number'?+e.target.value:e.target.value)}/>}
     </label>)}
    </section>})}
 </div>
}
