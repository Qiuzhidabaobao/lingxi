import {useState} from 'react'
import {createPortal} from 'react-dom'
import {AimOutlined,CloseOutlined,ToolOutlined,FileSearchOutlined,SwapOutlined,SelectOutlined} from '@ant-design/icons'
import type {VectorDesign,VectorNode,VectorPaint} from '@shared/vectorDesign'
import {localFamilies} from './machineFonts'
import {paintColor,paint} from './drawingBridge'
import {dist} from './drawing'
type Issue={id:string;name:string;note:string;repair?:VectorNode}
const key=(s:string)=>s.toLowerCase().replace(/^[a-z]{6}\+/,'').replace(/[-_\s]/g,'').replace(/(bolditalic|regular|bold|italic|psmt)$/,'')
export function examine(doc:VectorDesign,fonts:Set<string>,fallback:string){
  const issues:Issue[]=[],colors=new Map<string,Set<string>>(),families=new Map<string,Set<string>>(),images=new Map<string,Set<string>>()
  function tag(group:Map<string,Set<string>>,label:string,id:string){
    if(!group.has(label))group.set(label,new Set())
    group.get(label)!.add(id)
  }
  for(const n of doc.nodes){
    const add=(note:string,repair?:VectorNode)=>issues.push({id:n.id,name:n.name,note,repair})
    const a=n.appearance
    for(const p of [a.fill,a.stroke?.paint,...n.type==='text'?n.runs?.map(r=>r.fill)??[]:[]])if(p){
      tag(colors,paintColor(p),n.id)
      if(p.model==='cmyk'&&p.channels.reduce((a,b)=>a+b,0)>(p.channels.some(v=>v>1)?300:3))add('总墨量超过 300% · 请按印厂要求复核')
    }
    if(a.stroke&&a.stroke.width>0&&a.stroke.width<.25)add('描边小于 0.25 pt',{...n,appearance:{...a,stroke:{...a.stroke,width:.25}}})
    if(n.image){
      tag(images,n.image,n.id)
      if(!doc.images?.[n.image])add('图片资源缺失')
    }
    if(n.type==='text'){
      if(n.size<6)add('文字小于 6 pt')
      const missing=(s:string)=>fonts.size>0&&!fonts.has(key(s))
      for(const f of new Set([n.font,...n.runs?.map(r=>r.font)??[]])){
        if(!f)continue
        tag(families,f,n.id)
        if(missing(f))add('本机缺少 '+f+' · 替换为 '+fallback,{...n,font:n.font===f?fallback:n.font,runs:n.runs?.map(r=>r.font===f?{...r,font:fallback}:r)})
      }
    }
    if(n.type==='path'&&!n.image){
      if(!n.closed&&n.points.length>=3&&a.fill)add('带填色的开放路径',{...n,closed:true})
      if(n.points.length<2)add('孤立锚点')
      const points=n.points.filter((v,i,p)=>!i||dist(v.anchor,p[i-1].anchor)>.0001||dist(v.anchor,v.left)>.0001||dist(v.anchor,v.right)>.0001)
      if(points.length!==n.points.length&&points.length>=(n.closed?3:2))add('重复锚点',{...n,points})
      if(!a.fill&&!a.stroke&&!n.frameMask)add('路径没有填色或描边')
    }
  }
  return {issues,colors,families,images}
}
function recolor(n:VectorNode,from:string,to:string):VectorNode{
  const convert=(p?:VectorPaint)=>p&&paintColor(p)===from?paint(to):p
  const a=n.appearance
  const appearance={...a,fill:convert(a.fill),stroke:a.stroke?{...a.stroke,paint:convert(a.stroke.paint)!}:undefined}
  return n.type==='text'?{...n,appearance,runs:n.runs?.map(r=>({...r,fill:convert(r.fill)!}))}:{...n,appearance}
}
export function Review({doc,locked,locate,apply}:{doc:VectorDesign;locked:Set<string>;locate:(ids:string[])=>void;apply:(nodes:VectorNode[])=>void}){
  const [view,show]=useState<ReturnType<typeof examine>>(),[message,report]=useState(''),[target,tint]=useState('#168977')
  const [tab,select]=useState('检查')
  async function scan(){
    const list=await localFamilies(true).catch(()=>[])
    report(list.length?'':'无法读取本机字体，已跳过缺字库检查')
    show(examine(doc,new Set(list.flatMap(f=>[f.name,...f.aliases]).map(key)),list.find(f=>f.primary)?.name??list[0]?.name??''))
  }
  const close=()=>show(undefined)
  function focus(ids:string[]){
    const next=ids.filter(id=>!locked.has(id))
    if(!next.length){report('请先解锁对象或其上级图层');return}
    locate(next);close()
  }
  return <><button aria-label="检查和提取文档资产" title="检查路径、文字、链接与墨量 · 提取色板和字体" onClick={scan}><FileSearchOutlined/></button>
    {view&&createPortal(<div className="lx-workdrop" onPointerDown={e=>e.stopPropagation()} onKeyDown={e=>{e.stopPropagation();if(e.key==='Escape')close()}}>
      <section role="dialog" aria-modal="true" aria-label="文档检查" className="lx-split" style={{width:'min(580px,95vw)'}}>
        <header>文档检查与资产<button title="关闭 Esc" aria-label="关闭" onClick={close}><CloseOutlined/></button></header>
        <nav style={{padding:12}}>{['检查','色板','字体','图片'].map((t,i)=><button key={t} aria-pressed={t===tab} onClick={()=>select(t)}>{t}　{[view.issues.length,view.colors.size,view.families.size,view.images.size][i]}</button>)}</nav>
        <div style={{maxHeight:'55vh',overflowY:'auto',padding:'0 16px 12px'}}>
          {tab==='检查'?view.issues.length?view.issues.map(({id,name,note,repair},i)=><label key={i}>
            <span style={{flex:1,overflowWrap:'anywhere'}}>{name}　{note}</span>
            <button title="定位对象" aria-label="定位对象" disabled={locked.has(id)} onClick={()=>focus([id])}><AimOutlined/></button>
            <button title={repair?'应用此修复':'需要人工复核'} aria-label="修复" disabled={!repair||locked.has(id)} onClick={()=>{if(repair){apply(doc.nodes.map(n=>n.id===id?repair:n));close()}}}><ToolOutlined/></button>
          </label>):<small>当前检查项未发现问题</small>:<>
          {tab==='色板'&&<label>替换为 RGB 颜色<input type="color" value={target} onChange={e=>tint(e.target.value)}/></label>}
          {[...(tab==='色板'?view.colors:tab==='字体'?view.families:view.images)].map(([k,ids])=><label key={k}>
            {tab==='色板'&&<span style={{width:20,height:20,borderRadius:4,background:k}}/>}
            <span style={{flex:1,overflowWrap:'anywhere'}}>{tab==='图片'?doc.nodes.find(n=>ids.has(n.id))?.name:k}　× {ids.size}</span>
            <button title="选择引用对象" aria-label="选择引用对象" onClick={()=>focus([...ids])}><SelectOutlined/></button>
            {tab==='色板'&&<button title="替换文档内所有未锁定的同色填充与描边" aria-label="全局换色" onClick={()=>{
              apply(doc.nodes.map(n=>ids.has(n.id)&&!locked.has(n.id)?recolor(n,k,target):n));close()
            }}><SwapOutlined/></button>}
          </label>)}</>}
        </div>
        <small>{message||'锁定对象只参与检查。总墨量和细线阈值供印前复核。'}</small>
      </section>
    </div>,document.body)}
  </>
}
