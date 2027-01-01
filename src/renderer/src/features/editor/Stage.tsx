import {currentFont} from './machineFonts'
import {AreaOutline,PickSurface} from './PickSurface'
import {isolated,type Area} from './pixelArea'
import {toolCursor} from './toolCursor'
import {useGrid,SheetGuides} from './QuickGrid'
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { constrain,grips } from './geometry'
import { layerBounds,type Box,box, clamp, draw, hit, layer, type Layer, type Point, type Sheet, type Tool } from './model'

import {BoardLabels,type BoardDrag} from './BoardLabels'
import {extent} from './boardLayout'
import {CoverFrame} from './CoverOverlay'
import {BoardFrame,type BoardEdit} from './BoardEdit'

type Props = {
  boards:Sheet[]
  activeBoard:number
  boxes:Box[]
  activate:(i:number)=>void
  placeBoards:(boxes:Box[],i:number)=>void
  boardEdit?:BoardEdit
  autoSelect:boolean
  controls:boolean
  photoshop:boolean
  transforming:boolean
  region?:Area
  fillRegion:(r:Area)=>void
  failSelection:(s:string)=>void
  setRegion:(value?:Box)=>void
  sheet: Sheet
  images: Map<string, HTMLImageElement>
  ids:string[]
  selectMany:(ids:string[])=>void
  crop:(area:Box)=>void
  selected?: Layer
  select: (id?: string) => void
  tool: Tool
  setTool: (tool: Tool) => void
  color: string
  outline: string
  penSize: number
  keepRatio: boolean
  pick: (hex: string) => void
  change: (s: Sheet, name: string) => void
  command: { type: 'in'|'out'|'fit'|'real' }
  setZoom: (n: number) => void
  textFocus: (item?:Layer,left?:number,top?:number,height?:number)=>void
  space: boolean
}

type Gesture = { kind: 'pan'|'move'|'resize'|'paint'|'crop'|'marquee'; ids?:string[];copy?:boolean;grip?:number;area?:Box; start: Point; item?: Layer; points: Point[]; next?: Sheet }
function Overflow({sheet,images,x,y,z}:{sheet:Sheet;images:Map<string,HTMLImageElement>;x:number;y:number;z:number}){
  const ref=useRef<HTMLCanvasElement>(null)
  useLayoutEffect(()=>{
    const c=ref.current,host=c?.parentElement
    if(!host||!c)return
    const render=()=>{
      const w=host.clientWidth/z,h=host.clientHeight/z
      const layers=sheet.layers.filter(i=>{
        const b=layerBounds(i),m=i.weight+2
        return b.x<m||b.y<m||b.x+b.width+m>sheet.w||b.y+b.height+m>sheet.h
      })
      c.hidden=!layers.length
      if(!layers.length||!w||!h)return
      draw(c,{...sheet,bg:'none',w,h,layers:layers.map(i=>({...i,x:i.x+x/z,y:i.y+y/z}))},images,Math.min(z*devicePixelRatio,4096/Math.max(w,h)))
      const ctx=c.getContext('2d')!
      ctx.setTransform(c.width/w,0,0,c.height/h,0,0)
      ctx.clearRect(x/z,y/z,sheet.w,sheet.h)
    }
    const ro=new ResizeObserver(render)
    ro.observe(host);render()
    return ()=>ro.disconnect()
  },[sheet,images,x,y,z])
  return <canvas ref={ref} data-overflow="" style={{position:'absolute',left:0,top:0,width:'100%',height:'100%',pointerEvents:'none',boxShadow:'none',background:'transparent'}}/>
}

function PreviewBoard({sheet,images,z,left,top,index}:{sheet:Sheet;images:Props['images'];z:number;left:number;top:number;index:number}){
  const ref=useRef<HTMLCanvasElement>(null)
  useLayoutEffect(()=>{
    draw(ref.current!,sheet,images,Math.min(1,z*devicePixelRatio*1.25,2048/Math.max(sheet.w,sheet.h)))
  },[sheet,images,z])
  return <canvas ref={ref} data-board={index} style={{left,top,width:sheet.w*z,height:sheet.h*z,background:sheet.bg==='none'?'#35454e':sheet.bg}}/>
}

