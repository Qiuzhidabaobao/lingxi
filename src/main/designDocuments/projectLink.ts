import {effectiveStatus,inReviewOrder} from '@shared/workflow'
import {createServer} from 'node:net'
import {randomUUID} from 'node:crypto'
import {basename,join,resolve} from 'node:path'
import {writeFile} from 'node:fs/promises'
import {nativeImage,type IpcMainInvokeEvent} from 'electron'
import {CH,EVT,type CanvasBoard,type DeliveryBatch} from '@shared/types'
import {store} from '@/store'
import {projectOperation,waitForStorageMigration} from '@/util/ipc'
import {projectIndustry,roleLabelId} from '@/industry/roles'
import {isProjectRegularFile,resolveProjectFile} from '@/util/security'
import {studioBrands,studioPublish,studioUsage,studioBrandRead} from '@/brand'
import {studioCanvasFile} from '@/canvas'

export async function projectLink(event:IpcMainInvokeEvent,projectId:string,order:string[]=[]){
 const token=randomUUID(),key=randomUUID(),base=store.getProjectRoot(projectId)
 const call=(ch:string,p:unknown)=>projectOperation(event,ch,p)
 async function request(q:any){
  const project=store.data.projects.find(p=>p.id===projectId)
  if(!base||!project||store.getProjectRoot(projectId)!==base||event.sender.isDestroyed()||waitForStorageMigration())throw Error('请从项目重新打开编辑器')
  const files=()=>store.data.files.filter(f=>f.projectId===projectId)
  const file=files().find(f=>f.id===q.file)
  const locate=()=>files().find(f=>q.path&&resolve(base,f.relativePath).toLowerCase()===resolve(q.path).toLowerCase())
  const dirty=()=>event.sender.send(EVT.projectDirty,projectId,true)
  const scan=()=>call(CH.projectScan,{id:projectId,automatic:true})
  const deliveries=async()=>new Set(((await call(CH.deliveryHistory,{projectId})) as DeliveryBatch[]).flatMap(d=>d.files.map(f=>f.fileId)))
  if(q.op==='queue'){
    if(!order.length||locate()?.id!==order[0])return []
    return inReviewOrder(files(),order).map(f=>({id:f.id,name:f.relativePath}))
  }
  if(q.op==='list'){
    const sent=await deliveries()
    const canvas:CanvasBoard=await call(CH.canvasLoad,{projectId})
    const cats=new Map(store.data.categories.filter(c=>c.projectId===projectId).map(c=>[c.id,c.name]))
    const active=locate()
    return {projectId,name:project.name,root:base,current:active?.id,
      linkedBoards:active?canvas.nodes.filter(n=>n.studioLink?.startsWith('studio/'+active.id+'/')).map(n=>Number(n.studioLink!.split('/')[2])):[],
      files:files().map(f=>({id:f.id,name:f.relativePath,version:f.versionCount,final:f.isFinal,sent:sent.has(f.id),
        categories:f.categoryIds.map(id=>cats.get(id)),labels:f.labelIds.map(id=>store.data.labels.find(l=>l.id===id)?.name),
        picked:f.picks?.client?.status==='selected',chosen:effectiveStatus(f)==='selected'})),
      labels:store.data.labels.map(l=>({id:l.id,name:l.name})),brands:studioBrands(projectId),
      canvas:canvas.nodes.filter(n=>n.kind==='image'&&n.assetId).map(n=>({id:n.assetId,name:(!n.name?.startsWith('studio/')&&n.name)||canvas.assets.find(a=>a.id===n.assetId)?.name||'画布图片',x:n.x,y:n.y,w:n.width,h:n.height}))}
  }
  if(q.op==='publish'){
    const result=await studioPublish(projectId,q.asset)
    event.sender.send(EVT.studioUsage,projectId)
    return result
  }
  if(q.op==='brand')return studioBrandRead(projectId,q.id,q.version)
  if(q.op==='canvasFile')return studioCanvasFile(projectId,q.id)
  if(q.op==='saved'){
    if(!locate()&&q.path&&resolve(q.path).toLowerCase().startsWith(resolve(base).toLowerCase()+'\\'))await scan()
    const f=locate()
    if(!f)throw Error('请将工程保存到当前项目目录，再同步引用')
    await studioUsage(projectId,f.id,f.name,q.rows)
    event.sender.send(EVT.studioUsage,projectId)
    dirty()
    return f.id
  }
  if(q.op==='material'||q.op==='quote'){
    const data=String(q.src)
    if(!data.startsWith('data:image/png;base64,')||nativeImage.createFromDataURL(data).isEmpty())throw Error('画板图片无效')
    const name=basename(String(q.name)).replace(/[^\p{L}\p{N} _-]/gu,'_').slice(0,70)||'画板'
    const dest=resolveProjectFile(base,name+'-'+randomUUID().slice(0,8)+'.png')
    if(!dest)throw Error('项目路径不可用')
    await writeFile(dest,Buffer.from(data.slice(22),'base64'),{flag:'wx'})
    await scan();dirty()
    const item=files().find(f=>resolve(base,f.relativePath)===dest)
    if(!item)throw Error('图片已保存，请刷新文件库')
    if(q.op==='material')return item.id
    const quotation={id:randomUUID(),projectId,header:{projectName:project.name,companyName:'',date:new Date().toLocaleDateString('zh-CN')},
      rows:[{id:randomUUID(),name,size:q.size,material:'',unitPrice:0,quantity:1,links:[{id:randomUUID(),kind:'file',fileId:item.id,label:item.name}]}],createdAt:Date.now(),updatedAt:Date.now()}
    return call(CH.quotationSave,{quotation})
  }
  if(q.op==='canvas'){
    if(q.refresh){
      const board:CanvasBoard=await call(CH.canvasLoad,{projectId})
      if(!file||!board.nodes.some(n=>n.studioLink==='studio/'+file.id+'/'+Number(q.board)))return
    }
    const asset=await call(CH.canvasImportDataUrl,{projectId,dataUrl:q.src,name:String(q.name).slice(0,120)})
    const b:CanvasBoard=await call(CH.canvasLoad,{projectId})
    const now=Date.now(),link=file?'studio/'+file.id+'/'+Number(q.board):''
    const old=link&&b.nodes.find(n=>n.kind==='image'&&n.studioLink===link)
    const w=Math.min(asset.width||500,600),h=w*(asset.height||500)/(asset.width||500)
    const node=old?{...old,assetId:asset.id,updatedAt:now}:{id:randomUUID(),assetId:asset.id,name:q.name,studioLink:link||undefined,kind:'image',width:w,height:h,
      x:Math.max(0,...b.nodes.map(n=>n.x+n.width))+36,y:60,z:b.nodes.length+1,createdAt:now,updatedAt:now}
    await call(CH.canvasSave,{projectId,board:{...b,nodes:[...b.nodes.filter(n=>n.id!==node.id),node],assets:[...b.assets.filter(a=>a.id!==asset.id),asset]}})
    event.sender.send(EVT.studioBoard,projectId,node,asset)
    return node.id
  }
  if(!file)throw Error('请先保存到项目并刷新')
  const path=resolveProjectFile(base,file.relativePath)
  if(!path||!isProjectRegularFile(base,path))throw Error('项目源文件不可用')
  const id=file.id
  switch(q.op){
    case 'path':
      if(q.batch&&(file.isFinal||(await deliveries()).has(id)))throw Error('已定稿或已交付，跳过更新')
      return path
    case 'reveal':return call(CH.fileReveal,{id})
    case 'version':await call(CH.fileCreateVersion,{id,note:String(q.note||'编辑器快照').slice(0,200)});break
    case 'labels':
    case 'final':{
      const final=roleLabelId('final',projectIndustry(projectId))
      if(!final)throw Error('缺少定稿标注')
      const labelIds=q.op==='final'?[...new Set([...file.labelIds,final])]:[...new Set([...q.labels.filter((l:string)=>l!==final),...file.labelIds.filter(l=>l===final)])]
      await call(CH.fileSetLabels,{id,labelIds,confirmFinal:q.op==='final'});break
    }
    case 'deliver':{
      if(!file.isFinal)throw Error('请先定稿')
      const r=await call(CH.exportRun,{projectId,scope:'selected',fileIds:[id],includeLinkedImages:true,includeFonts:true,includeVersions:false,includeTable:true})
      if(!r.success)throw Error(r.cancelled?'已取消导出':r.error||'请在管理器检查交付清单')
      return r.targetDir
    }
    default:throw Error('不支持的项目操作')
  }
  dirty()
 }
 const server=createServer(socket=>{
   const chunks:Buffer[]=[];let size=0,done=false
   socket.on('error',()=>{});socket.setTimeout(120000,()=>socket.destroy())
   socket.on('data',chunk=>{
     if(done||!Buffer.isBuffer(chunk)||(size+=chunk.length)>48*1024*1024){socket.destroy();return}
     chunks.push(chunk)
     if(chunk.at(-1)!==10)return
     done=true
     void (async()=>{
       try{
         const q=JSON.parse(Buffer.concat(chunks).toString())
         if(q.key!==key)throw Error('连接不匹配')
         socket.end(JSON.stringify({ok:true,data:await request(q)}))
       }catch(e){socket.end(JSON.stringify({error:String(e)}))}
     })()
   })
 })
 await new Promise<void>((ok,no)=>{server.once('error',no);server.listen('\\\\.\\pipe\\lingxi-'+token,()=>ok())})
 server.unref()
 return {env:token+':'+key,close:()=>server.close()}
}
