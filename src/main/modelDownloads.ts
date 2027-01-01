import {createHash} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {link,lstat,open,readFile,statfs,unlink} from 'node:fs/promises'
import {join} from 'node:path'
import {categories} from '../shared/localGraph'
import {offers,type ModelOffer,type DownloadInfo} from '../shared/modelCatalog'
import {metadata,modelFolder} from './localLibrary'

const hub='https://www.modelscope.cn'
const segment=/^[\p{L}\p{N}_-][\p{L}\p{N}_. +-]{0,143}$/u
const allowedName=(s:string)=>segment.test(s)&&!/[. ]$/.test(s)&&! /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)
const validWeight=(s:string)=>allowedName(s)&&/\.safetensors$/i.test(s)&&!/-\d+-of-\d+\.safetensors$/i.test(s)
const repoID=/^[a-z0-9_-][a-z0-9._-]{0,90}\/[a-z0-9_-][a-z0-9._-]{0,90}$/i

export function projectName(input:string){
 let repo=input.trim()
 const match=repo.match(/^https:\/\/(?:www\.)?modelscope\.cn\/models\/([^/?#]+\/[^/?#]+)/i)
 if(match)repo=match[1]
 if(!repoID.test(repo))throw Error('请填写魔搭模型页地址或 作者/模型名')
 return repo
}
export function modelPage(o:ModelOffer){return hub+'/models/'+o.repo}
export function sourceUrl(o:ModelOffer,backup:boolean){
 if(backup)return hub+'/api/v1/models/'+o.repo+'/repo?'+new URLSearchParams({Revision:'master',FilePath:o.file})
 return modelPage(o)+'/resolve/master/'+o.file.split('/').map(encodeURIComponent).join('/')
}
export async function domestic(url:string,signal:AbortSignal,range?:string,request=fetch){
 for(let i=0;i<5;i++){
   const u=new URL(url)
   if(u.protocol!=='https:'||u.port||u.username||u.password||!(u.hostname==='modelscope.cn'||u.hostname.endsWith('.modelscope.cn')))throw Error('下载重定向超出魔搭域名')
   const r=await request(u.href,{redirect:'manual',signal,credentials:'omit',headers:{'Accept-Encoding':'identity',...(range?{Range:range}:{})}})
   if(r.ok&&r.body)return r
   await r.body?.cancel()
   const next=r.headers.get('location')
   if(r.status>=300&&r.status<400&&next){url=new URL(next,u).href;continue}
   throw Error([401,403].includes(r.status)?'该权重需要授权，请在原站确认许可后手动导入':'魔搭响应 '+r.status+'，请稍后重试')
 }
 throw Error('下载重定向次数过多')
}

export function repositoryFiles(repo:string,files:any[]):ModelOffer[]{
 const rows:ModelOffer[]=[]
 for(const f of files){
   const file=String(f?.Path||''),sha=String(f?.Sha256||'').toLowerCase(),size=Number(f?.Size)
   const parts=file.split('/'),name=parts.at(-1)!
   if(file.length>400||!parts.every(allowedName)||!validWeight(name)||!Number.isSafeInteger(size)||size<10||size>128*1024**3||!/^[\da-f]{64}$/.test(sha))continue
   const known=offers.find(o=>o.repo.toLowerCase()===repo.toLowerCase()&&o.file===file&&o.sha===sha&&o.size===size)
   if(known){rows.push(known);continue}
   const kind=categories.find(k=>parts.includes(k))||(/lora/i.test(file)?'loras':/controlnet/i.test(file)?'controlnet':/\bvae\b/i.test(file)?'vae':'')
   const id=createHash('sha256').update(JSON.stringify([repo,file,size,sha])).digest('hex')
   rows.push({id,repo,file,name,title:name,hint:'请核对组件类型及所需工作流',kind,size,sha,external:true})
   if(rows.length>=150)break
 }
 return rows
}
const existing=async(p:string)=>lstat(p).catch(e=>{if(e.code!=='ENOENT')throw e;return null})
type Job={info:DownloadInfo;model:ModelOffer;controller:AbortController}
const block=128*1024*1024
// The two programs can share a library. Never append to another active writer's file.
async function acquire(path:string){
 for(let attempt=0;attempt<2;attempt++){
   try{
     const fd=await open(path,'wx')
     try{await fd.writeFile(String(process.pid))}finally{await fd.close()}
     return
   }catch(e:any){
     if(e.code!=='EEXIST')throw e
     const s=await existing(path)
     if(!s)continue
     if(!s.isFile()||s.size>16)break
     const pid=Number(await readFile(path,'utf8'))
     if(!Number.isSafeInteger(pid)||pid<1)break
     try{process.kill(pid,0)}catch(err:any){
       if(err.code==='ESRCH'){await unlink(path);continue}
     }
     break
   }
 }
 throw Error('另一窗口正在下载此文件，请稍后重试')
}
async function transfer(job:Job,part:string,request:typeof fetch,backup:boolean){
 const {info,model,controller}=job
 const signal=controller.signal
 const from=info.received,to=Math.min(from+block,model.size)-1
 const idle=new AbortController()
 let timer=setTimeout(()=>idle.abort(),45000)
 try{
   info.message=backup?'魔搭 · 备用线路':'魔搭 · 国内加速'
   const r=await domestic(sourceUrl(model,backup),AbortSignal.any([signal,idle.signal]),'bytes='+from+'-'+to,request)
   const whole=r.status===200&&!from
   const count=whole?model.size:to-from+1
   if((!whole&&(r.status!==206||r.headers.get('content-range')!=='bytes '+from+'-'+to+'/'+model.size))||
      (r.headers.has('content-length')&&Number(r.headers.get('content-length'))!==count)||
      /html|json|text\//i.test(r.headers.get('content-type')||'')){
     await r.body?.cancel()
     throw Error('服务器返回的文件范围或格式不匹配')
   }
   const fd=await open(part,'r+')
   try{
     const s=await fd.stat()
     if(s.size!==from||s.nlink!==1||!s.isFile())throw Error('临时文件已变化')
     for await(const bytes of r.body! as any){
       signal.throwIfAborted()
       timer.refresh()
       if(info.received+bytes.length>from+count)throw Error('响应长度超过预期')
       let i=0
       while(i<bytes.length){
         const {bytesWritten}=await fd.write(bytes,i,bytes.length-i,info.received)
         if(!bytesWritten)throw Error('写入失败')
         info.received+=bytesWritten;i+=bytesWritten
       }
     }
     if(info.received!==from+count)throw Error('连接中断，可继续下载')
   }finally{await fd.close()}
 }finally{clearTimeout(timer);idle.abort()}
}
export async function installDownload(job:Job,request=fetch){
 const {info,model,controller}=job,signal=controller.signal
 if(!validWeight(model.name)||!categories.includes(model.kind)||!repoID.test(model.repo)||!/^[a-f0-9]{64}$/.test(model.sha))throw Error('无效的模型文件')
 const dir=await modelFolder(info.root,model.kind),target=join(dir,model.name)
 const part=join(dir,'.lingxi-'+model.sha+'.part'),lock=part+'.lock'
 await acquire(lock)
 try{
   if(await existing(target))throw Error('主目录已存在同名文件，未覆盖')
   const tmp=await existing(part)
   if(tmp&&(!tmp.isFile()||tmp.nlink!==1||tmp.size>model.size))throw Error('临时文件异常，已停止下载')
   info.received=tmp?.size||0
   const disk=await statfs(dir)
   if(disk.bavail*disk.bsize<model.size-info.received+16*1024*1024)throw Error('目标磁盘可用空间不足')
   if(!tmp)await (await open(part,'wx')).close()
   info.state='loading'
   let attempts=0
   while(info.received<model.size){
     signal.throwIfAborted()
     try{await transfer(job,part,request,attempts%2===1);attempts=0}
     catch(e:any){
       signal.throwIfAborted()
       if(++attempts>=4||e.code==='ENOSPC')throw e
       await new Promise(resolve=>setTimeout(resolve,attempts*500))
     }
   }
   info.state='checking';info.message='正在校验 SHA-256 与模型格式'
   const hash=createHash('sha256')
   for await(const chunk of createReadStream(part,{signal}))hash.update(chunk)
   if(hash.digest('hex')!==model.sha){
     await unlink(part);info.received=0
     throw Error('SHA-256 不匹配，已移除损坏的临时文件')
   }
   const meta=await metadata(part,model.size).catch(()=>{throw Error('权重格式无效，未安装')})
   if(meta.kind&&meta.kind!==model.kind)throw Error('请核对分类，文件识别为 '+meta.kind)
   signal.throwIfAborted()
   // A hard link publishes the fully verified bytes without replacing a racing install.
   await link(part,target)
   await unlink(part)
   info.state='done';info.message='已校验并保存'
 }finally{await unlink(lock)}
}

export class ModelDownloads{
 private available=new Map(offers.map(o=>[o.id,o]))
 private jobs=new Map<string,Job>()
 private running=false
 constructor(private request=fetch){}
 async lookup(input:string){
   const repo=projectName(input)
   const res=await domestic(hub+'/api/v1/models/'+repo+'/repo/files?Revision=master&Recursive=true',AbortSignal.timeout(20000),undefined,this.request)
   const parts:Buffer[]=[]
   let length=0
   for await(const bytes of res.body! as any){
     if((length+=bytes.length)>6*1024*1024)throw Error('模型目录过大，请在原站查看')
     parts.push(Buffer.from(bytes))
   }
   const data=JSON.parse(Buffer.concat(parts).toString())
   const rows=repositoryFiles(repo,data?.Data?.Files??[])
   if(!rows.length)throw Error('未找到带校验值的单文件 safetensors 权重')
   for(const o of rows)this.available.set(o.id,o)
   return rows
 }
 get(id:string){
   const o=this.available.get(id)
   if(!o)throw Error('请重新查询模型')
   return o
 }
 list(){return [...this.jobs.values()].map(j=>({...j.info}))}
 start(id:string,root:string,kind?:string){
   const source=this.get(id)
   const model=source.external?{...source,kind:kind||source.kind}:source
   if(!categories.includes(model.kind))throw Error('请先选择模型分类')
   const prior=this.jobs.get(id)
   if(prior&&!['failed','done','paused'].includes(prior.info.state))throw Error('已在下载队列中')
   const info:DownloadInfo={id,title:model.title,name:model.name,root,kind:model.kind,received:0,size:model.size,state:'queued',message:'排队中'}
   this.jobs.set(id,{info,model,controller:new AbortController()})
   void this.pump()
   return info
 }
 pause(id:string){
   const job=this.jobs.get(id)
   if(!job)return
   if(job.info.state==='queued'){job.info.state='paused';job.info.message='已暂停'}
   else if(['loading','checking'].includes(job.info.state)){
     job.info.state='stopping';job.info.message='正在暂停';job.controller.abort()
   }
 }
 async discard(id:string){
   const job=this.jobs.get(id)
   if(!job||!['done','failed','paused'].includes(job.info.state))return
   if(job.info.state!=='done'){
     const dir=await modelFolder(job.info.root,job.model.kind)
     const part=join(dir,'.lingxi-'+job.model.sha+'.part')
     await acquire(part+'.lock')
     try{
       const s=await existing(part)
       if(s?.isFile()&&s.nlink===1)await unlink(part)
     }finally{await unlink(part+'.lock')}
   }
   this.jobs.delete(id)
 }
 private async pump(){
   if(this.running)return
   this.running=true
   try{
     for(;;){
       const job=[...this.jobs.values()].find(j=>j.info.state==='queued')
       if(!job)break
       job.info.state='loading'
       try{await installDownload(job,this.request)}
       catch(e:any){
         const paused=job.controller.signal.aborted
         job.info.state=paused?'paused':'failed'
         job.info.message=paused?'已暂停，可继续下载':
           e.code==='EEXIST'?'同名文件已存在，未覆盖':e.code==='ENOSPC'?'磁盘空间不足':
           e.code==='ENOENT'?'目录不可用，请检查模型库':e.code?'无法写入，请检查权限和文件系统（建议 NTFS）':
           e.message==='fetch failed'?'无法访问魔搭，请检查网络并重试':String(e.message).slice(0,150)
       }
     }
   }finally{this.running=false}
 }
}
