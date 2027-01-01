import {digest as aiDigest} from './document'
import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import type { EditorEdit, EditorResource, EditorSessionView } from '../../shared/designEditor'
import { getDesignArchiveDocument, updateDesignArchive, type DesignArchive } from './archive'
import { nativeDesignDocumentCodec } from './codec'
import { readDesignColors, setDesignColors } from './colors'
import type { EditorSource } from './displaySource'
import type { DesignDocument } from './document'
import { convertDesignPalette, type IccConversionOptions } from './icc'
import { readRasterDocument, replaceDocumentParts, setRasterDocument } from './raster'
import { packSmartDocument, unpackSmartDocument } from './smartDocument'
import { importDesignSwatches, type SwatchImportOptions } from './swatches'
import { readVectorDocument, setVectorDocument } from './vector'

import { changeText, resizeText, swapOrder, translate } from './sourceEdits'

interface EditorSession {
  history?: { past: DesignDocument[]; current: DesignDocument; future: DesignDocument[] }
  document: DesignDocument
  archive: DesignArchive
  revision: number
  saving?: boolean
  parent?: { sessionId: string; part: string; sha256: string }
}

export class DesignEditorSessions {
  private readonly sessions = new Map<string, EditorSession>()
  private opening = 0

  constructor(private readonly loadAdobe?: (path: string) => Promise<EditorSource>) {}

  async open(path: string): Promise<EditorSessionView> {
    if (this.sessions.size + this.opening >= 4) throw new Error('打开的编辑文档过多，请先关闭一个')
    this.opening++
    try {
      const extension = extname(path).toLowerCase()
      let archive: DesignArchive
      let opening:EditorSource|undefined
      if (extension === '.lxvt' || extension === '.lxpx') archive = await nativeDesignDocumentCodec.readArchive(path)
      else if (extension === '.ai' || extension === '.psd' || extension === '.psb') {
        if(this.loadAdobe){
          opening=await this.loadAdobe(path)
          if(!opening.document){
            if(!opening.preview)throw new Error('未找到可显示的内容')
            // No writable session is created for a reference-only file.
            return {sessionId:randomUUID(),revision:0,previewOnly:true,preview:opening.preview,
              compatibility:opening.compatibility,document:{format:'lingxi.raster',version:1,
                width:1,height:1,pixelFormat:'rgba8',layers:[]}}
          }
          archive=updateDesignArchive(opening.document)
        }else{
          const read = extension === '.ai'
            ? (await import('./illustratorImport')).readIllustratorEditable
            : (await import('./photoshopImport')).readPhotoshopEditable
          archive=updateDesignArchive(await read(path))
        }
      } else throw new Error('编辑器不支持此文件类型')
      const session: EditorSession = { archive, document: getDesignArchiveDocument(archive), revision: 1 }
      const id = randomUUID()
      const view = this.view(id, session)
      this.sessions.set(id, session)
      return {...view,preview:opening?.preview,compatibility:opening?.compatibility}
    } finally {
      this.opening--
    }
  }

  get(id: string): EditorSessionView { return this.view(id, this.session(id)) }

