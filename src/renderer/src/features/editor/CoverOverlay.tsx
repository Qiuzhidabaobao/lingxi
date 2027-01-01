import {useSyncExternalStore} from 'react'
import {coverGuide,covers} from './coverGuide'
import type {Box} from './model'

let visible=true
const listeners=new Set<()=>void>()
function subscribe(fn:()=>void){listeners.add(fn);return ()=>{listeners.delete(fn)}}
export function toggleCovers(){
  visible=!visible
  listeners.forEach(fn=>fn())
}
export const useCovers=()=>useSyncExternalStore(subscribe,()=>visible,()=>true)

export function CoverFrame({id,box,x=0,y=0,z=1,preview=false}:{
  id?:string;box:Box;x?:number;y?:number;z?:number;preview?:boolean
}){
  const show=useCovers()
  const w=box.w*z,h=box.h*z
  const g=coverGuide(id,w,h)
  if(!g||(!show&&!preview))return null
  const l=g.left*w,t=g.top*h,r=g.right*w,b=g.bottom*h
  return <g data-overlay="true" data-cover={id} pointerEvents="none" aria-hidden="true"
    transform={'translate('+(x+box.x*z)+' '+(y+box.y*z)+')'}>
    <rect x={l} y={t} width={w-l-r} height={h-t-b} fill="none" stroke="#119e98"
      strokeWidth={preview?1:1.25} strokeDasharray={preview?'3 2':'6 4'}/>
  </g>
}

export function CoverHint({id,w,h,change}:{id?:string;w:number;h:number;change?:(id:string)=>void}){
  const g=coverGuide(id,w,h)
  if(!g)return null
  const alternatives=covers.filter(c=>c.w===g.w&&c.h===g.h)
  const z=Math.min(78/w,84/h)
  return <div className="lx-cover-hint">
    <svg width={w*z} height={h*z} aria-hidden="true"><CoverFrame preview id={id} box={{x:0,y:0,w,h}} z={z}/></svg>
    <div>{change&&alternatives.length>1?
      <select aria-label="封面用途" title="切换相同尺寸的平台版心" value={id} onChange={e=>change(e.target.value)}>
        {alternatives.map(c=><option key={c.id} value={c.id}>{c.name} · 版心参考</option>)}
      </select>:<strong>{g.name} · 版心参考</strong>}
      <div>{g.bottomInset?'4∶3 主体区已上移，底部为播放量、弹幕数和时长留出空间。':(g.id==='wechat'?'方形分享图 · ':'')+g.ratio+' 缩略图'+
        (g.cropX>.001?' · 左右可能被裁切':g.cropY>.001?' · 上下可能被裁切':' · 与画板同宽高比')}</div>
      <div>建议将标题和主体放在虚线框内。</div>
      <div>建议留白　上 {+(g.top*100).toFixed(1)}%　下 {+(g.bottom*100).toFixed(1)}%　左右各 {+(g.left*100).toFixed(1)}%</div>
      <div>仅作参考，不随图片导出。</div>
    </div>
  </div>
}
