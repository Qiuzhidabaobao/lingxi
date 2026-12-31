import {useRef,useState,useEffect,type PointerEvent} from 'react'
import {combineArea,connected,type Area} from './pixelArea'
import {toolCursor} from './toolCursor'
export function PickSurface({w,h,source,region,apply,fail,fill}:{w:number;h:number;source:()=>HTMLCanvasElement;region?:Area;apply:(v?:Area)=>void;fail:(s:string)=>void;fill?:boolean}){
  const [alt,set]=useState(false)
  const drag=useRef<{pixels:Uint8ClampedArray;area?:Area;at:number;minus:boolean}>()
  useEffect(()=>{
    const down=(e:KeyboardEvent)=>{if(e.key==='Alt'){e.preventDefault();set(true)}}
    const up=(e:KeyboardEvent)=>{if(e.key==='Alt')set(false)}
    const reset=()=>set(false)
    window.addEventListener('keydown',down,true);window.addEventListener('keyup',up,true);window.addEventListener('blur',reset)
    return ()=>{window.removeEventListener('keydown',down,true);window.removeEventListener('keyup',up,true);window.removeEventListener('blur',reset)}
  },[])
  function point(e:PointerEvent<SVGRectElement>){
    const d=drag.current;if(!d)return
    const rect=e.currentTarget.getBoundingClientRect()
    const x=Math.floor((e.clientX-rect.left)/rect.width*w),y=Math.floor((e.clientY-rect.top)/rect.height*h),at=y*w+x
    if(x<0||x>=w||y<0||y>=h||d.at===at)return
    if(!fill&&d.pixels[at*4+3]===0)return
    const r=d.area,was=r&&x>=r.x&&x<r.x+r.w&&y>=r.y&&y<r.y+r.h&&(!r.bits||r.bits[(y-r.y)*r.w+x-r.x])
    if(!fill&&!!was!==e.altKey)return
    try{
      d.at=at;d.minus=e.altKey
      const mask=connected(d.pixels,w,at,e.shiftKey?20:55)
      d.area=combineArea(w,h,mask,fill?undefined:d.area,!fill&&d.minus)
      apply(d.area)
    }catch(err){fail((err as Error).message);drag.current=undefined}
  }
  return <rect width={w} height={h} fill="transparent" pointerEvents="all" aria-label={fill?'填充':'快速选择'} style={{cursor:toolCursor(fill?'fill':alt?'subtract':'quick'),touchAction:'none'}}
    onPointerDown={e=>{
      if(e.button!==0)return
      e.preventDefault();e.stopPropagation()
      try{
        if(w*h>40000000)throw Error('当前画面过大，请先缩小处理区域')
        const pixels=source().getContext('2d')!.getImageData(0,0,w,h).data
        drag.current={pixels,area:region,at:-1,minus:e.altKey};e.currentTarget.setPointerCapture(e.pointerId);point(e)
        if(fill)drag.current=undefined
      }catch(err){fail((err as Error).message)}
    }} onPointerMove={e=>{if(drag.current){e.stopPropagation();point(e)}}} onPointerUp={()=>{drag.current=undefined}} onPointerCancel={()=>{drag.current=undefined}}/>
}
export function AreaOutline({r,z}:{r:Area;z:number}){
  if(!r.edge)return null
  return <g pointerEvents="none" transform={'translate('+r.x+' '+r.y+')'} fill="none">
    <path d={r.edge} stroke="#101920" strokeWidth={2/z}/><path d={r.edge} stroke="white" strokeWidth={1/z} strokeDasharray={4/z+' '+4/z}/>
  </g>
}
