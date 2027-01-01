import {AiTool,bitmapCapture,bitmapPlace} from './AiTool'
import {SettingsItem,openSettings} from './ModelSettings'
import {keyLabel,boardDefaults} from './editorKeys'
import {Mixing,Sides,GroupEdge} from './PaintControls'
import {groupEdge,clip,lift,pathSelection,type Area} from './pixelArea'
import {SelectOutlined as AreaIcon,BgColorsOutlined as PaintIcon} from '@ant-design/icons'
import {Lab,flatten} from './DrawingLab'
import {SplitGrid} from './SplitGridDialog'
import {pathRect,splitLayer,splitVector} from './splitGrid'
import {fromLayers,fromVector,appendDrawing} from './drawingBridge'
import {GridTools} from './QuickGrid'
import {SystemFont,InkPair} from './SystemFont'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ScissorOutlined,HomeOutlined, PlusOutlined, MinusOutlined, CloseOutlined, ExpandOutlined, ZoomInOutlined, SearchOutlined,
  SelectOutlined, DragOutlined, FontSizeOutlined, BorderOutlined, HighlightOutlined, EditOutlined, LineOutlined,
  AimOutlined, EyeOutlined, EyeInvisibleOutlined, LockOutlined, UnlockOutlined, CopyOutlined,
  DeleteOutlined, ArrowDownOutlined, ArrowUpOutlined, SwapOutlined, RetweetOutlined,
  VerticalAlignMiddleOutlined, VerticalAlignTopOutlined, VerticalAlignBottomOutlined, BorderRightOutlined,
  BorderLeftOutlined, BorderVerticleOutlined, BlockOutlined, GatewayOutlined, SwitcherOutlined, BuildOutlined,
  UndoOutlined, RedoOutlined, SaveOutlined, FolderOpenOutlined, ExportOutlined, CheckOutlined, PlusSquareOutlined
} from '@ant-design/icons'
import InlineType, {type TypeDraft} from './InlineType'
import { ColorPanel } from './ColorPanel'
import { union } from './geometry'
import {useUnsaved} from './Unsaved'
import ArrangeDialog from './ArrangeDialog'
import {boardSeries,arrange,defaultGrid,sheetBoxes,atPositions,extent,type Grid} from './boardLayout'
import {useCovers,toggleCovers} from './CoverOverlay'
import BoardDialog from './BoardDialog'
import {BoardTransform,Field,type BoardEdit} from './BoardEdit'
import { composite,trimPixels } from './trim'
import { layerBounds,type Box,type ArtFile,type LibraryItem } from './model'
import Stage from './Stage'
import { clamp, draw, empty, imageSheet, fileData, imageAccept, layer, loadImage, parseSheet, serialize,
  validSize, type Layer, type Sheet, type Tool } from './model'
import logo from '../../../../../build/icon.png'
import './editor.css'

const tools = [
  ['select','选择','V',SelectOutlined],['quick','快速选择 · Alt 减去','W',AreaIcon],['bucket','填充','G',PaintIcon], ['hand','抓手','H',DragOutlined],
  ['brush','画笔','B',HighlightOutlined], ['pen','铅笔','P',EditOutlined],
  ['rect','矩形','M',BorderOutlined], ['ellipse','椭圆','L',BorderOutlined],
  ['text','文字','T',FontSizeOutlined], ['line','直线','\\',LineOutlined],
  ['pick','吸管','I',AimOutlined], ['zoom','缩放','Z',ZoomInOutlined], ['crop','裁剪','C',ScissorOutlined]
] as const
const photoTools = [
  ['select','移动','V',SelectOutlined],['marquee','矩形选框','M',BorderOutlined],['quick','快速选择 · Alt 减去','W',AreaIcon],['bucket','填充','G',PaintIcon],
  ['crop','裁剪','C',ScissorOutlined],['pick','吸管','I',AimOutlined],
  ['brush','画笔','B',HighlightOutlined],['pen','铅笔','Shift+B',EditOutlined],
  ['text','文字','T',FontSizeOutlined],['rect','矩形','U',BorderOutlined],
  ['ellipse','椭圆','Shift+U',BorderOutlined],['line','直线','Shift+U',LineOutlined],
  ['hand','抓手','H',DragOutlined],['zoom','缩放','Z',ZoomInOutlined]
] as const
const alignment = [
  ['左对齐',BorderLeftOutlined],['水平居中',BorderVerticleOutlined],['右对齐',BorderRightOutlined],
  ['顶对齐',VerticalAlignTopOutlined],['垂直居中',VerticalAlignMiddleOutlined],['底对齐',VerticalAlignBottomOutlined]
] as const
const combine = [
  ['联合','source-over',BlockOutlined],['减去顶层','destination-out',SwitcherOutlined],
  ['相交','source-in',GatewayOutlined],['排除重叠','xor',BuildOutlined]
] as const
const panelNames = ['颜色','画布','素材库','历史版本']
const bottomNames = ['属性','图层','画笔']
type ViewCommand = 'in'|'out'|'real'|'fit'
type RecordItem = ArtFile & { name: string; previous:number }
export type Material = { fileId?:string; read?:()=>Promise<Blob>; name: string; url: string; thumb?: ()=>Promise<string|undefined> }
function AssetThumb({ asset }: {asset:Material}) {
  const [src,setSrc] = useState<string>()
  useEffect(()=>{
    let active=true
    if(asset.thumb)void asset.thumb().then(url=>{if(active)setSrc(url)}).catch(()=>undefined)
    else setSrc(asset.url)
    return ()=>{active=false}
  },[asset])
  return <img draggable={false} loading="lazy" src={src} alt=""/>
}
type Props = {
  initialSheet?:ArtFile
  assetEdit?:{apply:(src:string)=>Promise<void>;parentDirty:boolean}
  aiProject?:string
  project?: string
  owner?: string
  materials?: Material[]
  versions?: (fileId:string, open:(version:Material)=>void)=>React.ReactNode
  newVector?:(w:number,h:number,count:number,name:string,cover?:string)=>void
  dropSource?: (file:File)=>void
  openSource?: ()=>void
  initial?: Material
  save?: (name: string, format:'png'|'lxart', data: Blob)=>Promise<boolean>
  minimize?: ()=>void
  maximize?: ()=>void
  closeWindow?: ()=>void
  exit?: ()=>void
}

function Tabs({ names, active, choose }: { names: string[]; active:number; choose:(i:number)=>void }) {
  return <div className="lx-tabs">{names.map((name,i)=>
    <button key={name} aria-pressed={active===i} onClick={()=>choose(i)}>{name}</button>)}</div>
}
type Action = [string, ()=>void, string?, boolean?]