  edit(id: string, expected: number, edit: EditorEdit): EditorSessionView {
    const session = this.current(id, expected)
    const current = session.document
    if(edit.type==='batch'){
      if(!edit.edits.length||edit.edits.length>512||edit.edits.some(e=>e.type==='batch'))throw Error('无效的批量操作')
      const tmp=randomUUID(),draft={...session,history:undefined}
      this.sessions.set(tmp,draft)
      try{for(const op of edit.edits)this.edit(tmp,draft.revision,op);session.document=draft.document}
      finally{this.sessions.delete(tmp)}
    }else if (current.manifest.kind === 'vector') {
      const vector=readVectorDocument(current)
      if(edit.type==='artboard'&&edit.add){
        const {w,h,count=1,name,board}=edit
        const current=vector.artboards[board]
        if(!current||!Number.isInteger(count)||count<1||count>100||![w,h].every(n=>Number.isFinite(n)&&n>0))
          throw Error('请检查画板尺寸和数量')
        const x=vector.artboards.reduce((right,b)=>Math.max(right,b.rect[2]),current.rect[2])+64
        const columns=Math.ceil(Math.sqrt(count)),number=/^画板 (\d+)$/.exec(name)
        for(let i=0;i<count;i++){
          const left=x+i%columns*(w+64),top=current.rect[1]-Math.floor(i/columns)*(h+64)
          const label=count===1?name:number?'画板 '+(Number(number[1])+i):name+' '+(i+1)
          vector.artboards.push({name:label,cover:edit.cover,rect:[left,top,left+w,top-h]})
        }
      }else if(edit.type==='layout'){
        const {boxes,owners}=edit
        if(boxes.length!==vector.artboards.length||owners.length!==vector.nodes.length||
           boxes.some(b=>![b.x,b.y,b.w,b.h,b.dx,b.dy].every(Number.isFinite)||b.w<=0||b.h<=0))
          throw Error('画板布局无效')
        boxes.forEach(({x,y,w,h,cover},i)=>{
          vector.artboards[i].rect=[x,-y,x+w,-y-h]
          if(cover!==undefined)vector.artboards[i].cover=cover??undefined
        })
        vector.nodes.forEach((node,i)=>{
          const delta=boxes[owners[i]]
          if(delta&&(delta.dx||delta.dy)&&(node.type==='path'||node.type==='text')){
            if(node.locked)throw Error('请先解锁对象')
            translate(node,delta.dx,delta.dy)
          }
        })
      }else if(edit.type==='project-art'){
        const keep=new Map(edit.nodes.map(n=>[n.id,n]))
        const frozen=new Set<string>()
        for(const n of vector.nodes)if(n.locked||frozen.has(n.parentId)){
          frozen.add(n.id)
          if(JSON.stringify(n)!==JSON.stringify(keep.get(n.id)))throw Error('请先解锁对象')
        }
        if(edit.precision)vector.precision=edit.precision
        vector.nodes=edit.nodes;vector.images=edit.images;vector.artboards=edit.artboards
      }else if(edit.type==='group'){
        const members=vector.nodes.filter(n=>edit.ids.includes(n.id))
        if(members.length<2||members.some(n=>n.parentId!==members[0].parentId||n.locked||n.type==='layer'))throw Error('请选择未锁定的同级对象')
        const parent=members[0].parentId,id=randomUUID()
        const at=vector.nodes.indexOf(members[0])
        vector.nodes.splice(at,0,{id,parentId:parent,type:'group',name:'编组',appearance:{opacity:1},order:members[0].order,visible:true,locked:false})
        members.forEach(n=>{n.parentId=id})
      }else if(edit.type==='draw'||edit.type==='insert'){
        const [l,t,r,b]=vector.artboards[edit.board].rect
        const x=(l+r)/2,y=(t+b)/2
        const parent=vector.nodes.find(n=>n.type==='layer'&&!n.locked&&n.visible&&!n.parentId)
        if(!parent)throw Error('请先解锁可见图层')
        const base={id:randomUUID(),parentId:parent.id,visible:true,locked:false,order:vector.nodes.length}
        const ink={model:'rgb' as const,channels:(edit.rgb??[24,115,128]) as [number,number,number]}
        if(edit.type==='insert'&&edit.kind==='text'){
          vector.nodes.push({...base,name:'文字',type:'text',text:edit.text||'文字',font:edit.font||'sans-serif',size:24,
            anchor:edit.at?[edit.at[0],-edit.at[1]]:[x,y],appearance:{opacity:1,fill:ink}})
        }else{
          const closed=edit.type==='draw'?edit.closed:true
          const flip=([a,b]:number[]):[number,number]=>[a,-b]
          const points=edit.type==='draw'?edit.points.map(p=>({...p,anchor:flip(p.anchor),left:flip(p.left),right:flip(p.right)})):
            edit.kind==='ellipse'?Array.from({length:4},(_,i)=>{
              const t=i*Math.PI/2,point=(d:number):[number,number]=>[x+50*Math.cos(t)-d*Math.sin(t),y+50*Math.sin(t)+d*Math.cos(t)]
              return {anchor:point(0),left:point(-27.61424),right:point(27.61424),smooth:true}
            }):
            [[-1,-1],[1,-1],[1,1],[-1,1]].map(([a,b])=>{const anchor:[number,number]=[x+50*a,y+50*b];return {anchor,left:anchor,right:anchor,smooth:false}})
          vector.nodes.push({...base,name:edit.type==='draw'?edit.name:'图形',type:'path',points,closed,fillRule:'nonzero',appearance:closed?{opacity:1,fill:ink}:
            {opacity:1,stroke:{paint:ink,width:edit.type==='draw'?edit.width:1,cap:'round',join:'round',miterLimit:4}}})
        }
      }else{
      const item = vector.nodes.find(node => node.id === edit.id)
      if (!item || item.locked&&edit.type!=='lock') throw new Error('找不到对象或对象已锁定')
      const byId = new Map(vector.nodes.map(node => [node.id,node]))
      for (let parent = byId.get(item.parentId); parent; parent = byId.get(parent.parentId)) {
        if (parent.locked) throw new Error('上级图层已锁定')
      }
      if(edit.type==='lock')item.locked=edit.locked
      else if(edit.type==='ungroup'&&item.type==='group'){
        for(const child of vector.nodes)if(child.parentId===item.id){
          if(child.locked)throw Error('请先解锁组内对象')
          child.parentId=item.parentId
        }
        vector.nodes=vector.nodes.filter(n=>n!==item)
      }else if(edit.type==='delete'&&item.type!=='layer'){
        const remove=new Set([item.id])
        for(const n of vector.nodes)if(remove.has(n.parentId)){
          if(n.locked)throw Error('请先解锁组内对象')
          remove.add(n.id)
        }
        vector.nodes=vector.nodes.filter(n=>!remove.has(n.id))
      }else if(edit.type==='duplicate'&&(item.type==='text'||item.type==='path')){
        const copied=structuredClone(item)
        copied.id=randomUUID();copied.name+=' 副本';translate(copied,edit.dx??0,edit.dy??0)
        vector.nodes.push(copied)
      }else if(edit.type==='transform'&&item.type==='path'){
        const all=[...item.points,...(item.subpaths??[]).flatMap(l=>l.points)]
        let left=Infinity,right=-Infinity,top=-Infinity,bottom=Infinity
        for(const {anchor:[x,y]} of all){left=Math.min(left,x);right=Math.max(right,x);top=Math.max(top,y);bottom=Math.min(bottom,y)}
        const cx=(left+right)/2,cy=(top+bottom)/2,a=-edit.degrees*Math.PI/180
        for(const k of all)for(const p of [k.anchor,k.left,k.right]){
          const u=(p[0]-cx)*edit.sx,v=(p[1]-cy)*edit.sy
          p[0]=cx+u*Math.cos(a)-v*Math.sin(a);p[1]=cy+u*Math.sin(a)+v*Math.cos(a)
        }
      }else if(edit.type==='font'&&item.type==='text'){item.font=edit.font;for(const run of item.runs??[])run.font=edit.font}
      else if(edit.type==='exchange'&&item.type==='path'){
        const {fill,stroke}=item.appearance
        item.appearance.fill=stroke?.paint
        item.appearance.stroke=fill?{width:1,cap:'butt',join:'miter',miterLimit:4,...stroke,paint:fill}:undefined
      }else if(edit.type==='stroke'&&item.type==='path'){
        item.appearance.stroke=edit.width?{cap:'butt',join:'miter',miterLimit:4,...item.appearance.stroke,
          width:edit.width,paint:edit.rgb?{model:'rgb',channels:edit.rgb as [number,number,number]}:item.appearance.stroke?.paint??{model:'rgb',channels:[0,0,0]}}:undefined
      }else if (edit.type === 'move') translate(item, edit.dx, edit.dy)
      else if (edit.type === 'swap') swapOrder(vector.nodes,item,edit.sibling)
      else if (edit.type === 'text-size') resizeText(item,edit.size)
      else if (edit.type === 'text' && item.type === 'text') {
        changeText(item,edit.text,edit.runs)
      } else if (edit.type === 'text-layout' && item.type === 'text' && item.layout && edit.layout?.kind === item.layout.kind) {
        item.layout = edit.layout
      } else if (edit.type === 'live-effects' && item.type === 'path') {
        if (!Array.isArray(edit.effects)) throw new Error('实时效果参数缺失')
        item.appearance.effects = edit.effects
      } else if (edit.type === 'fill' && (item.type === 'path' || item.type === 'text')) {
        item.appearance.fill = edit.paint
        if(item.appearance.finish?.ramp)delete item.appearance.finish.ramp
        if (item.type === 'text') for (const run of item.runs ?? []) run.fill=edit.paint
      } else if (edit.type === 'path' && item.type === 'path') {
        item.points = edit.points
        if(edit.subpaths)item.subpaths=edit.subpaths
        item.closed = edit.closed ?? item.closed
      } else if (edit.type === 'layer' && edit.x === undefined && edit.y === undefined) {
        if (edit.name !== undefined) item.name = edit.name
        if (edit.visible !== undefined) item.visible = edit.visible
        if (edit.opacity !== undefined) item.appearance.opacity = edit.opacity
        if (edit.order !== undefined) item.order = edit.order
      } else throw new Error('当前矢量对象不支持此操作')
      }
      session.document = setVectorDocument(current, vector)
    } else {
      const raster = readRasterDocument(current)
      let base=current
      if(edit.type==='ai-pixels'){
        if(raster.pixelFormat!=='rgba8')throw Error('快速编辑仅支持 8 位 RGB，请用独立编辑器处理此文档')
        if(!(edit.data instanceof Uint8Array)||edit.data.length!==edit.w*edit.h*4)throw Error('生成像素格式不正确')
        const pixels='pixels-'+randomUUID(),data=Buffer.from(edit.data),sha256=aiDigest(data)
        base={...current,blobs:new Map(current.blobs).set(sha256,data),manifest:{...current.manifest,parts:[...current.manifest.parts,{key:pixels,sha256,size:data.length}]}}
        const old=raster.layers.find(n=>n.id===edit.id)
        if(old){
          if(old.locked||!(old as any).aiRun)throw Error('请先解锁 AI 图层')
          Object.assign(old,{pixels,aiRun:edit.aiRun})
        }else{
          for(const n of raster.layers)if(!n.parentId)n.order++
          raster.layers.push(Object.assign({id:randomUUID(),name:edit.name,type:'pixels' as const,visible:true,parentId:'',opacity:1,order:0,pixels,bounds:{x:edit.x,y:edit.y,width:edit.w,height:edit.h}},{aiRun:edit.aiRun}))
        }
      }else if(edit.type==='insert'||edit.type==='draw'){
        const [r,g,b]=edit.rgb??[24,115,128]
        const [x,y]=edit.type==='insert'&&edit.at?edit.at:[raster.width/2,raster.height/2]
        const layer:import('../../shared/rasterDesign').RasterLayer={
          id:randomUUID(),parentId:'',name:edit.type==='draw'?edit.name:'文字',type:'pixels',visible:true,opacity:1,order:0,
          bounds:{x:0,y:0,width:0,height:0}
        }
        if(edit.type==='insert'&&edit.kind==='text'){
          layer.text={text:edit.text||'文字',transform:[1,0,0,1,x,y],style:{font:{name:edit.font||'sans-serif'},fontSize:24,fillColor:{r,g,b}}}
        }else if(edit.type==='draw'){
          layer.vectorMask={paths:[{open:!edit.closed,operation:'combine',fillRule:'non-zero',knots:edit.points.map(k=>({linked:k.smooth,points:[...k.left,...k.anchor,...k.right]}))}]}
          if(edit.closed)layer.vectorFill={type:'color',color:{r,g,b}}
          else layer.documentPath='work'
        }else throw Error('请在画布上拖动绘制形状')
        for(const i of raster.layers)if(!i.parentId)i.order++
        raster.layers.push(layer)
      }else{
      const item = raster.layers.find(layer => layer.id === edit.id)
      if (!item) throw new Error('找不到位图图层')
      const index=new Map(raster.layers.map(n=>[n.id,n]))
      for(let n=index.get(item.parentId);n;n=index.get(n.parentId))if(n.locked)throw Error('上级图层已锁定')
      if(edit.type==='lock')item.locked=edit.locked
      else if(item.locked)throw Error('图层已锁定')
      else if(edit.type==='ai-detach'){delete (item as any).aiRun;item.name='图片'}
      else if(edit.type==='selection-copy'){
        if(!item.pixels||item.text||item.placement||item.vectorMask||!edit.mask?.paths.length)throw Error('请先选择未变换且没有矢量蒙版的像素层')
        const source=current.manifest.parts.find(p=>p.key===item.pixels)
        if(!source)throw Error('找不到像素内容')
        const key='pixels-'+randomUUID()
        base={...current,manifest:{...current.manifest,parts:[...current.manifest.parts,{...source,key}]}}
        const copy={...item,id:randomUUID(),pixels:key,vectorMask:edit.mask,name:item.name+' · 选区',placement:edit.matrix}
        for(const n of raster.layers)if(n.parentId===item.parentId&&n.order>=copy.order)n.order++
        if(edit.matrix)item.vectorMask={...edit.mask,invert:true}
        raster.layers.push(copy)
      }else if(edit.type==='matrix'&&item.type==='pixels')item.placement=edit.matrix
      else if(edit.type==='font'&&item.text){
        item.text.style={...item.text.style,font:{name:edit.font}}
        for(const run of item.text.styleRuns??[])run.style.font={name:edit.font}
      }else if (edit.type === 'move') translate(item, edit.dx, edit.dy)
      else if (edit.type === 'swap') swapOrder(raster.layers,item,edit.sibling)
      else if (edit.type === 'text-size') resizeText(item,edit.size)
      else if (edit.type === 'fill' && edit.paint?.model === 'rgb' && (item.text || item.vectorFill)) {
        const [r,g,b]=edit.paint.channels
        if (![r,g,b].every(n=>Number.isFinite(n)&&n>=0&&n<=255)) throw new Error('填充颜色无效')
        if (item.text) {
          item.text.style={...item.text.style,fillColor:{r,g,b}}
          for (const run of item.text.styleRuns??[]) run.style.fillColor={r,g,b}
        } else item.vectorFill={type:'color',color:{r,g,b}}
      }
      else if (edit.type === 'text') changeText(item,edit.text)
      else if (edit.type === 'adjustment' && item.adjustment?.type === edit.value?.type) {
        item.adjustment = edit.value
      } else if (edit.type === 'mask' && item.mask) {
        const { x, y, enabled, density, feather } = edit.properties
        item.mask.x = x ?? item.mask.x
        item.mask.y = y ?? item.mask.y
        item.mask.enabled = enabled ?? item.mask.enabled
        item.mask.density = density ?? item.mask.density
        item.mask.feather = feather ?? item.mask.feather
      } else if (edit.type === 'vector-mask' && item.vectorMask) {
        if (!edit.value) throw new Error('缺少矢量蒙版数据')
        item.vectorMask = edit.value
        delete item.vectorOrigination
      } else if (edit.type === 'smart-filters' && item.smart?.filters) {
        if (!edit.value) throw new Error('缺少智能滤镜数据')
        item.smart.filters = edit.value
      } else if (edit.type === 'blend') {
        item.blendMode = edit.mode
      } else if (edit.type === 'layer' && (item.bounds || (edit.x === undefined && edit.y === undefined))) {
        if (edit.name !== undefined) item.name = edit.name
        if (edit.visible !== undefined) item.visible = edit.visible
        if(edit.blendMode)item.blendMode=edit.blendMode
        if (edit.opacity !== undefined) item.opacity = edit.opacity
        if (edit.order !== undefined) item.order = edit.order
        if (item.bounds) {
          item.bounds.x = edit.x ?? item.bounds.x
          item.bounds.y = edit.y ?? item.bounds.y
        }
      } else throw new Error('当前位图图层不支持此操作')
      }
      session.document = setRasterDocument(base, raster)
    }
    // Pixel blobs are shared. Drop this stack if a different API replaced the resources.
    const past = session.history?.current === current ? session.history.past : []
    past.push(current)
    if (past.length > 24) past.shift()
    session.history = { past, current: session.document, future: [] }
    session.revision++
    return this.view(id, session)
  }

