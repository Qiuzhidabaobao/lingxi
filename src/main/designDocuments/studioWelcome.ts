import {randomUUID} from 'node:crypto'
import {createServer} from 'node:net'
import {join,resolve} from 'node:path'
import {mkdir,writeFile,rename} from 'node:fs/promises'
import type {Project,ProjectFile} from '@shared/types'

type Catalog={projects:Project[];files:ProjectFile[]}
type Request={op:'projects'|'files'|'open';projectId?:string;fileId?:string;offset?:number;query?:string}
type Locate=(project:Project,file:ProjectFile)=>string|null
const supported=/\.(ai|psd|psb|lxvt|lxpx|jpe?g|jfif|png|bmp|webp|avif|gif|tiff?|dng|cr[23w]|nef|arw|raf|rw2|orf|pef|srw|raw|iiq|3fr|fff|nrw|rwl|sr2|srf|mos|mef|mrw|dcr|kdc|erf|x3f|ori|ptx|dcs|k25|bay)$/i
const date=(p:Project)=>p.lastOpenedAt||p.updatedAt||p.createdAt

// No document bytes, customer details or write operations on the discovery channel.
export function welcomeRequest(db:Catalog,q:Request,locate:Locate){
  if(q.op==='projects'){
    const counts=new Map<string,number>()
    for(const f of db.files)if(!f.offline&&supported.test(f.relativePath))counts.set(f.projectId,(counts.get(f.projectId)||0)+1)
    return [...db.projects].sort((a,b)=>date(b)-date(a)).slice(0,40)
      .map(p=>({id:p.id,name:p.name,at:date(p),count:counts.get(p.id)||0}))
  }
  const project=db.projects.find(p=>p.id===q.projectId)
  if(!project)throw Error('项目已移除，请刷新')
  const available=(f:ProjectFile)=>f.projectId===project.id&&!f.offline&&supported.test(f.relativePath)
  if(q.op==='files'){
    const query=String(q.query??'').trim().toLowerCase()
    const offset=typeof q.offset==='number'&&Number.isSafeInteger(q.offset)&&q.offset>0?q.offset:0
    const files=db.files.filter(f=>available(f)&&f.relativePath.toLowerCase().includes(query)).sort((a,b)=>b.mtime-a.mtime)
    return {total:files.length,items:files.slice(offset,offset+80).map(f=>({id:f.id,name:f.relativePath,at:f.mtime}))}
  }
  if(q.op==='open'){
    const file=db.files.find(f=>f.id===q.fileId&&available(f))
    const path=file&&locate(project,file)
    if(!path)throw Error('项目文件已移动或不可用，请先在灵析管理刷新项目')
    return path
  }
  throw Error('未知请求')
}

// Identification returns no ticket. Establishing a write session needs manager approval.
export function projectMatch(db:Catalog,path:string,locate:Locate){
  if(typeof path!=='string'||!supported.test(path))return
  const target=resolve(path).toLowerCase()
  const roots=new Map(db.projects.map(p=>[p.id,p]))
  let found:Project|undefined
  for(const f of db.files){
    const p=roots.get(f.projectId)
    if(!p||f.offline||resolve(p.rootPath,f.relativePath).toLowerCase()!==target)continue
    const actual=locate(p,f)
    if(!actual||resolve(actual).toLowerCase()!==target)continue
    if(found&&found.id!==p.id)throw Error('文件属于多个项目，请从目标项目打开')
    found=p
  }
  return found
}
export async function startStudioWelcome(appData:string,catalog:()=>Catalog,locate:Locate,
  attach?:(project:Project,client:string,resume?:string)=>Promise<unknown>){
  if(process.platform!=='win32')return
  const token=randomUUID(),key=randomUUID()
  const server=createServer(socket=>{
    let size=0
    const chunks:Buffer[]=[]
    socket.on('error',()=>{})
    socket.setTimeout(3000,()=>socket.destroy())
    socket.on('data',async function receive(chunk:Buffer){
      if((size+=chunk.length)>4096){socket.destroy();return}
      chunks.push(chunk)
      if(chunk.at(-1)!==10)return
      socket.removeListener('data',receive)
      try{
        const q=JSON.parse(Buffer.concat(chunks).toString())
        if(q.key!==key){socket.destroy();return}
        if(q.op==='match'||q.op==='attach'){
          const p=projectMatch(catalog(),q.path,locate)
          if(!p||q.op==='match')return socket.end(JSON.stringify({data:p?{id:p.id,name:p.name}:null}))
          if(!attach||typeof q.client!=='string'||!/^[0-9a-f-]{36}$/.test(q.client))throw Error('连接请求无效')
          socket.setTimeout(90000)
          const data=await attach(p,q.client,q.resume)
          return socket.end(JSON.stringify({data}))
        }
        socket.end(JSON.stringify({data:welcomeRequest(catalog(),q,locate)}))
      }catch(e){socket.end(JSON.stringify({error:e instanceof Error?e.message:'无法读取项目'}))}
    })
  })
  server.maxConnections=16
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject)
    server.listen('\\\\.\\pipe\\lingxi-welcome-'+token,resolve)
  })
  server.unref()
  try{
    const dir=join(appData,'LingxiStudio')
    await mkdir(dir,{recursive:true})
    const tmp=join(dir,token+'.tmp')
    await writeFile(tmp,JSON.stringify({token,key}),{flag:'wx',mode:0o600})
    await rename(tmp,join(dir,'manager-v1.json'))
  }catch(e){server.close();throw e}
  return ()=>server.close()
}
