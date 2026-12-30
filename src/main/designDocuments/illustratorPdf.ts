import {placeImage,resource,gradient,shading,type Gradient} from './illustratorAssets'
import { OPS, Util, getDocument, type PDFPageProxy } from 'pdfjs-dist'
// @ts-expect-error PDF.js ships the worker module without a TypeScript declaration.
import { WorkerMessageHandler } from 'pdfjs-dist/build/pdf.worker.mjs'
import { isIllustratorPlaceholderText } from '../../shared/aiPlaceholder'
import type { VectorAppearance,VectorBezierPoint,VectorDesign,VectorNode,VectorPaint,VectorPoint } from '../../shared/vectorDesign'
import { addPoint,closePath } from './illustratorNative'

// A compatible page is a display list. Preserve optional-content membership and
// paint order, and make loss of authoring information explicit to the editor.
type GraphicState = {
  clip?:string; gradient?:Gradient; cap:'butt'|'round'|'square';join:'miter'|'round'|'bevel';miter:number
  dash?:number[];blend?:NonNullable<VectorAppearance['finish']>['blend'];textMode?:number
  matrix:number[];fill:VectorPaint;stroke:VectorPaint;width:number;alpha:number;strokeAlpha:number
}
type Segment = {points:VectorBezierPoint[];closed:boolean}
const black:VectorPaint={model:'rgb',channels:[0,0,0]}
const rgb=(a:number[]):VectorPaint=>({model:'rgb',channels:[a[0],a[1],a[2]]})

function construct(paths:Segment[],ops:number[],args:number[],matrix:number[]) {
  let offset=0
  const next=()=>Util.applyTransform([args[offset++],args[offset++]],matrix) as VectorPoint
  for(const op of ops){
    const prev=paths.at(-1)
    if(op===OPS.rectangle){
      const [x,y,w,h]=args.slice(offset,offset+4)
      offset+=4
      const points:VectorBezierPoint[]=[]
      for(const p of [[x,y],[x+w,y],[x+w,y+h],[x,y+h]])addPoint(points,Util.applyTransform(p,matrix) as VectorPoint)
      paths.push({points,closed:true})
    }else if(op===OPS.moveTo){
      const points:VectorBezierPoint[]=[]
      addPoint(points,next())
      paths.push({points,closed:false})
    }else if(!prev)throw new Error('PDF 路径缺少起点')
    else if(op===OPS.closePath)prev.closed=true
    else if(op===OPS.lineTo)addPoint(prev.points,next())
    else if([OPS.curveTo,OPS.curveTo2,OPS.curveTo3].includes(op)){
      const last=prev.points.at(-1)!
      if(op!==OPS.curveTo2)last.right=next()
      const control=next()
      addPoint(prev.points,op===OPS.curveTo3?control:next(),control)
    }else throw new Error('未识别的 PDF 曲线')
  }
}

