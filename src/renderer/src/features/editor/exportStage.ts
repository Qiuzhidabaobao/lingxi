// Render only the active artboard, independently of zoom, pan and selection.
export async function exportStage(){
  const stage=document.querySelector<SVGSVGElement>('svg.lx-source-stage')
  if(!stage)throw new Error('请等画板加载完成')
  if(stage.querySelector('[data-pending-image]'))throw new Error('存在未加载的图片，请稍后再导出')
  const svg=stage.cloneNode(true) as SVGSVGElement
  const group=svg.querySelector('g')!
  group.removeAttribute('transform')
  svg.querySelectorAll('[data-overlay],[data-board-labels],[data-board-frame],[data-other-board]').forEach(n=>n.remove())
  const rect=group.querySelector('rect')!
  const [x,y,w,h]=['x','y','width','height'].map(k=>Number(rect.getAttribute(k)))
  if(!(w>0&&h>0)||w*h>40000000||Math.max(w,h)>16384)throw new Error('画板过大，无法导出 PNG')
  svg.setAttribute('viewBox',[x,y,w,h].join(' '))
  svg.setAttribute('width',String(Math.ceil(w)))
  svg.setAttribute('height',String(Math.ceil(h)))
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
    canvas.width=Math.ceil(w)
    canvas.height=Math.ceil(h)
    canvas.getContext('2d')!.drawImage(image,0,0)
    const blob=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('导出失败'))))
    return new Uint8Array(await blob.arrayBuffer())
  }finally{URL.revokeObjectURL(url)}
}
