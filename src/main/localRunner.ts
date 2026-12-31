import {allowed,checkGraph,files,type Graph} from '../shared/localGraph'
import {randomUUID} from 'node:crypto'
export function endpoint(port:number){
 if(!Number.isInteger(port)||port<1024||port>65535)throw Error('端口应在 1024 到 65535 之间')
 return 'http://127.0.0.1:'+port
}
export async function request(port:number,path:string,data?:any,timeout=15000,raw=false){
 const upload=data instanceof FormData
 const res=await fetch(endpoint(port)+path,{method:data?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(timeout),
   headers:data&&!upload?{'Content-Type':'application/json'}:{},body:upload?data:data?JSON.stringify(data):undefined})
 const chunks:Buffer[]=[]
 let size=0
 if(res.body)for await(const bytes of res.body as any){
   size+=bytes.length
   if(size>64*1024*1024)throw Error('本机服务响应过大')
   chunks.push(Buffer.from(bytes))
 }
 const buf=Buffer.concat(chunks)
 if(!res.ok)throw Error('本地服务 '+res.status+' '+buf.toString('utf8',0,400))
 if(raw)return buf
 return buf.length?JSON.parse(buf.toString()):{}
}
export async function catalog(port:number){
 const info=await request(port,'/object_info',undefined,12000)
 if(!info?.PreviewImage?.input)throw Error('此端口不是兼容的 ComfyUI 服务')
 return Object.fromEntries(Object.entries(info).filter(([k])=>allowed.has(k)))
}
export function modelNames(info:any){
 const result:Record<string,string[]>={}
 for(const n of Object.values(info) as any[])for(const [key,setting] of Object.entries(n.input?.required||{}) as [string,any][]){
   if(!Object.hasOwn(files,key))continue
   const names=Array.isArray(setting[0])?setting[0]:setting[1]?.options
   if(Array.isArray(names))result[files[key]]=[...new Set([...(result[files[key]]||[]),...names.filter(s=>typeof s==='string')])]
 }
 return result
}
export class Runner{
 jobs=new Map<string,{port:number;id?:string;cancelled:boolean}>()
 async cancel(key:string){
   const job=this.jobs.get(key)
   if(!job)return
   job.cancelled=true
   if(job.id)try{await request(job.port,'/queue',{delete:[job.id]})}finally{this.jobs.delete(key)}
 }
 async submit(port:number,key:string,graph:Graph,images:Record<string,string>){
   if(this.jobs.has(key))throw Error('任务已存在')
   const job={port,cancelled:false,id:''}
   this.jobs.set(key,job)
   try{
     const info=await catalog(port)
     checkGraph(graph,info)
     const prompt:Graph={},uploaded=new Map<string,string>()
     for(const [id,{class_type:type,inputs}] of Object.entries(graph)){
       if(job.cancelled)throw Error('已取消')
       const node=prompt[id]={class_type:type,inputs:{...inputs}}
       if(type==='SaveImage'||type==='PreviewImage'){
         node.class_type='PreviewImage';node.inputs={images:inputs.images}
       }
       if(type.startsWith('LoadImage')){
         const k=inputs.image
         if(!uploaded.has(k)){
           const src=images[k]
           if(!src?.startsWith('data:image/png;base64,')||src.length>44*1024*1024)throw Error('缺少或无效的图片输入 '+k)
           const form=new FormData(),file='lx-'+randomUUID()+'.png'
           form.append('image',new Blob([new Uint8Array(Buffer.from(src.split(',')[1],'base64'))],{type:'image/png'}),file)
           form.append('type','temp')
           const r=await request(port,'/upload/image',form,45000)
           if(r.name!==file||r.type!=='temp')throw Error('服务未接受临时图片')
           uploaded.set(k,file+' [temp]')
         }
         node.inputs.image=uploaded.get(k)
       }
     }
     if(job.cancelled)throw Error('已取消')
     const r=await request(port,'/prompt',{prompt,client_id:randomUUID()},60000)
     if(!/^[a-z0-9_-]{1,128}$/i.test(r.prompt_id||''))throw Error('服务未返回任务编号')
     job.id=r.prompt_id
     if(job.cancelled){await this.cancel(key);throw Error('已取消')}
     return {id:job.id,position:r.number}
   }catch(e){this.jobs.delete(key);throw e}
 }
 async poll(key:string){
   const job=this.jobs.get(key)
   if(!job||job.cancelled){this.jobs.delete(key);throw Error('生成已取消')}
   const {id,port}=job
   if(!id)return {state:'正在提交'}
   const row=(await request(port,'/history/'+id))[id]
   if(!row){
     const q=await request(port,'/queue')
     const i=q.queue_pending?.findIndex((n:any[])=>n[1]===id)
     return {state:i>=0?'排队中 · 前方 '+i+' 项':'正在推理'}
   }
   this.jobs.delete(key)
   if(row.status?.status_str==='error'){
     const reason=row.status.messages?.find((m:any)=>m[0]==='execution_error')?.[1]?.exception_message
     throw Error('生成失败 · '+String(reason||'请检查模型、节点与显存').slice(0,360))
   }
   const output:string[]=[]
   for(const part of Object.values(row.outputs||{}) as any[])for(const img of part.images||[]){
     if(output.length>=12)break
     if(!['temp','output'].includes(img.type)||!img.filename||/[\\/:]|\.\./.test(img.filename)||img.subfolder)continue
     const buf:Buffer=await request(port,'/view?'+new URLSearchParams({filename:img.filename,type:img.type}),undefined,45000,true)
     if(buf.toString('hex',0,8)!=='89504e470d0a1a0a'||buf.readUInt32BE(16)*buf.readUInt32BE(20)>48000000)throw Error('仅接受有效 PNG 输出，最大 4800 万像素')
     output.push('data:image/png;base64,'+buf.toString('base64'))
   }
   if(!output.length)throw Error('没有图片输出，请检查工作流')
   return {state:'完成',output}
 }
}