async function readPage(page:PDFPageProxy, groups:Record<string,{name:string;visible:boolean}>, vector:VectorDesign, left:number, warnings?: Set<string>){
  function unsupported(reason:string){
    if(!warnings)throw new Error(reason)
    warnings.add(reason)
  }
  const viewport=page.getViewport({scale:1})
  const {width,height}=viewport
  const matrix=Util.transform([1,0,0,-1,left,height],viewport.transform)
  const {nodes}=vector
  const board='画板 '+page.pageNumber
  vector.artboards.push({name:board,rect:[left,height,left+width,0]})
  const {items}=await page.getTextContent({disableNormalization:true})
  const text=items.filter(i=>'str' in i&&i.str.trim().length>0)
  if(isIllustratorPlaceholderText(text.map(t=>'str' in t?t.str:'').join(' ')))throw new Error('AI 只有占位页，私有对象暂无法解析')
  const {fnArray,argsArray}=await page.getOperatorList()
  if(fnArray.length>400000)throw new Error('AI 画板过于复杂')
  const layers=new Map<string,string>()
  let group=''
  const marked:string[]=[]
  const base=(name:string,appearance:VectorAppearance)=>{
    if(nodes.length>=16000)throw new Error('AI 对象过多')
    if(!layers.has(group)){
      const id=String(nodes.length+1)
      const layer=groups[group]
      nodes.push({id,type:'layer',name:layer?.name||board,parentId:'',visible:layer?.visible!==false,
        order:-nodes.length,locked:false,appearance:{opacity:1}})
      layers.set(group,id)
    }
    return {id:String(nodes.length+1),parentId:state.clip??layers.get(group)!,name,appearance,order:nodes.length,visible:true,locked:false}
  }
  let state:GraphicState={matrix,cap:'butt',join:'miter',miter:10,fill:black,stroke:black,width:1,alpha:1,strokeAlpha:1}
  const stack:GraphicState[]=[]
  const paths:Segment[]=[]
  let clipping:'evenodd'|'nonzero'|undefined
  const cache=new Map<string,string>()
  function frame(m:number[],box=[0,0,1,1]):Segment{
    const [x,y,r,t]=box
    const points:VectorBezierPoint[]=[]
    for(const p of [[x,t],[r,t],[r,y],[x,y]])addPoint(points,Util.applyTransform(p,m) as VectorPoint)
    return {points,closed:true}
  }
  function pathNode(name:string,segments:Segment[],appearance:VectorAppearance,fillRule:'evenodd'|'nonzero'){
    const [first,...subpaths]=segments
    const node:VectorNode={...base(name,appearance),type:'path',...first,fillRule}
    if(subpaths.length)node.subpaths=subpaths
    nodes.push(node)
    return node
  }
  function clip(segments:Segment[],rule:'evenodd'|'nonzero'){
    if(!segments.length){unsupported('空剪切路径未还原');return}
    const mask=pathNode('剪切蒙版',segments.map(p=>({...p,closed:true})),{opacity:1},rule)
    mask.frameMask={kind:'clip',angle:0,start:0,end:100,reverse:false}
    state.clip=mask.id
  }
  function finishPath(){
    if(clipping)clip(paths,clipping)
    clipping=undefined
    paths.length=0
  }
  function appearance(opacity:number):VectorAppearance{
    return state.blend?{opacity,finish:{blend:state.blend}}:{opacity}
  }
  async function bitmap(source:string|Parameters<typeof placeImage>[1],m=state.matrix,tile?:Parameters<typeof placeImage>[2]){
    let image=typeof source==='string'?cache.get(source):undefined
    if(!image){
      try{
        image=placeImage(vector,typeof source==='string'?await resource(page,source):source,tile)
        if(typeof source==='string')cache.set(source,image)
      }catch{unsupported('部分内嵌图片无法读取，请查看原稿');return}
    }
    pathNode('内嵌图片',[frame(m)],appearance(state.alpha),'nonzero').image=image
  }
  function line(op:number,value:number){
    if(op===OPS.setLineCap)state.cap=value===1?'round':value===2?'square':'butt'
    if(op===OPS.setLineJoin)state.join=value===1?'round':value===2?'bevel':'miter'
    if(op===OPS.setMiterLimit)state.miter=Math.max(1,value)
  }
  function dash(d:number[],phase:number){
    if(phase&&d.length)unsupported('虚线相位已归零')
    if(d.length>16||d.some(n=>n<0||!Number.isFinite(n))){unsupported('复杂虚线按实线显示');state.dash=undefined}
    else state.dash=d.length?d:undefined
  }
  let textIndex=0,remaining=0
  function emitText(){
    const run=text[textIndex++]
    if(!run||!('str' in run))return
    const [a,b,c,d,tx,ty]=Util.transform(matrix,run.transform)
    const size=Math.hypot(c,d)||Math.hypot(a,b)
    if(!size||state.textMode===3)return run.str.replace(/\s/g,'').length
    const font=page.commonObjs.has(run.fontName)?page.commonObjs.get(run.fontName)?.name:undefined
    const glyphMatrix=a===size&&b===0&&c===0&&d===size?undefined:[a/size,-b/size,-c/size,d/size]
    if(state.textMode&&state.textMode!==3)unsupported('描边或裁剪文字按可编辑填色文字还原')
    nodes.push({...base(run.str.slice(0,24),{...appearance(state.alpha),fill:state.textMode===1?state.stroke:state.fill}),type:'text',text:run.str,
      anchor:[tx,ty],size,glyphMatrix,font:font?.replace(/^[A-Z]{6}\+/,'')||'sans-serif'})
    return run.str.replace(/\s/g,'').length
  }
  for(let index=0;index<fnArray.length;index++){
    const op=fnArray[index],args=argsArray[index]??[]
    switch(op){
      case OPS.beginMarkedContent: case OPS.beginMarkedContentProps:
        marked.push(group)
        if(args[1]?.type==='OCG')group=args[1].id
        break
      case OPS.endMarkedContent:group=marked.pop()??'';break
      case OPS.save: case OPS.paintFormXObjectBegin:
        stack.push({...state})
        if(op===OPS.paintFormXObjectBegin){
          if(args[0])state.matrix=Util.transform(state.matrix,args[0])
          if(args[1])clip([frame(state.matrix,args[1])],'nonzero')
        }
        break
      case OPS.restore: case OPS.paintFormXObjectEnd:state=stack.pop()??state;break
      case OPS.transform:state.matrix=Util.transform(state.matrix,args);break
      case OPS.setFillRGBColor:state.gradient=undefined;state.fill=rgb(args);break
      case OPS.setTextRenderingMode:state.textMode=args[0];break
      case OPS.clip:clipping='nonzero';break
      case OPS.eoClip:clipping='evenodd';break
      case OPS.setLineCap:case OPS.setLineJoin:case OPS.setMiterLimit:line(op,args[0]);break
      case OPS.setDash:dash(args[0],args[1]);break
      case OPS.setStrokeRGBColor:state.stroke=rgb(args);break
      case OPS.setLineWidth:state.width=args[0];break
      case OPS.setGState:
        for(const [key,value] of args[0]){
          if(key==='ca')state.alpha=value
          if(key==='CA')state.strokeAlpha=value
          if(key==='LW')state.width=value
          if(key==='SMask'&&value)unsupported('软蒙版仅在原稿预览中完整显示')
          if(key==='LC')line(OPS.setLineCap,value)
          if(key==='LJ')line(OPS.setLineJoin,value)
          if(key==='ML')line(OPS.setMiterLimit,value)
          if(key==='D')dash(value[0],value[1])
          if(key==='BM'){
            state.blend=undefined
            if(['multiply','screen','overlay','darken','lighten','difference','exclusion'].includes(value))state.blend=value
            else if(value!=='source-over')unsupported('部分混合模式按正常叠放显示')
          }
        }
        break
      case OPS.constructPath:construct(paths,args[0],args[1],state.matrix);break
      case OPS.endPath:finishPath();break
      case OPS.stroke: case OPS.closeStroke: case OPS.fill: case OPS.eoFill: case OPS.fillStroke:
      case OPS.eoFillStroke: case OPS.closeFillStroke: case OPS.closeEOFillStroke:{
        const fill=op!==OPS.stroke&&op!==OPS.closeStroke
        const stroke=op!==OPS.fill&&op!==OPS.eoFill
        const close=op===OPS.closeStroke||op===OPS.closeFillStroke||op===OPS.closeEOFillStroke
        if(paths.length){
          if(close)paths.at(-1)!.closed=true
          for(const p of paths)if(p.closed)closePath(p.points)
          const a=appearance(fill?state.alpha:state.strokeAlpha)
          const rule=op===OPS.eoFill||op===OPS.eoFillStroke||op===OPS.closeEOFillStroke?'evenodd':'nonzero'
          if(fill){
            a.fill=state.fill
            if(state.gradient)a.finish={...a.finish,ramp:gradient(state.gradient,paths,unsupported)}
          }
          if(stroke){
            const scale=Math.hypot(state.matrix[0],state.matrix[1])
            a.stroke={paint:state.stroke,width:state.width*scale,cap:state.cap,join:state.join,miterLimit:state.miter}
            if(state.dash){
              const dash=state.dash.map(n=>n*scale)
              if(dash.every(n=>n<=10000))a.finish={...a.finish,dash}
              else unsupported('虚线间隔过大，按实线显示')
            }
            if(fill&&state.alpha!==state.strokeAlpha)unsupported('填色和描边透明度不同时以填色为准')
          }
          pathNode(paths.length>1?'复合路径':'路径',paths,a,rule)
        }
        finishPath()
        break
      }
      case OPS.showText:case OPS.showSpacedText:
        remaining+=args[0].reduce((sum:number,g:{unicode?:string})=>sum+(g?.unicode?.trim().length??0),0)
        while(remaining>0&&textIndex<text.length)remaining-=emitText()??0
        break
      case OPS.paintImageXObject:case OPS.paintInlineImageXObject:
        await bitmap(args[0]);break
      case OPS.paintImageXObjectRepeat:
        for(let i=0;i<args[3].length;i+=2)
          await bitmap(args[0],Util.transform(state.matrix,[args[1],0,0,args[2],args[3][i],args[3][i+1]]))
        break
      case OPS.paintInlineImageXObjectGroup:
        for(const tile of args[1])await bitmap(args[0],Util.transform(state.matrix,tile.transform),tile)
        break
      case OPS.shadingFill:case OPS.setFillColorN:{
        state.gradient=undefined
        if(op===OPS.setFillColorN&&args[0]!=='Shading'){unsupported('平铺图案仅在原稿预览中完整显示');break}
        let paint:Gradient
        try{
          paint=op===OPS.shadingFill?await shading(page,args[0],state.matrix):
            await shading(page,args[1],args[2]?Util.transform(matrix,args[2]):matrix)
        }catch{unsupported('网格或未识别的渐变仅在原稿中显示');break}
        if(op===OPS.setFillColorN)state.gradient=paint
        else{
          const area=[frame(matrix,page.view)]
          const ramp=gradient(paint,area,unsupported)
          if(ramp){
            const a=appearance(state.alpha)
            a.finish={...a.finish,ramp}
            pathNode('渐变',area,a,'nonzero')
          }
        }
        break
      }
      case OPS.paintImageMaskXObject:case OPS.paintImageMaskXObjectRepeat:case OPS.paintImageMaskXObjectGroup:
      case OPS.setStrokeColorN:
        unsupported('模板位图或图案描边仅在原稿预览中完整显示')
        break
    }
  }
  while(textIndex<text.length)emitText()
  return left+width+48
}