  history(id: string, expected: number, redo: boolean): EditorSessionView {
    const session = this.current(id, expected)
    const h = session.history
    if (!h || h.current !== session.document) throw new Error('没有可恢复的编辑')
    const next = (redo ? h.future : h.past).pop()
    if (!next) throw new Error('没有可恢复的编辑')
    const opposite = redo ? h.past : h.future
    opposite.push(session.document)
    session.document = h.current = next
    session.revision++
    return this.view(id, session)
  }

  readPixels(id: string, layerId: string, resource: EditorResource = 'pixels'): Uint8Array {
    const { document } = this.session(id)
    const layer = readRasterDocument(document).layers.find(item => item.id === layerId)
    const key = resource === 'mask' ? layer?.mask?.pixels : layer?.pixels
    const part = key && document.manifest.parts.find(item => item.key === key)
    const bytes = part && document.blobs.get(part.sha256)
    if (!bytes) throw new Error('找不到像素图层')
    return new Uint8Array(bytes)
  }

  replacePixels(id: string, expected: number, layerId: string, pixels: Uint8Array, resource: EditorResource = 'pixels'): EditorSessionView {
    const session = this.current(id, expected)
    const raster = readRasterDocument(session.document)
    const layer = raster.layers.find(item => item.id === layerId)
    const key = resource === 'mask' ? layer?.mask?.pixels : layer?.pixels
    const part = key && session.document.manifest.parts.find(item => item.key === key)
    if (!part || !(pixels instanceof Uint8Array) || part.size !== pixels.byteLength) throw new Error('像素图层或数据长度无效')
    session.document = replaceDocumentParts(session.document, new Map([[part.key, Buffer.from(pixels)]]))
    session.revision++
    return this.view(id, session)
  }

