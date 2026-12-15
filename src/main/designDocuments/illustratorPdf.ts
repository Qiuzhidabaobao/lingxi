import { OPS, Util, getDocument, type PDFPageProxy } from 'pdfjs-dist'
// @ts-expect-error PDF.js ships the worker module without a TypeScript declaration.
import { WorkerMessageHandler } from 'pdfjs-dist/build/pdf.worker.mjs'
import { isIllustratorPlaceholderText } from '../../shared/aiPlaceholder'
import type { VectorAppearance,VectorBezierPoint,VectorDesign,VectorNode,VectorPaint,VectorPoint } from '../../shared/vectorDesign'
import { addPoint,closePath } from './illustratorNative'

// A compatible page is a display list. Preserve optional-content membership and
// paint order, and make loss of authoring information explicit to the editor.
type GraphicState = {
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
  if(page.rotate)throw new Error('暂不支持旋转的 PDF 兼容画板')
  const [x,y,right,top]=page.view
  const matrix=[1,0,0,1,left-x,-y]
  const {nodes}=vector
  const board='画板 '+page.pageNumber
  vector.artboards.push({name:board,rect:[left,top-y,left+right-x,0]})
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
    return {id:String(nodes.length+1),parentId:layers.get(group)!,name,appearance,order:nodes.length,visible:true,locked:false}
  }
  let state:GraphicState={matrix,fill:black,stroke:black,width:1,alpha:1,strokeAlpha:1}
  const stack:GraphicState[]=[]
  const paths:Segment[]=[]
  let textIndex=0,remaining=0
  function emitText(){
    const run=text[textIndex++]
    if(!run||!('str' in run))return
    const [a,b,c,d,tx,ty]=run.transform
    if(b||c||a<=0||d<=0){
      unsupported('旋转或倾斜文字仅在原稿预览中显示')
      return run.str.replace(/\s/g,'').length
    }
    const font=page.commonObjs.has(run.fontName)?page.commonObjs.get(run.fontName)?.name:undefined
    nodes.push({...base(run.str.slice(0,24),{opacity:state.alpha,fill:state.fill}),type:'text',text:run.str,
      anchor:[tx+left-x,ty-y],size:d,font:font?.replace(/^[A-Z]{6}\+/,'')||'sans-serif'})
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
        if(op===OPS.paintFormXObjectBegin&&args[0])state.matrix=Util.transform(state.matrix,args[0])
        break
      case OPS.restore: case OPS.paintFormXObjectEnd:state=stack.pop()??state;break
      case OPS.transform:state.matrix=Util.transform(state.matrix,args);break
      case OPS.setFillRGBColor:state.fill=rgb(args);break
      case OPS.setStrokeRGBColor:state.stroke=rgb(args);break
      case OPS.setLineWidth:state.width=args[0];break
      case OPS.setGState:
        for(const [key,value] of args[0]){
          if(key==='ca')state.alpha=value
          if(key==='CA')state.strokeAlpha=value
          if(key==='LW')state.width=value
          if((key==='SMask'&&value)||(key==='BM'&&value!=='source-over'))unsupported('图层视图未还原复杂蒙版或混合模式')
        }
        break
      case OPS.constructPath:construct(paths,args[0],args[1],state.matrix);break
      case OPS.endPath:paths.length=0;break
      case OPS.stroke: case OPS.closeStroke: case OPS.fill: case OPS.eoFill: case OPS.fillStroke:
      case OPS.eoFillStroke: case OPS.closeFillStroke: case OPS.closeEOFillStroke:{
        const fill=op!==OPS.stroke&&op!==OPS.closeStroke
        const stroke=op!==OPS.fill&&op!==OPS.eoFill
        const close=op===OPS.closeStroke||op===OPS.closeFillStroke||op===OPS.closeEOFillStroke
        for(const path of paths){
          const closed=path.closed||close
          if(closed)closePath(path.points)
          const appearance:VectorAppearance={opacity:fill?state.alpha:state.strokeAlpha}
          if(fill)appearance.fill=state.fill
          if(stroke)appearance.stroke={paint:state.stroke,width:state.width*Math.hypot(state.matrix[0],state.matrix[1]),cap:'butt',join:'miter',miterLimit:10}
          nodes.push({...base('路径',appearance),type:'path',closed,points:path.points,
            fillRule:op===OPS.eoFill||op===OPS.eoFillStroke||op===OPS.closeEOFillStroke?'evenodd':'nonzero'})
        }
        paths.length=0
        break
      }
      case OPS.showText:case OPS.showSpacedText:
        remaining+=args[0].reduce((sum:number,g:{unicode?:string})=>sum+(g?.unicode?.trim().length??0),0)
        while(remaining>0&&textIndex<text.length)remaining-=emitText()??0
        break
      case OPS.paintImageXObject:case OPS.paintInlineImageXObject:case OPS.paintImageMaskXObject:
      case OPS.paintImageXObjectRepeat:case OPS.paintImageMaskXObjectRepeat:case OPS.shadingFill:
      case OPS.setFillColorN:case OPS.setStrokeColorN:
        unsupported('置入图片、渐变或图案仅在原稿预览中完整显示')
        break
    }
  }
  while(textIndex<text.length)emitText()
  return left+right-x+48
}

export async function parseCompatibleAI(bytes:Buffer,warnings?:Set<string>):Promise<VectorDesign>{
  // Resolve PDF.js locally even after packaging. No CDN, browser or external executable.
  Object.assign(globalThis,{pdfjsWorker:{WorkerMessageHandler}})
  const task=getDocument({data:new Uint8Array(bytes),isEvalSupported:false,disableFontFace:true,
    useSystemFonts:false,stopAtErrors:true,maxImageSize:24000000,enableXfa:false})
  try{
    const pdf=await task.promise
    if(pdf.numPages>128)throw new Error('AI 画板超过 128 个')
    const vector:VectorDesign={format:'lingxi.vector',version:1,units:'pt',coordinates:'y-up',artboards:[],nodes:[],
      sourceColorMode:'rgb',sourceColorWarnings:['从 AI 的 PDF 兼容内容重建。原始分组、文字分段、专色、裁剪和复合路径可能变化。']}
    const groups=(await pdf.getOptionalContentConfig()).getGroups()??{}
    let left=0
    for(let n=1;n<=pdf.numPages;n++){
      const page=await pdf.getPage(n)
      left=await readPage(page,groups,vector,left,warnings)
      page.cleanup()
    }
    if(!vector.nodes.length)throw new Error('未找到可编辑文字或路径')
    return vector
  }finally{await task.destroy()}
}
