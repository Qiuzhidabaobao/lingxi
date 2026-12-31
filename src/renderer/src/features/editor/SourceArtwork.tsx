import {GroupContour} from './PaintControls'
import { useId } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { RasterDesign, RasterLayer } from '@shared/rasterDesign'
import type { VectorNode } from '@shared/vectorDesign'
import { isVector, paint, pathData, psColor, type Curve, type Item } from './sourceModel'
import SourcePixels from './SourcePixels'

function VectorGraphic({item,paths,guide}:{item:VectorNode;paths:Curve[];guide:string}){
  const {fill,stroke}=item.appearance
  if(item.type==='path'&&item.image&&paths[0]?.points.length===4){
    const [a,b,,d]=paths[0].points.map(p=>p.anchor)
    return <image width={1} height={1} preserveAspectRatio="none" href={item.image}
      transform={'matrix('+[b[0]-a[0],b[1]-a[1],d[0]-a[0],d[1]-a[1],...a].join(' ')+')'}/>
  }
  const r=item.appearance.finish?.ramp
  const stops=r?.stops.map((s,k)=><stop key={k} offset={s.at/100} stopColor={s.color} stopOpacity={s.opacity/100}/>)
  if(item.type==='path')return <>
    {r&&<defs>{r.kind==='linear'?<linearGradient id={guide} x1={r.from[0]} y1={r.from[1]} x2={r.to[0]} y2={r.to[1]}>{stops}</linearGradient>:
      <radialGradient id={guide} cx={r.from[0]} cy={r.from[1]} r={Math.hypot(r.to[0]-r.from[0],r.to[1]-r.from[1])}>{stops}</radialGradient>}</defs>}
    <path d={paths.map(pathData).join(' ')} fillRule={item.fillRule} fill={r?'url(#'+guide+')':paint(fill)}/>
    {item.closed&&item.appearance.finish?.side==='inside'&&<clipPath id={guide+'in'}><path d={paths.map(pathData).join(' ')} clipRule={item.fillRule}/></clipPath>}
    {item.closed&&item.appearance.finish?.side==='outside'&&<mask id={guide+'out'} x="-200%" y="-200%" width="500%" height="500%"><rect x="-1000000" y="-1000000" width="2000000" height="2000000" fill="white"/><path d={paths.map(pathData).join(' ')} fillRule={item.fillRule} fill="black"/></mask>}
    {stroke&&<path d={paths.map(pathData).join(' ')} fill="none" strokeDasharray={item.appearance.finish?.dash?.join(' ')} strokeMiterlimit={stroke.miterLimit}
      clipPath={item.closed&&item.appearance.finish?.side==='inside'?'url(#'+guide+'in)':undefined}
      mask={item.closed&&item.appearance.finish?.side==='outside'?'url(#'+guide+'out)':undefined}
      stroke={paint(stroke.paint)} strokeWidth={stroke.width*(item.closed&&item.appearance.finish?.side&&item.appearance.finish.side!=='center'?2:1)} strokeLinecap={stroke.cap} strokeLinejoin={stroke.join}/>}</>
  if(item.type!=='text')return null
  const along=item.layout?.kind==='path'
  const x=along?0:item.anchor[0]
  const runs=item.runs?.length?item.runs:[{start:0,end:item.text.length,font:item.font,size:item.size,fill}]
  const body=runs.map((run,index)=>item.text.slice(run.start,run.end).split(/\r\n?|\n/).map((line,n)=>
    <tspan key={index+'-'+n} x={n?x:undefined} dy={n?'1.2em':undefined}
      fontFamily={run.font} fontSize={run.size} fill={paint(run.fill??fill)}>{line}</tspan>))
  return <>
    {along&&<defs><path id={guide} d={paths.map(pathData).join(' ')}/></defs>}
    <text transform={item.glyphMatrix?'translate('+x+' '+(-item.anchor[1])+') matrix('+item.glyphMatrix.join(' ')+' 0 0) translate('+(-x)+' '+item.anchor[1]+')':undefined} x={x} y={along?0:-item.anchor[1]} xmlSpace="preserve" fontSize={item.size}>
      {along?<textPath href={'#'+guide}>{body}</textPath>:body}
    </text>
  </>
}