  openSmart(id: string, layerId: string): EditorSessionView {
    if (this.sessions.size + this.opening >= 4) throw new Error('打开的编辑文档过多，请先关闭一个')
    const parent = this.session(id)
    const key = readRasterDocument(parent.document).layers.find(layer => layer.id === layerId)?.smart?.documentPart
    const part = key && parent.document.manifest.parts.find(entry => entry.key === key)
    const block = part && parent.document.blobs.get(part.sha256)
    if (!part || !block) throw new Error('智能对象子文档不存在')
    const document = unpackSmartDocument(block)
    const child: EditorSession = { document, archive: updateDesignArchive(document), revision: 1,
      parent: { sessionId: id, part: part.key, sha256: part.sha256 } }
    const childId = randomUUID()
    const view = this.view(childId, child)
    this.sessions.set(childId, child)
    return view
  }

  applySmart(id: string, revision: number, childId: string, childRevision: number): EditorSessionView {
    const parent = this.current(id, revision)
    const child = this.current(childId, childRevision)
    const link = child.parent
    if (!link || link.sessionId !== id ||
        parent.document.manifest.parts.find(part => part.key === link.part)?.sha256 !== link.sha256) {
      throw new Error('智能对象来源已变化，请重新打开')
    }
    const document = replaceDocumentParts(parent.document, new Map([[link.part, packSmartDocument(child.document)]]))
    link.sha256 = document.manifest.parts.find(part => part.key === link.part)!.sha256
    parent.document = document
    parent.revision++
    return this.view(id, parent)
  }

