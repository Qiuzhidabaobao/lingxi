import { draw, fileData, layerBounds, type Box, type Layer, type Sheet } from './model'
import { union } from './geometry'

// Work in integral document pixels. Text can overhang its nominal box.
export function composite(sheet:Sheet, below:Layer, top:Layer, operation:GlobalCompositeOperation, images:Map<string,HTMLImageElement>) {
  const pair=[below,top]
  const bounds=union(pair.map(layerBounds))
  const pad=Math.ceil(Math.max(below.weight,top.weight)/2)+2
  const full=pair.some(i=>i.kind==='text')
  const x=full?0:Math.max(0,Math.floor(bounds.x)-pad)
  const y=full?0:Math.max(0,Math.floor(bounds.y)-pad)
  const w=(full?sheet.w:Math.min(sheet.w,Math.ceil(bounds.x+bounds.width)+pad))-x
  const h=(full?sheet.h:Math.min(sheet.h,Math.ceil(bounds.y+bounds.height)+pad))-y
  if(w<=0||h<=0)throw new Error('画板内没有可见内容，已保留原图层')
  const render=(i:Layer)=>{
    const canvas=document.createElement('canvas')
    canvas.getContext('2d',{willReadFrequently:true})
    draw(canvas,{...sheet,w,h,bg:'none',layers:[{...i,x:i.x-x,y:i.y-y}]},images,1)
    return canvas
  }
  const canvas=render(below),ctx=canvas.getContext('2d')!
  ctx.globalCompositeOperation=operation
  ctx.drawImage(render(top),0,0)
  return {canvas,x,y}
}

// Include even barely visible antialiasing. Limit readback to ~4 MiB per strip.
function visibleBounds(canvas:HTMLCanvasElement):Box {
  const {width:w,height:h}=canvas
  const ctx=canvas.getContext('2d')!
  let left=w,top=h,right=-1,bottom=-1
  const rows=Math.max(1,Math.floor(1048576/w))
  for(let y=0;y<h;y+=rows){
    const n=Math.min(rows,h-y)
    const {data}=ctx.getImageData(0,y,w,n)
    for(let row=0;row<n;row++){
      const start=row*w*4+3
      let a=0,b=w-1
      while(a<w&&!data[start+a*4])a++
      if(a===w)continue
      while(b>a&&!data[start+b*4])b--
      left=Math.min(left,a);right=Math.max(right,b)
      top=Math.min(top,y+row);bottom=y+row
    }
  }
  if(right<0)throw new Error('结果完全透明，已保留原图层')
  return {x:left,y:top,w:right-left+1,h:bottom-top+1}
}

export async function trimPixels(canvas:HTMLCanvasElement, origin:Box & Partial<Pick<Layer,'angle'|'flipX'|'flipY'>>, skipFull=false){
  const b=visibleBounds(canvas)
  const full=b.w===canvas.width&&b.h===canvas.height
  if(skipFull&&full)throw new Error('图层已贴合可见边界')
  const out=full?canvas:document.createElement('canvas')
  if(!full){
    out.width=b.w;out.height=b.h
    out.getContext('2d')!.drawImage(canvas,b.x,b.y,b.w,b.h,0,0,b.w,b.h)
  }
  const blob=await new Promise<Blob>((resolve,reject)=>out.toBlob(b=>b?resolve(b):reject(new Error('生成图层失败'))))
  const sx=origin.w/canvas.width,sy=origin.h/canvas.height
  const w=b.w*sx,h=b.h*sy
  // Offset the new centre in the old layer's local axes, including legacy transforms.
  const dx=((b.x+b.w/2)*sx-origin.w/2)*(origin.flipX?-1:1)
  const dy=((b.y+b.h/2)*sy-origin.h/2)*(origin.flipY?-1:1)
  const a=(origin.angle??0)*Math.PI/180
  return {src:await fileData(blob),w,h,
    x:origin.x+(origin.w-w)/2+dx*Math.cos(a)-dy*Math.sin(a),
    y:origin.y+(origin.h-h)/2+dx*Math.sin(a)+dy*Math.cos(a)}
}