function RasterText({layer}:{layer:RasterLayer}){
  const data=layer.text!
  const size=data.style?.fontSize||12
  const matrix=data.transform??[1,0,0,1,layer.bounds!.x,layer.bounds!.y+size]
  let offset=0
  const runs=data.styleRuns?.length?data.styleRuns:[{length:data.text.length,style:data.style}]
  return <text xmlSpace="preserve" transform={'matrix('+matrix.join(' ')+')'} fontSize={size}
    writingMode={data.orientation==='vertical'?'vertical-rl':undefined}>
    {runs.map((run,index)=>{
      const style={...data.style,...run.style}
      const text=data.text.slice(offset,offset+run.length)
      offset+=run.length
      return text.split(/\r\n?|\n/).map((line,n)=><tspan key={index+'-'+n} x={n?0:undefined}
        dy={n?'1.2em':undefined} fontFamily={style.font?.name} fontSize={style.fontSize}
        fill={psColor(style.fillColor)} fontWeight={style.fauxBold?'bold':undefined}
        fontStyle={style.fauxItalic?'italic':undefined}>{line}</tspan>)
    })}
  </text>
}

export function SourceArtwork({locked,item,paths,session,raster,fail,children,dx,dy,placement}:{
  locked?:boolean;item:Item;paths:Curve[];session:string;raster?:RasterDesign;fail:(s:string)=>void
  children:ReactNode;dx:number;dy:number;placement?:number[]
}){
  const key=useId().replace(/[^a-zA-Z0-9]/g,'')+'src'
  const position=dx||dy?'translate('+dx+' '+dy+')':undefined
  if(item.type==='path'&&item.frameMask)return <g pointerEvents={locked?'none':undefined} data-source={item.id} transform={position} opacity={item.appearance.opacity}>
    <defs><clipPath id={key}><path d={paths.map(pathData).join(' ')} clipRule={item.fillRule}/></clipPath></defs>
    <g clipPath={'url(#'+key+')'}>{children}</g>
  </g>
  if(isVector(item))return <g style={{mixBlendMode:item.appearance.finish?.blend==='source-over'?'normal':item.appearance.finish?.blend}} pointerEvents={locked?'none':undefined} data-source={item.id} transform={position} opacity={item.appearance.opacity}>
    <VectorGraphic item={item} paths={paths} guide={key}/><GroupContour id={key} value={item.groupContour}>{children}</GroupContour>
  </g>
  if(!raster||item.documentPath)return null
  const pixels={layer:item,session,format:raster.pixelFormat,fail}
  const stroke=item.vectorStroke
  const mask=item.mask?.enabled?item.mask:null
  const clip=item.vectorMask&&!item.vectorMask.disable&&paths.length>0
  const inverse=clip&&Boolean(item.vectorMask?.invert)!==Boolean(item.vectorMask?.fillStartsWithAllPixels)
  const d=(inverse?'M0 0 H'+raster.width+' V'+raster.height+' H0Z ':'')+paths.map(pathData).join(' ')
  const background=mask?'rgb('+[mask.defaultColor,mask.defaultColor,mask.defaultColor]+')':''
  const m=placement??item.placement
  return <g pointerEvents={locked?'none':undefined} data-source={item.id} transform={m?(position??'')+' matrix('+m.join(' ')+')':position} opacity={item.opacity}
    style={{mixBlendMode:item.blendMode?.replaceAll(' ','-') as CSSProperties['mixBlendMode']}}>
    <defs>
      {clip&&<clipPath id={key}><path d={d} clipRule={inverse||item.vectorMask?.paths.some(p=>p.fillRule==='even-odd'||p.operation==='subtract')?'evenodd':'nonzero'}/></clipPath>}
      {mask&&<mask id={key+'m'} maskUnits="userSpaceOnUse" x={0} y={0} width={raster.width} height={raster.height}>
        <rect width={raster.width} height={raster.height} fill={background}/>
        {mask.pixels&&<SourcePixels {...pixels} mask/>}
      </mask>}
    </defs>
    <g clipPath={clip?'url(#'+key+')':undefined} mask={mask?'url(#'+key+'m)':undefined}>
      {item.text?<RasterText layer={item}/>:item.vectorFill?.type==='color'?
        <rect width={raster.width} height={raster.height} fill={stroke?.fillEnabled===false?'none':psColor(item.vectorFill.color)}/>:
        item.pixels?<SourcePixels {...pixels}/>:null}
      {children}
    </g>
    {clip&&stroke?.strokeEnabled&&stroke.content?.type==='color'&&<path d={d} fill="none"
      stroke={psColor(stroke.content.color)} strokeWidth={stroke.lineWidth?.value??1} strokeOpacity={stroke.opacity}
      strokeDasharray={stroke.lineDashSet?.map(t=>t.value).join(' ')}/>}
  </g>
}