  importSwatches(id: string, expected: number, bytes: Uint8Array, options: SwatchImportOptions) {
    const session = this.current(id, expected)
    const result = importDesignSwatches(session.document, bytes, options)
    if (result.document !== session.document) {
      session.document = result.document
      session.revision++
    }
    return { ...this.view(id, session), skipped: result.skipped }
  }

  addIcc(id: string, expected: number, name: string, input: Uint8Array, assignWorking = false) {
    const session = this.current(id, expected)
    if (!(input instanceof Uint8Array) || input.byteLength < 132) throw new Error('ICC 配置文件无效')
    const profile = Buffer.from(input)
    const signature = profile.toString('ascii', 16, 20)
    const model = signature === 'RGB ' ? 'rgb' : signature === 'CMYK' ? 'cmyk' : null
    if (!model) throw new Error('请选择 RGB 或 CMYK ICC 配置文件')
    const previous = readDesignColors(session.document)
    const data = previous?.data ?? { version: 1 as const, palettes: [], profiles: [] }
    const profiles = new Map(previous?.profiles)
    let profileId = [...profiles].find(([, bytes]) => bytes.equals(profile))?.[0]
    if (!profileId) {
      profileId = randomUUID()
      profiles.set(profileId, profile)
      data.profiles.push({ id: profileId, name, model })
    }
    if (assignWorking) data.workingProfileIds = { ...data.workingProfileIds, [model]: profileId }
    session.document = setDesignColors(session.document, data, profiles)
    session.revision++
    return { ...this.view(id, session), profileId }
  }

