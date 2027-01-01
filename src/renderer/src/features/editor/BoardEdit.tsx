import { useRef, useState } from 'react'
import { grips } from './geometry'
import { clamp, validSize, type Box } from './model'

import {BoardSizes} from './BoardSizes'
export type BoardEdit = {
  cover?:string
  setCover:(cover?:string)=>void
  box:Box
  shift:{x:number;y:number}
  update:(box:Box,moving?:boolean)=>void
  unit:'px'|'pt'
  ratio:boolean
  lock:(on:boolean)=>void
  finish:(apply:boolean)=>void
}

export function validBoard({box:{w,h},unit}:BoardEdit){
  return unit==='px'?validSize(w,h):w>0&&h>0&&Number.isFinite(w)&&Number.isFinite(h)
}
function snap(n:number,unit:string){
  return unit==='px'?Math.round(n):Math.round(n*100)/100
}
export function BoardFrame({edit,x,y,z}:{edit:BoardEdit;x:number;y:number;z:number}){
  const start=useRef<{box:Box;cx:number;cy:number;index:number}>()
  const {box,update,unit}=edit
  const left=x+box.x*z,top=y+box.y*z,w=Math.max(0,box.w*z),h=Math.max(0,box.h*z)
  const color=validBoard(edit)?'#62d9ff':'#ff9079'
  return <g data-board-frame="" onPointerDown={e=>{
    if(e.button!==0)return
    e.stopPropagation()
    const index=Number((e.target as SVGElement).dataset.boardGrip??-1)
    e.currentTarget.setPointerCapture(e.pointerId)
    start.current={box,cx:e.clientX,cy:e.clientY,index}
  }} onPointerMove={e=>{
    const g=start.current
    if(!g)return
    e.stopPropagation()
    const b=g.box,dx=(e.clientX-g.cx)/z,dy=(e.clientY-g.cy)/z
    const round=(n:number)=>snap(n,unit)
    if(g.index<0){update({...b,x:round(b.x+dx),y:round(b.y+dy)},true);return}
    const [u,v]=grips[g.index],k=e.altKey?2:1
    let width=Math.max(1,b.w+dx*u*k),height=Math.max(1,b.h+dy*v*k)
    if(e.shiftKey!==edit.ratio){
      const factor=!u?height/b.h:!v?width/b.w:Math.abs(dx/b.w)>Math.abs(dy/b.h)?width/b.w:height/b.h
      width=b.w*factor;height=b.h*factor
    }
    width=Math.max(1,round(width));height=Math.max(1,round(height))
    update({x:round(b.x+(b.w-width)*(e.altKey?1:1-u)/2),y:round(b.y+(b.h-height)*(e.altKey?1:1-v)/2),w:width,h:height})
  }} onPointerUp={e=>{start.current=undefined;e.stopPropagation()}}
    onPointerCancel={()=>{if(start.current)update(start.current.box);start.current=undefined}}>
    <path d={`M-1000000 -1000000H1000000V1000000H-1000000Z M${left} ${top}h${w}v${h}h${-w}Z`}
      fillRule="evenodd" fill="#001319" fillOpacity=".67" pointerEvents="none"/>
    <rect width="100%" height="100%" fill="transparent" cursor="default" onPointerDown={e=>e.stopPropagation()}/>
    <rect x={left} y={top} width={w} height={h} stroke={color} fill={color} fillOpacity=".045" cursor="move"/>
    <text x={left} y={Math.max(16,top-11)} fontSize="12" fill={color} pointerEvents="none">{box.w} × {box.h} {unit}</text>
    {grips.map(([u,v,c],i)=><rect key={i} data-board-grip={i} x={left+w*(u+1)/2-(u?5:w/2)}
      y={top+h*(v+1)/2-(v?5:h/2)} width={u?10:w} height={v?10:h} cursor={c+'-resize'}
      fill="transparent"/>)}
    {grips.map(([u,v,c],i)=><rect key={i} data-board-handle={i} data-board-grip={i} x={left+w*(u+1)/2-5}
      y={top+h*(v+1)/2-5} width={10} height={10} stroke="#007b9b" fill="white" cursor={c+'-resize'}/>)}
  </g>
}

export function Field({ title, value, update, min=-99999, max=99999, unit='', live=false }:{
  title:string; value:number; update:(v:number)=>void; min?:number; max?:number; unit?:string;live?:boolean
}) {
  const [draft,setDraft] = useState<string>()
  return <label className="lx-field">{title}<span>
    <input type="number" aria-label={title} min={min} max={max} step={unit==='pt'?'any':1} value={draft ?? +value.toFixed(2)}
      onChange={e=>{setDraft(e.target.value);if(live)update(min===1?Number(e.target.value):clamp(+e.target.value,min,max))}}
      onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur(); if(e.key==='Escape')setDraft(undefined)}}
      onBlur={()=>{if(!live&&draft && Number.isFinite(+draft))update(clamp(+draft,min,max)); setDraft(undefined)}}/>
    {unit}</span></label>
}

export function BoardTransform({edit}:{edit:BoardEdit}){
  const [anchor,setAnchor]=useState(0)
  const {box,unit,update,ratio,lock,finish}=edit
  const u=(anchor%3)/2,v=Math.floor(anchor/3)/2
  const x=box.x+u*box.w,y=box.y+v*box.h
  const round=(n:number)=>snap(n,unit)
  function resize(horizontal:boolean,n:number){
    if(ratio&&n<=0)return
    const w=round(horizontal?n:ratio?n*box.w/(box.h||1):box.w)
    const h=round(!horizontal?n:ratio?n*box.h/(box.w||1):box.h)
    update({x:round(x-w*u),y:round(y-h*v),w,h})
  }
  return <>
    <h4>属性　/　画板</h4>
    <BoardSizes cover={edit.cover} onCover={edit.setCover} w={box.w} h={box.h} unit={unit}
      resize={(w,h)=>update({x:round(x-w*u),y:round(y-h*v),w,h})}/>
    <h4>变换</h4>
    <fieldset className="lx-transform">
      <div className="lx-anchor" title="参考点">{Array.from({length:9},(_,i)=>
        <button key={i} title={'参考点 '+(i+1)} aria-pressed={anchor===i} onClick={()=>setAnchor(i)}/>)}</div>
      <div className="lx-fields">
        <Field live title="X" value={x} update={n=>update({...box,x:round(n-u*box.w)},true)} unit={unit}/>
        <Field live title="宽" min={1} max={Number.MAX_SAFE_INTEGER} value={box.w} update={n=>resize(true,n)} unit={unit}/>
        <Field live title="Y" value={y} update={n=>update({...box,y:round(n-v*box.h)},true)} unit={unit}/>
        <Field live title="高" min={1} max={Number.MAX_SAFE_INTEGER} value={box.h} update={n=>resize(false,n)} unit={unit}/>
        <label><input type="checkbox" checked={ratio} onChange={e=>lock(e.target.checked)}/> 等比例</label>
      </div>
    </fieldset>
    <p><small>拖动边线或角点调整画板，拖动内部连同内容移动。Shift 切换等比例，Alt 从中心调整。图层保持原尺寸。</small></p>
    {!validBoard(edit)&&<p role="alert">请输入有效的正数，像素尺寸须为整数。</p>}
    <div className="lx-mode lx-accept"><button onClick={()=>finish(false)}>取消 Esc</button>
      <button disabled={!validBoard(edit)} onClick={()=>finish(true)}>应用 Enter</button></div>
  </>
}
