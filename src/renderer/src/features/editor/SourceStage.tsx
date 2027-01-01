import {SourcePick,Outline,curveRegion,selectionMask,type Selection as PixelSelection} from './SourcePick'
import {toolCursor} from './toolCursor'
import {useGrid,GuideLines} from './QuickGrid'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PointerEvent,ReactNode } from 'react'
import type { EditorEdit, EditorSessionView } from '@shared/designEditor'
import type { VectorPoint as XY,VectorBezierPoint as Knot } from '@shared/vectorDesign'
import type { TypeDraft } from './InlineType'
import type { PreviewFrame } from './useSourcePreview'
import {extent} from './boardLayout'
import type {Box} from './model'
import {BoardLabels,type BoardDrag} from './BoardLabels'
import {CoverFrame} from './CoverOverlay'
import {BoardFrame,type BoardEdit} from './BoardEdit'
import { SourceArtwork } from './SourceArtwork'
import { bounds,compose,identity,mapBounds,dragMatrix,canCopy,constrain,corner,grips,movable,shape,toRgb,transformCurves,type Bounds } from './geometry'
import { curves, dragPoint, changeCurve, pathData, textOf, type Handle, type Item, type tree,type Curve } from './sourceModel'

type Drag = {kind:'pan'|'move'|'transform'|'draw'|'marquee'|'pen';item?:Item; handle?:Handle;grip?:number
  start:XY;dx:number;dy:number;shift:boolean;alt:boolean;ids:string[];points?:Knot[]}
