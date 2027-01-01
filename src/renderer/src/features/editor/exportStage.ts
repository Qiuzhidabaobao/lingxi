// Render only the active artboard, independently of zoom, pan and selection.
import {pngDimension} from './coverGuide'
export async function exportStage(cover?:string,pixelUnits=false){
  const stage=document.querySelector<SVGSVGElement>('svg.lx-source-stage')
  if(!stage)throw new Error('请等画板加载完成')
  if(stage.querySelector('[data-pending-image]'))throw new Error('存在未加载的图片，请稍后再导出')
  const svg=stage.cloneNode(true) as SVGSVGElement
  const group=svg.querySelector('g')!
  group.removeAttribute('transform')
  svg.querySelectorAll('[data-overlay],[data-board-labels],[data-board-frame],[data-other-board]').forEach(n=>n.remove())
  const rect=group.querySelector('rect')!
  const [x,y,w,h]=['x','y','width','height'].map(k=>Number(rect.getAttribute(k)))
  if(!(w>0&&h>0&&Number.isSafeInteger(pngDimension(w,cover,pixelUnits)*pngDimension(h,cover,pixelUnits)*4)))throw Error('导出像素尺寸无效')
  svg.setAttribute('viewBox',[x,y,w,h].join(' '))
  svg.setAttribute('width',String(pngDimension(w,cover,pixelUnits)))
  svg.setAttribute('height',String(pngDimension(h,cover,pixelUnits)))
  for(const node of svg.querySelectorAll('image')){
    const url=node.getAttribute('href')||''
    if(url.startsWith('data:'))continue
    if(!url.startsWith('blob:'))throw new Error('图片尚未加载完成')
    const blob=await (await fetch(url)).blob()
    const data=await new Promise<string>((resolve,reject)=>{
      const reader=new FileReader()
      reader.onload=()=>resolve(String(reader.result))
      reader.onerror=()=>reject(reader.error)
      reader.readAsDataURL(blob)
    })
    node.setAttribute('href',data)
  }
  const url=URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)],{type:'image/svg+xml'}))
  try{
    const image=new Image()
    image.src=url
    await image.decode()
    const canvas=document.createElement('canvas')
    canvas.width=pngDimension(w,cover,pixelUnits)
    canvas.height=pngDimension(h,cover,pixelUnits)
    const context=canvas.getContext('2d')
    if(!context||canvas.width!==pngDimension(w,cover,pixelUnits)||canvas.height!==pngDimension(h,cover,pixelUnits))throw Error('无法分配导出画布，请检查可用内存')
    context.drawImage(image,0,0)
    if(context.isContextLost())throw Error('绘图设备无法完成此尺寸的渲染，已停止导出')
    const blob=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('导出失败'))))
    return new Uint8Array(await blob.arrayBuffer())
  }finally{URL.revokeObjectURL(url)}
}