export default function Editor({ aiProject,assetEdit,initialSheet, project, owner, materials=[], initial, versions, newVector, dropSource, openSource, save, minimize, maximize, closeWindow, exit }: Props) {
  const [fileId,setFileId] = useState<string>()
  const [history,setHistory] = useState<RecordItem[]>(()=>{
    const file=initialSheet??{boards:[empty()],active:0}
    return [{name:'打开画板',previous:file.active,...file}]
  })
  const [board,setBoard]=useState(initialSheet?.active??0)
  const [opening,setOpening]=useState(!!initial&&!initialSheet)
  const [openError,setOpenError]=useState('')
  const [frame,setFrame]=useState<Box>()
  const [draftCover,setCover]=useState<string>()
  const coversVisible=useCovers()
  const [shift,setShift]=useState({x:0,y:0})
  const [grid,setGrid]=useState<Grid>()
  const [boardRatio,setBoardRatio]=useState(false)
  const [cursor,setCursor] = useState(0)
  const photoshop=!!dropSource||!!assetEdit
  const toolList=photoshop?photoTools:tools
  const [typing,setTyping]=useState<TypeDraft>()
  const [region,setRegion]=useState<Area>()
  const [autoSelect,setAutoSelect]=useState(true)
  const [controls,setControls]=useState(true)
  const [transformDraft,setTransformDraft]=useState<Sheet>()
  const boards=history[cursor].boards
  const boxes=sheetBoxes(boards)
  const current=boards[board]
  const sheet=transformDraft??current
  const [saved,setSaved] = useState(boards)
  const dirty = saved!==boards||!!transformDraft||!!frame
  const [requested,selectMany]=useState<string[]>([])
  const ids=useMemo(()=>requested.filter(id=>sheet.layers.some(n=>n.id===id&&!n.locked)),[requested,sheet.layers])
  useEffect(()=>{if(ids.length!==requested.length)selectMany(ids)},[ids,requested])
  const clipboard=useRef<Layer[]>([])
  const chosen=sheet.layers.filter(i=>ids.includes(i.id))
  const multi=chosen.length>1
  const active=ids.at(-1)
  function setActive(id?:string){selectMany(id?[id]:[])}
  const [hoverFont,setHoverFont]=useState<string>()
  const selected = sheet.layers.find(i=>i.id===active)
  const index = sheet.layers.findIndex(i=>i.id===active)
  const editable = !!selected && chosen.every(i=>!i.locked)
  const [tool,setTool] = useState<Tool>('select')
  const [color,setColor] = useState('#111923')
  const [outline,setOutline] = useState('#000000')
  const [strokeMode,setStrokeMode] = useState(false)
  const [penSize,setPen] = useState(12)
  const [keepRatio,setRatio] = useState(false)
  const [anchor,setAnchor] = useState(0)
  const [space,setSpace] = useState(false)
  const [popup,setPopup] = useState<'new'|'add'|'arrange'|'help'|'home'|null>(null)
  const [menu,setMenu] = useState('')
  const [query,setQuery] = useState('')
  const [filter,setFilter] = useState('')
  const [panel,setPanel] = useState(0)
  const [bottom,setBottom] = useState(0)
  const [panels,setPanels] = useState(true)
  const [zoom,setZoom] = useState(1)
  const [command,setCommand] = useState<{type:ViewCommand}>({type:'fit'})
  const [notice,setNotice] = useState('')
  const [busy,setBusy] = useState(false)
  const [images,setImages] = useState(new Map<string,HTMLImageElement>())
  const assets=history[cursor].library??[]
  const [editing,setEditing]=useState<{src:string;file:ArtFile}>()
  const [picked,setPicked]=useState<Material>()
  const imageCache = useRef(new Map<string, HTMLImageElement>())
  const input = useRef<HTMLInputElement>(null)
  const textBox = useRef<HTMLInputElement>(null)
  const place = useRef(false)
  const {ask,dialog}=useUnsaved(!editing&&(dirty||!!typing||!!assetEdit?.parentDirty),assetEdit?.parentDirty?'当前文档和素材':boards.length>1?'当前文档（'+boards.length+' 块画板）':sheet.name)
  const timer = useRef<number>()
  const lastChange = useRef(0)
  const view = (type:ViewCommand) => setCommand({type})
  const message = (s: string) => {
    window.clearTimeout(timer.current)
    setNotice(s)
    timer.current = window.setTimeout(()=>setNotice(''),3100)
  }
  const change = (next: Sheet, name: string, coalesce=false) => {
    if(transformDraft){setTransformDraft(next);return}
    record(next,name,coalesce)
  }
  const restore=useRef<{id:string;area:Area}>()
  function convertSelection(minus=false){
    if(!selected||multi||selected.locked)return
    try{
      const r=pathSelection(sheet,selected,imageCache.current,region,minus)
      setRegion(r)
      const target=sheet.layers.slice().reverse().find(n=>n.kind==='image'&&!n.hidden&&!n.locked)
      if(target)setActive(target.id)
      setTool('quick');message(r?'已创建选区 · Alt 减去 · Ctrl+T 变形':'选区为空')
    }catch(err){message((err as Error).message)}
  }
  function paintSelection(r:Area){
    void task(async()=>{
      const node=document.createElement('canvas');node.width=r.w;node.height=r.h
      const c=node.getContext('2d')!;c.fillStyle=color;c.fillRect(0,0,r.w,r.h);clip(node,r)
      const pixels=await trimPixels(node,r);await cache(pixels.src)
      add(layer('image',{...pixels,name:'填充'}))
    })
  }
  function finishTransform(commit:boolean){
    if(!commit&&restore.current){setActive(restore.current.id);setRegion(restore.current.area)}
    restore.current=undefined
    if(commit&&transformDraft&&transformDraft!==current)record(transformDraft,'自由变换')
    setTransformDraft(undefined)
  }
  function freeTransform(){
    if(!editable||multi||selected?.hidden){message('请选择一个可见且未锁定的图层');return}
    if(region&&selected){
      if(selected.kind!=='image'){message('请选择需要变形的位图图层');return}
      void task(async()=>{
        const next=await lift(current,selected,imageCache.current,region,cache)
        restore.current={id:selected.id,area:region}
        const target=next.layers[next.layers.indexOf(current.layers[current.layers.indexOf(selected)+1])-1]??next.layers.at(-1)!
        setActive(target.id);setTool('select');setMenu('');setRegion(undefined);setTransformDraft(next)
      })
      return
    }
    if(selected?.src&&!multi){
      const image=imageCache.current.get(selected.src)
      if(image){
        void task(async()=>{
          const node=document.createElement('canvas');node.width=image.naturalWidth;node.height=image.naturalHeight
          node.getContext('2d')!.drawImage(image,0,0)
          let next=current
          try{
            const pixels=await trimPixels(node,selected,true)
            await cache(pixels.src)
            next={...current,layers:current.layers.map(n=>n===selected?{...n,...pixels}:n)}
          }catch(e){if(!(e instanceof Error&&e.message.includes('已贴合')))throw e}
          setTool('select');setMenu('');setTransformDraft(next)
        })
        return
      }
    }
    chooseTool('select');setMenu('');setTransformDraft(current)
  }
  function record(next: Sheet, name: string, coalesce=false) {
    recordBoards(boards.map((b,i)=>i===board?next:b),board,name,coalesce)
  }
  function recordBoards(next:Sheet[],target:number,name:string,coalesce=false,library=assets){
    const now=Date.now()
    const replace=history[cursor].active===board && coalesce && cursor>0 && cursor===history.length-1 && history[cursor].name===name && dirty && now-lastChange.current<500
    lastChange.current = coalesce ? now : 0
    const records = [...history.slice(0,cursor+(replace?0:1)), { boards:next, library,name,active:target,previous:board }].slice(-80)
    setHistory(records)
    setCursor(records.length-1)
  }
  const select = (id?:string) => {
    lastChange.current=0
    setActive(id)
    const item=sheet.layers.find(i=>i.id===id)
    if(item) {setColor(item.color);setOutline(item.outline)}
  }
  function jump(n:number) {
    if(n<0 || n>=history.length)return
    const target=n<cursor?history[cursor].previous:history[n].active
    const next=history[n].boards[target]
    setCursor(n)
    setActive(undefined);setRegion(undefined)
    if(target!==board||next.w!==sheet.w||next.h!==sheet.h||boards.length!==history[n].boards.length||next.origin!==sheet.origin)switchBoard(target)
  }
  function switchBoard(i:number,fit=true){
    setBoard(i);setActive(undefined);setRegion(undefined);setTool('select');lastChange.current=0
    if(fit)view('fit')
  }
  function beginResize(){
    if(busy||transformDraft)return
    setActive(undefined);setTool('select');setRegion(undefined);setPanels(true);setBottom(0)
    setCover(sheet.cover);setFrame(boxes[board]);setShift({x:0,y:0})
    view('fit')
  }
  function finishResize(apply:boolean){
    if(!frame)return
    const {x,y,w,h}=frame
    if(apply){
      if(!validSize(w,h))return
      const dx=boxes[board].x+shift.x-x,dy=boxes[board].y+shift.y-y
      if(x!==boxes[board].x||y!==boxes[board].y||w!==sheet.w||h!==sheet.h||draftCover!==sheet.cover){
        const layers=dx||dy?sheet.layers.map(i=>({...i,x:i.x+dx,y:i.y+dy})):sheet.layers
        const next=atPositions(boards,boxes)
        next[board]={...sheet,cover:draftCover,w,h,layers,origin:{x,y}}
        recordBoards(next,board,'调整画板')
      }
    }
    setFrame(undefined);view('fit')
  }
  const boardEdit:BoardEdit|undefined=frame?{cover:draftCover,setCover,box:frame,shift,update:(next,moving)=>{
    if(moving)setShift({x:shift.x+next.x-frame.x,y:shift.y+next.y-frame.y})
    setFrame(next)
  },unit:'px',ratio:boardRatio,lock:setBoardRatio,finish:finishResize}:undefined
  function appendBoard(next:Sheet,count=1){
    const area=extent(boxes)
    const origin={x:area.x+area.w+(grid?.gapX??64),y:area.y}
    const added=boardSeries(next,count)
    const layout={...defaultGrid(count),gapX:grid?.gapX??64,gapY:grid?.gapY??64}
    recordBoards([...atPositions(boards,boxes),...atPositions(added,arrange(added,layout,origin))],boards.length,'新建画板')
    switchBoard(boards.length);showPanel(1)
  }
  function placeBoards(next:Box[],target:number){
    recordBoards(atPositions(boards,next),target,'排布画板')
    switchBoard(target)
  }
  function deleteBoard(){
    if(boards.length<2)return
    const target=Math.min(board,boards.length-2)
    recordBoards(atPositions(boards,boxes).filter((_,i)=>i!==board),target,'删除画板')
    switchBoard(target)
  }
  function patch(values:Partial<Layer>,name='变换对象',continuous=false) {
    if(multi||!selected || (selected.locked && values.locked===undefined && values.hidden===undefined))return
    change({...sheet,layers:sheet.layers.map(i=>i===selected?{...i,...values}:i)},name,continuous)
  }
  function swapPaints(){
    setColor(outline);setOutline(color)
    if(editable&&selected&&['rect','ellipse','text'].includes(selected.kind))patch({color:outline,outline:color,weight:selected.weight||2},'交换填色和描边')
  }
  function applyColor(value:string) {
    if(strokeMode) {
      setOutline(value)
      if(selected && ['rect','ellipse','text'].includes(selected.kind))patch({outline:value,weight:selected.weight||2},'描边颜色',true)
    } else {
      setColor(value)
      if(selected && selected.kind!=='image')patch({color:value},'填充颜色',true)
    }
  }
  function add(item:Layer) {
    change({...sheet,layers:[...sheet.layers,item]},'添加'+item.name)
    setActive(item.id);setTool('select')
  }
  function paste(objects:Layer[],offset=20){
    if(!objects.length)return
    const groups=new Map<string,string>()
    for(const i of objects)if(i.group&&!groups.has(i.group))groups.set(i.group,crypto.randomUUID())
    const copies=objects.map(i=>({...i,group:i.group?groups.get(i.group):undefined,id:crypto.randomUUID(),name:i.name+' 副本',locked:false,x:i.x+offset,y:i.y+offset}))
    const layers=[...sheet.layers]
    layers.splice(photoshop&&index>=0?index+1:layers.length,0,...copies)
    change({...sheet,layers},'复制图层')
    selectMany(copies.map(i=>i.id));setTool('select')
  }
  function groupLayers(undo:boolean){
    if(!editable||(!multi&&!undo)){message('请选择多个图层');return}
    const group=undo?undefined:crypto.randomUUID()
    const memberships=new Set(chosen.map(i=>i.group).filter(Boolean))
    change({...sheet,layers:sheet.layers.map(i=>ids.includes(i.id)||(undo&&i.group&&memberships.has(i.group))?{...i,group}:i)},undo?'取消编组':'图层编组')
  }
  function copyRegion(addLayer:boolean,merged=false){
    if(!region||(!merged&&(!selected||multi||selected.hidden))){message('请选择一个可见图层');return}
    const {x,y,w,h}=region
    if(!validSize(w,h)){message('选区尺寸无效');return}
    void task(async()=>{
      const canvas=document.createElement('canvas')
      const layers=merged?sheet.layers:[{...selected!,opacity:100,blend:undefined}]
      draw(canvas,{w,h,name:'选区',bg:merged?sheet.bg:'none',layers:layers.map(i=>({...i,x:i.x-x,y:i.y-y}))},imageCache.current,1)
      if(region.bits)clip(canvas,region)
      const pixels=await trimPixels(canvas,region)
      await cache(pixels.src)
      const copy=layer('image',{name:'选区',...pixels,opacity:merged?100:selected!.opacity,blend:merged?undefined:selected!.blend})
      if(addLayer){paste([copy],0);setRegion(undefined)}
      else {clipboard.current=[copy];message('已复制选区')}
    })
  }
  function duplicate(){
    if(region)copyRegion(true)
    else if(selected)paste(chosen,photoshop?0:20)
  }
  function all(){
    if(photoshop)setRegion({x:0,y:0,w:sheet.w,h:sheet.h})
    else allLayers()
  }
  function allLayers(){chooseTool('select');selectMany(sheet.layers.filter(i=>!i.locked&&!i.hidden).map(i=>i.id))}
  function remove() {
    if(region){message('取消选区后可删除整层');return}
    if(editable){change({...sheet,layers:sheet.layers.filter(i=>!ids.includes(i.id))},'删除图层');select()}
  }
  function align(index:number,name:string){
    if(!editable)return
    const target=multi?union(chosen.map(layerBounds)):{x:0,y:0,width:sheet.w,height:sheet.h}
    const k=(index%3)/2
    const layers=sheet.layers.map(item=>{
      if(!ids.includes(item.id))return item
      const bounds=layerBounds(item)
      return index<3?{...item,x:item.x+target.x-bounds.x+k*(target.width-bounds.width)}
        :{...item,y:item.y+target.y-bounds.y+k*(target.height-bounds.height)}
    })
    change({...sheet,layers},name)
  }
  function move(step:number) {
    if(!editable || !selected||multi)return
    const layers=[...sheet.layers]
    layers.splice(index,1)
    layers.splice(clamp(index+step,0,layers.length),0,selected)
    change({...sheet,layers},'调整层级')
  }
  function chooseTool(next:Tool) {
    if((next==='quick'||next==='bucket')&&(!selected||selected.hidden||selected.locked)){
      const target=sheet.layers.slice().reverse().find(n=>n.kind==='image'&&!n.hidden&&!n.locked)
      if(target)setActive(target.id)
    }
    setTool(next)
    if(!photoshop&&!['select','hand','pick','zoom','quick','bucket'].includes(next)) {
      setActive(undefined);setStrokeMode(false)
      if(color==='none')setColor('#ffffff')
    }
    if(next==='brush'||next==='pen')setBottom(2)
    if(next==='text')setBottom(0)
  }
  function focusText(item?:Layer,left=100,top=100,height=22) {
    if(item&&photoshop){
      const creating=!sheet.layers.some(i=>i.id===item.id)
      const rect=Array.from(document.querySelectorAll<HTMLElement>('.lx-bound')).find(n=>n.dataset.layer===item.id)?.getBoundingClientRect()
      setTyping({left:rect?.left??left,top:rect?.top??top,width:rect?.width??180,height,font:item.font,value:item.text??'',
        commit:value=>{
          if(creating&&!value.trim())return
          const updated={...item,text:value,name:value.slice(0,48)||'文字'}
          if(creating){
            updated.w=clamp(item.h*Array.from(value).reduce((w,c)=>w+(c.charCodeAt(0)>255?1:.62),0),1,100000)
            add(updated)
          }else change({...sheet,layers:sheet.layers.map(i=>i.id===item.id?updated:i)},'编辑文字')
        }})
      return
    }
    setPanels(true);setBottom(0)
    requestAnimationFrame(()=>{textBox.current?.focus();textBox.current?.select()})
  }
  async function task(action:()=>Promise<void>) {
    if(busy||transformDraft||frame)return
    setBusy(true)
    try{await action()}catch(e){message(e instanceof Error ? e.message : '操作失败')}finally{setBusy(false)}
  }
  async function cache(src:string) {
    const map=imageCache.current
    if(!map.has(src)) {
      const img=await loadImage(src)
      if (!validSize(img.naturalWidth,img.naturalHeight)) throw new Error('图片尺寸无效或无法精确表示')
      map.set(src,img)
    }
    if(images.get(src)!==map.get(src))setImages(new Map(map))
    return map.get(src)!
  }
  async function open(file:Sheet|ArtFile, projectFileId?:string) {
    const {boards,active}='boards' in file?file:{boards:[file],active:0}
    const next=boards[active]
    for(const src of new Set(boards.flatMap(b=>b.layers.map(i=>i.src))))if(src)await cache(src)
    setBoard(active);setGrid(undefined)
    setColor(next.bg==='#ffffff' && !next.layers.length ? '#111923' : '#ffffff')
    setOutline('#000000');setStrokeMode(false)
    setRegion(undefined);setFileId(projectFileId)
    setPicked(undefined);setFilter('')
    setHistory([{boards,active,library:'boards' in file?file.library:[],previous:active,name:'打开画板'}])
    setCursor(0);setSaved(boards);setActive(photoshop?next.layers.at(-1)?.id:undefined);setTool('select');setPanel(0);setBottom(photoshop?1:0)
    view('fit')
  }
  function confirmSwitch(action:()=>void) {
    if(!dirty&&!typing){action();return}
    ask(action)
  }
  async function readAsset(source:File|Material){
    if(source instanceof File)return fileData(source)
    if(source.read)return fileData(await source.read())
    if(source.url.startsWith('data:'))return source.url
    const response=await fetch(source.url)
    if(!response.ok)throw new Error('无法读取项目图片，请确认原图仍在线')
    return fileData(await response.blob())
  }
  function placeImages(sources:(File|Material)[],point?:{x:number;y:number},target=board){
    if(!sources.length)return
    void task(async()=>{
      const sheet=boards[target]
      const added:Layer[]=[]
      const library=new Map<string,LibraryItem>()
      for(const source of sources){
        const src=await readAsset(source)
        const img=await cache(src)
        const factor=Math.min(1,sheet.w/img.naturalWidth,sheet.h/img.naturalHeight)
        const w=img.naturalWidth*factor,h=img.naturalHeight*factor
        const x=(point?.x??sheet.w/2)-w/2+added.length*16
        const y=(point?.y??sheet.h/2)-h/2+added.length*16
        added.push(layer('image',{name:source.name.replace(/\.[^.]+$/,''),src,x,y,w,h}))
        if(!library.has(src))library.set(src,{name:source.name,url:src})
      }
      for(const a of assets)library.set(a.url,a)
      const next={...sheet,layers:[...sheet.layers,...added]}
      setBoard(target)
      recordBoards(boards.map((b,i)=>i===target?next:b),target,'置入图片',false,[...library.values()])
      setRegion(undefined);selectMany(added.map(i=>i.id));setTool('select');setFilter('')
    })
  }
  function editImage(asset:Material){
    if(assetEdit)return
    void task(async()=>{
      const src=await readAsset(asset)
      const img=await cache(src)
      const page=empty(img.naturalWidth,img.naturalHeight,asset.name)
      page.bg='none'
      page.layers=[layer('image',{name:asset.name,src,w:page.w,h:page.h})]
      setEditing({src,file:{boards:[page],active:0}})
    })
  }
  async function applyImage(src:string){
    if(!editing)return
    if(src!==editing.src){
      const {src:old,file}=editing
      const img=await cache(src)
      const library=[{url:src,name:file.boards[0].name},...assets.filter(a=>a.url!==old&&a.url!==src)]
      const next=boards.map(b=>({...b,layers:b.layers.map(i=>{
        if(i.src!==old)return i
        const w=i.w*img.naturalWidth/file.boards[0].w,h=i.h*img.naturalHeight/file.boards[0].h
        return {...i,src,w,h,x:i.x+(i.w-w)/2,y:i.y+(i.h-h)/2}
      })}))
      recordBoards(next,board,'编辑图片素材',false,library)
      setPicked(library[0])
    }
    setEditing(undefined);showPanel(2);view('fit')
  }
  async function readImageSheet(source:File|Material) {
    const src=await readAsset(source)
    const image=await cache(src)
    return imageSheet(source.name,src,image.naturalWidth,image.naturalHeight)
  }
  function load(source:File|Material, insert:boolean) {
    const art=source instanceof File&&/\.lxart$/i.test(source.name)
    if(insert&&!art){placeImages([source]);return}
    if(assetEdit)return
    void task(async()=>{
      let file:ArtFile|Sheet
      if(art){
        file=parseSheet(await source.text())
      }else file=await readImageSheet(source)
      const swap=()=>open(file,source instanceof File?undefined:source.fileId)
      if(dirty)confirmSwitch(()=>void task(swap))
      else await swap()
    })
  }
  const chooseFile = (insert:boolean) => {
    place.current=insert
    const el=input.current!
    el.multiple=insert
    el.accept=imageAccept+(insert?'':',.lxart')
    el.click()
  }
  function output(format:'png'|'lxart') {
    const apply=assetEdit&&format==='lxart'
    if(apply&&!dirty){exit?.();return}
    if(apply)format='png'
    void task(async()=>{
      const name=sheet.name.replace(/[\\/:*?"<>|]/g,'-').slice(0,100)||'灵析画板'
      let blob:Blob
      if(format==='lxart')blob=new Blob([serialize({boards,active:board,library:assets})],{type:'application/json'})
      else {
        for(const item of sheet.layers) if(item.src)await cache(item.src)
        const canvas=document.createElement('canvas')
        draw(canvas,sheet,imageCache.current,1)
        blob=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('导出失败，请检查画板尺寸'))))
      }
      if(apply&&assetEdit){await assetEdit.apply(await fileData(blob));return}
      if(save) {
        if(!await save(name,format,blob))return
      } else {
        const a=document.createElement('a')
        a.download=name+'.'+format
        a.href=URL.createObjectURL(blob)
        a.click()
        setTimeout(()=>URL.revokeObjectURL(a.href),30000)
      }
      if(format==='lxart')setSaved(boards)
      message(format==='png'?'已导出 PNG':'已保存分层画板')
    })
  }
  function merge(operation:GlobalCompositeOperation) {
    const below=sheet.layers[index-1]
    if(!selected || !editable || !below || below.locked || selected.hidden || below.hidden) {
      message('请选择一个可见对象，并确保下方有可编辑的可见图层');return
    }
    void task(async()=>{
      const {canvas,x,y}=composite(sheet,below,selected,operation,imageCache.current)
      const pixels=await trimPixels(canvas,{x,y,w:canvas.width,h:canvas.height})
      await cache(pixels.src)
      const item=layer('image',{name:'合并图层',...pixels})
      const layers = [...sheet.layers]
      layers.splice(index-1,2,item)
      change({...sheet,layers},'图形剪切')
      setActive(item.id);setRegion(undefined);setTool('select')
    })
  }
  function trimLayer(){
    if(!selected?.src||!editable||multi)return
    const image=imageCache.current.get(selected.src)
    if(!image)return
    void task(async()=>{
      const canvas=document.createElement('canvas')
      canvas.width=image.naturalWidth;canvas.height=image.naturalHeight
      canvas.getContext('2d',{willReadFrequently:true})!.drawImage(image,0,0)
      const pixels=await trimPixels(canvas,selected,true)
      await cache(pixels.src)
      patch(pixels,'裁去透明边缘')
      setTool('select');setRegion(undefined)
    })
  }
  function showNew(){setPopup('new')}
  function close(){
    // Window close already checks beforeunload, including Alt+F4. Only in-app navigation needs our dialog.
    if(assetEdit){confirmSwitch(()=>exit?.());return}
    if(closeWindow){closeWindow();return}
    confirmSwitch(()=>exit ? exit() : setPopup('home'))
  }
  function showPanel(i:number){setPanel(i);setPanels(true)}
  const menus:Record<string,Action[]>={
    文件:[['新建文档',showNew,'Ctrl+N'],['新建画板',()=>setPopup('add')],['调整画板尺寸',beginResize,'Shift+O'],['自动排布画板',()=>setPopup('arrange'),'',boards.length<2],['打开…',()=>openSource?confirmSwitch(openSource):chooseFile(false),'Ctrl+O'],['置入图片',()=>chooseFile(true)],
      ['另存分层画板',()=>output('lxart'),'Ctrl+Shift+S'],['导出 PNG',()=>output('png'),'Ctrl+Alt+Shift+W'],['返回主页',close]],
    编辑:[['撤销',()=>jump(cursor-1),'Ctrl+Z',!cursor],['重做',()=>jump(cursor+1),'Ctrl+Shift+Z',cursor===history.length-1],
      ['剪切',()=>{clipboard.current=chosen;remove()},'Ctrl+X',!editable||!!region],['复制',()=>{if(region)copyRegion(false);else clipboard.current=chosen},'Ctrl+C',!selected],
      ['粘贴',()=>paste(clipboard.current,photoshop?0:20),'Ctrl+V',!clipboard.current.length],
      ['自由变换',freeTransform,'Ctrl+T',!editable||multi],['通过拷贝的图层',duplicate,'Ctrl+J',!selected],['删除图层',remove,'Del',!editable]],
    [photoshop?'图层':'对象']:[['编组',()=>groupLayers(false),'Ctrl+G',!editable||!multi],['取消编组',()=>groupLayers(true),'Ctrl+Shift+G',!editable],
      ['上移一层',()=>move(1),'Ctrl+]',!editable||index===sheet.layers.length-1],['下移一层',()=>move(-1),'Ctrl+[',!editable||index<1],
      ['水平翻转',()=>patch({flipX:!selected?.flipX}),'',!editable],['垂直翻转',()=>patch({flipY:!selected?.flipY}),'',!editable],
      ['裁去透明边缘',trimLayer,'',!editable||multi||!selected?.src],
      [selected?.locked?'解锁':'锁定',()=>patch({locked:!selected?.locked},'图层锁定'),'',!selected]],
    选择:[['全部选择',all,'Ctrl+A'],['选择所有图层',allLayers,'Ctrl+Alt+A'],['选择工具',()=>chooseTool('select'),'V'],['选择最上方对象',()=>{chooseTool('select');select([...sheet.layers].reverse().find(i=>!i.hidden&&!i.locked)?.id)}],
      ['取消选择',()=>photoshop?setRegion(undefined):select(),photoshop?'Ctrl+D':'Esc'],['图层列表',()=>{setPanels(true);setBottom(1)}]],
    效果:([['正常','source-over'],['正片叠底','multiply'],['滤色','screen'],['差值','difference']] as const)
      .map(([label,blend])=>[label,()=>patch({blend},'混合模式'),selected?.blend===blend?'当前':'',!editable]),
    视图:[[coversVisible?'隐藏封面版心框':'显示封面版心框',toggleCovers],['适合画板',()=>view('fit'),'Ctrl+0'],['实际大小',()=>view('real'),'Ctrl+1'],['放大',()=>view('in'),'+'],['缩小',()=>view('out'),'-']],
    窗口:[[panels?'隐藏面板':'显示面板',()=>setPanels(!panels),'Tab'],...panelNames.map((n,i):Action=>[n,()=>showPanel(i)])],
    帮助:[['自定义快捷键',()=>openSettings('快捷键')],['操作与快捷键',()=>setPopup('help'),'F1'],['查看素材库',()=>showPanel(2)]]
  }
  if(assetEdit)menus.文件=[['应用到素材',()=>output('lxart'),'Ctrl+S'],['置入图片',()=>chooseFile(true)],['返回文档',close,'Ctrl+W']]
  useEffect(()=>{
    let cancelled=false
    if(initialSheet)void task(()=>open(initialSheet))
    else if(initial){
      void readImageSheet(initial).then(async file=>{
        if(cancelled)return
        await open(file,initial.fileId)
        if(!cancelled)setOpening(false)
      }).catch(error=>{
        if(!cancelled)setOpenError(error instanceof Error?error.message:'无法读取图片')
      })
    }
    return ()=>{cancelled=true;window.clearTimeout(timer.current)}
  },[])
  useEffect(()=>{
    const allBoards=new Set(history.flatMap(record=>record.boards))
    const keep=new Set([...Array.from(allBoards).flatMap(b=>b.layers.map(i=>i.src)),...history.flatMap(r=>r.library?.map(a=>a.url)??[]),...clipboard.current.map(i=>i.src)])
    const map=imageCache.current
    for(const key of map.keys()) if(!keep.has(key))map.delete(key)
    if(images.size!==map.size)setImages(new Map(map))
  },[history])
  useEffect(()=>{
    const blur=()=>setSpace(false)
    const up=(e:KeyboardEvent)=>{if(e.code==='Space')blur()}
    function key(e:KeyboardEvent) {
      if(opening||e.isComposing||editing||dialog)return
      if(frame){
        if(e.target instanceof HTMLInputElement&&(e.ctrlKey||e.metaKey)&&['a','v','c','x'].includes(e.key.toLowerCase()))return
        if(e.key==='Enter'||e.key==='Escape'){e.preventDefault();finishResize(e.key==='Enter')}
        else if(e.ctrlKey||e.metaKey)e.preventDefault()
        return
      }
      if(transformDraft){
        if(e.key==='Escape'||e.key==='Enter')finishTransform(e.key==='Enter')
        else if(e.code==='Space')setSpace(true)
        else if(selected&&e.key.startsWith('Arrow')){
          const step=e.shiftKey?10:1
          patch({x:selected.x+(e.key==='ArrowLeft'?-step:e.key==='ArrowRight'?step:0),
            y:selected.y+(e.key==='ArrowUp'?-step:e.key==='ArrowDown'?step:0)})
        }
        e.preventDefault();return
      }
      if(e.key==='Escape'){if(popup)setPopup(null);else if(menu)setMenu('');else{setTool('select');select()};return}
      if(busy || popup)return
      const k=e.key.toLowerCase()
      if(e.ctrlKey&&e.key==='Enter'&&selected){e.preventDefault();convertSelection(e.altKey);return}
      if(k==='x'&&e.shiftKey&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!(e.target instanceof HTMLElement&&e.target.closest('input,textarea,select,[contenteditable=true]'))){e.preventDefault();swapPaints();return}
      const ctrl=e.ctrlKey||e.metaKey
      const shortcut=toolList.find(t=>t[2].toLowerCase()===k)
      if(e.target instanceof HTMLElement && e.target.matches('input,select,textarea') && !(ctrl && ['s','o','n'].includes(k)))return
      if(!ctrl&&e.shiftKey&&k==='o'){e.preventDefault();beginResize();return}
      if(ctrl){
        if(k==='s')output('lxart')
        else if(k==='w'&&e.shiftKey&&e.altKey)output('png')
        else if(k==='w'&&(closeWindow||assetEdit))close()
        else if(assetEdit&&(k==='o'||k==='n'))return
        else if(k==='n')showNew()
        else if(k==='o')openSource?confirmSwitch(openSource):chooseFile(false)
        else if(k==='z'||k==='y')jump(cursor+((k==='y'||e.shiftKey)?1:-1))
        else if(k==='a')e.altKey?allLayers():all()
        else if(k==='g')groupLayers(e.shiftKey)
        else if(k==='c'&&region)copyRegion(false,e.shiftKey)
        else if(k==='c'&&selected)clipboard.current=chosen
        else if(k==='x'&&editable&&!region){clipboard.current=chosen;remove()}
        else if(k==='v'){paste(clipboard.current,e.shiftKey||photoshop?0:20);setRegion(undefined)}
        else if(k==='t')freeTransform()
        else if(k==='d'&&(photoshop||region))setRegion(undefined)
        else if(k==='d'||k==='j')duplicate()
        else if(e.code==='BracketLeft'||e.code==='BracketRight')move((e.code==='BracketLeft'?-1:1)*(e.shiftKey?sheet.layers.length:1))
        else if(k==='['||k===']')move((k==='['?-1:1)*(e.shiftKey?sheet.layers.length:1))
        else if(k==='+'||k==='='||k==='-')view(k==='-'?'out':'in')
        else if(k==='0'||k==='1')view(k==='0'?'fit':'real')
        else return
      }else if(e.code==='Space')setSpace(true)
      else if(k==='tab')setPanels(!panels)
      else if(k==='f1')setPopup('help')
      else if(k==='delete'||k==='backspace')remove()
      else if((k==='['||k===']')&&(tool==='brush'||tool==='pen'))setPen(n=>clamp(n+(k==='['?-1:1),1,160))
      else if(k==='['||k===']')move(k==='['?-1:1)
      else if(k==='f7'){setPanels(true);setBottom(1)}
      else if(photoshop&&k==='u')chooseTool(!e.shiftKey?'rect':tool==='rect'?'ellipse':tool==='ellipse'?'line':'rect')
      else if(photoshop&&k==='b')chooseTool(e.shiftKey&&tool!=='pen'?'pen':'brush')
      else if(!photoshop&&(k==='r'||k==='o'))chooseTool(k==='r'?'rect':'ellipse')
      else if(k==='+'||k==='='||k==='-')view(k==='-'?'out':'in')
      else if(shortcut)chooseTool(shortcut[0])
      else if(region&&e.key.startsWith('Arrow')){
        const d=e.shiftKey?10:1
        setRegion({...region,x:clamp(region.x+(k==='arrowleft'?-d:k==='arrowright'?d:0),0,sheet.w-region.w),
          y:clamp(region.y+(k==='arrowup'?-d:k==='arrowdown'?d:0),0,sheet.h-region.h)})
      }
      else if(editable&&multi&&e.key.startsWith('Arrow')){
        const step=e.shiftKey?10:1,dx=k==='arrowleft'?-step:k==='arrowright'?step:0,dy=k==='arrowup'?-step:k==='arrowdown'?step:0
        change({...sheet,layers:sheet.layers.map(i=>ids.includes(i.id)?{...i,x:i.x+dx,y:i.y+dy}:i)},'微移',true)
      }
      else if(selected && e.key.startsWith('Arrow')){
        const step=e.shiftKey?10:1
        patch({x:selected.x+(k==='arrowleft'?-step:k==='arrowright'?step:0),
          y:selected.y+(k==='arrowup'?-step:k==='arrowdown'?step:0)},'微移',true)
      }else return
      e.preventDefault()
    }
    window.addEventListener('keydown',key);window.addEventListener('keyup',up);window.addEventListener('blur',blur)
    return ()=>{window.removeEventListener('keydown',key);window.removeEventListener('keyup',up);window.removeEventListener('blur',blur)}
  })
  function drawMenu(items:Action[]) {
    return <div className="lx-dropdown" role="menu">{items===menus.帮助&&<SettingsItem done={()=>setMenu('')}/>}
      {items.length===0 && <span>无匹配命令</span>}
      {items.map(([name,fn,shortcut,disabled])=><button role="menuitem" disabled={disabled} key={name} onClick={()=>{setMenu('');setQuery('');fn()}}>
        {name}<small>{keyLabel(shortcut)}</small></button>)}
    </div>
  }
  const dim = (key:'w'|'h', v:number) => {
    if(selected) {
      const other=key==='w'?'h':'w'
      const updated = {...selected,[key]:v}
      if(keepRatio)updated[other]=v*selected[other]/selected[key]
      patch({w:updated.w,h:updated.h,x:selected.x+(selected.w-updated.w)*(anchor%3)/2,
        y:selected.y+(selected.h-updated.h)*Math.floor(anchor/3)/2})
    }else{
      const next={...sheet,[key]:Math.round(v)}
      if(!validSize(next.w,next.h)){message('请检查画板宽高是否为有效正整数');return}
      change(next,'调整画板');view('fit')
    }
  }
  const subjects = [...assets,...materials].filter(a=>a.name.toLowerCase().includes(filter.toLowerCase()))
  const [limit,setLimit] = useState(18)
  const full = ()=>document.fullscreenElement?document.exitFullscreen():document.documentElement.requestFullscreen()
  if(opening)return <main className="lx"><div className="lx-shade"><div className="lx-dialog" role="dialog">
    <h3>{openError?'无法打开图片':'正在打开图片…'}</h3>
    <p>{openError||initial?.name}</p>
    <button onClick={close}>{openError?'返回':'取消'}</button>
  </div></div></main>
  if(editing)return <Editor initialSheet={editing.file} assetEdit={{apply:applyImage,parentDirty:dirty}} exit={()=>{setEditing(undefined);view('fit')}}
    minimize={minimize} maximize={maximize} save={save}/>
  function drop(e:React.DragEvent){
    e.preventDefault()
    if(frame||transformDraft||dialog||popup)return
    const files=Array.from(e.dataTransfer.files)
    const f=files[0]
    if(f&&dropSource&&/\.(ai|psd|psb|lxvt|lxpx)$/i.test(f.name)){confirmSwitch(()=>dropSource(f));return}
    if(f&&/\.lxart$/i.test(f.name)){load(f,false);return}
    const canvas=(e.target as HTMLElement).closest<HTMLCanvasElement>('canvas[data-board]')
    const target=canvas?Number(canvas.dataset.board):board
    const rect=(e.target as Element).closest('.lx-stage')&&(canvas??e.currentTarget.querySelector('.lx-stage canvas[data-board="'+target+'"]'))?.getBoundingClientRect()
    const point=rect?{x:(e.clientX-rect.left)*boards[target].w/rect.width,y:(e.clientY-rect.top)*boards[target].h/rect.height}:undefined
    const idx=e.dataTransfer.getData('application/x-lingxi-material')
    if(idx&&subjects[+idx])placeImages([subjects[+idx]],point,target)
    else if(files.length)placeImages(files,point,target)
  }
  return <main aria-busy={busy} className={'lx'+(panels?'':' lx-hide')+(transformDraft?' lx-transforming':'')+(frame?' lx-board-edit':'')} onPointerDown={e=>{if(!(e.target as HTMLElement).closest('.lx-menu,.lx-search'))setMenu('')}}
    onDragOver={e=>e.preventDefault()} onDrop={drop}>
    <input hidden type="file" ref={input} onChange={e=>{
      const files=Array.from(e.target.files??[])
      if(place.current)placeImages(files)
      else if(files[0])load(files[0],false)
      e.target.value=''
    }}/>
    <header className="lx-top">
      <GridTools clear={sheet.precision?.lines.length?()=>change({...sheet,precision:{...sheet.precision!,lines:[]}},'清除参考线'):undefined}/>
      <AiTool bitmap board={board} page={{x:0,y:0,w:sheet.w,h:sheet.h}} region={region} title={sheet.name}
        item={selected} items={sheet.layers} fail={message} project={aiProject} disabled={!!transformDraft||!!frame||!!busy||!!typing}
        capture={()=>bitmapCapture(sheet,imageCache.current)} commit={async r=>{
         const result=await bitmapPlace(r,sheet,cache)
         change({...sheet,layers:result.layers},r.action==='detach'?'栅格化 AI 图层':'采用 AI 方案')
         select(result.id);setRegion(undefined);setTool('select')
        }}/>
      <Lab disabled={!!transformDraft||!!frame||!!busy} seed={()=>fromLayers(chosen,sheet.w,sheet.h)} commit={async r=>{
        const {image,bounds}=r.image?{image:r.image,bounds:r.bounds}:flatten(r.marks)
        await cache(image)
        const added=layer('image',{name:r.name,src:image,...bounds})
        if(r.recipe)Object.assign(added,{drawingRecipe:r.recipe})
        add(added)
      }}/>
      <img src={logo} alt="灵析"/>
      {assetEdit&&<div className="lx-mode lx-accept"><button onClick={close}>返回文档</button><button onClick={()=>output('lxart')}>应用到素材</button></div>}
      {!assetEdit&&<button title="主页" onClick={close}><HomeOutlined/></button>}
      {frame?<span>画板工具　{frame.w} × {frame.h} px</span>:transformDraft?<div className="lx-mode lx-accept"><span>自由变换</span>
        <button onClick={()=>finishTransform(false)}>取消 Esc</button><button onClick={()=>finishTransform(true)}>应用 Enter</button></div>:
      <nav>{Object.entries(menus).map(([name,actions])=><div key={name} className="lx-menu">
        <button aria-expanded={menu===name} onClick={()=>setMenu(menu===name?'':name)}>{name}</button>
        {menu===name&&drawMenu(actions)}
      </div>)}</nav>}
      {newVector&&<button title="新建文档并选择矢量稿" onClick={()=>setPopup('new')}>新建矢量稿</button>}
      {openSource&&<button onClick={()=>confirmSwitch(openSource)} title="打开 AI / PSD / PSB / LXVT / LXPX　Ctrl+O"><FolderOpenOutlined/> 打开源稿</button>}
      <div className="lx-spacer"/>
      {boards.length>1&&<select aria-label="切换画板" className="lx-board-switch" value={board} disabled={busy||!!transformDraft||!!frame} onChange={e=>switchBoard(+e.target.value)}>
        {boards.map((b,i)=><option key={i} value={i}>{i+1}　{b.name}</option>)}</select>}
      <button className="lx-title" onClick={()=>showPanel(1)} title="画板名称与尺寸">{dirty?'● ':''}{boards.length>1?board+1+' / '+boards.length:sheet.name}</button>
      <button onClick={()=>view('out')} title="缩小"><MinusOutlined/></button>
      <button onClick={()=>view('real')} title="实际大小">{+(zoom*100).toFixed(1)}%</button>
      <button onClick={()=>view('in')} title="放大"><PlusOutlined/></button>
      <button onClick={()=>view('fit')} title="适合画板"><ZoomInOutlined/></button>
      <div className="lx-search" hidden={!!transformDraft}><SearchOutlined/><input placeholder="搜索帮助" value={query}
        onFocus={()=>setMenu('search')} onClick={()=>setMenu('search')}
        onChange={e=>{setQuery(e.target.value);setMenu('search')}}/>
        {menu==='search'&&drawMenu([...Object.values(menus).flat(),...toolList.map(([id,name,key]):Action=>[name,()=>chooseTool(id),key])].filter(([name])=>name.includes(query)).slice(0,12))}
      </div>
      <div className="lx-controls">
        <button title={minimize?'最小化':'收起面板'} onClick={minimize??(()=>setPanels(!panels))}><MinusOutlined/></button>
        <button title="切换全屏" onClick={maximize??full}><BorderOutlined/></button>
        <button title={assetEdit?'返回文档':'退出编辑器'} onClick={close}><CloseOutlined/></button>
      </div>
    </header>
    <div className="lx-studio">
      <aside className="lx-tools">
        <div className="lx-grid">{toolList.map(([key,name,shortcut,Icon])=>
          <button key={key} aria-label={name} title={name+' ('+keyLabel(shortcut)+')'} aria-pressed={tool===key} onClick={()=>chooseTool(key)}>
            <Icon className={key==='ellipse'?'lx-oval':''}/></button>)}
          <button title="画板工具 (Shift+O)" aria-label="画板工具" aria-pressed={!!frame} onClick={beginResize}><ExpandOutlined/></button>
        </div>
        <div className="lx-paints">
          <button title="描边" aria-pressed={strokeMode} style={{borderColor:outline==='none'?'#617780':outline}} onClick={()=>{setStrokeMode(true);showPanel(0)}}/>
          <button title="填充" aria-pressed={!strokeMode} style={{background:color==='none'?'transparent':color}} onClick={()=>{setStrokeMode(false);showPanel(0)}}/>
          <button title="交换填充和描边" aria-label="交换填充和描边" onClick={swapPaints}><SwapOutlined/></button>
        </div>
        <span>{toolList.find(t=>t[0]===tool)?.[1]}</span>
      </aside>
      <Stage fillRegion={paintSelection} failSelection={message} boards={boards} activeBoard={board} boxes={boxes} activate={i=>switchBoard(i,false)} placeBoards={placeBoards} boardEdit={boardEdit} autoSelect={autoSelect} controls={controls} transforming={!!transformDraft} {...{photoshop,region,setRegion,sheet:hoverFont?{...sheet,layers:sheet.layers.map(n=>n===selected?{...n,font:hoverFont}:n)}:sheet,images,ids,selectMany,tool,setTool:chooseTool,color,outline,penSize,keepRatio,selected,select,change,command,setZoom,space}}
        crop={area=>{
          setRegion(undefined);change({...sheet,w:area.w,h:area.h,layers:sheet.layers.map(i=>({...i,x:i.x-area.x,y:i.y-area.y}))},'裁剪画板')
          select();chooseTool('select');view('fit')
        }}
        textFocus={focusText} pick={applyColor}/>
      <aside className="lx-right" key={frame?'board':'props'}>
        {boardEdit?<BoardTransform edit={boardEdit}/>:<>
        {photoshop&&tool==='select'&&<div className="lx-options">
          <label><input type="checkbox" checked={autoSelect} onChange={e=>setAutoSelect(e.target.checked)}/> 自动选择图层</label>
          <label><input type="checkbox" checked={controls} onChange={e=>setControls(e.target.checked)}/> 显示变换控件</label>
        </div>}
        <Tabs names={panelNames} active={panel} choose={setPanel}/>
        <section className="lx-upper">
          {panel===0&&<ColorPanel value={strokeMode?outline:color} pick={applyColor}/>}
          {panel===1&&<div className="lx-stack">
            <input aria-label="画板名称" value={sheet.name} onChange={e=>change({...sheet,name:e.target.value},'重命名画板',true)}/>
            <div>{sheet.w} × {sheet.h} px</div>
            <label>背景色 <input type="color" value={sheet.bg==='none'?'#ffffff':sheet.bg}
              onChange={e=>change({...sheet,bg:e.target.value},'画板背景',true)}/></label>
            <button onClick={()=>change({...sheet,bg:sheet.bg==='none'?'#ffffff':'none'},'画板背景')}>{sheet.bg==='none'?'恢复白底':'透明背景'}</button>
            <button onClick={beginResize}>调整画板尺寸　Shift+O</button>
            <div className="lx-row"><button disabled={!!assetEdit} onClick={()=>setPopup('add')}>新建画板</button>
              <button disabled={!!assetEdit} onClick={()=>appendBoard({...sheet,name:sheet.name+' 副本'})}>复制画板</button>
              <button disabled={boards.length===1} onClick={deleteBoard}>删除画板</button></div>
            <button disabled={boards.length<2} onClick={()=>setPopup('arrange')}>自动排布画板</button>
            {boards.map((b,i)=><button key={i} aria-pressed={board===i} onClick={()=>switchBoard(i)}>{i+1}　{b.name}　{b.w} × {b.h}</button>)}
            <button onClick={()=>view('fit')}>适合画板</button>
          </div>}
          {panel===2&&<div className="lx-stack">
            <button onClick={()=>chooseFile(true)}><PlusOutlined/> 置入本地图片</button>
            <input value={filter} placeholder="搜索素材" onChange={e=>{setFilter(e.target.value);setLimit(18)}}/>
            {!!subjects.length&&<small>拖入画板置入{assetEdit?'':'，双击编辑图片'}</small>}
            <div className="lx-gallery">{subjects.slice(0,limit).map((a,i)=><button key={i} title={a.name} draggable
              aria-pressed={picked===a} onClick={()=>setPicked(a)} onDoubleClick={()=>editImage(a)}
              onKeyDown={e=>{if(e.key==='Enter'&&!assetEdit)editImage(a)}}
              onDragStart={e=>{e.dataTransfer.setData('application/x-lingxi-material',String(i));e.dataTransfer.effectAllowed='copy'}}>
              <AssetThumb asset={a}/><span>{a.name}</span></button>)}</div>
            {picked&&subjects.includes(picked)&&<button onClick={()=>placeImages([picked])}>置入所选图片</button>}
            {subjects.length>limit && <button onClick={()=>setLimit(limit+18)}>加载更多</button>}
            {!subjects.length&&<small>可直接拖入图片，或从本地置入</small>}
          </div>}
          {panel===3&&(fileId&&versions ? versions(fileId,version=>load(version,false)) :
            <p><small>从项目打开文件后，可在这里查看该文件的历史版本。</small></p>)}
        </section>
        <Tabs names={bottomNames} active={bottom} choose={setBottom}/>
        {bottom===0&&<>
          {multi?<h4>已选择 {chosen.length} 个对象</h4>:<>
          {selected?.kind==='text'&&<div className="lx-stack">
            <input ref={textBox} aria-label="编辑文字" disabled={!editable} value={selected.text} onChange={e=>patch({text:e.target.value,name:e.target.value || '文字'},'编辑文字',true)}/>
            <div className="lx-row"><SystemFont value={selected.font} sample={selected.text} preview={setHoverFont} apply={font=>patch({font},'字体')}/>
              <button aria-pressed={selected.bold} onClick={()=>patch({bold:!selected.bold},'字体')}>加粗</button></div>
          </div>}
          {!multi&&selected&&['rect','ellipse','stroke'].includes(selected.kind)&&<button aria-label="路径转选区" title="路径转选区 Ctrl+Enter · Alt 减去" onClick={e=>convertSelection(e.altKey)}><AreaIcon/></button>}
          {!multi&&selected?.kind==='rect'&&editable&&true&&<SplitGrid unit="px" rect={selected} apply={s=>{
            const {layers,precision}=splitLayer(selected,s,sheet.precision)
            change({...sheet,precision,layers:sheet.layers.flatMap(n=>n===selected?layers:[n])},'拆分为网格')
            selectMany(layers.map(i=>i.id));setTool('select')
          }}/>}
          {!multi&&<InkPair fill={color} stroke={outline} swap={swapPaints}/>}<h4>变换</h4>
          <fieldset className="lx-transform" key={active??'art'} disabled={!!selected&&!editable}>
            <div className="lx-anchor" title="变换参考点">{Array.from({length:9},(_,i)=>
              <button key={i} title={'参考点 '+(i+1)} aria-pressed={anchor===i} onClick={()=>setAnchor(i)}/>)}</div>
            <div className="lx-fields">
              <Field title="X" value={selected?selected.x+selected.w*(anchor%3)/2:0} update={x=>patch({x:x-(selected?.w??0)*(anchor%3)/2})} unit="px"/>
              <Field title="宽" min={1} max={Number.MAX_SAFE_INTEGER} value={selected?.w??sheet.w} update={v=>dim('w',v)} unit="px"/>
              <Field title="Y" value={selected?selected.y+selected.h*Math.floor(anchor/3)/2:0} update={y=>patch({y:y-(selected?.h??0)*Math.floor(anchor/3)/2})} unit="px"/>
              <Field title="高" min={1} max={Number.MAX_SAFE_INTEGER} value={selected?.h??sheet.h} update={v=>dim('h',v)} unit="px"/>
              <Field title="角度" value={selected?.angle??0} update={angle=>patch({angle:angle%360})} unit="°"/>
              <label><input type="checkbox" checked={keepRatio} onChange={e=>setRatio(e.target.checked)}/> 等比例</label>
            </div>
            <div className="lx-flip"><button title="水平翻转" onClick={()=>patch({flipX:!selected?.flipX})}><SwapOutlined/></button>
              <button title="垂直翻转" onClick={()=>patch({flipY:!selected?.flipY})}><RetweetOutlined/></button></div>
          </fieldset>
          {!multi&&selected&&['rect','ellipse'].includes(selected.kind)&&<Sides value={selected.side} change={side=>patch({side},'描边位置')}/>}
          {multi&&editable&&chosen[0]?.group&&chosen.every(n=>n.group===chosen[0].group)&&<GroupEdge apply={(ink,w)=>void task(async()=>{
            if(!w){message('轮廓宽度须大于零');return}
            const family=sheet.layers.filter(n=>n.group===chosen[0].group)
            const edge=await groupEdge(sheet,family,imageCache.current,ink,w)
            await cache(edge.src!)
            change({...sheet,layers:sheet.layers.flatMap(n=>n===family[0]?[edge,n]:[n])},'添加组外轮廓')
            selectMany([...ids,edge.id])
          })}/>}
          {selected&&<Mixing value={selected.blend} disabled={!editable} change={blend=>change({...sheet,layers:sheet.layers.map(n=>ids.includes(n.id)?{...n,blend}:n)},'混合模式')}/>}
          {selected&&<label className="lx-channel">不透明度<input type="range" min="0" max="100" disabled={!editable} value={selected.opacity}
            onChange={e=>patch({opacity:+e.target.value},'不透明度',true)}/>{selected.opacity}%</label>}
          </>}
          <h4>{multi?'所选对象对齐':'对齐画板'}</h4>
          <div className="lx-row">{alignment.map(([name,Icon],i)=><button key={name} title={name} disabled={!editable} onClick={()=>align(i,name)}><Icon/></button>)}</div>
          <h4>图形剪切</h4>
          <div className="lx-row">{combine.map(([name,op,Icon])=><button key={name} disabled={multi||!editable||index<1} title={name+' · 与下一图层合成图片，可撤销'} onClick={()=>merge(op)}><Icon/></button>)}</div>
          <h4>快捷操作</h4>
          <div className="lx-row">
            <button title="撤销" disabled={!cursor} onClick={()=>jump(cursor-1)}><UndoOutlined/></button>
            <button title="重做" disabled={cursor===history.length-1} onClick={()=>jump(cursor+1)}><RedoOutlined/></button>
            <button title="复制图层" disabled={!selected} onClick={duplicate}><CopyOutlined/></button>
            <button title="删除图层" disabled={!editable} onClick={remove}><DeleteOutlined/></button>
            <button title={assetEdit?'应用到素材':'另存分层画板'} onClick={()=>output('lxart')}><SaveOutlined/></button>
            <button title="导出 PNG" onClick={()=>output('png')}><ExportOutlined/></button>
          </div>
        </>}
        {bottom===1&&<>
          <div className="lx-row">
            <button title="上移" disabled={!editable||index===sheet.layers.length-1} onClick={()=>move(1)}><ArrowUpOutlined/></button>
            <button title="下移" disabled={!editable||index<1} onClick={()=>move(-1)}><ArrowDownOutlined/></button>
            <button title="复制" disabled={!selected} onClick={duplicate}><CopyOutlined/></button>
            <button title="删除" disabled={!editable} onClick={remove}><DeleteOutlined/></button>
          </div>
          {sheet.layers.map(i=><div key={i.id} className={'lx-layer'+(ids.includes(i.id)?' current':'')}>
            <button title={i.hidden?'显示':'隐藏'} onClick={()=>change({...sheet,layers:sheet.layers.map(j=>i===j?{...j,hidden:!j.hidden}:j)},'图层可见性')}>
              {i.hidden?<EyeInvisibleOutlined/>:<EyeOutlined/>}</button>
            <button title={i.name} disabled={i.locked} onClick={e=>{
              if(photoshop&&e.shiftKey&&index>=0){
                const pos=sheet.layers.indexOf(i)
                selectMany(sheet.layers.slice(Math.min(index,pos),Math.max(index,pos)+1).filter(n=>!n.hidden&&!n.locked).map(n=>n.id))
              }else if((e.ctrlKey||e.metaKey||e.shiftKey)&&!i.hidden&&!i.locked)selectMany(ids.includes(i.id)?ids.filter(id=>id!==i.id):[...ids,i.id])
              else select(i.id)
              setTool('select')
            }} onDoubleClick={()=>{setBottom(0);if(i.kind==='text')focusText()}}>
              {i.group&&<small>组 · </small>}{i.src?<img src={i.src}/>:<span style={{background:i.color}}/>}{i.name}</button>
            <button aria-label={i.locked?'解锁图层':'锁定图层'} aria-pressed={!!i.locked} title={i.locked?'解锁':'锁定'} onClick={()=>change({...sheet,layers:sheet.layers.map(j=>i===j?{...j,locked:!j.locked}:j)},'图层锁定')}>
              {i.locked?<LockOutlined/>:<UnlockOutlined/>}</button>
          </div>).reverse()}
          {!sheet.layers.length&&<p>画板上还没有对象</p>}
        </>}
        {bottom===2&&<div className="lx-stack">
          <button aria-pressed={tool==='brush'} onClick={()=>chooseTool('brush')}>画笔</button>
          <button aria-pressed={tool==='pen'} onClick={()=>chooseTool('pen')}>铅笔 · 三分之一笔宽</button>
          <label>笔宽 {penSize} px<input type="range" min="1" max="160" value={penSize} onChange={e=>setPen(+e.target.value)}/></label>
          {selected&&<Field title="描边" value={selected.weight} min={0} max={400} update={weight=>patch({weight},'描边宽度')} unit="px"/>}
        </div>}
        </>}
      </aside>
    </div>
    <footer><span>{owner?'负责　'+owner:project?'项目　'+project:'本地画板'}</span>
      <span className="lx-info">{frame?frame.w+' × '+frame.h+' px　画板工具':<>{transformDraft?'拖动角点等比缩放 · Shift 切换比例 · Alt 从中心缩放　':region?region.w+' × '+region.h+' px 选区　':tool==='crop'?'拖出裁剪框，回车确认，Esc 取消　':multi?chosen.length+' 个对象　':selected?selected.name+'　':''}{sheet.w} × {sheet.h} px　{dirty?'未保存':''}</>}</span><span>灵析编辑器　v0.1</span></footer>
    {typing&&<InlineType draft={typing} close={()=>setTyping(undefined)}/>}
    {(notice||busy)&&<div role="status" className="lx-notice">{busy?'处理中…':notice}</div>}
    {(popup==='new'||popup==='add')&&<BoardDialog initialCover={sheet.cover} mode={popup} name={popup==='new'?'未命名画板':'画板 '+(boards.length+1)}
      w={popup==='new'?boardDefaults()[0]:sheet.w} h={popup==='new'?boardDefaults()[1]:sheet.h} cancel={()=>setPopup(null)}
      apply={(name,w,h,count,cover)=>{
        setPopup(null)
        if(popup==='add')appendBoard({...empty(w,h,name),cover},count)
        else confirmSwitch(()=>void open({boards:boardSeries({...empty(w,h,name),cover},count),active:0}))
      }} vector={popup==='new'&&newVector?(w,h,count,name,cover)=>{setPopup(null);confirmSwitch(()=>newVector(w,h,count,name,cover))}:undefined}/>}
    {popup==='arrange'&&<ArrangeDialog boxes={boxes} unit="px" initial={grid} cancel={()=>setPopup(null)} apply={(next,g)=>{
      setPopup(null);setGrid(g);placeBoards(next,board)
    }}/>}
    {popup&&popup!=='new'&&popup!=='add'&&popup!=='arrange'&&<div className="lx-shade" onPointerDown={e=>{if(e.currentTarget===e.target)setPopup(null)}}>
      <div className="lx-dialog" role="dialog">
        <button className="lx-close" title="关闭" onClick={()=>setPopup(null)}><CloseOutlined/></button>
        {popup==='help'&&<><h3>灵析编辑器</h3><p>滚轮以鼠标为中心缩放，按住空格拖动画布。V 选择，Shift 加选或约束移动，Alt 拖动复制。Ctrl+T 后拖边框缩放或拖顶部圆点旋转。双击文字可修改内容。</p>
          <p>{photoshop?'M 矩形选框　U 形状　Shift+U 切换形状　Ctrl+D 取消选区':'M 矩形　L 椭圆'}　B 画笔　I 吸管　C 裁剪<br/>拖出裁剪框后按 Enter 确认，Esc 取消。Ctrl+J 复制所选图层。</p>
          <p>拖入图片可置入当前画板。图层按从上到下排列，图形剪切会将当前图层与下一层合成为图片。</p>
          <p>Ctrl+Z 撤销　Ctrl+Shift+Z 重做　Ctrl+0 适合画板<br/>Ctrl+Shift+S 另存为　Ctrl+Alt+Shift+W 导出 PNG</p></>}
        {popup==='home'&&<><h3>灵析编辑器</h3><button onClick={showNew}><PlusSquareOutlined/> 新建文档</button>
          {openSource&&<button onClick={()=>{setPopup(null);confirmSwitch(openSource)}}><FolderOpenOutlined/> 打开 AI / PSD 源稿</button>}
          <button onClick={()=>{setPopup(null);chooseFile(false)}}><FolderOpenOutlined/> 打开图片或画板</button>
          <button onClick={()=>setPopup(null)}>返回编辑</button></>}
      </div>
    </div>}
    {dialog}
  </main>
}
