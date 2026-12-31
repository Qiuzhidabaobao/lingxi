import {layer,draw,type Sheet,type Layer,type Box} from './model'
import {trimPixels} from './trim'
import {outline} from './drawing'

export type Area=Box&{bits?:Uint8Array;edge?:string}
export function connected(data:Uint8ClampedArray,w:number,start:number,tolerance:number){
  const n=data.length/4,mask=new Uint8Array(n),stack=new Int32Array(n)
  if(start<0||start>=n)return mask
  const delta=(i:number,j:number)=>{
    let sum=0
    for(let k=0;k<4;k++){
      const diff=data[4*i+k]-data[4*j+k];sum+=diff*diff
    }
    return sum
  }
  let count=1
  stack[0]=start;mask[start]=1
  const threshold=tolerance*tolerance*3
  function visit(i:number,j:number){
    if(j<0||j>=n||mask[j])return
    if(delta(j,start)<=threshold&&delta(i,j)<=threshold*.56){
      stack[count++]=j;mask[j]=1
    }
  }
  while(count){
    const i=stack[--count]
    if(i%w)visit(i,i-1)
    if(i%w<w-1)visit(i,i+1)
    visit(i,i-w);visit(i,i+w)
  }
  return mask
}
export function combineArea(w:number,h:number,mask:Uint8Array,prior?:Area,subtract=false):Area|undefined{
  let left=w,right=-1,top=h,bottom=-1
  for(let i=0;i<mask.length;i++){
    const x=i%w,y=Math.floor(i/w)
    let before=0
    if(prior&&x>=prior.x&&x<prior.x+prior.w&&y>=prior.y&&y<prior.y+prior.h)
      before=prior.bits?prior.bits[(y-prior.y)*prior.w+x-prior.x]:1
    mask[i]=subtract?(mask[i]?0:before):(mask[i]||before)
    if(!mask[i])continue
    if(x<left)left=x;if(x>right)right=x;if(y<top)top=y;if(y>bottom)bottom=y
  }
  if(right<left)return
  const width=right-left+1,height=bottom-top+1,bits=new Uint8Array(width*height)
  for(let j=0;j<height;j++)bits.set(mask.subarray((top+j)*w+left,(top+j)*w+left+width),j*width)
  const edge=outline(bits,width,{x:0,y:0,w:width,h:height},.35).map(l=>'M'+l.p.map(p=>p.join(' ')).join('L')+'Z').join(' ')
  return {x:left,y:top,w:width,h:height,bits,edge}
}
export function clip(canvas:HTMLCanvasElement,r:Area,reverse=false,x=r.x,y=r.y){
  const c=canvas.getContext('2d')!,w=canvas.width,h=canvas.height,d=c.getImageData(0,0,w,h)
  for(let i=0;i<w*h;i++){
    const u=i%w+x-r.x,v=Math.floor(i/w)+y-r.y
    const keep=u>=0&&v>=0&&u<r.w&&v<r.h&&(!r.bits||r.bits[v*r.w+u])
    if(Boolean(keep)===reverse)d.data[i*4+3]=0
  }
  c.putImageData(d,0,0)
}
export function isolated(sheet:Sheet,item:Layer,images:Map<string,HTMLImageElement>,area?:Box){
  const b=area??{x:0,y:0,w:sheet.w,h:sheet.h}
  if(b.w*b.h>40000000)throw Error('请先缩小处理区域')
  const canvas=document.createElement('canvas')
  draw(canvas,{...sheet,w:b.w,h:b.h,bg:'none',layers:[{...item,x:item.x-b.x,y:item.y-b.y,opacity:100,blend:undefined}]},images,1)
  return canvas
}
export async function lift(sheet:Sheet,item:Layer,images:Map<string,HTMLImageElement>,region:Area,cache:(src:string)=>Promise<unknown>){
  const dx=Math.hypot(item.w,item.h)/2,cx=item.x+item.w/2,cy=item.y+item.h/2
  const bounds={x:Math.floor(cx-dx),y:Math.floor(cy-dx),w:Math.ceil(dx*2)+2,h:Math.ceil(dx*2)+2}
  const pixels=isolated(sheet,item,images,region)
  clip(pixels,region)
  const top=await trimPixels(pixels,region)
  const rest=isolated(sheet,item,images,bounds)
  clip(rest,region,true,bounds.x,bounds.y)
  const options={opacity:item.opacity,blend:item.blend,group:item.group}
  const parts=[layer('image',{...options,name:'选区变形',...top})]
  const ctx=rest.getContext('2d')!,raw=ctx.getImageData(0,0,rest.width,rest.height).data
  if(raw.some((n,i)=>i%4===3&&!!n))parts.unshift(layer('image',{...options,name:item.name,...await trimPixels(rest,bounds)}))
  await Promise.all(parts.map(n=>cache(n.src!)))
  return {...sheet,layers:sheet.layers.flatMap(n=>n===item?parts:[n])}
}
export function pathSelection(sheet:Sheet,item:Layer,images:Map<string,HTMLImageElement>,previous?:Area,minus=false){
  const polygon=item.points?.length?item.points:undefined
  const node=isolated(sheet,{...item,kind:polygon?'rect':item.kind,outline:'none',weight:0,color:'#000000'},images)
  const c=node.getContext('2d')!
  if(polygon){
    c.resetTransform();c.clearRect(0,0,sheet.w,sheet.h);c.translate(item.x+item.w/2,item.y+item.h/2)
    c.rotate(item.angle*Math.PI/180);c.scale(item.flipX?-1:1,item.flipY?-1:1)
    c.beginPath()
    polygon.forEach(({x,y})=>c.lineTo((x-.5)*item.w,(y-.5)*item.h))
    c.closePath();c.fillStyle='black';c.fill()
  }
  return alphaSelection(node,previous,minus)
}

