import type {Params} from '@shared/localGraph'
export type Box={x:number;y:number;w:number;h:number}
export type RefImage={id:string;title:string;src?:string;role:string;weight:number;off?:boolean;x?:number;y?:number;w?:number;h?:number;rotation?:number;asset?:string}
export const roles=['风格','主体','构图','配色','材质','光影','文字','排除']
export function canvas(w:number,h:number){
 const c=document.createElement('canvas')
 c.width=Math.max(1,Math.round(w));c.height=Math.max(1,Math.round(h))
 return c
}
export async function img(src:string){
 if(!/^data:image\/(png|jpeg|webp|gif|avif|bmp);base64,/.test(src))throw Error('请使用本机位图')
 const i=new Image();i.src=src;await i.decode();return i
}
export async function photo(src:string,max=1536){
 const i=await img(src),s=Math.min(1,max/Math.max(i.width,i.height))
 const c=canvas(i.width*s,i.height*s)
 c.getContext('2d')!.drawImage(i,0,0,c.width,c.height)
 return c.toDataURL()
}

// Prepare the input image and the editable mask together. Keep protected pixels
// on the source layer, even when a workflow returns a full-frame image.
export async function prepareMode(p:Params,refs:RefImage[],source:string,mask:string,margin:number){
 const images=await inputs(p,refs,source,mask)
 const w=p.width,h=p.height
 if(p.mode==='扩图'){
   if(!images['@source'])throw Error('扩图需要原图或参考图')
   const pad=margin/100,original=await img(images['@source'])
   const c=canvas(w,h),ctx=c.getContext('2d')!
   ctx.drawImage(original,0,0,w,h)
   const sx=w*pad,sy=h*pad,sw=w-2*sx,sh=h-2*sy
   ctx.drawImage(original,sx,sy,sw,sh)
   images['@source']=c.toDataURL()
   ctx.fillStyle='white';ctx.fillRect(0,0,w,h);ctx.fillStyle='black';ctx.fillRect(sx,sy,sw,sh)
   images['@mask']=c.toDataURL()
 }
 if(p.mode==='无缝纹样'&&images['@source']){
   const c=canvas(w,h),ctx=c.getContext('2d')!,i=await img(images['@source'])
   for(const x of [-w/2,w/2])for(const y of [-h/2,h/2])ctx.drawImage(i,x,y,w,h)
   images['@source']=c.toDataURL()
   ctx.fillStyle='black';ctx.fillRect(0,0,w,h);ctx.fillStyle='white'
   ctx.fillRect(w*.41,0,w*.18,h);ctx.fillRect(0,h*.41,w,h*.18)
   images['@mask']=c.toDataURL()
 }
 return images
}
export async function removeBackdrop(src:string,tolerance:number){
 const i=await img(src),c=canvas(i.width,i.height),ctx=c.getContext('2d')!
 ctx.drawImage(i,0,0)
 const d=ctx.getImageData(0,0,c.width,c.height),a=d.data,n=a.length/4
 const seen=new Uint8Array(n),queue=new Int32Array(n)
 const w=c.width
 let tail=0
 function offer(k:number,s:number){
   if(seen[k])return
   const r=4*k,m=s*4
   if(a[r+3]&&Math.hypot(a[r]-a[m],a[r+1]-a[m+1],a[r+2]-a[m+2])>tolerance)return
   seen[k]=1;queue[tail++]=k
 }
 for(const s of [0,w-1,n-w,n-1]){
   let head=tail;offer(s,s)
   while(head<tail){
     const k=queue[head++]
     if(k>=w)offer(k-w,s)
     if(k+w<n)offer(k+w,s)
     if(k%w)offer(k-1,s)
     if(k%w<w-1)offer(k+1,s)
   }
 }
 if(tail===n)throw Error('未识别到独立主体，请降低容差或换用分割工作流')
 for(let k=0;k<n;k++)if(seen[k])a[k*4+3]=0
 ctx.putImageData(d,0,0)
 return c.toDataURL()
}
export async function alignColors(src:string,palette:string[]){
 if(!palette.length)throw Error('请先在参考页添加品牌色')
 const i=await img(src),c=canvas(i.width,i.height),ctx=c.getContext('2d')!
 ctx.drawImage(i,0,0)
 const data=ctx.getImageData(0,0,c.width,c.height),a=data.data
 const colors=palette.map(s=>[1,3,5].map(j=>parseInt(s.slice(j,j+2),16)))
 for(let k=0;k<a.length;k+=4){
   let min=Infinity,at=0
   for(let j=0;j<colors.length;j++){
     const v=colors[j],d=(v[0]-a[k])**2+(v[1]-a[k+1])**2+(v[2]-a[k+2])**2
     if(d<min){min=d;at=j}
   }
   a.set(colors[at],k)
 }
 ctx.putImageData(data,0,0)
 return c.toDataURL()
}

