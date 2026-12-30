import { PDFArray, PDFContext, PDFDict, PDFName, PDFNumber, PDFHexString, PDFObjectParser, PDFString, type PDFObject } from 'pdf-lib'
import type { VectorPaint, VectorPoint, VectorTextRun } from '../../shared/vectorDesign'

// Text Engine data is an ASCII85 sequence, split over comment lines. Decode as data only.
function ascii85(source:string):Buffer {
  const result=Buffer.alloc(Math.floor(source.length*4/5)+4*(source.match(/z/g)?.length??0))
  let size=0, count=0, value=0
  function emit(length:number) {
    if (size+length>result.length || value>0xffffffff) throw new Error('AI 文字数据无效')
    for(let i=0;i<length;i++) result[size++]=value>>>(24-8*i)
    count=value=0
  }
  for(const c of source.replace(/^%/gm,'').replace(/\s/g,'')) {
    if(c==='z'&&!count){emit(4);continue}
    const digit=c.charCodeAt(0)-33
    if(digit<0||digit>84) throw new Error('AI 文字编码无效')
    value=value*85+digit
    if(++count===5)emit(4)
  }
  if(count===1)throw new Error('AI 文字数据不完整')
  if(count){
    for(let n=count;n<5;n++)value=value*85+84
    emit(count-1)
  }
  return result.subarray(0,size)
}

// The numeric keys are dictionary fields. Numeric indexes are array positions.
function at(obj:PDFObject|undefined,...path:(string|number)[]) {
  for(const key of path){
    if(obj instanceof PDFArray && typeof key==='number')obj=obj.get(key)
    else if(obj instanceof PDFDict && typeof key==='string')obj=obj.get(PDFName.of(key))
    else return
  }
  return obj
}
function num(obj?:PDFObject){return obj instanceof PDFNumber?obj.asNumber():undefined}
function text(obj?:PDFObject){return obj instanceof PDFString||obj instanceof PDFHexString?obj.decodeText():undefined}

function color(obj?:PDFObject):VectorPaint|undefined {
  const values=at(obj,'0','1')
  if(!(values instanceof PDFArray))return
  const c=values.asArray().slice(1).map(v=>num(v)??0)
  if(c.length===3)return {model:'rgb',channels:[255*c[0],255*c[1],255*c[2]]}
  if(c.length===4)return {model:'cmyk',channels:[100*c[0],100*c[1],100*c[2],100*c[3]]}
  if(c.length===1)return {model:'rgb',channels:[255*c[0],255*c[0],255*c[0]]}
}

export function readStories(data:string,issues?:Set<string>) {
  const marker=/\/AI11TextDocument\s*:\s*\/ASCII85Decode\s*,/.exec(data)
  if(!marker)return []
  const start=marker.index+marker[0].length
  const end=data.indexOf('~>',start)
  if(end<0)throw new Error('缺少 AI 文字结束标记')
  const bytes=ascii85(data.slice(start,end).replace(/^\s*<~/,''))
  const origin=/([.\d+-]+)\s+([.\d+-]+)\s+\/RulerOrigin/.exec(data.slice(end,end+160))
  if(!origin)throw new Error('缺少文字坐标原点')
  const root=PDFObjectParser.forBytes(Buffer.concat([Buffer.from('<<'),bytes,Buffer.from(' >>')]),PDFContext.create()).parseObject()
  const stories=at(root,'1','1')
  if(!(stories instanceof PDFArray))throw new Error('无法读取 AI 文字表')
  const read=(story:PDFObject)=>{
    const value=text(at(story,'0','0'))?.replace(/\r$/,'')
    const loc=at(story,'1','2',0,'6',0,'0','0')
    const x=num(at(loc,0)), y=num(at(loc,1))
    if(value===undefined||x===undefined||y===undefined)throw new Error('不支持的文字框')
    const anchor:VectorPoint=[x-Number(origin[1]),Number(origin[2])-y]
    const styles=at(story,'0','6','0')
    const runs:VectorTextRun[]=[]
    let pos=0
    if(styles instanceof PDFArray)for(const entry of styles.asArray()){
      const style=at(entry,'0','0','6')
      const index=num(at(style,'0'))??num(at(root,'1','2','0'))??0
      const font=text(at(root,'0','1','0',index,'0','0','0'))
      const size=num(at(style,'1'))??num(at(root,'1','2','1'))
      const end=Math.min(value.length,pos+(num(at(entry,'1'))??value.length))
      if(!font||!size)throw new Error('文字字体或字号缺失')
      if(end>pos)runs.push({start:pos,end,font,size,fill:color(at(style,'53'))??color(at(root,'1','2','53'))??{model:'rgb',channels:[0,0,0]}})
      pos=end
    }
    if(!runs.length||pos!==value.length)throw new Error('文字样式与内容范围不一致')
    return {text:value,anchor,font:runs[0].font,size:runs[0].size,fill:runs[0].fill,runs:runs.length>1?runs:undefined}
  }
  return stories.asArray().map(story=>{
    try{return read(story)}catch(error){
      if(!issues)throw error
      issues.add('部分文字框的排版或字体数据无法还原')
      return undefined
    }
  })
}