export default function Stage({fillRegion,failSelection, boards,boxes,activeBoard,activate,placeBoards,boardEdit,autoSelect,controls,photoshop,transforming,region,setRegion,sheet, ids,selectMany,crop,selected, images, select, tool, setTool, color, outline, penSize, keepRatio,
  pick, change, command, setZoom, textFocus, space }: Props) {
  const stage = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [view, setView] = useState({ x: 0, y: 0, z: 1 })
  const [preview, setPreview] = useState<Sheet>()
  const drag = useRef<Gesture>()
  const displayed = preview ?? sheet
  const [area,setArea]=useState<Box>()
  const [cut,setCut]=useState<Box>()
  useEffect(()=>{setCut(undefined);setArea(undefined);drag.current=undefined;setPreview(undefined)},[tool,sheet])
  useEffect(()=>{
    if(!cut||tool!=='crop')return
    const key=(e:KeyboardEvent)=>{
      if(e.key==='Enter'&&!e.isComposing&&!(e.target as HTMLElement)?.matches?.('input,textarea,select')){
        e.preventDefault();crop(cut)
      }
    }
    window.addEventListener('keydown',key)
    return ()=>window.removeEventListener('keydown',key)
  },[cut,crop,tool])
  const [moving,moveBoard]=useState<BoardDrag>()
  const {x:ox,y:oy,z}=view
  const grid=useGrid(z,sheet.precision)
  const areaBox=extent(boxes)
  const positions=boxes.map((b,i)=>{
    const d=moving?.i===i?{x:moving.dx,y:moving.dy}:i===activeBoard?boardEdit?.shift:null
    return d?{...b,x:b.x+d.x,y:b.y+d.y}:b
  })
  const x=ox+positions[activeBoard].x*z,y=oy+positions[activeBoard].y*z
  const board = { left: x, top: y, width: sheet.w*z, height: sheet.h*z }

  const fitted = useRef(false)
  function fit() {
    fitted.current = true
    const { clientWidth: w, clientHeight: h } = stage.current!
    const z = Math.min((w-60)/areaBox.w,h*.88/areaBox.h)
    setView({z,x:(w-areaBox.w*z)/2-areaBox.x*z,y:(h-areaBox.h*z)/2-areaBox.y*z})
  }

  function zoom(factor: number, center: Point) {
    fitted.current = false
    setView(old => {
      const next = clamp(old.z * factor, Math.min(.01, old.z), Math.max(32,old.z))
      return { z: next, x: center.x - (center.x-old.x)*next/old.z, y: center.y - (center.y-old.y)*next/old.z }
    })
  }
  useLayoutEffect(() => {
    const area = stage.current!
    if (command.type === 'fit') fit()
    else zoom(command.type === 'real' ? 1/z : command.type === 'in' ? 1.25 : .8,
      { x: area.clientWidth/2, y: area.clientHeight/2 })
  }, [command])
  useLayoutEffect(() => {
    const area = stage.current!
    const scroll = (event: WheelEvent) => {
      event.preventDefault()
      if(drag.current)return
      const rect = area.getBoundingClientRect()
      zoom(Math.exp(clamp(-event.deltaY*.0016,-.7,.7)), { x: event.clientX-rect.left, y: event.clientY-rect.top })
    }
    let old = [area.clientWidth, area.clientHeight]
    const observer = new ResizeObserver(() => {
      const w = area.clientWidth, h = area.clientHeight
      if (old[0] === w && old[1] === h) return
      if (!w || !h) return
      if (fitted.current) fit()
      else {
        const dx = (w - old[0]) / 2, dy = (h - old[1]) / 2
        setView(v => ({ ...v, x: v.x + dx, y: v.y + dy }))
      }
      old = [w,h]
    })
    observer.observe(area)
    area.addEventListener('wheel',scroll,{passive:false})
    return () => { observer.disconnect(); area.removeEventListener('wheel',scroll) }
  }, [areaBox.x,areaBox.y,areaBox.w,areaBox.h])
  useEffect(() => { setZoom(z) }, [z, setZoom])
  useLayoutEffect(() => {
    draw(canvas.current!, displayed, images, Math.min(1, z*devicePixelRatio*1.4, 4096/Math.max(sheet.w,sheet.h)))
  }, [displayed, images, z])
  useEffect(() => {
    function clear() { drag.current = undefined; setPreview(undefined) }
    const cancel = (e: KeyboardEvent) => { if (e.key === 'Escape') clear() }
    window.addEventListener('keydown',cancel)
    return () => window.removeEventListener('keydown',cancel)
  }, [])

  function pos(e: PointerEvent) {
    const b = stage.current!.getBoundingClientRect()
    const u=(e.clientX-b.left-x)/z,v=(e.clientY-b.top-y)/z
    return ['rect','ellipse','line','pen','text'].includes(tool)?{x:grid.at(u,'x'),y:grid.at(v,'y')}:{x:u,y:v}
  }
  function down(e: PointerEvent<HTMLDivElement>) {
    if (e.button === 2 || drag.current) return
    e.currentTarget.focus()
    e.currentTarget.setPointerCapture(e.pointerId)
    const p = pos(e)
    if (space || tool === 'hand' || e.button === 1) {
      drag.current = { kind: 'pan', start: { x:e.clientX-ox, y:e.clientY-oy }, points: [] }
      return
    }
    if (tool === 'zoom') { zoom(e.altKey ? .8 : 1.25, {x:x+p.x*z,y:y+p.y*z}); return }
    const index=(e.target as HTMLElement).dataset.board
    if(!transforming&&index!==undefined&&Number(index)!==activeBoard){
      activate(Number(index));return
    }
    if(transforming&&selected){
      const grip=(e.target as HTMLElement).dataset.resize
      if(grip!==undefined||hit(selected,p,4/z)){
        drag.current={kind:grip===undefined?'move':'resize',start:p,item:selected,points:[],ids:[selected.id],grip:Number(grip)}
      }
      return
    }
    if ((tool==='crop'||tool==='marquee'||tool==='pick')&&(p.x<0||p.x>sheet.w||p.y<0||p.y>sheet.h)) {
      if (!(e.target as HTMLElement).hasAttribute('data-resize')) { select(); return }
    }
    if(tool==='marquee'){
      setRegion()
      drag.current={kind:'marquee',start:{x:Math.round(p.x),y:Math.round(p.y)},points:[]};return
    }
    if(tool==='crop'){
      setCut(undefined)
      drag.current={kind:'crop',start:{x:Math.round(p.x),y:Math.round(p.y)},points:[]};return
    }
    if (tool === 'pick') {
      const el = canvas.current!
      const pixel = el.getContext('2d')!.getImageData(p.x*el.width/sheet.w, p.y*el.height/sheet.h,1,1).data
      pick('#'+Array.from(pixel.slice(0,3), c=>c.toString(16).padStart(2,'0')).join(''))
      setTool('select')
      return
    }
    if (tool === 'select') {
      const resize = (e.target as HTMLElement).hasAttribute('data-resize')
      const item = resize || (photoshop&&autoSelect===(e.ctrlKey||e.metaKey)) ? selected : [...sheet.layers].reverse().find(i => !i.locked&&hit(i, p, 4/z, images))
      if(!item){
        if(!e.shiftKey)select()
        drag.current={kind:'marquee',start:p,points:[],ids:e.shiftKey?ids:[]};return
      }
      if(item.locked)return
      let group=ids.includes(item.id)?ids:[item.id]
      if(!resize&&item.group&&!e.ctrlKey&&!e.metaKey){
        const members=sheet.layers.filter(i=>i.group===item.group&&!i.hidden&&!i.locked).map(i=>i.id)
        group=e.shiftKey?(members.every(id=>ids.includes(id))?ids.filter(id=>!members.includes(id)):[...new Set([...ids,...members])]):members
        selectMany(group)
        if(!group.length)return
      }else if(!resize&&e.shiftKey){
        group=ids.includes(item.id)?ids.filter(id=>id!==item.id):[...ids,item.id]
        selectMany(group)
        if(!group.includes(item.id))return
      }else if(group.length===1)select(item.id)
      drag.current = { kind: resize ? 'resize' : 'move',start:p,item,points:[],ids:group,
        grip:Number((e.target as HTMLElement).dataset.resize),copy:!resize&&e.altKey }
      return
    }
    if (tool === 'text') {
      e.preventDefault()
      const existing=[...sheet.layers].reverse().find(i=>!i.locked&&hit(i,p,4/z,images))
      if(existing?.kind==='text'){
        if(!existing.locked){select(existing.id);setTool('select');textFocus(existing,e.clientX,e.clientY,existing.h*z)}
        return
      }
      const size = Math.min(sheet.w*.32, 180/z)
      const item = layer('text', { ...p, color, name:'文字',font:currentFont(), text:'双击编辑', w:size, h:size/4, bold:true })
      if(photoshop){textFocus({...item,text:''},e.clientX,e.clientY,size*z/4);return}
      change({ ...sheet, layers: [...sheet.layers,item] },'添加文字')
      select(item.id)
      setTool('select')
      textFocus()
      return
    }
    if(tool==='quick'||tool==='bucket')return
    const free = tool==='pen' || tool==='brush'
    const item = layer(free ? 'stroke' : tool, { ...p, color, outline, weight: free || tool==='line'
      ? tool === 'pen' ? Math.max(1,penSize/3) : penSize : outline==='none' ? 0 : 2 })
    drag.current = { kind:'paint', start:p, item, points:[p] }
    select()
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const g = drag.current
    if (!g) return
    const a = g.start, p = pos(e)
    if (g.kind === 'pan') { fitted.current = false; setView({ x:e.clientX-a.x, y:e.clientY-a.y, z }); return }
    const dx = p.x-a.x, dy = p.y-a.y, item = g.item!
    if (!g.next && Math.hypot(dx,dy)*z < 1) return
    if(g.kind==='crop'||g.kind==='marquee'){
      if(tool==='marquee'){
        const u=e.shiftKey?Math.sign(dx||1)*Math.max(Math.abs(dx),Math.abs(dy)):dx
        const v=e.shiftKey?Math.sign(dy||1)*Math.max(Math.abs(dx),Math.abs(dy)):dy
        const pt=(x:number,y:number)=>({x:clamp(Math.round(x),0,sheet.w),y:clamp(Math.round(y),0,sheet.h)})
        g.area=box(e.altKey?pt(a.x-u,a.y-v):a,pt(a.x+u,a.y+v))
        setArea(g.area);return
      }
      const b=g.kind==='crop'?{x:clamp(Math.round(p.x),0,sheet.w),y:clamp(Math.round(p.y),0,sheet.h)}:p
      g.area=box(a,b);setArea(g.area);return
    }
    const next = { ...item }
    if (g.kind === 'move') {
      const x=e.shiftKey&&Math.abs(dy)>Math.abs(dx)?0:grid.at(item.x+Math.round(dx),'x')-item.x
      const y=e.shiftKey&&Math.abs(dx)>=Math.abs(dy)?0:grid.at(item.y+Math.round(dy),'y')-item.y
      const moving=sheet.layers.filter(i=>g.ids!.includes(i.id)&&!i.locked)
      const moved=moving.map(i=>({...i,x:i.x+x,y:i.y+y}))
      g.next={...sheet,layers:g.copy?[...sheet.layers,...moved.map(i=>({...i,id:'preview-'+i.id}))]:
        sheet.layers.map(i=>moved.find(m=>m.id===i.id)??i)}
      setPreview(g.next);return
    } else if (g.kind === 'resize') {
      const r=item.angle*Math.PI/180,c=Math.cos(r),s=Math.sin(r)
      const cx=item.x+item.w/2,cy=item.y+item.h/2
      if(g.grip===8){
        const d=Math.atan2(p.y-cy,p.x-cx)-Math.atan2(a.y-cy,a.x-cx)
        const degrees=item.angle+d*180/Math.PI
        next.angle=(e.shiftKey?Math.round(degrees/15)*15:degrees)%360
      }else{
        const [hx,hy]=grips[g.grip!]
        const factor=e.altKey?2:1
        next.w=clamp(item.w+hx*(dx*c+dy*s)*factor,1,100000)
        next.h=clamp(item.h+hy*(-dx*s+dy*c)*factor,1,100000)
        if(photoshop?(!!hx&&!!hy?!e.shiftKey:e.shiftKey):(keepRatio||e.shiftKey)){
          const k=clamp(Math.abs(next.w/item.w-1)>Math.abs(next.h/item.h-1)?next.w/item.w:next.h/item.h,
            1/Math.min(item.w,item.h),100000/Math.max(item.w,item.h))
          next.w=item.w*k;next.h=item.h*k
        }
        const u=e.altKey?0:hx*(next.w-item.w)/2,v=e.altKey?0:hy*(next.h-item.h)/2
        next.x=cx+u*c-v*s-next.w/2
        next.y=cy+u*s+v*c-next.h/2
      }
    } else if (item.kind==='line' || item.kind==='stroke') {
      if(item.kind==='line'){
        if(e.shiftKey)[p.x,p.y]=constrain([a.x,a.y],[p.x,p.y])
        g.points=[a,p]
      }
      else g.points.push(p)
      let left = p.x, top = p.y, right = p.x, bottom = p.y
      for (const pt of g.points) {
        left=Math.min(left,pt.x)
        top=Math.min(top,pt.y)
        right=Math.max(right,pt.x)
        bottom=Math.max(bottom,pt.y)
      }
      Object.assign(next,box({x:left,y:top},{x:right,y:bottom}))
      next.points = g.points.map(pt=>({ x:(pt.x-left)/next.w, y:(pt.y-top)/next.h }))
    }else{
      const extent=Math.max(Math.abs(dx),Math.abs(dy))
      const u=e.shiftKey?Math.sign(dx||1)*extent:dx,v=e.shiftKey?Math.sign(dy||1)*extent:dy
      Object.assign(next,box(e.altKey?{x:a.x-u,y:a.y-v}:a,{x:a.x+u,y:a.y+v}))
    }
    g.next = { ...sheet, layers: g.kind==='paint' ? [...sheet.layers,next] : sheet.layers.map(i=>i===item ? next : i) }
    setPreview(g.next)
  }
  function finish(cancel = false) {
    const g = drag.current
    drag.current = undefined
    setPreview(undefined)
    setArea(undefined)
    if(cancel||!g)return
    if(g.kind==='crop'&&g.area&&g.area.w>1&&g.area.h>1){setCut(g.area);return}
    if(g.kind==='marquee'&&g.area){
      if(tool==='marquee'){setRegion(g.area);return}
      const a=g.area
      const hit=sheet.layers.filter(i=>{
        const b=layerBounds(i)
        return !i.locked&&!i.hidden&&b.x<a.x+a.w&&b.y<a.y+a.h&&b.x+b.width>a.x&&b.y+b.height>a.y
      })
      selectMany([...new Set([...g.ids!,...hit.map(i=>i.id)])]);return
    }
    if(!g.next)return
    if(g.copy){
      const group=crypto.randomUUID()
      const copies=g.next.layers.slice(sheet.layers.length).map(i=>({...i,group:i.group?group:undefined,id:crypto.randomUUID(),name:i.name+' 副本'}))
      change({...sheet,layers:[...sheet.layers,...copies]},'拖动复制')
      selectMany(copies.map(i=>i.id));return
    }
    change(g.next, g.kind==='paint' ? '绘制'+g.item!.name : g.kind==='resize' ? '缩放对象' : '移动对象')
    if (g.kind==='paint') { select(g.item?.id); if(!photoshop&&!['brush','pen'].includes(tool))setTool('select') }
  }
  return <div className="lx-stage" tabIndex={0} ref={stage} data-tool={space?'hand':tool} style={!space&&['brush','pen','bezier'].includes(tool)?{cursor:toolCursor(tool==='pen'?'pencil':'brush')}:undefined}
    onDoubleClick={e=>{ if(!transforming&&tool==='select' && selected?.kind==='text' && !selected.locked)textFocus(selected,e.clientX,e.clientY,selected.h*z) }}
    onPointerDown={down} onPointerMove={move} onPointerUp={()=>finish()} onPointerCancel={()=>finish(true)}>
    <canvas ref={canvas} data-board={activeBoard} style={{...board,background:sheet.bg==='none'?'#35454e':sheet.bg}} />
    {boards.map((b,i)=>i!==activeBoard&&<PreviewBoard key={i} index={i} sheet={b} images={images}
      z={z} left={ox+positions[i].x*z} top={oy+positions[i].y*z}/>)}
    {boards.map((b,i)=><Overflow key={'b'+i} sheet={i===activeBoard?displayed:b} images={images} x={ox+positions[i].x*z} y={oy+positions[i].y*z} z={z}/>)}
    {!boardEdit&&<SheetGuides left={x} top={y} z={z} grid={grid}/>}
    {boards.length>1&&!boardEdit&&!transforming&&<svg className="lx-board-overlay" style={{pointerEvents:'none'}}>
      <BoardLabels boxes={boxes} names={boards.map(b=>b.name)} x={ox} y={oy} z={z} active={activeBoard} activate={activate} move={moveBoard} place={placeBoards} drag={moving}/>
    </svg>}
    {boards.some(b=>b.cover)||boardEdit?.cover?<svg className="lx-board-overlay" style={{pointerEvents:'none'}}>
      {boards.map((b,i)=>{
        const edit=i===activeBoard?boardEdit:undefined
        const id=edit?edit.cover:b.cover
        return id&&<CoverFrame key={i} id={id} box={edit?.box??positions[i]} x={ox} y={oy} z={z}/>
      })}
    </svg>:null}
    {boardEdit&&<svg className="lx-board-overlay"><BoardFrame edit={boardEdit} x={ox} y={oy} z={z}/></svg>}
    {((!space&&(tool==='quick'||tool==='bucket'))||region?.edge)&&<svg data-overlay="true" style={{position:'absolute',left:x,top:y,width:sheet.w*z,height:sheet.h*z,pointerEvents:'none',overflow:'visible',zIndex:4}} viewBox={'0 0 '+sheet.w+' '+sheet.h}>
      {region&&<AreaOutline r={region} z={z}/>}
      {!space&&(tool==='quick'||tool==='bucket')&&<PickSurface w={sheet.w} h={sheet.h} region={region} fill={tool==='bucket'} fail={failSelection}
        source={()=>{if(!selected||selected.locked||selected.hidden)throw Error('请先选中可见的位图图层');return isolated(sheet,selected,images)}}
        apply={r=>tool==='bucket'?r&&fillRegion(r):setRegion(r)}/>}
    </svg>}
    {region&&!region.edge&&<div className="lx-region" style={{left:x+region.x*z,top:y+region.y*z,width:region.w*z,height:region.h*z}}/>}
    {tool==='select'&&(controls||transforming)&&displayed.layers.filter(i=>ids.includes(i.id)&&!i.hidden).map(current=>
      <div key={current.id} data-layer={current.id} className="lx-bound" style={{left:x+current.x*z,top:y+current.y*z,width:current.w*z,
        height:current.h*z,transform:'rotate('+current.angle+'deg)'}}>
        {!current.locked&&ids.length===1&&<>
          {grips.map(([u,v,c],i)=><i key={i} data-resize={i} title={photoshop?'拖动角点等比缩放 · Shift 切换比例 · Alt 从中心缩放':'拖动缩放 · Shift 等比 · Alt 从中心缩放'}
            style={{left:(u+1)*50+'%',top:(v+1)*50+'%',cursor:c+'-resize'}}/>)}
          <i data-resize="8" title="拖动旋转 · Shift 按 15° 旋转" className="lx-turn"/>
        </>}
      </div>)}
    {[area??cut].map(a=>a&&<div key="area" className={'lx-area'+(tool==='crop'?' cropping':'')} style={{
      left:x+a.x*z,top:y+a.y*z,width:a.w*z,height:a.h*z}}>
      {tool==='crop'&&<small>{a.w} × {a.h}</small>}
    </div>)}
    {cut&&!area&&<div className="lx-crop-actions" onPointerDown={e=>e.stopPropagation()}>
      <button onClick={()=>setTool('select')}>取消</button><button onClick={()=>crop(cut)}>应用裁剪</button>
    </div>}
  </div>
}
