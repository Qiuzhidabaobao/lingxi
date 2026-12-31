import { useEffect, useState } from 'react'
import type { RasterDesign, RasterLayer } from '@shared/rasterDesign'
import { api } from '@/api'

import {fileData} from './model'
export async function pixelPhoto(session:string,layer:RasterLayer,format:RasterDesign['pixelFormat']){
  const b=layer.bounds
  if(!b||!layer.pixels)throw Error('请先选择像素图层')
  const r=await api.designEditor.pixels(session,layer.id,'pixels')
  if(!r.ok||!r.data)throw Error(r.error||'无法读取图层')
  return fileData(await preview(r.data,format,b.width,b.height,false))
}
// Display conversion only. Native bit depth, channels and ICC data stay in the session.
async function preview(bytes:Uint8Array, format:RasterDesign['pixelFormat'], w:number,h:number, mask:boolean){
  const canvas=document.createElement('canvas')
  canvas.width=w
  canvas.height=h
  const ctx=canvas.getContext('2d')
  if(!ctx||canvas.width!==w||canvas.height!==h||ctx.isContextLost())throw new Error('图层显示缓冲区分配失败，请检查可用内存和图形设备')
  const image=ctx.createImageData(w,h)
  const d=image.data
  const channels=mask?1:format.startsWith('cmyk')?5:format.startsWith('gray')?2:4
  const size=format.endsWith('32f')?4:format.endsWith('16')?2:1
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  const read=(i:number)=>size===1?bytes[i]:size===2?view.getUint16(i*2)/257:view.getFloat32(i*4)*255
  if(channels===4&&size===1)d.set(bytes)
  else for(let i=0,p=0;i<d.length;i+=4,p+=channels){
    if(channels<=2)d[i]=d[i+1]=d[i+2]=read(p)
    else for(let j=0;j<3;j++)d[i+j]=channels===5?(255-read(p+j))*(1-read(p+3)/255):read(p+j)
    d[i+3]=mask?255:read(p+channels-1)
  }
  ctx.putImageData(image,0,0)
  return new Promise<Blob>((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('图层预览失败'))))
}

export default function SourcePixels({session,layer,format,mask=false,fail}:{
  session:string;layer:RasterLayer;format:RasterDesign['pixelFormat'];mask?:boolean;fail:(s:string)=>void
}){
  const bounds=mask?layer.mask!:layer.bounds!
  const {width,height}=bounds
  const [url,setUrl]=useState('')
  const id=layer.pixelSourceId??layer.id
  useEffect(()=>{
    let disposed=false, src=''
    void api.designEditor.pixels(session,id,mask?'mask':'pixels').then(async r=>{
      if(disposed)return
      if(!r.ok||!r.data)throw new Error(r.error||'无法读取图层')
      const blob=await preview(r.data,format,width,height,mask)
      if(!disposed){src=URL.createObjectURL(blob);setUrl(src)}
    }).catch(e=>{if(!disposed)fail(String(e))})
    return ()=>{disposed=true;if(src)URL.revokeObjectURL(src)}
  },[session,id,width,height,mask,format,fail])
  const relative=mask&&layer.mask?.relative
  return url?<image href={url} x={bounds.x+(relative?layer.bounds?.x||0:0)}
    y={bounds.y+(relative?layer.bounds?.y||0:0)} width={width} height={height}/>:<g data-pending-image="true"/>
}