// Trace the combined alpha once, including cut-outs, then put the rim below the original group.
export async function groupEdge(sheet:Sheet,family:Layer[],images:Map<string,HTMLImageElement>,ink:string,width:number){
  const ext=family.map(i=>({x:i.x+i.w/2,y:i.y+i.h/2,r:Math.hypot(i.w,i.h)/2+width+i.weight+3}))
  const x=Math.floor(Math.min(...ext.map(i=>i.x-i.r))),y=Math.floor(Math.min(...ext.map(i=>i.y-i.r)))
  const w=Math.ceil(Math.max(...ext.map(i=>i.x+i.r))-x),h=Math.ceil(Math.max(...ext.map(i=>i.y+i.r))-y)
  if(w*h>40000000)throw Error('组范围过大，请缩小后添加轮廓')
  const node=document.createElement('canvas')
  draw(node,{...sheet,w,h,bg:'none',layers:family.map(i=>({...i,x:i.x-x,y:i.y-y}))},images,1)
  const c=node.getContext('2d')!,d=c.getImageData(0,0,w,h),mask=new Uint8Array(w*h)
  for(let i=0;i<mask.length;i++)mask[i]=Number(d.data[4*i+3]>12)
  const lines=outline(mask,w,{x:0,y:0,w,h},.6)
  c.resetTransform();c.clearRect(0,0,w,h);c.globalCompositeOperation='source-over';c.globalAlpha=1
  c.lineWidth=width*2;c.lineJoin='round';c.strokeStyle=ink;c.beginPath()
  for(const l of lines){c.moveTo(...l.p[0]);l.p.slice(1).forEach(p=>c.lineTo(...p));c.closePath()}
  c.stroke();c.globalCompositeOperation='destination-out';c.fill('evenodd')
  return layer('image',{name:'组外轮廓',group:family[0].group,...await trimPixels(node,{x,y,w,h})})
}

export function alphaSelection(node:HTMLCanvasElement,previous?:Area,minus=false){
  const {width:w,height:h}=node,d=node.getContext('2d')!.getImageData(0,0,w,h).data,mask=new Uint8Array(w*h)
  for(let i=0;i<mask.length;i++)mask[i]=Number(d[4*i+3]>=128)
  return combineArea(w,h,mask,previous,minus)
}
