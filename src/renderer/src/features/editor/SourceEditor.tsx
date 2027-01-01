import {AiTool,sourcePlace} from './AiTool'
import {SettingsItem,openSettings} from './ModelSettings'
import {keyLabel,boardDefaults} from './editorKeys'
import {Review} from './Review'
import {selectionMask,curveRegion,type Selection as PixelSelection} from './SourcePick'
import {pathData as pathString} from './sourceModel'
import {Mixing,Sides,GroupEdge} from './PaintControls'
import {currentFont} from './machineFonts'
import {Lab,flatten} from './DrawingLab'
import {SplitGrid} from './SplitGridDialog'
import {pathRect,splitLayer,splitVector} from './splitGrid'
import {fromLayers,fromVector,appendDrawing} from './drawingBridge'
import {fileData,loadImage} from './model'
import {GridTools} from './QuickGrid'
import {SystemFont,InkPair} from './SystemFont'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { CloseOutlined, DragOutlined, EditOutlined, ExpandOutlined, EyeInvisibleOutlined, EyeOutlined,
  FolderOpenOutlined, FontSizeOutlined, HomeOutlined, LockOutlined, MinusOutlined, PlusOutlined, RedoOutlined,
  AimOutlined,BorderOutlined,HighlightOutlined,LineOutlined,NodeIndexOutlined,ZoomInOutlined,
  UnlockOutlined,BorderLeftOutlined,BorderRightOutlined,BorderVerticleOutlined,VerticalAlignTopOutlined,VerticalAlignMiddleOutlined,VerticalAlignBottomOutlined,
  SaveOutlined, SelectOutlined, UndoOutlined } from '@ant-design/icons'
import type { EditorEdit, EditorSessionView } from '@shared/designEditor'
import { CH } from '@shared/types'
import {useUnsaved} from './Unsaved'
import ArrangeDialog from './ArrangeDialog'
import {owners,vectorBoxes,type Grid} from './boardLayout'
import {useCovers,toggleCovers} from './CoverOverlay'
import BoardDialog from './BoardDialog'
import {BoardTransform,validBoard,type BoardEdit} from './BoardEdit'
import type {Box} from './model'
import InlineType,{type TypeDraft} from './InlineType'
import { exportStage } from './exportStage'
import { api } from '@/api'
import logo from '../../../../../build/icon.png'
import { useSourcePreview } from './useSourcePreview'
import SourceStage, { type Tool } from './SourceStage'
import { bounds,canCopy,movable,toRgb,union,identity,compose,mapCurves,type Bounds } from './geometry'
import { changeCurve,curves,isVector,label,paint,psColor,textOf,tree } from './sourceModel'

const tools = [
  ['选择',SelectOutlined,'V','拖动框选 · Shift 加选 · Alt 拖动复制'],
  ['锚点',EditOutlined,'A','拖动锚点和方向手柄'],
  ['文字',FontSizeOutlined,'T','单击添加文字或编辑文字层'],
  ['平移',DragOutlined,'H','按住空格临时平移'],
  ['快速选择',SelectOutlined,'W','拖动增加选区 · 按住 Alt 减去 · Shift 精细取样'],
  ['矩形选框',SelectOutlined,'M','拖出选区 · Shift 正方形 · Ctrl+J 通过拷贝的图层'],
  ['矩形',BorderOutlined,'M','Shift 正方形 · Alt 从中心绘制'],
  ['椭圆',BorderOutlined,'L','Shift 正圆 · Alt 从中心绘制'],
  ['钢笔',NodeIndexOutlined,'P','单击落点，拖出曲线 · 点击起点闭合 · Enter 完成'],
  ['直线',LineOutlined,'\\','Shift 限制为 45° 倍数'],
  ['画笔',HighlightOutlined,'B','按住左键绘制 · [ ] 调整宽度'],
  ['吸管',AimOutlined,'I','取样文字或形状的颜色'],
  ['变换',ExpandOutlined,'Ctrl+T','拖动形状控制点缩放 · 拖顶部圆点旋转'],
  ['缩放',ZoomInOutlined,'Z','点击放大 · Alt 点击缩小']
] as const
const alignments=[
  ['左对齐',BorderLeftOutlined],['水平居中',BorderVerticleOutlined],['右对齐',BorderRightOutlined],
  ['顶对齐',VerticalAlignTopOutlined],['垂直居中',VerticalAlignMiddleOutlined],['底对齐',VerticalAlignBottomOutlined]
] as const
const service=api.designEditor
type Guard=(fn:()=>void)=>void