  async convertPalette(id: string, expected: number, paletteId: string, profileId: string,
    options?: IccConversionOptions & { assumeSrgb?: boolean }) {
    const session = this.current(id, expected)
    const next = await convertDesignPalette(session.document, paletteId, profileId, options)
    this.current(id, expected).document = next
    session.revision++
    return this.view(id, session)
  }

  /** Studio owns the working model in Rust. Attach only the validated model to
   * the original resource archive, preserving all pixel, smart and ICC blobs. */
  async saveStudioCopy(id:string, model:EditorSessionView['document'], path:string) {
    const session=this.session(id)
    const vector=session.document.manifest.kind==='vector'
    if (vector!==(model.format==='lingxi.vector')||extname(path).toLowerCase()!==(vector?'.lxvt':'.lxpx'))
      throw new Error('源稿类型不一致')
    let document:DesignDocument
    if(model.format==='lingxi.vector')document=setVectorDocument(session.document,model)
    else{
      // Give each copy its own editable part key while reusing the immutable byte blob.
      const parts=[...session.document.manifest.parts]
      const original=new Map(parts.map(p=>[p.key,p]))
      const alias=(key:string)=>{
        const part=original.get(key)
        if(!part)throw new Error('复制的图层缺少原始像素')
        const next='copies/'+randomUUID()
        parts.push({...part,key:next})
        return next
      }
      const layers=model.layers.map(layer=>{
        if(!layer.pixelSourceId)return layer
        const {pixelSourceId,...copy}=layer
        if(copy.pixels)copy.pixels=alias(copy.pixels)
        if(copy.mask?.pixels)copy.mask={...copy.mask,pixels:alias(copy.mask.pixels)}
        return copy
      })
      document=setRasterDocument({...session.document,manifest:{...session.document.manifest,parts}},{...model,layers})
    }
    const archive=updateDesignArchive(document,session.archive)
    await nativeDesignDocumentCodec.writeNewArchive(path,archive)
    session.archive=archive
  }

