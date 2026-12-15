import {useEffect,useRef} from 'react'
import type {Box} from './model'

export type BoardDrag={i:number;dx:number;dy:number}
export function BoardLabels({boxes,names,x,y,z,active,activate,move,place,drag}:{
  drag?:BoardDrag;boxes:Box[];names:string[];x:number;y:number;z:number;active:number
  activate:(i:number)=>void;move:(d?:BoardDrag)=>void;place:(boxes:Box[],index:number)=>void
}){
  const capture=useRef<AbortController>()
  useEffect(()=>()=>capture.current?.abort(),[])
  return <g data-board-labels="" fill="#adc2ca" fontSize={12}>
    {boxes.map((b,i)=>{
      const width=Math.max(18,b.w*z)
      const label=(i+1)+'  '+(names[i]||'画板')
      const chars=Math.max(1,Math.floor(width/12))
      const mx=drag?.i===i?drag.dx:0,my=drag?.i===i?drag.dy:0
      return <g key={i} transform={`translate(${x+(b.x+mx)*z} ${y+(b.y+my)*z})`}>
        <rect x={0} y={0} width={b.w*z} height={b.h*z} fill="none" stroke={active===i?'#65d8d3':'#667f86'}
          pointerEvents="none" strokeWidth={active===i?1.5:.65}/>
        <g data-board-label={i} cursor="move" pointerEvents="all" onPointerDown={e=>{
          if(e.button!==0)return
          e.stopPropagation();e.preventDefault()
          const {pointerId,clientX,clientY}=e
          capture.current?.abort()
          const controller=new AbortController()
          capture.current=controller
          const opts={signal:controller.signal,capture:true}
          const cancel=()=>{controller.abort();move()}
          // Activating another board can release SVG pointer capture during a drag.
          // Follow the initiating pointer at the window until it is released.
          function track(event:PointerEvent){
            if(event.pointerId!==pointerId)return
            event.stopPropagation()
            const dx=Math.round((event.clientX-clientX)/z),dy=Math.round((event.clientY-clientY)/z)
            if(event.type==='pointermove'){move({i,dx,dy});return}
            cancel()
            if(event.type==='pointerup'&&(dx||dy))
              place(boxes.map((r,k)=>i===k?{...r,x:r.x+dx,y:r.y+dy}:r),i)
          }
          window.addEventListener('pointermove',track,opts)
          window.addEventListener('pointerup',track,opts)
          window.addEventListener('pointercancel',track,opts)
          window.addEventListener('blur',cancel,opts)
          window.addEventListener('keydown',key=>{if(key.key==='Escape')cancel();key.stopImmediatePropagation()},opts)
          activate(i)
        }}>
          <title>{label} · 拖动画板及内容</title>
          <rect y={-20} width={Math.min(width,Math.max(36,label.length*12))} height={19} rx={3} fill="#0b252d"/>
          <text y={-6} x={3} fill={i===active?'#8bded7':'#cfdee1'}>{label.length>chars?label.slice(0,chars)+'…':label}</text>
        </g>
      </g>
    })}
  </g>
}