export async function analyze(refs:RefImage[]){
 const counts=new Map<string,number>()
 let light=0,total=0,sat=0,x=0,y=0,ink=0
 for(const ref of refs.filter(r=>r.src&&!r.off&&r.role!=='排除')){
   const i=await img(ref.src!),ctx=canvas(64,64).getContext('2d')!
   ctx.drawImage(i,0,0,64,64)
   const d=ctx.getImageData(0,0,64,64).data
   for(let j=0;j<d.length;j+=4){
     if(d[j+3]<100)continue
     const values=[d[j],d[j+1],d[j+2]]
     const key='#'+values.map(n=>Math.min(255,Math.round(n/24)*24).toString(16).padStart(2,'0')).join('')
     counts.set(key,(counts.get(key)??0)+ref.weight)
     const l=.299*d[j]+.587*d[j+1]+.114*d[j+2],w=(255-l)*ref.weight
     light+=l*ref.weight;sat+=(Math.max(...values)-Math.min(...values))*ref.weight;total+=ref.weight
     x+=j/4%64*w;y+=Math.floor(j/256)*w;ink+=w
   }
 }
 const colors=[...counts].sort((a,b)=>b[1]-a[1]).slice(0,6).map(a=>a[0])
 const text=total?[light/total>160?'明亮高调':light/total<98?'暗调':'中间调',sat/total>72?'浓郁色彩':'低饱和',ink?'暗部重心偏'+(y/ink<27?'上':y/ink>37?'下':'中')+(x/ink<27?'左':x/ink>37?'右':''):'高留白',colors.join(' ')].join('，'):''
 return {colors,text}
}
export async function inputs(p:Params,refs:RefImage[],original:string,mask:string){
 const {width:w,height:h}=p
 if(!Number.isInteger(w)||!Number.isInteger(h)||w<64||h<64||w>4096||h>4096||w%8||h%8)throw Error('生成宽高应为 64 至 4096 间的 8 的倍数')
 const result:Record<string,string>={}
 const c=canvas(w,h),ctx=c.getContext('2d')!
 ctx.fillStyle='#fff';ctx.fillRect(0,0,w,h)
 if(mask){ctx.clearRect(0,0,w,h);ctx.drawImage(await img(mask),0,0,w,h)}
 result['@mask']=c.toDataURL()
 ctx.fillStyle='#fff';ctx.fillRect(0,0,w,h)
 const active=refs.filter(r=>r.src&&!r.off&&r.role!=='排除'&&r.weight>0)
 const images=await Promise.all(active.map(r=>img(r.src!)))
 const grid=active.every(r=>r.x!=null&&r.y!=null&&r.w&&r.h)
 const cols=Math.ceil(Math.sqrt(active.length)),rows=Math.ceil(active.length/cols)
 const left=Math.min(...active.map(r=>r.x!)),top=Math.min(...active.map(r=>r.y!))
 const scale=Math.min(w/Math.max(...active.map(r=>r.x!+r.w!-left)),h/Math.max(...active.map(r=>r.y!+r.h!-top)))
 for(const [j,r] of active.entries()){
   result['@ref'+j]=r.src!
   const i=images[j],a=grid?r.w!*scale:w/cols,b=grid?r.h!*scale:h/rows
   const x=grid?(r.x!-left)*scale:j%cols*a,y=grid?(r.y!-top)*scale:Math.floor(j/cols)*b
   const z=Math.min(a/i.width,b/i.height)
   ctx.save();ctx.translate(x+a/2,y+b/2);ctx.rotate((r.rotation||0)*Math.PI/180)
   ctx.globalAlpha=Math.min(1,r.weight)
   ctx.drawImage(i,-i.width*z/2,-i.height*z/2,i.width*z,i.height*z);ctx.restore()
 }
 if(active.length)result['@guide']=c.toDataURL()
 if(original){
   ctx.clearRect(0,0,w,h);ctx.drawImage(await img(original),0,0,w,h)
   result['@source']=c.toDataURL()
   if(!result['@guide'])result['@guide']=result['@source']
 }
 if(p.mode==='参考生图'&&active.length||!original&&active.length)result['@source']=result['@guide']
 return result
}
export async function cleanOutput(src:string,mask:string,transparent:boolean){
 // The manager forbids data: connections. Decode validated service output in memory.
 const prefix='data:image/png;base64,'
 if(!src.startsWith(prefix))throw Error('需要 PNG 格式的生成结果')
 const binary=atob(src.slice(prefix.length)),bytes=new Uint8Array(binary.length)
 for(let j=0;j<binary.length;j++)bytes[j]=binary.charCodeAt(j)
 const i=await createImageBitmap(new Blob([bytes],{type:'image/png'})),c=canvas(i.width,i.height),ctx=c.getContext('2d')!
 ctx.drawImage(i,0,0);i.close()
 if(mask||transparent){
   let m:Uint8ClampedArray|undefined
   if(mask){
     const mc=canvas(c.width,c.height).getContext('2d')!
     mc.drawImage(await img(mask),0,0,c.width,c.height)
     m=mc.getImageData(0,0,c.width,c.height).data
   }
   const pixels=ctx.getImageData(0,0,c.width,c.height),d=pixels.data
   for(let j=0;j<d.length;j+=4){
     if(m)d[j+3]=Math.round(d[j+3]*m[j]/255)
     if(transparent)d[j+3]*=Math.min(1,(255-Math.min(d[j],d[j+1],d[j+2]))/24)
   }
   ctx.putImageData(pixels,0,0)
 }
 return c.toDataURL()
}
