import {useEffect,useRef,useState} from 'react'
import {CH} from '@shared/types'

export function useUnsaved(dirty:boolean, name:string){
  const [pending,setPending]=useState<{proceed:()=>void}>()
  const approved=useRef(false)
  function ask(proceed:()=>void){
    setPending({proceed})
  }
  useEffect(()=>{
    function leave(e:BeforeUnloadEvent){
      if(approved.current){approved.current=false;return}
      if(!dirty&&!pending)return
      e.preventDefault()
      e.returnValue=true
      // Retry this one window close only after the same in-app prompt has been accepted.
      setPending({proceed:()=>{
        approved.current=true
        void window.api.invoke(CH.artboardWindow,'close')
      }})
    }
    window.addEventListener('beforeunload',leave)
    return ()=>window.removeEventListener('beforeunload',leave)
  },[dirty,pending])
  useEffect(()=>{
    if(!pending)return
    const key=(e:KeyboardEvent)=>{
      e.stopImmediatePropagation()
      if(e.key==='Escape'){e.preventDefault();setPending(undefined)}
      if(e.key==='Tab'){
        e.preventDefault()
        const buttons=document.querySelectorAll<HTMLButtonElement>('.lx-unsaved button')
        buttons[document.activeElement===buttons[0]?1:0]?.focus()
      }
    }
    window.addEventListener('keydown',key,true)
    return ()=>window.removeEventListener('keydown',key,true)
  },[pending])
  const dialog=pending&&<div className="lx-shade lx-unsaved">
    <div className="lx-dialog" role="dialog" aria-modal="true" aria-labelledby="lx-unsaved-title">
      <h3 id="lx-unsaved-title">有未保存的修改</h3>
      <p>「{name}」的修改尚未保存。放弃后将无法恢复。</p>
      <div className="lx-row">
        <button onClick={()=>{setPending(undefined);pending.proceed()}}>放弃修改</button>
        <button autoFocus className="primary" onClick={()=>setPending(undefined)}>继续编辑</button>
      </div>
    </div>
  </div>
  return {ask,dialog}
}