  async saveAs(id: string, expected: number, path: string): Promise<EditorSessionView> {
    const session = this.current(id, expected)
    if (session.saving) throw new Error('编辑会话正在另存')
    session.saving = true
    try {
      const archive = updateDesignArchive(session.document, session.archive)
      await nativeDesignDocumentCodec.writeNewArchive(path, archive)
      // An edit may arrive while writing. Its next save must still descend from this successful checkpoint.
      session.archive = archive
      return this.view(id, session)
    } finally {
      session.saving = false
    }
  }

  close(id: string): void { this.sessions.delete(id) }

  private session(id: string): EditorSession {
    const session = this.sessions.get(id)
    if (!session) throw new Error('编辑会话已关闭')
    return session
  }

  private current(id: string, expected: number): EditorSession {
    const session = this.session(id)
    if (session.revision !== expected) throw new Error('编辑会话版本已变化，请重新读取')
    return session
  }

  private view(sessionId: string, session: EditorSession): EditorSessionView {
    const { document, revision } = session
    const model = document.manifest.kind === 'vector' ? readVectorDocument(document) : readRasterDocument(document)
    const h = session.history?.current === document ? session.history : undefined
    return { sessionId, revision, canUndo: !!h?.past.length, canRedo: !!h?.future.length, document: model, colors: readDesignColors(document)?.data,
      sourceColorWarnings: model.format === 'lingxi.vector' ? model.sourceColorWarnings : undefined }
  }
}
