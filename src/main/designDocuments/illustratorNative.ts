import { availableBytes } from './localFiles'
import zlib from 'node:zlib'
import { PDFArray, PDFDocument, PDFDict, PDFName, PDFNumber, PDFRawStream } from 'pdf-lib'
import type { VectorAppearance, VectorBezierPoint, VectorDesign, VectorNode, VectorPaint, VectorPoint, VectorRect } from '../../shared/vectorDesign'
import { readStories } from './illustratorText'

function unpack(raw:Buffer){
  const header=raw.subarray(0,48).toString('latin1')
  const compressed=/^%AI\d+_(ZStandard|ZLib|Zlib|Flate)_Data/.exec(header)
  if(!compressed)return raw
  let offset=compressed[0].length
  while(raw[offset]===13||raw[offset]===10)offset++
  const bytes=raw.subarray(offset)
  const decoder=(zlib as typeof zlib & { zstdDecompressSync?:(b:Buffer,o:{maxOutputLength:number})=>Buffer }).zstdDecompressSync
  if(compressed[1]!=='ZStandard')return zlib.inflateSync(bytes,{maxOutputLength:availableBytes()})
  if(!decoder)throw new Error('当前运行环境缺少 Zstandard 解码能力')
  return decoder(bytes,{maxOutputLength:availableBytes()})
}

function blockBytes(stream:PDFRawStream){
  const filter=stream.dict.lookup(PDFName.of('Filter'))
  if(!filter)return stream.contents
  const filters=filter instanceof PDFArray?filter.asArray():[filter]
  if(filters.length!==1||!['/FlateDecode','/Fl'].includes(String(filters[0])))
    throw Error('不支持的 AI 数据块编码')
  return zlib.inflateSync(stream.contents,{maxOutputLength:availableBytes()})
}

// Decode escaped PS strings as bytes, including octal UTF-8 and UTF-16 BOMs.
function psName(source:string){
  const value=source.replace(/\\([0-7]{1,3}|.)/g,(_,s:string)=>/^[0-7]/.test(s)?
    String.fromCharCode(parseInt(s,8)&255):s)
  if(/[^\x00-\xff]/.test(value))return value
  const b=Buffer.from(value,'latin1')
  if(b.length>=2&&b.length%2===0){
    if(b.readUInt16BE()===0xfeff)return b.swap16().toString('utf16le',2)
    if(b.readUInt16LE()===0xfeff)return b.toString('utf16le',2)
  }
  const utf=b.toString('utf8')
  return utf.includes('\ufffd')?value:utf
}

// Read numbered private blocks from the PDF container without executing PostScript.
async function extract(bytes:Buffer) {
  if(bytes.subarray(0,3).equals(Buffer.from([239,187,191])))bytes=bytes.subarray(3)
  if(bytes.length>=12&&bytes.readUInt32LE()===0xc6d3d0c5){
    const offset=bytes.readUInt32LE(4),length=bytes.readUInt32LE(8)
    if(offset<12||!length||offset+length>bytes.length)throw Error('AI 预览头无效')
    bytes=bytes.subarray(offset,offset+length)
  }
  if(bytes.subarray(0,4).toString('ascii')!=='%PDF')return unpack(bytes)
  const pdf=await PDFDocument.load(bytes,{updateMetadata:false})
  const key=PDFName.of
  for(const page of pdf.getPages()){
    const piece=page.node.lookupMaybe(key('PieceInfo'),PDFDict)
    const illustrator=piece?.lookupMaybe(key('Illustrator'),PDFDict)
    const obj=illustrator?.lookupMaybe(key('Private'),PDFDict)
    if(!obj?.has(key('AIPrivateData1')))continue
    const count=obj.lookupMaybe(key('NumBlock'),PDFNumber)?.asNumber()??
      obj.keys().filter(k=>/^\/AIPrivateData[1-9]\d*$/.test(String(k))).length
    if(!Number.isSafeInteger(count)||count<1||count>4096)throw new Error('AI 对象数据块数量无效')
    const blocks:Uint8Array[]=[]
    let length=0
    for(let n=1;n<=count;n++){
      const stream=obj.lookup(key('AIPrivateData'+n))
      if(!(stream instanceof PDFRawStream))throw new Error('缺少 AI 数据块')
      const data=blockBytes(stream)
      length+=data.length
      if(length>availableBytes())throw new Error('可用内存不足以读取 AI 对象')
      blocks.push(data)
    }
    return unpack(Buffer.concat(blocks))
  }
  throw new Error('没有 Illustrator 私有数据块')
}

export function addPoint(points:VectorBezierPoint[],anchor:VectorPoint,left=anchor,right=anchor,smooth=false) {
  points.push({anchor,left,right,smooth})
}
export function closePath(points:VectorBezierPoint[]){
  const first=points[0], last=points.at(-1)
  if(points.length>1&&last&&first.anchor[0]===last.anchor[0]&&first.anchor[1]===last.anchor[1]){
    first.left=last.left
    points.pop()
  }
}

