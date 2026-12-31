import {useSyncExternalStore,useEffect,useRef,useState} from 'react'
import {TableOutlined,AimOutlined,ClearOutlined} from '@ant-design/icons'
import {gridSpacing} from './gridLines'
import {ReferenceGrid} from './ReferenceGrid'
import type {Precision} from '@shared/precision'
let state={grid:false,snap:true,step:32}
const events=new Set<()=>void>()
const subscribe=(f:()=>void)=>{events.add(f);return ()=>{events.delete(f)}}
function update(p:Partial<typeof state>){state={...state,...p};events.forEach(f=>f())}
export function GridTools({clear}:{clear?:()=>void}){
  const p=useSyncExternalStore(subscribe,()=>state,()=>state)
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      if(e.defaultPrevented||!e.ctrlKey||e.shiftKey||e.altKey||e.target instanceof HTMLElement&&e.target.closest('input,textarea,select,[contenteditable]'))return
      if(e.code==='Quote'||e.code==='KeyU'){
        e.preventDefault();e.stopImmediatePropagation()
        update(e.code==='Quote'?{grid:!state.grid}:{snap:!state.snap})
      }
    }
    window.addEventListener('keydown',key,true)
    return ()=>window.removeEventListener('keydown',key,true)
  },[])
  return <>
    <button aria-label="画布网格" aria-pressed={p.grid} title="显示或隐藏画布网格  Ctrl+'" onClick={()=>update({grid:!p.grid})}><TableOutlined/></button>
    {p.grid&&<input type="number" min="1" max="10000" aria-label="网格间隔" title="网格间隔" style={{width:57}} value={p.step} onChange={e=>update({step:Math.min(10000,Math.max(1,+e.target.value))})}/>}
    {(p.grid||clear)&&<button aria-label="吸附参考线" title="切换网格与参考线吸附  Ctrl+U" aria-pressed={p.snap} onClick={()=>update({snap:!p.snap})}><AimOutlined/></button>}
    {clear&&<button aria-label="清除拆分参考线" title="清除拆分参考线" onClick={clear}><ClearOutlined/></button>}
  </>
}
export function useGrid(z:number,p?:Precision){
  const v=useSyncExternalStore(subscribe,()=>state,()=>state),step=gridSpacing(v.step,z)
  const guides=p?.guides?p.lines:[]
  return {spacing:v.grid?step*z:0,guides,at:(x:number,axis:'x'|'y')=>{
    if(!v.snap)return x
    let best=x,d=6/z
    const check=(a:number)=>{if(Math.abs(a-x)<d){d=Math.abs(a-x);best=a}}
    if(v.grid&&step)check(Math.round(x/step)*step)
    for(const g of guides)if(g.axis===axis)check(g.at)
    return best
  }}
}
export function GuideLines({left,top,width,height,z,grid}:{left:number;top:number;width:number;height:number;z:number;grid:ReturnType<typeof useGrid>}){
  return <g pointerEvents="none" data-overlay="true">
    <ReferenceGrid {...{left,top,width,height}} spacing={grid.spacing}/>
    {grid.guides.map((g,i)=><line key={i} stroke="#09bfd8" x1={g.axis==='x'?left+g.at*z:0} x2={g.axis==='x'?left+g.at*z:width}
      y1={g.axis==='y'?top+g.at*z:0} y2={g.axis==='y'?top+g.at*z:height}/>)}
  </g>
}
export function SheetGuides(props:{left:number;top:number;z:number;grid:ReturnType<typeof useGrid>}){
  const ref=useRef<SVGSVGElement>(null),[size,resize]=useState([0,0])
  useEffect(()=>{const observer=new ResizeObserver(([e])=>resize([e.contentRect.width,e.contentRect.height]))
    observer.observe(ref.current!);return ()=>observer.disconnect()},[])
  return <svg ref={ref} style={{position:'absolute',inset:0,width:'100%',height:'100%',pointerEvents:'none'}}><GuideLines {...props} width={size[0]} height={size[1]}/></svg>
}
