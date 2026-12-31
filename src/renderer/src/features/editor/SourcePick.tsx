import {useEffect,useState} from 'react'
import type {RasterDesign,RasterLayer,RasterVectorMask} from '@shared/rasterDesign'
import {alphaSelection,type Area} from './pixelArea'
import type {Bounds} from './geometry'
import {curves,pathData} from './sourceModel'
import {pixelPhoto} from './SourcePixels'
import {AreaOutline,PickSurface} from './PickSurface'
import {loadImage} from './model'
import {outline} from './drawing'
export type Selection=Bounds&Pick<Area,'edge'|'bits'>
export const area=(r:Selection):Area=>({x:r.x,y:r.y,w:r.width,h:r.height,bits:r.bits,edge:r.edge})
export const selection=(v?:Area):Selection|undefined=>v?{x:v.x,y:v.y,width:v.w,height:v.h,bits:v.bits,edge:v.edge}:undefined
export function selectionMask(r:Selection):RasterVectorMask{
  const {x,y,width:w,height:h}=r
  const polygons=r.bits?outline(r.bits,w,{x,y,w,h},.4):[{p:[[x,y],[x+w,y],[x+w,y+h],[x,y+h]]}]
  return {paths:polygons.map(l=>({open:false,operation:'combine',fillRule:'even-odd',knots:l.p.map(([a,b])=>({linked:false,points:[a,b,a,b,a,b]}))}))}
}
export function curveRegion(d:string,doc:RasterDesign,previous?:Selection,alt=false){
  if(doc.width*doc.height>40000000)throw Error('画面过大，请先缩小处理区域')
  const c=document.createElement('canvas')
  c.width=doc.width;c.height=doc.height
  c.getContext('2d')!.fill(new Path2D(d),'evenodd')
  return selection(alphaSelection(c,previous&&area(previous),alt))
}
export function SourcePick({doc,layer,session,region,z,apply,fail}:{doc:RasterDesign;layer?:RasterLayer;session:string;region?:Selection;z:number;apply:(v?:Selection)=>void;fail:(s:string)=>void}){
  const [bitmap,show]=useState<HTMLCanvasElement>()
  useEffect(()=>{
    show(undefined)
    const b=layer?.bounds
    if(!layer||!b||doc.width*doc.height>40000000)return
    let stopped=false
    pixelPhoto(session,layer,doc.pixelFormat).then(loadImage).then(img=>{
      if(stopped)return
      const c=document.createElement('canvas');c.width=doc.width;c.height=doc.height
      const ctx=c.getContext('2d')!
      if(layer.placement)ctx.setTransform(...layer.placement as [number,number,number,number,number,number])
      if(layer.vectorMask&&!layer.vectorMask.disable)ctx.clip(new Path2D(curves(layer).map(pathData).join(' ')),'evenodd')
      ctx.drawImage(img,b.x,b.y,b.width,b.height);show(c)
    }).catch(e=>{if(!stopped)fail((e as Error).message)})
    return ()=>{stopped=true}
  },[layer,session,doc])
  return <PickSurface w={doc.width} h={doc.height} region={region&&area(region)} apply={v=>apply(selection(v))} fail={fail}
    source={()=>{if(!bitmap)throw Error(!layer?'请先选择像素层':'正在读取图层，请稍后重试');return bitmap}}/>
}
export function Outline({r,z}:{r:Selection;z:number}){return <AreaOutline r={area(r)} z={z}/>}
