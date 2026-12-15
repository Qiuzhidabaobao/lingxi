import { useLayoutEffect, useRef, useState } from 'react'

export type TypeDraft = {
  left:number;top:number;width:number;height:number;value:string
  multiline?:boolean; font?:string; commit:(value:string)=>void
}

export default function InlineType({draft,close}:{draft:TypeDraft;close:()=>void}){
  const field=useRef<HTMLTextAreaElement>(null)
  const finished=useRef(false)
  const [value,setValue]=useState(draft.value)
  const fontSize=Math.min(44,Math.max(15,draft.height/Math.max(1,draft.value.split(/\r?\n/).length)))
  const width=Math.min(innerWidth-20,Math.max(228,draft.width+32,Math.min(650,value.length*fontSize+42)))
  const height=Math.min(280,Math.max(42,(value.split('\n').length+0.3)*fontSize*1.32+10))
  const left=Math.max(8,Math.min(draft.left-5,innerWidth-width-10))
  const top=Math.max(44,Math.min(draft.top-4,innerHeight-height-50))
  function finish(accept:boolean){
    if(finished.current)return
    finished.current=true
    if(accept&&value!==draft.value)draft.commit(value)
    close()
  }
  useLayoutEffect(()=>{
    const focus=requestAnimationFrame(()=>{field.current?.focus();field.current?.select()})
    const outside=(e:PointerEvent)=>{
      if((e.target as Element).closest('.lx-stage,.lx-source-stage')){
        e.preventDefault();e.stopPropagation()
        field.current?.blur()
      }
    }
    document.addEventListener('pointerdown',outside,true)
    return ()=>{cancelAnimationFrame(focus);document.removeEventListener('pointerdown',outside,true)}
  },[])
  return <div className="lx-type" style={{left,top,width}}>
    <textarea aria-label="画布文字" ref={field} style={{fontSize,height,fontFamily:draft.font}} value={value}
      onChange={e=>setValue(draft.multiline?e.target.value:e.target.value.replace(/[\r\n]+/g,' '))}
      onBlur={()=>finish(true)} onKeyDown={e=>{
        e.stopPropagation()
        if(e.nativeEvent.isComposing)return
        const ctrl=e.ctrlKey||e.metaKey
        if(e.key==='Escape'||(e.key==='Enter'&&(!draft.multiline||ctrl))){
          e.preventDefault();finish(e.key!=='Escape')
        }else if(ctrl&&['s','o','n','w'].includes(e.key.toLowerCase())){
          e.preventDefault();finish(true)
          const {key,ctrlKey,metaKey,shiftKey,altKey}=e
          requestAnimationFrame(()=>window.dispatchEvent(new KeyboardEvent('keydown',{key,ctrlKey,metaKey,shiftKey,altKey})))
        }
      }}/>
    <div onMouseDown={e=>e.preventDefault()}>
      <button onClick={()=>finish(false)}>取消 Esc</button>
      <button onClick={()=>finish(true)}>应用 {draft.multiline?'Ctrl+Enter':'Enter'}</button>
    </div>
  </div>
}