export async function parseCompatibleAI(bytes:Buffer,warnings?:Set<string>):Promise<VectorDesign>{
  // Resolve PDF.js locally even after packaging. No CDN, browser or external executable.
  Object.assign(globalThis,{pdfjsWorker:{WorkerMessageHandler}})
  const task=getDocument({data:new Uint8Array(bytes),isEvalSupported:false,disableFontFace:true,
    useSystemFonts:false,stopAtErrors:true,maxImageSize:-1,enableXfa:false})
  try{
    const pdf=await task.promise
    if(pdf.numPages>128)throw new Error('AI 画板超过 128 个')
    const vector:VectorDesign={format:'lingxi.vector',version:1,units:'pt',coordinates:'y-up',artboards:[],nodes:[],
      sourceColorMode:'rgb',sourceColorWarnings:['从 AI 的 PDF 兼容内容重建。原始分组、字体、专色和复杂外观可能变化，请对照原稿。']}
    const groups=(await pdf.getOptionalContentConfig()).getGroups()??{}
    let left=0
    for(let n=1;n<=pdf.numPages;n++){
      const page=await pdf.getPage(n)
      left=await readPage(page,groups,vector,left,warnings)
      page.cleanup()
    }
    if(!vector.nodes.some(n=>n.type==='text'||n.type==='path'&&!n.frameMask))throw new Error('未找到可编辑文字、图片或路径')
    return vector
  }finally{await task.destroy()}
}
