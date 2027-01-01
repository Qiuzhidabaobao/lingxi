import {createHash,randomUUID} from 'node:crypto'
import {createReadStream,constants} from 'node:fs'
import {mkdir,readFile,writeFile,rename,unlink,stat,open,readdir,copyFile,lstat} from 'node:fs/promises'
import {join,basename,relative,extname} from 'node:path'
import {categories,type Entry} from '../shared/localGraph'
// Keep reference images shared by multiple generations only once on disk.
export function packRun(value:any){
 const seen=new Map<string,number>(),assets:string[]=[]
 const content=JSON.stringify(value,(_,v)=>{
   if(typeof v!=='string'||!v.startsWith('data:image/png;base64,'))return v
   let index=seen.get(v)
   if(index===undefined){index=assets.length;seen.set(v,index);assets.push(v)}
   return {lxPng:index}
 })
 return JSON.stringify({format:'lingxi.generation.1',content,assets})
}
export function unpackRun(raw:any){
 if(raw?.format!=='lingxi.generation.1')return raw
 if(!Array.isArray(raw.assets)||raw.assets.some((s:any)=>typeof s!=='string'||!s.startsWith('data:image/png;base64,')))throw Error('记录图片不完整')
 return JSON.parse(raw.content,(_,v)=>{
   if(!v||typeof v!=='object'||!Object.hasOwn(v,'lxPng'))return v
   if(!Number.isSafeInteger(v.lxPng)||!raw.assets[v.lxPng])throw Error('记录引用无效')
   return raw.assets[v.lxPng]
 })
}
export async function json(path:string,otherwise:any){
 try{return JSON.parse(await readFile(path,'utf8'))}catch(e:any){if(e.code==='ENOENT')return otherwise;throw Error('本机资料读取失败，请检查 '+basename(path))}
}
export async function atomic(path:string,data:string){
 if(data.length>160*1024*1024)throw Error('记录超过 160 MB，请先清理未采用的结果')
 const tmp=path+'.'+randomUUID()+'.part'
 await writeFile(tmp,data,{flag:'wx'})
 try{await rename(tmp,path)}catch(e){await unlink(tmp).catch(()=>{});throw e}
}
export async function identify(path:string){
 const hash=createHash('sha256')
 for await(const chunk of createReadStream(path))hash.update(chunk)
 return hash.digest('hex')
}
const extensions=['.safetensors','.gguf','.ckpt','.pt','.pth','.bin','.onnx']
export async function metadata(path:string,size:number){
 const fd=await open(path,'r')
 try{
   const prefix=Buffer.alloc(8)
   if((await fd.read(prefix,0,8,0)).bytesRead!==8)throw Error()
   const len=Number(prefix.readBigUInt64LE())
   if(len<2||len>16*1024*1024||len+8>size)throw Error()
   const buf=Buffer.alloc(len)
   if((await fd.read(buf,0,len,8)).bytesRead!==len)throw Error()
   const head=JSON.parse(buf.toString()),m=head.__metadata__??{},keys=Object.keys(head).filter(k=>k!=='__metadata__')
   if(!keys.length||keys.some(k=>!Array.isArray(head[k]?.data_offsets)||head[k].data_offsets[1]>size-8-len))throw Error()
   const arch=String(m['modelspec.architecture']||m.ss_base_model_version||m.ss_sd_model_name||'').slice(0,128)
   const meta=['modelspec.title','modelspec.license','modelspec.resolution','modelspec.trigger_phrase','ss_output_name'].map(k=>m[k]).filter(Boolean).join(' · ').slice(0,600)
   const kind=keys.some(k=>/lora_(up|down)|lora_[ab]\./i.test(k))?'loras':keys.some(k=>/first_stage_model/.test(k))?'checkpoints':''
   return {kind,arch,meta}
 }finally{await fd.close()}
}
export function folderKind(dir:string){
 const name=basename(dir).toLowerCase()
 return categories.find(k=>k===name)??(name==='unet'?'diffusion_models':name==='clip'?'text_encoders':name==='stable-diffusion'?'checkpoints':undefined)
}
export async function modelFolder(root:string,kind:string){
 if(!categories.includes(kind))throw Error('请选择模型分类')
 const direct=folderKind(root)
 if(direct&&kind!==direct)throw Error('当前目录仅用于 '+direct+'，请选择模型库根目录')
 const dir=direct?root:join(root,kind)
 for(const path of new Set([root,dir])){
   const info=await lstat(path).catch(e=>{if(e.code!=='ENOENT')throw e;return null})
   if(!info&&path!==root)await mkdir(path,{recursive:true})
   const stat=info||await lstat(path)
   if(!stat.isDirectory()||stat.isSymbolicLink())throw Error('请选择普通本地目录')
 }
 return dir
}
export class Library{
 entries=new Map<string,{row:Entry;path:string;stamp:string}>()
 private pending=new Map<string,Promise<string>>()
 constructor(public home:string){}
 async config():Promise<{roots:string[];port:number}>{
   return json(join(this.home,'config.json'),{roots:[join(this.home,'models')],port:8188})
 }
 async setup(){
   await mkdir(this.home,{recursive:true})
   const config=await this.config()
   if(config.roots[0]===join(this.home,'models'))for(const kind of categories)await mkdir(join(config.roots[0],kind),{recursive:true})
   return config
 }
 async scan(){
   const {roots}=await this.setup(),previous=this.entries,next:typeof previous=new Map(),warnings:string[]=[]
   const walk=async(root:string,path:string,depth:number,folder?:string,base=root):Promise<void>=>{
     if(depth>9||next.size>=5000)return
     const children=await readdir(path,{withFileTypes:true}).catch(()=>{warnings.push('无法读取 '+path);return []})
     for(const f of children){
       if(f.isSymbolicLink()||f.name.startsWith('.'))continue
       const file=join(path,f.name)
       const cat=folderKind(f.name)
       if(f.isDirectory()){await walk(root,file,depth+1,folder??cat,!folder&&cat?file:base);continue}
       const ext=extname(f.name).toLowerCase()
       if(!f.isFile()||!extensions.includes(ext)||next.size>=5000)continue
       const s=await stat(file).catch(()=>null)
       if(!s)continue
       const key=createHash('sha256').update(file).digest('hex'),stamp=s.size+'-'+s.mtimeMs,old=previous.get(key)
       if(old?.stamp===stamp){next.set(key,old);continue}
       const row:Entry={key,root,kind:folder||'待分类',name:relative(base,file),size:s.size,arch:''}
       if(ext==='.safetensors'){
         try{
           const m=await metadata(file,s.size)
           row.arch=m.arch;row.meta=m.meta
           if(m.kind&&!folder)row.kind=m.kind
           if(m.kind&&folder&&m.kind!==folder)row.issue='疑似放错目录，应为 '+m.kind
         }catch{row.issue='文件不完整或头信息无效'}
       }else row.issue='仅索引，快速生成需 safetensors'
       next.set(key,{row,path:file,stamp})
     }
   }
   for(const root of roots)await walk(root,root,0,folderKind(root))
   this.entries=next
   return {roots,rootKinds:roots.map(folderKind),warnings,rows:[...next.values()].map(e=>e.row)}
 }
 async hash(key:string){
   const entry=this.entries.get(key)
   if(!entry)throw Error('请重新扫描模型')
   if(entry.row.hash)return entry.row.hash
   const pending=this.pending.get(key)
   if(pending)return pending
   const task=identify(entry.path).then(async hash=>{
     const s=await stat(entry.path)
     if(entry.stamp!==s.size+'-'+s.mtimeMs)throw Error('模型正在变化，请重新扫描')
     entry.row.hash=hash;return hash
   }).finally(()=>this.pending.delete(key))
   this.pending.set(key,task)
   return task
 }
 async install(path:string,kind:string){
   if(!categories.includes(kind)||extname(path).toLowerCase()!=='.safetensors'||!(await lstat(path)).isFile())throw Error('仅导入本地 safetensors 权重')
   const meta=await metadata(path,(await stat(path)).size).catch(()=>{throw Error('模型文件不完整或头信息损坏')})
   if(meta.kind&&meta.kind!==kind)throw Error('该模型应归入 '+meta.kind)
   const dir=await modelFolder((await this.setup()).roots[0],kind)
   await copyFile(path,join(dir,basename(path)),constants.COPYFILE_EXCL).catch((e:any)=>{throw Error(e.code==='EEXIST'?'同名模型已存在，未覆盖':'复制模型失败，请检查磁盘空间和权限')})
 }
}