export default function SourceEditor({aiProject,initial,name,open,exit,project,blocked,versions,dropSource,create}:{
  aiProject?:string;initial:EditorSessionView;name:string;open:()=>void;exit:()=>void;project?:string;blocked:boolean
  dropSource?:(file:File)=>void
  create?:(w:number,h:number,vector:boolean,name:string,count:number,cover?:string)=>void
  versions?:(guard:Guard)=>ReactNode
}){
  const [view,setView]=useState(initial)
  const latest=useRef(initial)
  const saved=useRef(initial.revision)
  const queue=useRef(Promise.resolve())
  const [selection,setSelection]=useState<string[]>([])
  const [ink,setInk]=useState('#187380')
  const [lineWidth,setLineWidth]=useState(4)
  const [space,setSpace]=useState(false)
  function setActive(id:string){setSelection(id?[id]:[])}
  const studio=!!dropSource
  const [tool,setTool]=useState<Tool>('选择')
  const [boardBox,setBoardBox]=useState<Box>()
  const [draftCover,setCover]=useState<string>()
  const coversVisible=useCovers()
  const [arranging,setArranging]=useState(false)
  const [grid,setGrid]=useState<Grid>()
  const [boardShift,setBoardShift]=useState({x:0,y:0})
  const [adding,setAdding]=useState(false)
  const [boardRatio,setBoardRatio]=useState(false)
  const [board,setBoard]=useState(0)
  const fit=useRef(1)
  const [zoom,setZoom]=useState(0)
  const [original,setOriginal]=useState(!!initial.preview&&(!studio||!!initial.previewOnly||
    !(initial.document.format==='lingxi.vector'?initial.document.nodes:initial.document.layers).some(i=>i.visible&&movable(i))))
  const [panels,setPanels]=useState(true)
  const [newSize,setNewSize]=useState<number[]>()
  const [typing,setTyping]=useState<TypeDraft>()
  const [outline,setOutline]=useState(false)
  const [showBox,setShowBox]=useState(true)
  const [autoSelect,setAutoSelect]=useState(true)
  const [region,setRegion]=useState<PixelSelection>()
  const [matrix,setMatrix]=useState<number[]>()
  const [menu,setMenu]=useState('')
  const repeat=useRef<((id:string)=>EditorEdit)|number[]|null>(null)
  const [previewPage,setPreviewPage]=useState(0)
  const {frame,pages,error:previewError}=useSourcePreview(initial.preview,previewPage)
  const preview=!!(original&&initial.preview&&(!previewError||initial.previewOnly))
  function switchMode(show:boolean){
    setOriginal(show);setOutline(false);setRegion(undefined);setMatrix(undefined)
    setActive('')
    setZoom(0)
    setTool('选择')
  }
  const [tab,setTab]=useState(0)
  const [notice,message]=useState('')
  const [changed,setChanged]=useState(false)
  const [draft,setDraft]=useState(false)
  const {ask,dialog}=useUnsaved(changed||draft||!!matrix||!!typing||!!boardBox,name)
  const text=useRef<HTMLTextAreaElement>(null)
  const doc=view.document
  const vector=doc.format==='lingxi.vector'?doc:null
  const currentBoard=vector?.artboards[board]
  const [bx,by,br,bb]=currentBoard?.rect??[0,0,0,0]
  const boxes=useMemo(()=>vector?vectorBoxes(vector):[],[vector])
  const assigned=useMemo(()=>vector?owners(vector,boxes):new Map<string,number>(),[vector,boxes])
  function placeBoards(next:Box[],index:number,shift?:{x:number;y:number}){
    if(!vector)return
    edit({type:'layout',id:'',board:index,owners:vector.nodes.map(n=>assigned.get(n.id)??-1),
      boxes:next.map((b,i)=>({...b,...(i===index&&shift?{cover:draftCover??null}:{}),dx:i===index&&shift?shift.x:b.x-boxes[i].x,dy:i===index&&shift?shift.y:b.y-boxes[i].y}))})
  }
  function resizeBoard(){
    if(!currentBoard||preview||matrix)return
    setTool('选择');setActive('');setPanels(true);setTab(0);setZoom(0)
    setCover(currentBoard.cover);setBoardBox(boxes[board]);setBoardShift({x:0,y:0})
  }
  function finishBoard(apply:boolean){
    if(apply&&boardEdit&&currentBoard){
      if(!validBoard(boardEdit))return
      const {x,y,w,h}=boardEdit.box
      if(x!==bx||y!==-by||w!==br-bx||h!==by-bb||boardShift.x||boardShift.y||draftCover!==currentBoard.cover)
        placeBoards(boxes.map((b,i)=>i===board?boardEdit.box:b),board,boardShift)
    }
    setBoardBox(undefined)
  }
  const boardEdit:BoardEdit|undefined=boardBox?{cover:draftCover,setCover,box:boardBox,unit:'pt',shift:boardShift,update:(next,moving)=>{
    if(moving)setBoardShift({x:boardShift.x+next.x-boardBox.x,y:boardShift.y+next.y-boardBox.y})
    setBoardBox(next)
  },ratio:boardRatio,lock:setBoardRatio,finish:finishBoard}:undefined
  const [hoverFont,setHoverFont]=useState<string>()
  const originalItems=doc.format==='lingxi.vector'?doc.nodes:doc.layers
  const items=hoverFont?originalItems.map(i=>i.id!==selection.at(-1)?i:i.type==='text'?{...i,font:hoverFont,runs:i.runs?.map(r=>({...r,font:hoverFont}))}:i.type==='pixels'&&i.text?{...i,text:{...i.text,style:{...i.text.style,font:{name:hoverFont}},styleRuns:i.text.styleRuns?.map(r=>({...r,style:{...r.style,font:{name:hoverFont}}}))}}:i):originalItems
  const model=useMemo(()=>tree(items),[items])
  const ids=selection.filter(id=>!model.locked.has(id)&&items.some(i=>i.id===id))
  useEffect(()=>{if(selection.some(id=>model.locked.has(id)))setSelection(prev=>prev.filter(id=>!model.locked.has(id)))},[selection,model])
  const active=ids.at(-1)??''
  const chosen=items.filter(i=>ids.includes(i.id))
  const multi=ids.length>1
  const allowed=tools.filter(([name],i)=>(studio||vector||i<4||['快速选择','钢笔','变换','矩形选框'].includes(name))&&(vector?!['快速选择','矩形选框'].includes(name):!['直线','画笔'].includes(name)))
  function shortcut(name:Tool,defaultKey:string){
    if(name==='变换'&&vector)return 'E'
    if(!vector&&name==='矩形')return 'U'
    if(!vector&&name==='椭圆')return 'Shift+U'
    return defaultKey
  }
  function selectMany(next:string[]){
    const filtered=next.filter(id=>items.some(i=>i.id===id&&i.visible&&movable(i)&&!model.locked.has(id)))
    if(filtered.length>512){message('一次最多选择 512 个对象');return}
    setSelection(filtered);setTab(0)
  }
  function batch(edits:EditorEdit[]){
    if(edits.length)edit(edits.length===1?edits[0]:{type:'batch',id:'',edits})
  }
  function align(index:number){
    const nodes=Array.from(document.querySelectorAll<SVGGElement>('.lx-source-stage [data-source]'))
    const boxes=chosen.map(i=>{
      const node=nodes.find(n=>n.dataset.source===i.id)
      return node&&bounds(node,i)
    })
    if(boxes.some(b=>!b))return
    const [x,y,r,b]=vector?vector.artboards[board].rect:[0,0,doc.format==='lingxi.raster'?doc.width:0,doc.format==='lingxi.raster'?-doc.height:0]
    const target=multi?union(boxes.map(v=>v!)):{x,y:-y,width:r-x,height:y-b}
    batch(chosen.map((i,n)=>{
      const box=boxes[n]!,k=(index%3)/2
      return {type:'move',id:i.id,dx:index<3?target.x-box.x+(target.width-box.width)*k:0,dy:index>=3?target.y-box.y+(target.height-box.height)*k:0}
    }))
  }
  function choose(next:Tool){
    if(next==='快速选择'&&doc.format==='lingxi.raster'&&(!item||item.type!=='pixels'||!item.pixels)){
      const target=doc.layers.find(n=>n.pixels&&n.visible&&!model.locked.has(n.id))
      if(target)setActive(target.id)
    }
    if(preview&&next!=='平移'&&next!=='缩放')return
    if(next==='变换'){
      if(region&&(multi||item?.type!=='pixels'||item.vectorMask||item.placement||item.text)){message('请选择未变换且没有矢量蒙版的像素层');return}
      if(multi||!item||disabled||!item.visible||!(item.type==='path'||(item.type==='pixels'&&!item.documentPath))){
        message(vector?'请选择一个可编辑路径':'请选择一个可见的像素、形状或文字层');return
      }
      if(!vector)setMatrix(identity)
    }
    if(!['选择','平移','缩放','矩形选框'].includes(next)&&multi)setActive(active)
    message('');setTool(next);setTab(0)
    if(!studio&&next==='文字'&&content!==undefined)focus()
  }
  const item=items.find(i=>i.id===active)
  const disabled=model.locked.has(active)
  const paths=item?curves(item):[]
  const content=item&&textOf(item)
  const siblings=item?model.children.get(item.parentId)??[]:[]
  const position=item?siblings.indexOf(item):-1
  const font=item?.type==='text'?item.font:item?.type==='pixels'?item.text?.style?.font?.name??item.text?.styleRuns?.[0]?.style.font?.name:undefined
  const copyable=chosen.length>0&&chosen.every(i=>canCopy(i)&&!model.locked.has(i.id))
  const duplicate=()=>{
    if(!vector&&region){
      if(multi||!item){message('请先选择一个像素图层');return}
      edit({type:'selection-copy',id:active,mask:selectionMask(region),rect:[region.x,region.y,region.width,region.height]})
    }else if(copyable)batch(ids.map(id=>({type:'duplicate',id,dx:0,dy:0})))
  }
  const remove=()=>batch(ids.map(id=>({type:'delete',id})))
  const stroke=item?.type==='path'?item.appearance.stroke:undefined
  function exchangeInk(){
    if(item?.type==='path'&&!disabled&&!preview&&!typing&&!matrix)edit({type:'exchange',id:item.id})
  }
  function transform(sx:number,sy:number,degrees=0){edit({type:'transform',id:active,sx,sy,degrees})}
  const size=item?.type==='text'?item.size:item?.type==='pixels'?item.text?.style?.fontSize??item.text?.styleRuns?.[0]?.style.fontSize:undefined
  const color=item&&(item.type==='path'||item.type==='text'?paint(item.appearance.fill):
    !isVector(item)&&item.vectorFill?.type==='color'?psColor(item.vectorFill.color):
    !isVector(item)&&item.text?psColor(item.text.style?.fillColor??item.text.styleRuns?.[0]?.style.fillColor):undefined)
  const suffix=vector?'.lxvt':'.lxpx'
  function finishTransform(commit:boolean){
    if(region&&matrix&&!vector){
      if(commit&&matrix.some((v,i)=>v!==identity[i]))edit({type:'selection-copy',id:active,mask:selectionMask(region),rect:[region.x,region.y,region.width,region.height],matrix})
      setMatrix(undefined);setTool('选择');return
    }
    if(commit&&matrix&&matrix.some((n,i)=>n!==identity[i])&&item?.type==='pixels'){
      if(item.vectorFill&&paths.length&&!item.placement)edit(changeCurve(item,mapCurves(paths,matrix)))
      else edit({type:'matrix',id:active,matrix:compose(matrix,item.placement??identity)})
    }
    setMatrix(undefined);setTool('选择')
  }
  function repeatGrip(m:number[]){
    repeat.current=m
  }
  function repeatLast(){
    if(!repeat.current||!copyable){message('先移动、拖动复制或变换对象，再使用再次变换');return}
    const last=repeat.current
    if(typeof last==='function')batch(ids.map(last))
    else if(item?.type==='path'&&!multi)edit(changeCurve(item,mapCurves(paths,last)))
    else message('请选择一个路径以再次变换')
  }
  function enqueue(action:(v:EditorSessionView)=>Promise<void>,propagate=false){
    const job=queue.current.then(()=>action(latest.current))
    queue.current=job.catch(e=>message(e instanceof Error?e.message:String(e)))
    return propagate?job:queue.current
  }
  function edit(change:EditorEdit|'undo'|'redo',propagate=false){
    if(typeof change!=='string'&&change.type==='insert'&&change.kind==='text')change={...change,font:change.font||currentFont()}
    if(preview||initial.previewOnly)return
    return enqueue(async v=>{
      const r=typeof change==='string'?await service.history(v.sessionId,v.revision,change==='redo'):
        await service.edit(v.sessionId,v.revision,change)
      if(!r.ok||!r.data)throw new Error(r.error||'修改失败')
      if(typeof change!=='string'){
        if(change.type==='clipboard'){
          if(!change.cut){message('已复制 '+change.ids.length+' 个对象');return}
          setActive('')
        }
        const ops=change.type==='batch'?change.edits:[change]
        const d=r.data.document
        const after=d.format==='lingxi.vector'?d.nodes:d.layers
        const first=ops[0]
        if(vector&&(first.type==='move'||first.type==='duplicate')){
          const {type,dx=0,dy=0}=first
          if(dx||dy)repeat.current=id=>({type,id,dx,dy})
        }else if(vector&&first.type==='transform')repeat.current=id=>({...first,id})
        if(change.type==='selection-copy')setRegion(undefined)
        if(ops[0].type==='duplicate'||ops[0].type==='ai-pixels'||change.type==='selection-copy'||change.type==='insert'||change.type==='draw'||change.type==='paste'){
          const before=v.document.format==='lingxi.vector'?v.document.nodes:v.document.layers
          const next=after.slice(change.type==='paste'?before.length:-ops.length).map(i=>i.id)
          setSelection(next);setTab(0)
          if(change.type!=='draw')setTool('选择')
          if(change.type==='insert'&&change.at&&!change.text)requestAnimationFrame(()=>focus())
        }else if(ops[0].type==='delete')setActive('')
      }
      const result=r.data.document
      if(result.format==='lingxi.vector'&&v.document.format==='lingxi.vector'){
        const count=result.artboards.length
        const previous=v.document.artboards
        const changedBoard=result.artboards.findIndex((b,i)=>b.rect.some((n,j)=>n!==previous[i]?.rect[j]))
        if(count!==v.document.artboards.length||changedBoard>=0){
          setBoard(typeof change!=='string'&&change.type==='layout'?change.board:changedBoard>=0?changedBoard:Math.min(board,count-1))
          setTool('选择');setActive('');setZoom(0)
        }
      }
      latest.current=r.data
      setView(r.data)
      setChanged(true)
      message('')
    },propagate)
  }
  function exportPng(){
    enqueue(async ()=>{
      await new Promise(resolve=>requestAnimationFrame(resolve))
      const bytes=await exportStage(currentBoard?.cover,vector?.precision?.unit==='px')
      const r=await api.artboard.save(name.replace(/\.[^.]+$/,'')+' 画板','png',bytes)
      if(!r.ok)throw new Error(r.error||'导出失败')
      if(r.data)message('已导出 PNG')
    })
  }
  function save(){
    if(initial.previewOnly||preview){message('原稿预览为只读，请切换至可编辑图层');return}
    enqueue(async v=>{
      const r=await service.save(v.sessionId,v.revision)
      if(!r.ok)throw new Error(r.error||'另存失败')
      if(r.data){
        saved.current=v.revision
        setChanged(false)
        message('已另存至 '+r.data.path)
      }
    })
  }
  const guard:Guard=fn=>enqueue(async v=>{
    if(matrix){message('请先应用或取消自由变换');return}
    if(v.revision!==saved.current||draft||typing)ask(fn)
    else fn()
  })
  function focus(){
    setTab(0);setPanels(true)
    requestAnimationFrame(()=>{text.current?.focus();text.current?.select()})
  }
  function selectAll(){
    if(!vector){setRegion({x:0,y:0,width:doc.format==='lingxi.raster'?doc.width:0,height:doc.format==='lingxi.raster'?doc.height:0});return}
    setTool('选择')
    const visible=new Set(Array.from(document.querySelectorAll<SVGGElement>('.lx-source-stage [data-source]'),n=>n.dataset.source))
    selectMany(items.filter(i=>visible.has(i.id)).map(i=>i.id))
  }
  function stack(front:boolean,absolute:boolean){
    if(!item||multi)return
    const other=siblings[position+(front?1:-1)]
    if(absolute)edit({type:'arrange',id:active,front})
    else if(other)edit({type:'swap',id:active,sibling:other.id})
  }
  const parent=items.find(i=>i.id===item?.parentId)
  const group=item?.type==='group'?item:parent?.type==='group'?parent:undefined
  function toggleGroup(undo:boolean){
    if(undo&&group)edit({type:'ungroup',id:group.id})
    else if(!undo&&multi&&copyable)edit({type:'group',id:'',ids})
    else message(undo?'请先选择组或组内对象':'请选择同级的多个对象')
  }
  function visibility(lock:boolean,restore:boolean){
    const list=restore?items.filter(i=>lock?isVector(i)&&i.locked:!i.visible):chosen
    batch(list.map(({id}):EditorEdit=>lock?{type:'lock',id,locked:!restore}:{type:'layer',id,visible:restore}))
    if(!restore)setActive('')
  }
  function pasteRelative(behind:boolean){
    edit({type:'paste',id:'',inPlace:true,relativeTo:active||undefined,behind})
  }
  type Action=[string,string,()=>void,boolean?]
  const menus:Record<string,Action[]>={
    文件:[['新建…','Ctrl+N',()=>setNewSize(boardDefaults()),!create],['打开…','Ctrl+O',()=>guard(open)],['另存为…','Ctrl+Shift+S',save,preview],['导出 PNG…','Ctrl+Alt+Shift+W',exportPng],['关闭文档','Ctrl+W',()=>guard(exit)]],
    编辑:[['撤销','Ctrl+Z',()=>edit('undo'),!view.canUndo],['重做','Ctrl+Shift+Z',()=>edit('redo'),!view.canRedo],
      ['剪切','Ctrl+X',()=>edit({type:'clipboard',id:'',ids,cut:true}),!copyable||!!region],
      ['复制','Ctrl+C',()=>edit({type:'clipboard',id:'',ids,cut:false}),!copyable||!!region],
      ['粘贴','Ctrl+V',()=>edit({type:'paste',id:'',inPlace:!vector})],
      ...(vector?([['贴在前面','Ctrl+F',()=>pasteRelative(false)],['贴在后面','Ctrl+B',()=>pasteRelative(true)],
        ['贴在原位','Ctrl+Shift+V',()=>edit({type:'paste',id:'',inPlace:true})]] as Action[]):([['自由变换','Ctrl+T',()=>choose('变换'),!active||multi]] as Action[]))],
    [vector?'对象':'图层']:[
      ...(vector?([['新建画板','',()=>setAdding(true)],['调整画板尺寸','Shift+O',resizeBoard],['自动排布画板','',()=>setArranging(true),boxes.length<2]] as Action[]):[]),
      vector?['再次变换','Ctrl+D',repeatLast,!active]:['通过拷贝的图层','Ctrl+J',duplicate,!copyable],
      ['编组','Ctrl+G',()=>toggleGroup(false),!multi],['取消编组','Ctrl+Shift+G',()=>toggleGroup(true),!group],
      ['置于顶层','Ctrl+Shift+]',()=>stack(true,true),!active||multi],['上移一层','Ctrl+]',()=>stack(true,false),!active||multi],
      ['下移一层','Ctrl+[',()=>stack(false,false),!active||multi],['置于底层','Ctrl+Shift+[',()=>stack(false,true),!active||multi],
      ...(vector?([['锁定所选对象','Ctrl+2',()=>visibility(true,false),!active],['全部解锁','Ctrl+Alt+2',()=>visibility(true,true)],
        ['隐藏所选对象','Ctrl+3',()=>visibility(false,false),!active],['显示全部','Ctrl+Alt+3',()=>visibility(false,true)]] as Action[]):[])],
    选择:[['全部','Ctrl+A',selectAll],['取消选择',vector?'Ctrl+Shift+A':'Ctrl+D',()=>vector?setActive(''):setRegion(undefined)]],
    视图:[[coversVisible?'隐藏封面版心框':'显示封面版心框','',toggleCovers],['适合画板','Ctrl+0',()=>setZoom(0)],['实际大小','Ctrl+1',()=>setZoom(1)],
      ...(vector?([[outline?'预览':'轮廓','Ctrl+Y',()=>setOutline(!outline)],
        [showBox?'隐藏定界框':'显示定界框','Ctrl+Shift+B',()=>setShowBox(!showBox)]] as Action[]):[])],
    帮助:[['自定义快捷键','F1',()=>openSettings('快捷键')]],
    窗口:[[panels?'隐藏面板':'显示面板','Tab',()=>setPanels(!panels)],['图层','F7',()=>{setPanels(true);setTab(0)}]]
  }
  function execute(action:Action){
    setMenu('')
    if(!action[3])action[2]()
  }
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      if(blocked||e.isComposing||e.defaultPrevented)return
      const k=e.key.toLowerCase()
      if(e.ctrlKey&&e.key==='Enter'&&doc.format==='lingxi.raster'&&tool!=='钢笔'&&paths.length){
        try{
          e.preventDefault();setRegion(curveRegion(paths.map(pathString).join(' '),doc,region,e.altKey))
          const target=doc.layers.find(l=>l.pixels&&l.visible&&!model.locked.has(l.id)&&!l.vectorMask)
          if(target)setActive(target.id)
          setTool('快速选择')
        }catch(err){message((err as Error).message)}
        return
      }
      if(k==='x'&&e.shiftKey&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!(e.target instanceof HTMLElement&&e.target.closest('input,textarea,select,[contenteditable=true]'))){e.preventDefault();exchangeInk();return}
      const input=e.target instanceof HTMLElement&&e.target.matches('input,textarea,select')
      const ctrl=e.ctrlKey||e.metaKey
      if(arranging){if(k==='escape')setArranging(false);return}
      if(adding){if(k==='escape')setAdding(false);return}
      if(boardEdit){
        if(input&&ctrl&&['a','v','c','x'].includes(k))return
        if(k==='enter'||k==='escape'){e.preventDefault();finishBoard(k==='enter')}
        else if(ctrl)e.preventDefault()
        return
      }
      if(newSize){if(k==='escape')setNewSize(undefined);return}
      if(matrix){
        if(k==='enter'||k==='escape')finishTransform(k==='enter')
        else if(k.startsWith('arrow')){
          const s=e.shiftKey?10:1
          setMatrix(compose([1,0,0,1,k==='arrowleft'?-s:k==='arrowright'?s:0,k==='arrowup'?-s:k==='arrowdown'?s:0],matrix))
        }else if(e.code==='Space')setSpace(true)
        e.preventDefault();return
      }
      if(k==='escape'){
        if(menu){setMenu('');return}
        if(input){(e.target as HTMLElement).blur();return}
        if(tool==='选择'&&vector)setActive('')
        setTool('选择');return
      }
      if(dialog)return
      if(input){
        if(!ctrl||!['o','s','w'].includes(k))return
        ;(e.target as HTMLElement).blur()
      }
      const key=e.code==='BracketLeft'?'[':e.code==='BracketRight'?']':k
      const combo=(ctrl?'ctrl+':'')+(e.altKey?'alt+':'')+(e.shiftKey?'shift+':'')+key
      const action=Object.entries(menus).filter(([section])=>studio&&(!preview||['文件','视图','窗口'].includes(section)))
        .flatMap(([,list])=>list).find(a=>a[1].toLowerCase()===combo)
      if(action)execute(action)
      else if(ctrl){
        if(k==='s')save()
        else if(k==='o')guard(open)
        else if(k==='+'||k==='='||k==='-')setZoom(Math.min(80,Math.max(.001,fit.current*(k==='-'?.8:1.25))))
        else if(!studio&&(k==='z'||k==='y'))edit(k==='y'||e.shiftKey?'redo':'undo')
        else if(!studio&&vector&&k==='g')toggleGroup(e.shiftKey)
        else if(!studio&&k==='t')choose('变换')
        else if(!studio&&k==='j'&&region)duplicate()
        else if(!studio&&k==='d')setRegion(undefined)
        else if(!studio&&k==='0')setZoom(0)
        else if(!studio&&k==='1')setZoom(1)
        else return
      }else if(e.code==='Space')setSpace(true)
      else if(studio&&k.startsWith('arrow')&&active&&chosen.every(movable)){
        const step=e.shiftKey?10:1
        const dx=k==='arrowleft'?-step:k==='arrowright'?step:0,dy=k==='arrowup'?-step:k==='arrowdown'?step:0
        if(region)setRegion({...region,x:region.x+dx,y:region.y+dy})
        else batch(ids.map(id=>({type:e.altKey?'duplicate':'move',id,dx,dy})))
      }else if((studio||vector)&&active&&(k==='delete'||k==='backspace')){
        if(region)message('按 Ctrl+D 取消选区后才能删除整层')
        else remove()
      }else if(k==='enter'&&tool==='变换')setTool('选择')
      else if(studio&&(k==='['||k===']'))setLineWidth(v=>Math.min(512,Math.max(1,v+(k==='['?-1:1))))
      else if(studio&&!vector&&k==='u')choose(e.shiftKey?(tool==='矩形'?'椭圆':'矩形'):'矩形')
      else{
        const target=allowed.find(t=>shortcut(t[0],t[2]).toLowerCase()===k)
        if(!target)return
        choose(target[0])
      }
      e.preventDefault()
    }
    const up=(e:KeyboardEvent)=>{if(e.code==='Space')setSpace(false)}
    const blur=()=>setSpace(false)
    window.addEventListener('keyup',up)
    window.addEventListener('blur',blur)
    window.addEventListener('keydown',key)
    return ()=>{window.removeEventListener('keyup',up);window.removeEventListener('blur',blur);window.removeEventListener('keydown',key)}
  })
  function layers(parent='',depth=0):ReactNode{
    return model.children.get(parent)?.slice().reverse().map(i=><div key={i.id}>
      <div className={'lx-layer'+(ids.includes(i.id)?' current':'')} style={{paddingLeft:Math.min(depth,6)*12}}>
        <button title={i.visible?'隐藏':'显示'} disabled={!!preview||model.locked.has(i.id)}
          onClick={()=>edit({type:'layer',id:i.id,visible:!i.visible})}>{i.visible?<EyeOutlined/>:<EyeInvisibleOutlined/>}</button>
        <button title={i.name} disabled={model.locked.has(i.id)} onClick={e=>{if(preview)switchMode(false)
            if(studio&&!vector&&e.shiftKey&&item&&i.parentId===item.parentId){
              const n=siblings.indexOf(i)
              selectMany(siblings.slice(Math.min(position,n),Math.max(position,n)+1).map(o=>o.id));setTool('选择');return
            }
            if((e.shiftKey||e.ctrlKey||e.metaKey)&&movable(i)){selectMany(ids.includes(i.id)?ids.filter(id=>id!==i.id):[...ids,i.id]);setTool('选择');return}
            setActive(i.id);setTool('选择');if(i.type==='pixels'&&i.documentPath)setTool('锚点')}}
          onDoubleClick={()=>{if(textOf(i)!==undefined)focus();else if(curves(i).length)setTool('锚点')}}>
          {i.name||textOf(i)||label(i)}</button>
        {!preview?<button aria-label={i.locked?'解锁图层':'锁定图层'} aria-pressed={!!i.locked} title={i.locked?'解锁':'锁定'} disabled={model.locked.has(i.parentId)}
          onClick={()=>edit({type:'lock',id:i.id,locked:!i.locked})}>{model.locked.has(i.id)?<LockOutlined/>:<UnlockOutlined/>}</button>:
          model.locked.has(i.id)&&<LockOutlined/>}<small>{label(i)}</small>
      </div>
      {layers(i.id,depth+1)}
    </div>)
  }
  const opacity=item&&Math.round((isVector(item)?item.appearance.opacity:item.opacity)*100)
  const select=(id:string)=>{setActive(id);if(id)setTab(0)}
  return <main className={'lx lx-source'+(panels?'':' lx-hide')+(outline&&!preview?' lx-outline':'')+(matrix?' lx-transforming':'')+(boardEdit?' lx-board-edit':'')}
    onPointerDown={e=>{if(!(e.target as Element).closest('.lx-menu'))setMenu('')}} onDragOver={e=>e.preventDefault()} onDrop={e=>{
    e.preventDefault()
    const f=e.dataTransfer.files[0]
    if(vector&&f&&!preview&&!blocked&&!matrix&&!boardEdit&&(e.target as Element).closest('.lx-source-stage')){
      const images=Array.from(e.dataTransfer.files).filter(i=>/^image\/(png|jpeg|gif|bmp|webp|avif)$/i.test(i.type))
      const ctm=(e.target as Element).closest('svg')?.querySelector('g')?.getScreenCTM()
      if(images.length&&ctm){
        const point=new DOMPoint(e.clientX,e.clientY).matrixTransform(ctm.inverse())
        void (async()=>{
          let next=vector
          const keys:string[]=[]
          for(const [i,file] of images.entries()){
            let src=await fileData(file)
            const bitmap=await loadImage(src)
            const w=bitmap.naturalWidth,h=bitmap.naturalHeight
            if(!/^image\/(png|jpeg)$/i.test(file.type)){
              const c=document.createElement('canvas')
              c.width=w;c.height=h;c.getContext('2d')!.drawImage(bitmap,0,0);src=c.toDataURL()
            }
            const result=appendDrawing(next,{name:file.name,marks:[],image:src,bounds:{x:point.x-w/2+16*i,y:point.y-h/2+16*i,w,h}})
            next={...next,nodes:result.op.nodes,images:result.op.images}
            keys.push(...result.ids)
          }
          if(latest.current.document!==doc)throw Error('画布已变化，请重新拖入素材')
          edit({type:'project-art',id:'',nodes:next.nodes,artboards:next.artboards,images:next.images??{}})
          setSelection(keys);setTool('选择')
        })().catch(e=>message(e.message))
        return
      }
    }
    if(f&&dropSource&&!blocked&&!boardEdit){(document.activeElement as HTMLElement)?.blur();guard(()=>dropSource(f))}
  }}>
    <header className="lx-top">
      <GridTools clear={vector?.precision?.lines.length?()=>edit({type:'project-art',id:'',nodes:vector.nodes,images:vector.images??{},artboards:vector.artboards,precision:{...vector.precision!,lines:[]}}):undefined}/>
      {vector&&!preview&&!matrix&&!boardEdit&&!initial.previewOnly&&<Review doc={vector} locked={model.locked}
        locate={keys=>{const index=assigned.get(keys[0]);if(index!==undefined)setBoard(index);setTool('选择');setSelection(keys);setTab(0)}}
        apply={nodes=>edit({type:'project-art',id:'',nodes,artboards:vector.artboards,images:vector.images??{}})}/>}
      <AiTool board={board} page={doc.format==='lingxi.vector'?{x:bx,y:-by,w:br-bx,h:by-bb}:{x:0,y:0,w:doc.width,h:doc.height}}
        vector={!!vector} items={items} item={item} title={name} fail={message} project={aiProject}
        region={region?{x:region.x,y:region.y,w:region.width,h:region.height,bits:region.bits}:undefined}
        disabled={!!blocked||!!boardEdit||!!matrix||!!preview||!!initial.previewOnly||!!typing}
        commit={async r=>{await sourcePlace(r,doc,board,op=>edit(op,true),setSelection);setRegion(undefined);setTool('选择')}}/>
      {vector&&<Lab vector disabled={!!blocked||!!boardEdit||!!matrix||!!preview||!!initial.previewOnly} seed={()=>fromVector(vector,board,ids)} commit={async r=>{
        const {op,ids:next}=appendDrawing(vector,r)
        await edit(op);setSelection(next);setTool('选择')
      }}/>}
      <img src={logo} alt="灵析"/><button title="主页" onClick={()=>guard(exit)}><HomeOutlined/></button>
      {boardEdit&&<span>画板工具　{boardEdit.box.w} × {boardEdit.box.h} pt</span>}
      {!studio&&<nav><div className="lx-menu"><button onClick={()=>setMenu(menu==='帮助'?'':'帮助')}>帮助</button>{menu==='帮助'&&<div className="lx-dropdown"><SettingsItem done={()=>setMenu('')}/></div>}</div></nav>}{studio&&!matrix&&!boardEdit&&<nav>{Object.entries(menus).map(([section,actions])=>
        <div className="lx-menu" key={section}>
          <button aria-expanded={menu===section} onClick={()=>setMenu(menu===section?'':section)}
            onMouseEnter={()=>{if(menu)setMenu(section)}}>{section}</button>
          {menu===section&&<div className="lx-dropdown" role="menu">{section==='帮助'&&<SettingsItem done={()=>setMenu('')}/>}{actions.map(a=>
            <button key={a[0]} disabled={a[3]||(preview&&!['文件','视图','窗口'].includes(section))} onClick={()=>execute(a)}>{a[0]}<small>{keyLabel(a[1])}</small></button>)}</div>}
        </div>)}</nav>}
      {matrix&&<div className="lx-mode lx-accept"><span>自由变换</span><button onClick={()=>finishTransform(false)}>取消 Esc</button>
        <button onClick={()=>finishTransform(true)}>应用 Enter</button></div>}
      <button className="lx-source-file" onClick={()=>guard(open)} title="Ctrl+O"><FolderOpenOutlined/> 打开源稿</button>
      <button className="lx-source-file" disabled={!!preview} onClick={save} title="Ctrl+S"><SaveOutlined/> 另存为 {suffix}</button>
      <button title="撤销" disabled={!!preview||!view.canUndo} onClick={()=>edit('undo')}><UndoOutlined/></button>
      <button title="重做" disabled={!!preview||!view.canRedo} onClick={()=>edit('redo')}><RedoOutlined/></button>
      <div className="lx-spacer"/>
      {initial.preview&&!initial.previewOnly&&<div className="lx-mode">
        <button aria-pressed={!!preview} onClick={()=>switchMode(true)}>原稿预览</button>
        <button aria-pressed={!preview} onClick={()=>switchMode(false)}>可编辑图层</button>
      </div>}
      <span className="lx-title" title={name}>{changed||draft?'● ':''}{name}</span>
      {preview&&pages>1&&<select aria-label="预览画板" value={previewPage} onChange={e=>{setZoom(0);setPreviewPage(+e.target.value)}}>
        {Array.from({length:pages},(_,n)=><option key={n} value={n}>画板 {n+1}</option>)}</select>}
      {!preview&&vector&&vector.artboards.length>1&&<select className="lx-board-switch" aria-label="切换画板" disabled={!!matrix||!!boardEdit} value={board} onChange={e=>{setZoom(0);setActive('');setBoard(+e.target.value)}}>
        {vector.artboards.map((b,i)=><option value={i} key={i}>{b.name||'画板 '+(i+1)}</option>)}</select>}
      <button title="缩小" onClick={()=>setZoom(Math.max(.001,fit.current/1.25))}><MinusOutlined/></button>
      <button title="适合画板" onClick={()=>setZoom(0)}>{zoom?+(zoom*100).toFixed(1)+'%':'适合画板'}</button>
      <button title="放大" onClick={()=>setZoom(Math.min(80,fit.current*1.25))}><PlusOutlined/></button>
      <div className="lx-controls">
        <button title="最小化" onClick={()=>void api.artboard.window('minimize')}><MinusOutlined/></button>
        <button title="最大化" onClick={()=>void api.artboard.window('maximize')}><ExpandOutlined/></button>
        <button title="关闭" onClick={()=>dropSource?void window.api.invoke(CH.artboardWindow,'close'):guard(exit)}><CloseOutlined/></button>
      </div>
    </header>
    <div className="lx-studio">
      <aside className="lx-tools"><div className="lx-grid">
        {allowed.map(([name,Icon,key,hint])=><button disabled={!!preview&&!['平移','缩放'].includes(name)} title={name+' ('+keyLabel(shortcut(name,key))+')　'+hint} key={name} aria-label={name} aria-pressed={tool===name}
          onClick={()=>choose(name)}><Icon className={name==='椭圆'?'lx-oval':''}/></button>)}
      </div>
      {!preview&&<input className="lx-ink" type="color" aria-label="绘制颜色" title="绘制颜色" value={ink} onChange={e=>setInk(e.target.value)}/>}
      <span>{space?'平移':tool==='选择'&&!vector?'移动':tool==='锚点'?'直接选择':tool==='矩形选框'?'选框':tool}</span></aside>
      {preview&&!frame?<section className="lx-preview-message">{previewError||'正在渲染原稿…'}</section>:
      <SourceStage boardEdit={boardEdit} key={preview?'preview-'+previewPage:'layers'}
        boardBoxes={boxes} assigned={assigned} activate={i=>{setActive('');setBoard(i)}} placeBoards={placeBoards}
        typeAt={setTyping} {...{studio,ink,lineWidth,ids,selectMany,space,autoSelect,matrix,setMatrix,region,setRegion,showBox,repeatGrip}} pick={hex=>{
          setInk(hex)
          if(!multi&&color&&!disabled)edit({type:'fill',id:active,paint:{model:'rgb',channels:toRgb(hex) as [number,number,number]}})
          setTool('选择')
        }} preview={preview?frame:undefined} view={view} items={model} selected={item} select={select} focus={focus} tool={tool}
        edit={edit} board={board} zoom={zoom} fit={fit} setZoom={setZoom} fail={message}/>}
      <aside className="lx-right" key={boardEdit?'board':'props'}>
        {boardEdit?<BoardTransform edit={boardEdit}/>:<>
        <div className="lx-tabs">{['属性','历史版本'].map((s,i)=>
          <button key={s} aria-pressed={tab===i} onClick={()=>setTab(i)}>{s}</button>)}</div>
        {initial.compatibility&&<div className="lx-source-warning">
          <strong>{preview?(frame?.thumbnail?'内嵌缩略图 · 只读':'原稿预览 · 只读'):'兼容编辑'}</strong>
          <p>{initial.previewOnly?'未能分离出可编辑图层。':preview?'显示文件保存时的画面。选择下方图层进入编辑。':'另存只包含能读取的对象，复杂效果可能缺失。'}</p>
          <details><summary>查看兼容性说明</summary>
            {previewError&&<p>{previewError}</p>}
            {initial.compatibility.map((s,i)=><p key={i}>{s}</p>)}</details>
        </div>}
        {!initial.compatibility&&view.sourceColorWarnings?.length?<details className="lx-source-warning" open><summary>兼容导入说明</summary>
          {view.sourceColorWarnings.map((s,i)=><p key={i}>{s}</p>)}</details>:null}
        {studio&&!preview&&tab===0&&<>
          {vector&&<div className="lx-options"><button onClick={()=>setAdding(true)}>＋ 新建画板</button>
            <button title="调整画板尺寸　Shift+O" onClick={resizeBoard}>调整画板尺寸</button>
            {boxes.length>1&&<button onClick={()=>setArranging(true)}>自动排布画板</button>}</div>}
          {!vector&&tool==='选择'&&<div className="lx-options"><label><input type="checkbox" checked={autoSelect}
            onChange={e=>setAutoSelect(e.target.checked)}/> 自动选择图层</label>
            <button disabled={!active||multi} onClick={()=>choose('变换')}>自由变换</button></div>}
          <small className="lx-hint">{allowed.find(t=>t[0]===tool)?.[3]}</small>
          {['画笔','直线','钢笔'].includes(tool)&&<label className="lx-channel">线宽
            <input type="range" min="1" max="128" value={lineWidth} onChange={e=>setLineWidth(+e.target.value)}/>{lineWidth} pt</label>}
          {chosen.length>0&&chosen.every(i=>movable(i)&&!model.locked.has(i.id))&&<div className="lx-row lx-alignment">
            {alignments.map(([title,Icon],index)=><button key={title} title={(multi?'所选对象':'画板')+' · '+title} onClick={()=>align(index)}><Icon/></button>)}
          </div>}
        </>}
        {dropSource&&tab===0&&<div className="lx-row">
          {!preview&&<button onClick={()=>edit({type:'insert',id:'',kind:'text',board})}>＋ 文字</button>}
          {!preview&&vector&&<button onClick={()=>edit({type:'insert',id:'',kind:'rect',board})}>＋ 矩形</button>}
          {!preview&&vector&&<button onClick={()=>edit({type:'insert',id:'',kind:'ellipse',board})}>＋ 椭圆</button>}
          <button disabled={!!preview&&!frame} title="导出当前画板显示内容　Ctrl+Alt+Shift+W" onClick={exportPng}>导出 PNG</button>
        </div>}
        <section className="lx-upper">
          {tab===1?(versions?.(guard)??<p>从项目文件库打开源稿后，可查看该文件的历史版本。</p>):
          preview?<p>滚轮缩放 · 拖动画面平移</p>:multi?<div className="lx-stack">
            <strong>已选择 {ids.length} 个对象</strong>
            <div className="lx-row"><button disabled={!copyable} onClick={duplicate}>复制</button>
              <button onClick={remove}>删除</button><button onClick={()=>setActive('')}>取消选择</button></div>
          </div>:item?<fieldset className="lx-stack" key={active} disabled={disabled}>
            {vector&&isVector(item)&&pathRect(item)&&!multi&&<SplitGrid unit="pt" rect={pathRect(item)!} apply={s=>{
              const {nodes,precision,ids:next}=splitVector(vector,item,s,board)
              const op={type:'project-art' as const,id:'' as const,nodes,images:vector.images??{},artboards:vector.artboards}
              edit({...op,precision})
              setSelection(next);setTool('选择')
            }}/>}
            {item.type==='path'&&!item.image&&!item.frameMask&&<InkPair fill={color||'none'} stroke={paint(item.appearance.stroke?.paint)} swap={exchangeInk}/>}
            <small>{label(item)}{disabled?' · 已锁定':''}</small>
            <input aria-label="名称" key={item.name} defaultValue={item.name} placeholder="对象名称"
              onChange={()=>setDraft(true)} onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur()}}
              onBlur={e=>{setDraft(false);if(e.target.value!==item.name)edit({type:'layer',id:active,name:e.target.value})}}/>
            {content!==undefined&&<>
              <SystemFont value={font} sample={content} preview={setHoverFont} apply={font=>edit({type:'font',id:active,font})}/>
              <textarea aria-label="文字内容" ref={text} key={'text-'+content} defaultValue={content} rows={4}
                onChange={()=>setDraft(true)} onKeyDown={e=>{if(e.ctrlKey&&e.key==='Enter')e.currentTarget.blur()}}
                onBlur={e=>{setDraft(false);if(e.target.value!==content.replace(/\r\n?/g,'\n'))edit({type:'text',id:active,text:e.target.value})}}/>
              <div className="lx-row">
                <label>字号 <input type="number" key={'size'+size} style={{width:'5em'}} defaultValue={size} min={0.1}
                  onChange={()=>setDraft(true)} onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur()}}
                  onBlur={e=>{setDraft(false);if(+e.target.value!==size)edit({type:'text-size',id:active,size:+e.target.value})}}/></label>
                <button title="Ctrl+Enter" onClick={()=>text.current?.blur()}>应用文字</button>
              </div>
            </>}
            {vector&&group&&!model.locked.has(group.id)&&<GroupEdge apply={(color,width)=>edit({type:'project-art',id:'',nodes:vector.nodes.map(n=>n.id===group.id?{...n,groupContour:width?{color,width}:undefined}:n),images:vector.images??{},artboards:vector.artboards})}/>}
            {vector&&isVector(item)&&<>
              {item.type==='path'&&item.closed&&!item.image&&<Sides value={item.appearance.finish?.side} change={side=>edit({type:'project-art',id:'',nodes:vector.nodes.map(n=>n.id===item.id?{...n,appearance:{...n.appearance,finish:{...n.appearance.finish,side}}}:n),images:vector.images??{},artboards:vector.artboards})}/>}
              <Mixing value={item.appearance.finish?.blend} change={blend=>edit({type:'project-art',id:'',nodes:vector.nodes.map(n=>n.id===item.id?{...n,appearance:{...n.appearance,finish:{...n.appearance.finish,blend}}}:n),images:vector.images??{},artboards:vector.artboards})}/>
            </>}
            {!isVector(item)&&<Mixing value={item.blendMode} change={v=>edit({type:'layer',id:item.id,blendMode:(v==='source-over'?'normal':v.replaceAll('-',' ')) as import('@shared/rasterDesign').RasterBlendMode})}/>}
            <label className="lx-channel">不透明度<input type="number" aria-label="不透明度" min={0} max={100}
              key={'o'+opacity} defaultValue={opacity} onChange={()=>setDraft(true)}
              onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur()}}
              onBlur={e=>{setDraft(false);const n=Math.max(0,Math.min(100,+e.target.value));e.target.value=String(n)
                if(n!==opacity)edit({type:'layer',id:active,opacity:n/100})}}/> %</label>
            <div className="lx-row">{[1,-1].map(step=>{
              const other=siblings[position+step]
              return <button key={step} disabled={!other||model.locked.has(other.id)||(item.type==='layer')!==(other.type==='layer')}
                onClick={()=>edit({type:'swap',id:active,sibling:other.id})}>{step===1?'上移一层':'下移一层'}</button>
            })}</div>
            {color&&<label className="lx-channel">填充
              <input type="color" value={color==='none'?'#000000':color}
                onChange={e=>{const hex=e.target.value;edit({type:'fill',id:active,paint:{model:'rgb',
                  channels:[parseInt(hex.slice(1,3),16),parseInt(hex.slice(3,5),16),parseInt(hex.slice(5),16)]}})}}/>
              {item.type==='path'&&<button onClick={()=>edit({type:'fill',id:active})}>无填充</button>}</label>}
            {item.type==='path'&&<>
              <label className="lx-channel">描边<input type="color" value={stroke?paint(stroke.paint):'#000000'}
                onChange={e=>edit({type:'stroke',id:active,width:stroke?.width||1,rgb:e.target.value.slice(1).match(/../g)!.map(x=>parseInt(x,16))})}/>
                <input type="number" aria-label="描边宽度" key={'stroke'+stroke?.width} min="0" max="4096" step="0.5" defaultValue={stroke?.width??0}
                  onChange={()=>setDraft(true)} onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur()}}
                  onBlur={e=>{setDraft(false);if(+e.target.value!==(stroke?.width??0))edit({type:'stroke',id:active,width:+e.target.value})}}/> pt</label>
              <div className="lx-row">
                <button onClick={()=>transform(-1,1)}>水平翻转</button>
                <button onClick={()=>transform(1,-1)}>垂直翻转</button>
                <button onClick={()=>transform(1,1,90)}>旋转 90°</button>
              </div>
              <div className="lx-row">
                <button onClick={()=>transform(0.8,0.8)}>缩小 20%</button>
                <button onClick={()=>transform(1.25,1.25)}>放大 25%</button>
              </div>
            </>}
            {!!paths.length&&<>
              <button aria-pressed={tool==='锚点'} onClick={()=>setTool(tool==='锚点'?'选择':'锚点')}>编辑路径 · {paths.reduce((n,c)=>n+c.points.length,0)} 个锚点</button>
              {paths.map((path,index)=><label key={index}><input type="checkbox" checked={path.closed}
                onChange={()=>edit(changeCurve(item,paths.map((p,i)=>i===index?{...p,closed:!p.closed}:p)))}/> 闭合路径 {index+1}</label>)}
            </>}
            {dropSource&&<div className="lx-row">
              {copyable&&<button title={vector?'原位复制':'Ctrl+J'} onClick={duplicate}>复制对象</button>}
              {!model.children.get(active)?.length&&<button title="Delete" onClick={()=>edit({type:'delete',id:active})}>删除对象</button>}
            </div>}
          </fieldset>:<p><small>从画布或图层中选择对象。双击文字可改写，选择路径后按 A 可拖动锚点与手柄。</small></p>}
        </section>
        <h4>图层　<small>{items.length}</small></h4>
        <section className="lx-source-layers">{layers()}</section>
        <p><small>屏幕预览 · 字体、颜色、复杂排版和蒙版可能有差异。调整层、智能对象与实时效果保留数据，未完整渲染。</small></p>

        </>}
      </aside>
    </div>
    <footer><span>{project||'本地源稿'}</span><span className="lx-info">{matrix?'自由变换 · Shift 切换比例 · Alt 从中心缩放':region?region.width+' × '+region.height+' px 选区':multi?ids.length+' 个对象':item?.name}　{changed||draft?'未保存':'原件保留'}</span><span>灵析编辑器　v0.1</span></footer>
    {arranging&&<ArrangeDialog boxes={boxes} unit="pt" initial={grid} cancel={()=>setArranging(false)}
      apply={(next,g)=>{setGrid(g);setArranging(false);placeBoards(next,board)}}/>}
    {adding&&vector&&<BoardDialog mode="add" initialCover={currentBoard?.cover} unit="pt" name={'画板 '+(vector.artboards.length+1)} w={br-bx} h={by-bb}
      cancel={()=>setAdding(false)} apply={(name,w,h,count,cover)=>{setAdding(false);edit({type:'artboard',id:'',board,add:true,count,cover,name,w,h,x:0,y:0})}}/>}
    {newSize&&create&&<BoardDialog mode="new" name="未命名画板" w={newSize[0]} h={newSize[1]}
      cancel={()=>setNewSize(undefined)}
      apply={(name,w,h,count,cover)=>{setNewSize(undefined);guard(()=>create(w,h,false,name,count,cover))}}
      vector={(w,h,count,name,cover)=>{setNewSize(undefined);guard(()=>create(w,h,true,name,count,cover))}}/>}
    {typing&&<InlineType draft={typing} close={()=>setTyping(undefined)}/>}
    {notice&&<button className="lx-notice" role="status" onClick={()=>message('')}>{notice}　×</button>}
    {dialog}
  </main>
}