function decode(source:string,issues?:Set<string>):VectorDesign {
  const header=source.slice(0,32768)
  if(!header.startsWith('%!PS')||!header.includes('Illustrator'))throw new Error('缺少 AI 文件标识')
  const artboards:VectorDesign['artboards']=[]
  const boardEnd=source.indexOf('(ArtboardArray)')
  const boards=boardEnd<0?'':source.slice(Math.max(0,boardEnd-250000),boardEnd)
  for(const match of boards.matchAll(/%_\(([^\r\n]*)\) \/UnicodeString \(Name\) ,[\s\S]{0,150}?%_([.\d+-]+) ([.\d+-]+) \/RealPointRelToROrigin\s*%_ \(PositionPoint2\)[\s\S]{0,240}?%_([.\d+-]+) ([.\d+-]+) \/RealPointRelToROrigin\s*%_ \(PositionPoint1\)/g)){
    artboards.push({name:psName(match[1]),rect:[+match[4],+match[5],+match[2],+match[3]]})
  }
  if(!artboards.length){
    const line=/%AI3_Cropmarks:[ \t]*([-\d+. \t]+)/.exec(header)??/%%HiResBoundingBox:[ \t]*([-\d+.]+[ \t]+[-\d+.]+[ \t]+[-\d+.]+[ \t]+[-\d+.]+)/.exec(header)??
      /%%BoundingBox:[ \t]*([-\d+.]+[ \t]+[-\d+.]+[ \t]+[-\d+.]+[ \t]+[-\d+.]+)/.exec(header+source.slice(-4096))
    const box=line?.[1].trim().split(/\s+/).map(Number)
    if(!box||box.length!==4)throw new Error('无法读取 AI 画板')
    artboards.push({name:'画板 1',rect:[box[0],box[3],box[2],box[1]] as VectorRect})
  }
  const begin=source.indexOf('%AI5_BeginLayer')
  const end=source.lastIndexOf('%AI5_EndLayer')
  let body=source.slice(begin,end)
  if(begin<0){
    // Older flat Illustrator artwork may contain no layer markers.
    const start=Math.max(source.lastIndexOf('%%EndProlog'),source.lastIndexOf('%%EndSetup'),source.lastIndexOf('%%EndComments'))
    const stop=source.indexOf('%%Trailer',Math.max(0,start))
    const flat=source.slice(Math.max(0,start),stop<0?undefined:stop)
    if(!/(?:^|[\r\n])\s*[-.\d+]+\s+[-.\d+]+\s+m\s*(?:[\r\n]|$)/.test(flat))throw Error('没有可识别的 AI 图层')
    body='1 1 Lb\n'+flat.replace(/^(?:gsave|grestore|showpage|[0-9 \t.+-]+rectclip)[ \t]*$/gm,'')+'\nLB'
  }else if(end<begin)throw Error('AI 图层不完整')
  let stories:ReturnType<typeof readStories>=[]
  try{stories=readStories(source,issues)}catch(error){
    if(!issues)throw error
    issues.add('文字数据无法解析，只恢复可识别的路径')
  }
  const stack:VectorNode[]=[]
  const nodes:VectorNode[]=[]
  let points:VectorBezierPoint[]=[]
  let contours:{points:VectorBezierPoint[];closed:boolean}[]=[]
  let current:VectorNode|undefined
  let fill:VectorPaint={model:'rgb',channels:[0,0,0]},stroke=fill as VectorPaint
  type Stroke=NonNullable<VectorAppearance['stroke']>
  let cap:Stroke['cap']='butt',join:Stroke['join']='miter',miterLimit=10,dash:number[]=[]
  let explicitClose=false,compound=false
  let width=1,opacity=1,evenOdd=false,layerCount=0
  function base(name:string){
    if(nodes.length>16000||stack.length>100)throw new Error('AI 对象过多或层级过深')
    return {id:String(nodes.length+1),name,parentId:stack.at(-1)?.id??'',order:nodes.length,
      locked:false,visible:true,appearance:{opacity} as VectorAppearance}
  }
  for(const line of body.split(/[\r\n]+/)){
    const s=line.trim()
    if(s.startsWith('%')){
      const name=/^%_\/XMLUID\s*:\s*\((.*)\)\s*;\s*\(AI10_ArtUID\)/.exec(s)
      if(name&&current&&current.type!=='layer')current.name=name[1]
      continue
    }
    if(!s)continue
    if(s.length>32768)throw new Error('不支持的 AI 图层记录')
    const parts=s.split(/\s+/), op=parts.pop()!
    const n=parts.map(Number)
    if(op==='Lb'||s==='u'){
      current=op==='Lb'?{...base('图层 '+(++layerCount)),type:'layer',visible:n[0]!==0,locked:n[1]===0,order:-nodes.length}
        :{...base('组'),type:'group'}
      stack.push(current)
      nodes.push(current)
    }else if(op==='Ln'&&current){
      current.name=psName(s.slice(1,s.lastIndexOf(')')))
    }else if(op==='LB'||s==='U'){
      current=stack.pop()
    }else if(op==='Xa'||op==='XA'||op==='k'||op==='K'||op==='g'||op==='G'){
      const c=n.slice(-3).map(x=>x*255)
      const paint:VectorPaint=op.toLowerCase()==='k'?{model:'cmyk',channels:[100*n[0],100*n[1],100*n[2],100*n[3]]}:
        {model:'rgb',channels:op.toLowerCase()==='g'?[c[0],c[0],c[0]]:[c[0],c[1],c[2]]}
      if(op==='Xa'||op==='k'||op==='g')fill=paint
      else stroke=paint
    }else if(op==='Xy')opacity=n[1]
    else if(op==='XR')evenOdd=n[0]===1
    else if(op==='w')width=n[0]
    else if(op==='J')cap=n[0]===1?'round':n[0]===2?'square':'butt'
    else if(op==='j')join=n[0]===1?'round':n[0]===2?'bevel':'miter'
    else if(op==='M')miterLimit=Math.max(1,n[0])
    else if(op==='d'){
      width=Number(/([.\d]+) w/.exec(s)?.[1]??width)
      const pattern=/\[([0-9.\s+-]*)\]\s*([.\d+-]+)\s+d$/.exec(s)
      if(!pattern||Number(pattern[2])!==0)throw Error('虚线参数暂不支持')
      dash=pattern[1].trim()?pattern[1].trim().split(/\s+/).map(Number):[]
    }
    else if(s==='*u'){compound=true}
    else if(s==='*U'){compound=false}
    else if(op==='m'||op==='L'||op==='l'){
      if(op==='m'&&points.length){
        if(explicitClose)closePath(points)
        contours.push({points,closed:explicitClose})
        explicitClose=false
        points=[]
      }
      addPoint(points,[n[0],n[1]])
    }else if(/^[cCvVyY]$/.test(op)){
      const last=points.at(-1)
      if(!last)throw new Error('曲线缺少起点')
      const anchor:VectorPoint=[n.at(-2)!,n.at(-1)!]
      if(op.toLowerCase()!=='v')last.right=[n[0],n[1]]
      addPoint(points,anchor,op.toLowerCase()==='y'?anchor:[n.at(-4)!,n.at(-3)!],anchor,op===op.toLowerCase())
    }else if(s==='h'&&points.length){
      explicitClose=true
      closePath(points)
    }else if(/^[fFsSbBnN]$/.test(s)&&points.length){
      const closed=explicitClose||s===s.toLowerCase()
      explicitClose=false
      if(closed)closePath(points)
      if(compound&&/^[nN]$/.test(s)){contours.push({points,closed});points=[];continue}
      if(contours.length){
        const first=contours.shift()!
        contours.push({points,closed})
        points=first.points
        current={...base('复合路径'),type:'path',points,closed:first.closed,fillRule:evenOdd?'evenodd':'nonzero',subpaths:contours}
        contours=[]
      }else current={...base('路径'),type:'path',points,closed,fillRule:evenOdd?'evenodd':'nonzero'}
      if(/[fFbB]/.test(s))current.appearance.fill=fill
      if(/[sSbB]/.test(s)){
        current.appearance.stroke={paint:stroke,width,cap,join,miterLimit}
        if(dash.length)current.appearance.finish={dash}
      }
      nodes.push(current)
      points=[]
    }else if(/^\d+ \/StoryIndex ,$/.test(s)){
      const story=stories[n[0]]
      if(!story){
        if(!issues)throw new Error('缺少文字对象')
        issues.add('部分文字对象缺失，已跳过')
        continue
      }
      const {fill,...text}=story
      current={...base(text.text.slice(0,24)),...text,type:'text',appearance:{opacity,fill}}
      nodes.push(current)
    }else if(!['AE','A','Xw','Ap','As','O','R','Xd','J','j','M','d','i','D',';'].includes(op)&&
      !/^(?:\/AI11Text :|\d+ \/(?:FreeUndo|FrameIndex|TextAntialiasing) ,|\d+ \(\) XW)$/.test(s)){
      if(!issues)throw new Error('存在未支持的 AI 对象或外观')
      issues.add('仅恢复可识别的 AI 对象，图片、变换、裁剪或外观可能缺失。请核对原稿后再交付。')
    }
  }
  if(compound||contours.length||points.length||stack.length||!nodes.some(n=>n.type==='text'||n.type==='path'))throw new Error('AI 数据不完整或无可编辑对象')
  return {format:'lingxi.vector',version:1,coordinates:'y-up',units:'pt',nodes,artboards,
    sourceColorMode:header.includes('%AI9_ColorModel: 1')?'rgb':'cmyk'}
}

export async function parseNativeAI(bytes:Buffer,issues?:Set<string>){
  const data=await extract(bytes)
  const utf=data.toString('utf8')
  return decode(utf.includes('\ufffd')?data.toString('latin1'):utf,issues)
}
