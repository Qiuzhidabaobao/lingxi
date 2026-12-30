import { extname } from 'node:path'
import { initializeCanvas, readPsd } from 'ag-psd'
import { PNG } from 'pngjs'
import type { SourcePreview } from '../../shared/designEditor'
import { extractXmpThumbnail } from '../ai/xmpThumbnail'
import { availableBytes, readBounded } from './localFiles'
import type { DesignDocument } from './document'
import { readRasterDocument } from './raster'
import { readVectorDocument } from './vector'

export type EditorSource = { document?:DesignDocument; preview?:SourcePreview; compatibility?:string[] }

function photoshopPreview(bytes:Buffer):SourcePreview|undefined {
  if(bytes.length<26||bytes.toString('ascii',0,4)!=='8BPS')return
  initializeCanvas(()=>{throw new Error('不创建屏幕画布')},
    (width,height)=>({width,height,data:new Uint8ClampedArray(width*height*4),colorSpace:'srgb' as const}))
  const options:import('ag-psd').ReadOptions={skipLayerImageData:true,skipLinkedFilesData:true,useImageData:true,useRawThumbnail:true,
    totalMemoryLimit:availableBytes(),imageResourcesWhitelist:['thumbnail']}
  const pixels=bytes.readUInt32BE(14)*bytes.readUInt32BE(18)
  const skip=pixels*4>availableBytes()||pixels===0
  for(const skipCompositeImageData of skip?[true]:[false,true]){
    try{
      const psd=readPsd(bytes,{...options,skipCompositeImageData})
      const image=psd.imageData
      if(image&&image.data.length===image.width*image.height*4){
        const data=Buffer.alloc(image.data.length)
        const factor=image.data instanceof Uint16Array?1/257:image.data instanceof Float32Array?255:1
        let visible=false
        for(let i=0;i<data.length;i++){
          data[i]=Math.round(Math.min(255,Math.max(0,image.data[i]*factor)))
          if(i%4===3&&data[i])visible=true
        }
        if(visible)return {kind:'composite',bytes:PNG.sync.write({width:image.width,height:image.height,data})}
      }
      const thumbnail=psd.imageResources?.thumbnailRaw
      if(thumbnail?.data.length&&thumbnail.data.length<=4*1024*1024)return {
        kind:'thumbnail',url:'data:image/jpeg;base64,'+Buffer.from(thumbnail.data).toString('base64')}
    }catch{ /* A thumbnail can still be available when composite decoding fails. */ }
  }
}

async function reference(path:string,ai:boolean):Promise<SourcePreview|undefined>{
  const bytes=await readBounded(path)
  if(!ai)return photoshopPreview(bytes)
  const thumbnail=extractXmpThumbnail(bytes)?.dataUrl
  if(bytes.subarray(0,5).equals(Buffer.from('%PDF-')))return {kind:'pdf',bytes,thumbnail}
  if(thumbnail)return {kind:'thumbnail',url:thumbnail}
}

// Recovery is limited to interactive opening. A strict, unattended conversion
// must never silently publish a reduced copy.
export async function openAdobeForDisplay(path:string):Promise<EditorSource>{
  const ai=extname(path).toLowerCase()==='.ai'
  const issues=new Set<string>()
  let document:DesignDocument|undefined
  let failure:unknown
  try{
    if(ai){
      const {readIllustratorEditable}=await import('./illustratorImport')
      document=await readIllustratorEditable(path,undefined,issues)
      if(readVectorDocument(document).sourceColorWarnings?.length&&!issues.size)
        issues.add('AI 兼容页面已重建，可切换查看原稿画面。')
    }else{
      const {readPhotoshopEditable}=await import('./photoshopImport')
      try{document=await readPhotoshopEditable(path)}
      catch(e){
        issues.add(e instanceof Error?e.message:'无法完整解析图层')
        document=await readPhotoshopEditable(path,undefined,issues)
      }
      const model=readRasterDocument(document)
      if(model.layers.some(i=>i.type==='smart'||i.type==='adjustment'||i.clipping||i.mask?.feather||i.vectorMask?.feather))
        issues.add('智能对象、调整效果或复杂蒙版请在原稿预览中查看。')
      if(!model.layers.some(i=>i.pixels||i.text||i.vectorMask||i.vectorFill)&&issues.size)document=undefined
    }
  }catch(e){
    failure=e
    issues.add(e instanceof Error?e.message:'文件不支持完整编辑')
  }
  if(document&&!issues.size)return {document}
  const preview=await reference(path,ai).catch(()=>undefined)
  if(!document&&!preview)throw failure??new Error('无法读取图层，文件内也没有可用的预览')
  if(!preview)issues.add('没有可用的合成预览，已显示能读取的图层。')
  return {document,preview,compatibility:[...issues]}
}