export type Tool='快速选择'|'选择'|'锚点'|'文字'|'平移'|'矩形'|'椭圆'|'直线'|'钢笔'|'画笔'|'吸管'|'缩放'|'变换'|'矩形选框'
export default function SourceStage({boardBoxes,assigned,activate,placeBoards,boardEdit,view,items,selected,select,focus,edit,tool,board,zoom,setZoom,fit,fail,preview,
  typeAt,studio,ink,lineWidth,pick,ids,selectMany,space,autoSelect,matrix,setMatrix,region,setRegion,showBox=true,repeatGrip}:{
  boardBoxes:Box[];assigned:Map<string,number>;activate:(i:number)=>void;placeBoards:(next:Box[],i:number)=>void
  boardEdit?:BoardEdit
  typeAt:(draft:TypeDraft)=>void;autoSelect:boolean;matrix?:number[];setMatrix:(m:number[])=>void;region?:PixelSelection;setRegion:(b?:PixelSelection)=>void;showBox?:boolean
  repeatGrip:(m:number[])=>void
  view:EditorSessionView;items:ReturnType<typeof tree>;selected?:Item;select:(id:string)=>void;focus:()=>void
  studio:boolean;ink:string;lineWidth:number;pick:(color:string)=>void;ids:string[];selectMany:(ids:string[])=>void;space:boolean
  preview?:PreviewFrame
  fit:React.MutableRefObject<number>
  edit:(e:EditorEdit)=>void;tool:Tool;board:number;zoom:number;setZoom:(v:number)=>void;fail:(s:string)=>void
}){
  const doc=view.document
  const raster=doc.format==='lingxi.raster'?doc:undefined
  const all=doc.format==='lingxi.vector'?doc.nodes:doc.layers
  const [left,top,right,bottom]=preview?[0,0,preview.width,-preview.height]:doc.format==='lingxi.vector'?doc.artboards[board].rect:[0,0,doc.width,-doc.height]
  const w=right-left,h=top-bottom
  const multi=!preview&&doc.format==='lingxi.vector'&&boardBoxes.length>1
  const [boardDrag,setBoardDrag]=useState<BoardDrag>()
  const area=multi?extent(boardBoxes):{x:left,y:-top,w,h}
  const delta=(i:number)=>boardDrag?.i===i?{x:boardDrag.dx,y:boardDrag.dy}:i===board?boardEdit?.shift:undefined
  const positions=boardBoxes.map((b,i)=>({...b,x:b.x+(delta(i)?.x??0),y:b.y+(delta(i)?.y??0)}))
  const el=useRef<SVGSVGElement>(null)
  const [size,setSize]=useState([0,0])
  const [pan,setPan]=useState({x:0,y:0})
  const [drag,setDrag]=useState<Drag>()
  const [boxes,setBoxes]=useState(new Map<string,Bounds>())
  const [pen,setPen]=useState<Knot[]>([])
  const [cursor,setCursor]=useState<XY>()
  const original=matrix&&region?region:selected&&boxes.get(selected.id)
  const box=original&&matrix?mapBounds(original,matrix):original
  const scale=zoom||Math.max(.0001,Math.min((size[0]-80)/area.w,(size[1]-80)/area.h))
  useLayoutEffect(()=>{fit.current=scale},[scale,fit])
  const grid=useGrid(scale,doc.format==='lingxi.vector'?doc.precision:undefined)
  const tx=(size[0]-area.w*scale)/2-area.x*scale+pan.x+(drag?.kind==='pan'?drag.dx:0)
  const ty=(size[1]-area.h*scale)/2-area.y*scale+pan.y+(drag?.kind==='pan'?drag.dy:0)
  useEffect(()=>{
    const ro=new ResizeObserver(([entry])=>setSize([entry.contentRect.width,entry.contentRect.height]))
    ro.observe(el.current!)
    return ()=>ro.disconnect()
  },[])
  useEffect(()=>{if(!zoom)setPan({x:0,y:0})},[zoom,board])
  useEffect(()=>{setDrag(undefined);setPen([]);setCursor(undefined)},[tool,board,view.revision])
  useLayoutEffect(()=>{
    const nodes=new Map(all.map(i=>[i.id,i] as const))
    function measure(){
      const next=new Map<string,Bounds>()
      el.current?.querySelectorAll<SVGGElement>('[data-source]').forEach(n=>{
        const i=nodes.get(n.dataset.source!)
        if(i&&(ids.includes(i.id)||movable(i)))next.set(i.id,bounds(n,i))
      })
      setBoxes(next)
    }
    measure()
    const elem=el.current!
    elem.addEventListener('load',measure,true)
    return ()=>elem.removeEventListener('load',measure,true)
  },[all,selected,board,preview])
  function commitPath(points:Knot[],closed:boolean){
    if(points.length<2)return
    edit({type:'draw',id:'',board,name:tool,rgb:toRgb(ink),width:lineWidth,closed,points})
    setPen([]);setCursor(undefined)
  }
  useEffect(()=>{
    function key(e:KeyboardEvent){
      if(e.isComposing||(e.target as HTMLElement)?.matches?.('input,textarea,select'))return
      if(e.key==='Escape'){setDrag(undefined);setPen([]);setCursor(undefined)}
      if(tool!=='钢笔'||!pen.length)return
      if(e.key==='Enter'&&e.ctrlKey&&raster){
        e.preventDefault();e.stopImmediatePropagation()
        try{
          if(pen.length<3)throw Error('至少需要三个锚点')
          setRegion(curveRegion(pathData({points:pen,closed:true}),raster,region,e.altKey))
        }catch(err){fail((err as Error).message)}
        return
      }
      if(e.key==='Enter'){
        if(raster&&pen.length<3){fail('请至少绘制三个锚点');return}
        commitPath(pen,!!raster)
      }else if(e.key==='Backspace'||e.key==='Delete')setPen(p=>p.slice(0,-1))
      else return
      e.stopImmediatePropagation();e.preventDefault()
    }
    window.addEventListener('keydown',key,true)
    return ()=>window.removeEventListener('keydown',key,true)
  })
  function magnify(clientX:number,clientY:number,factor:number){
    const rect=el.current!.getBoundingClientRect()
    const next=Math.max(.001,Math.min(80,scale*factor)),k=1-next/scale
    setPan({x:pan.x+(clientX-rect.left-size[0]/2-pan.x)*k,y:pan.y+(clientY-rect.top-size[1]/2-pan.y)*k})
    setZoom(next)
  }
  function point(e:PointerEvent):XY{
    const rect=el.current!.getBoundingClientRect()
    const x=(e.clientX-rect.left-tx)/scale,y=(e.clientY-rect.top-ty)/scale
    return ['矩形','椭圆','直线','钢笔','文字'].includes(tool)?[left+grid.at(x-left,'x'),grid.at(y+top,'y')-top]:[x,y]
  }
  function inline(item:Item){
    if(items.locked.has(item.id))return
    select(item.id)
    if(!studio){focus();return}
    const rect=Array.from(el.current!.querySelectorAll<SVGGElement>('[data-source]')).find(n=>n.dataset.source===item.id)?.querySelector('text')?.getBoundingClientRect()
    if(!rect){focus();return}
    typeAt({left:rect.left,top:rect.top,width:rect.width,height:rect.height,multiline:true,value:textOf(item)??'',
      commit:value=>edit({type:'text',id:item.id,text:value})})
  }
  function begin(e:PointerEvent<SVGSVGElement>){
    if(drag||(e.button!==0&&e.button!==1))return
    const target=e.target as SVGElement
    const node=target.closest<SVGElement>('[data-source],[data-point],[data-grip]')
    const handle=node?.dataset.point?JSON.parse(node.dataset.point) as Handle:undefined
    const grip=node?.dataset.grip!==undefined?Number(node.dataset.grip):undefined
    const item=handle||grip!==undefined||(studio&&raster&&tool==='选择'&&autoSelect===(e.ctrlKey||e.metaKey))?selected:all.find(i=>i.id===node?.dataset.source)
    const start=point(e)
    const gesture=(kind:Drag['kind'],extra:Partial<Drag>={})=>{
      e.currentTarget.setPointerCapture(e.pointerId)
      setDrag({kind,start,dx:0,dy:0,shift:e.shiftKey,alt:e.altKey,ids:[],...extra})
    }
    if(space||tool==='平移'||e.button===1){gesture('pan',{start:[e.clientX,e.clientY]});return}
    if(tool==='缩放'){magnify(e.clientX,e.clientY,e.altKey?.8:1.25);return}
    if(preview){gesture('pan',{start:[e.clientX,e.clientY]});return}
    if(multi&&grip===undefined&&!handle){
      const owner=item?assigned.get(item.id):undefined
      const i=owner??boardBoxes.findIndex(b=>start[0]>=b.x&&start[0]<=b.x+b.w&&start[1]>=b.y&&start[1]<=b.y+b.h)
      if(i>=0&&i!==board){activate(i);if(!item)return}
    }
    if(matrix&&selected&&box){
      if(grip!==undefined)gesture('transform',{item:selected,grip})
      else if(start[0]>=box.x&&start[0]<=box.x+box.width&&start[1]>=box.y&&start[1]<=box.y+box.height)
        gesture('move',{item:selected,ids:[selected.id]})
      return
    }
    if(tool==='快速选择')return
    if(tool==='矩形选框'){
      setRegion()
      gesture('marquee')
      return
    }
    if(tool==='吸管'){
      const css=getComputedStyle(target)
      const value=(css.fill==='none'?css.stroke:css.fill).match(/\d+/g)
      if(!value||value.length<3||target.tagName==='image'){fail('请取样文字或形状颜色');return}
      pick('#'+value.slice(0,3).map(n=>Number(n).toString(16).padStart(2,'0')).join(''))
      return
    }
    if(tool==='文字'){
      e.preventDefault()
      if(item&&textOf(item)!==undefined){inline(item);return}
      typeAt({left:e.clientX,top:e.clientY-24,width:210,height:24,value:'',multiline:true,
        commit:text=>{if(text.trim())edit({type:'insert',kind:'text',board,id:'',at:start,rgb:toRgb(ink),text})}})
      return
    }
    if(tool==='钢笔'){
      if(pen.length>=3&&Math.hypot(start[0]-pen[0].anchor[0],start[1]-pen[0].anchor[1])*scale<9){
        commitPath(pen,true);return
      }
      const a=e.shiftKey&&pen.length?constrain(pen.at(-1)!.anchor,start):start
      setPen([...pen,corner(a)]);setCursor(undefined);gesture('pen',{start:a});return
    }
    if(['矩形','椭圆','直线','画笔'].includes(tool)){
      gesture('draw',{points:[corner(start)]});return
    }
    if(!item){
      if(!e.shiftKey)select('')
      if(tool==='选择')gesture('marquee',{ids:e.shiftKey?ids:[]})
      return
    }
    if(grip!==undefined&&!items.locked.has(item.id)){gesture('transform',{item,grip});return}
    if(studio&&tool==='选择'&&!e.ctrlKey&&!e.metaKey){
      const parent=all.find(i=>i.id===item.parentId)
      if(parent?.type==='group'){
        const group=(items.children.get(parent.id)??[]).filter(i=>movable(i)&&i.visible&&!items.locked.has(i.id)).map(i=>i.id)
        if(group.length>1){
          const list=e.shiftKey?(group.every(id=>ids.includes(id))?ids.filter(id=>!group.includes(id)):[...new Set([...ids,...group])]):group
          selectMany(list)
          if(list.includes(item.id))gesture('move',{item,ids:list})
          return
        }
      }
    }
    if(studio&&e.shiftKey&&tool==='选择'&&movable(item)&&!items.locked.has(item.id)){
      const list=ids.includes(item.id)?ids.filter(id=>id!==item.id):[...ids,item.id]
      selectMany(list)
      if(list.includes(item.id))gesture('move',{ids:list,item})
      return
    }
    const multiSelection=studio&&tool==='选择'&&ids.includes(item.id)&&ids.length>1
    if(items.locked.has(item.id))return
    if(!multiSelection)select(item.id)
    if(!handle&&!movable(item))return
    const group=multiSelection?ids:[item.id]
    if(e.altKey&&studio&&!handle&&all.some(i=>group.includes(i.id)&&!canCopy(i))){
      fail('此图层包含像素资源，暂不支持拖动复制');return
    }
    gesture('move',{item,handle,ids:group})
  }
  const end=(d:Drag):XY=>[d.start[0]+d.dx,d.start[1]+d.dy]
  const sketch=(d:Drag):Curve=>tool==='画笔'?{points:d.points!,closed:false}:shape(tool,d.start,end(d),d.shift,d.alt)
  function transformed(d:Drag){
    return transformCurves(curves(d.item!),box!,d.grip!,d.start,end(d),d.shift,d.alt)
  }
  function update(e:PointerEvent<SVGSVGElement>,done=false){
    const p=point(e)
    if(!drag){if(tool==='钢笔'&&pen.length)setCursor(e.shiftKey?constrain(pen.at(-1)!.anchor,p):p);return}
    const d={...drag,shift:e.shiftKey,alt:drag.kind==='move'?drag.alt:e.altKey}
    const {kind,item,handle,start}=d
    d.dx=(kind==='pan'?e.clientX:p[0])-start[0]
    d.dy=(kind==='pan'?e.clientY:p[1])-start[1]
    if(kind==='move'&&!handle){
      if(d.shift){
        const [x,y]=constrain([0,0],[d.dx,d.dy])
        d.dx=Math.abs(x)<1e-8?0:x;d.dy=Math.abs(y)<1e-8?0:y
      }
      if(box){
        if(d.dx)d.dx=grid.at(box.x-left+d.dx,'x')-box.x+left
        if(d.dy)d.dy=grid.at(box.y+top+d.dy,'y')-box.y-top
      }
      if(raster){d.dx=Math.round(d.dx);d.dy=Math.round(d.dy)}
    }
    if(kind==='pen'){
      const right=d.shift?constrain(start,p):p
      const left:XY=[2*start[0]-right[0],2*start[1]-right[1]]
      setPen(old=>[...old.slice(0,-1),{anchor:start,left,right,smooth:true}])
    }
    if(kind==='draw'&&tool==='画笔'){
      const a=d.points!.at(-1)!.anchor
      if(Math.hypot(a[0]-p[0],a[1]-p[1])*scale>1.5)d.points=[...d.points!,corner(p)]
    }
    if(!done){setDrag(d);return}
    setDrag(undefined)
    const {dx,dy}=d
    if(kind==='pen'||(!dx&&!dy&&tool!=='画笔'))return
    if(kind==='pan'){
      if(!zoom)setZoom(scale)
      setPan({x:pan.x+dx,y:pan.y+dy})
    }else if(matrix&&(kind==='transform'||kind==='move')){
      setMatrix(previewMatrix(d))
    }else if(kind==='marquee'){
      if(tool==='矩形选框'){
        const a=selectionRect(d)
        if(a.width&&a.height)setRegion(a)
        return
      }
      const hits=all.filter(i=>{
        const b=boxes.get(i.id)
        return b&&movable(i)&&!items.locked.has(i.id)&&b.x<=Math.max(start[0],p[0])&&b.x+b.width>=Math.min(start[0],p[0])&&
          b.y<=Math.max(start[1],p[1])&&b.y+b.height>=Math.min(start[1],p[1])
      }).map(i=>i.id)
      selectMany([...new Set([...d.ids,...hits])])
    }else if(kind==='draw'){
      const c=sketch(d)
      if(!c.closed||d.shift||(dx&&dy))commitPath(c.points,c.closed)
    }else if(item){
      if(kind==='transform'){
        repeatGrip(dragMatrix(box!,d.grip!,d.start,end(d),d.shift,d.alt))
        edit(changeCurve(item,transformed(d)))
      }
      else if(handle)edit(changeCurve(item,dragPoint(curves(item),handle,dx,dy)))
      else{
        const edits=d.ids.map((id):EditorEdit=>({type:studio&&d.alt?'duplicate':'move',id,dx,dy}))
        edit(edits.length===1?edits[0]:{type:'batch',id:'',edits})
      }
    }
  }
  function selectionRect(d:Drag){
    const [x,y]=d.start
    const dx=d.shift?Math.sign(d.dx||1)*Math.max(Math.abs(d.dx),Math.abs(d.dy)):d.dx
    const dy=d.shift?Math.sign(d.dy||1)*Math.max(Math.abs(d.dx),Math.abs(d.dy)):d.dy
    const limit=(n:number,max:number)=>Math.round(Math.max(0,Math.min(max,n)))
    const ax=limit(x-(d.alt?dx:0),w),ay=limit(y-(d.alt?dy:0),h),bx=limit(x+dx,w),by=limit(y+dy,h)
    return {x:Math.min(ax,bx),y:Math.min(ay,by),width:Math.abs(ax-bx),height:Math.abs(ay-by)}
  }
  function previewMatrix(d?:Drag){
    if(!matrix||!box||!d)return matrix??identity
    if(d.kind==='move')return compose([1,0,0,1,d.dx,d.dy],matrix)
    if(d.kind!=='transform')return matrix
    return compose(dragMatrix(box,d.grip!,d.start,end(d),d.grip===8?d.shift:!d.shift,d.alt),matrix)
  }
  const pending=matrix?previewMatrix(drag):undefined
  const frame=original&&pending?mapBounds(original,pending):box
  const active=selected?curves(selected):[]
  const paths=!matrix&&drag?.kind==='transform'?transformed(drag):drag?.handle&&drag.item===selected?dragPoint(active,drag.handle,drag.dx,drag.dy):active
  const moving=!matrix&&drag?.kind==='move'&&!drag.handle?drag:undefined
  const dx=moving?.dx??0,dy=moving?.dy??0
  const draw=(parent:string):ReactNode=>items.children.get(parent)?.map(i=>{
    if(!i.visible)return null
    const shift=moving?.ids.includes(i.id)
    const offset=delta(assigned.get(i.id)??-1)
    const placement=pending&&i===selected&&i.type==='pixels'?compose(pending,i.placement??identity):undefined
    if(raster&&pending&&i===selected&&i.type==='pixels'&&region){
      const mask=selectionMask(region)
      const part={...i,vectorMask:mask},rest={...i,vectorMask:{...mask,invert:true}}
      return <g key={i.id}>
        {[rest,part].map((n,k)=><SourceArtwork key={k} locked={false} children={null} placement={k?pending:undefined} item={n} paths={curves(n)} raster={raster} session={view.sessionId} fail={fail} dx={0} dy={0}/>)}
      </g>
    }
    return <SourceArtwork locked={items.locked.has(i.id)} placement={placement} key={i.id} item={i.type==='path'&&i.image&&doc.format==='lingxi.vector'?{...i,image:doc.images?.[i.image]}:i} paths={i===selected?paths:curves(i)} raster={raster}
      session={view.sessionId} fail={fail} dx={offset?.x??(shift?dx:0)} dy={offset?.y??(shift?dy:0)}>
      {draw(i.id)}
    </SourceArtwork>
  })
  const handles=selected?.visible&&!(selected.type==='pixels'&&selected.placement)&&(tool==='锚点'||(selected?.type==='pixels'&&selected.documentPath))
  const r=4/scale
  const outline=drag?.kind==='draw'?sketch(drag):pen.length?{closed:false,points:cursor?[...pen,corner(cursor)]:pen}:undefined
  const resize=selected&&box&&!items.locked.has(selected.id)&&
    ids.length===1&&!!(matrix||(selected.type==='path'&&(tool==='变换'||(showBox&&tool==='选择'))))
  return <svg ref={el} className="lx-source-stage" style={{cursor:space||tool==='平移'?'grab':tool==='缩放'?'zoom-in':preview?'grab':tool==='文字'?'text':tool==='选择'?'default':toolCursor(tool==='钢笔'?'pen':tool==='画笔'?'brush':String(tool)==='铅笔'?'pencil':'')}}
    onPointerDown={begin} onPointerMove={e=>update(e)} onPointerUp={e=>update(e,true)}
    onPointerCancel={()=>{setDrag(undefined);setPen([])}} onDoubleClick={()=>{if(tool==='选择'&&selected&&textOf(selected)!==undefined)inline(selected)}}
    onWheel={e=>{if(!drag)magnify(e.clientX,e.clientY,e.deltaY<0?1.16:1/1.16)}}>
    <g transform={'translate('+tx+' '+ty+') scale('+scale+')'}>
      <rect data-board={board} x={left+(delta(board)?.x??0)} y={-top+(delta(board)?.y??0)} width={w} height={h} fill="#fff"/>
      {multi&&positions.map((b,i)=>i!==board&&<rect key={i} data-other-board="" data-board={i} x={b.x} y={b.y} width={b.w} height={b.h} fill="#fff"/>)}
      <defs><clipPath id="lx-board">
        <rect x={left+(delta(board)?.x??0)} y={-top+(delta(board)?.y??0)} width={w} height={h}/>
        {multi&&positions.map((b,i)=>i!==board&&<rect data-other-board="" key={i} x={b.x} y={b.y} width={b.w} height={b.h}/>)}
      </clipPath></defs>
      {preview?<image data-original="true" href={preview.url} width={w} height={h}/>:
        <g>{draw('')}</g>}
      <g transform={'translate('+dx+' '+dy+')'} data-overlay="true" stroke="#13b79e" strokeWidth={1.5/scale} fill="none">
        {outline&&<path pointerEvents="none" d={pathData(outline)} fill={outline.closed?ink:'none'} fillOpacity=".55"
          stroke={tool==='钢笔'?'#13b79e':ink} strokeWidth={outline.closed||tool==='钢笔'?1.5/scale:lineWidth} strokeLinecap="round"/>}
        {pen.map(({anchor:[x,y],left,right},i)=><g key={i} pointerEvents="none">
          <path d={'M'+left+' L'+right}/><circle cx={x} cy={y} r={r} fill={i?'white':'#13b79e'}/>
        </g>)}
        {region?.edge&&!matrix&&<Outline r={region} z={scale}/>}
        {region&&!matrix&&!region.edge&&<rect {...region} pointerEvents="none" stroke="#121212" strokeWidth={2/scale}/>}
        {region&&!matrix&&!region.edge&&<rect {...region} pointerEvents="none" stroke="white" strokeDasharray={4/scale+' '+4/scale}/>}
        {raster&&!preview&&!space&&!matrix&&tool==='快速选择'&&<SourcePick doc={raster} session={view.sessionId} z={scale} region={region} apply={setRegion} fail={fail} layer={selected?.type==='pixels'?selected:undefined}/>}
        {drag?.kind==='marquee'&&tool==='矩形选框'&&<rect {...selectionRect(drag)} strokeDasharray={4/scale+' '+4/scale}/>}
        {drag?.kind==='marquee'&&tool!=='矩形选框'&&<rect x={Math.min(drag.start[0],end(drag)[0])} y={Math.min(drag.start[1],end(drag)[1])}
          width={Math.abs(drag.dx)} height={Math.abs(drag.dy)} fill="#13b79e" fillOpacity=".12"/>}
        {!matrix&&(!handles||!paths.length)&&drag?.kind!=='transform'&&ids.map(id=>{
          const b=boxes.get(id)
          return b&&<rect key={id} x={b.x} y={b.y} width={b.width} height={b.height} pointerEvents="none" strokeDasharray={5/scale+' '+3/scale}/>
        })}
        {resize&&frame&&(matrix||drag?.kind!=='transform')&&<>
          <rect x={frame.x} y={frame.y} width={frame.width} height={frame.height} pointerEvents="none"/>
          {grips.map(([u,v,c],i)=><rect data-grip={i} key={i} x={frame.x+frame.width*(u+1)/2-r} y={frame.y+frame.height*(v+1)/2-r}
            width={r*2} height={r*2} fill="white" cursor={c+'-resize'}/>)}
          <path d={'M'+(frame.x+frame.width/2)+' '+frame.y+'v'+(-r*6)}/>
          <circle data-grip="8" cx={frame.x+frame.width/2} cy={frame.y-r*6} r={r*1.25} fill="white" cursor="grab"/>
        </>}
        {handles&&paths.map((path,curve)=><g key={curve}>
          <path d={pathData(path)} pointerEvents="none"/>
          {path.points.map((p,index)=><g key={index}>
            {(['left','right','anchor'] as const).map(part=>{
              const [x,y]=p[part]
              const marker=JSON.stringify({curve,index,part})
              return part==='anchor'?<rect key={part} data-point={marker} x={x-r} y={y-r} width={r*2} height={r*2} fill="white" cursor="move"/>:
                <g key={part}><line x1={p.anchor[0]} y1={p.anchor[1]} x2={x} y2={y} pointerEvents="none"/>
                  <circle data-point={marker} cx={x} cy={y} r={r*.85} fill="#13b79e" cursor="crosshair"/></g>
            })}
          </g>)}
        </g>)}
      </g>
    </g>
    {multi&&!boardEdit&&studio&&<BoardLabels boxes={boardBoxes} names={doc.artboards.map(b=>b.name)}
      x={tx} y={ty} z={scale} active={board} activate={activate} place={placeBoards} drag={boardDrag} move={setBoardDrag}/>}
    {!preview&&!boardEdit&&<GuideLines left={tx+left*scale} top={ty-top*scale} width={size[0]} height={size[1]} z={scale} grid={grid}/>}
    {!preview&&doc.format==='lingxi.vector'&&doc.artboards.map((b,i)=>{
      const edit=i===board?boardEdit:undefined
      const id=edit?edit.cover:b.cover
      return id&&positions[i]&&<CoverFrame key={i} id={id} box={edit?.box??positions[i]} x={tx} y={ty} z={scale}/>
    })}
    {boardEdit&&<BoardFrame edit={boardEdit} x={tx} y={ty} z={scale}/>}
  </svg>
}
