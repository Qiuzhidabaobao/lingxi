import {app,dialog,shell} from 'electron'
import {spawn} from 'node:child_process'
import {join} from 'node:path'
import {lstat,readFile,unlink,readdir} from 'node:fs/promises'
import {setTimeout as delay} from 'node:timers/promises'
import {Library,json,atomic,packRun,unpackRun,folderKind} from './localLibrary'
import {Runner,catalog,endpoint,modelNames} from './localRunner'
import {categories,importGraph,checkGraph} from '../shared/localGraph'
import {ModelDownloads,modelPage} from './modelDownloads'
const downloads=new ModelDownloads()
const runner=new Runner()
let library:Library|undefined,starting:Promise<any>|undefined
async function folder(title:string){
 const result=await dialog.showOpenDialog({title,properties:['openDirectory']})
 const dir=result.filePaths[0]
 if(!dir)throw Error('已取消')
 if(dir.startsWith('\\\\')||(await lstat(dir)).isSymbolicLink())throw Error('请选择本地普通文件夹')
 return dir
}
async function start(home:string,port:number,roots:string[],choose=false){
 if(!choose)try{return await catalog(port)}catch{}
 const config=join(home,'portable.json')
 const old=await json(config,{})
 const dir=choose||!old.dir?await folder('选择可信的 ComfyUI 便携版根目录，内含 ComfyUI 和 python_embeded'):old.dir
 const exe=join(dir,'python_embeded','python.exe'),main=join(dir,'ComfyUI','main.py')
 const valid=async(path:string)=>await lstat(path).then(s=>s.isFile(),()=>false)
 if(!await valid(exe)||!await valid(main))throw Error('未找到 python_embeded/python.exe 和 ComfyUI/main.py，请重新选择便携版根目录')
 if(choose||!old.dir){
   const result=await dialog.showMessageBox({type:'warning',message:'允许灵析启动此本机程序？',detail:exe+'\n'+main+'\n仅使用可信来源。将禁用自定义节点，连接本机回环地址。',buttons:['信任并记住','取消'],defaultId:1,cancelId:1})
   if(result.response!==0)throw Error('已取消')
   await atomic(config,JSON.stringify({dir}))
   try{return await catalog(port)}catch{}
 }
 const paths=join(home,'model-paths.yaml')
 const extra=Object.fromEntries(roots.map((root,i)=>{
   const kind=folderKind(root)
   return ['lingxi'+i,kind?{[kind]:root}:Object.fromEntries(categories.map(c=>[c,join(root,c)]))]
 }))
 await atomic(paths,JSON.stringify(extra))
 let fail='',log=''
 const child=spawn(exe,['-s',main,'--listen','127.0.0.1','--port',String(port),'--disable-auto-launch','--disable-all-custom-nodes','--disable-metadata','--extra-model-paths-config',paths],{cwd:dir,windowsHide:true,stdio:['ignore','ignore','pipe']})
 child.stderr.on('data',s=>{log=(log+String(s)).slice(-350)})
 child.once('error',e=>fail=e.message)
 child.once('exit',code=>{fail='进程结束 '+code+' '+log})
 child.unref()
 ;(child.stderr as any).unref?.()
 for(let i=0;i<90;i++){
   await delay(1000)
   try{return await catalog(port)}catch{}
   if(fail)throw Error('启动失败 · '+fail)
 }
 throw Error('服务启动超时，请检查运行环境或端口')
}
function parseWork(buf:Buffer){
 if(buf.length>32*1024*1024)throw Error('工作流过大')
 if(buf.toString('hex',0,8)!=='89504e470d0a1a0a')return JSON.parse(buf.toString().replace(/^\uFEFF/,''))
 let fallback
 for(let i=8;i+12<=buf.length;){
   const len=buf.readUInt32BE(i)
   if(i+12+len>buf.length)break
   if(buf.toString('ascii',i+4,i+8)==='tEXt'){
     const s=buf.toString('utf8',i+8,i+8+len)
     if(s.startsWith('prompt\0'))return JSON.parse(s.slice(7))
     if(s.startsWith('workflow\0'))fallback=s.slice(9)
   }
   i+=12+len
 }
 if(!fallback)throw Error('图片中没有工作流，请导入 API JSON')
 return JSON.parse(fallback)
}
export async function projectLocation(){
 const config=await json(join(app.getPath('appData'),'LingxiAI','project-folder.json'),{})
 return config.path||app.getPath('documents')
}
export async function localAI(op:string,q:any={}){
 const home=join(app.getPath('appData'),'LingxiAI')
 const lib=library??=new Library(home)
 const cfg=await lib.setup(),config=join(home,'config.json')
 const {roots,port}=cfg
 if(op==='projectLocation'){
   if(q.change||q.reset){
     const path=q.reset?'':await folder('选择默认项目位置')
     await atomic(join(home,'project-folder.json'),JSON.stringify({path}))
   }
   return projectLocation()
 }
 if(op==='modelLookup')return downloads.lookup(q.repo)
 if(op==='modelPage')return shell.openExternal(modelPage(downloads.get(q.id)))
 if(op==='transfers')return downloads.list()
 if(op==='download'){
   if(!roots.includes(q.root))throw Error('模型目录已更改，请重新选择')
   return downloads.start(q.id,q.root,q.kind)
 }
 if(op==='pauseDownload')return downloads.pause(q.id)
 if(op==='clearDownload')return downloads.discard(q.id)
 if(op==='scan'){
   const data=await lib.scan()
   let info:any={}
   try{info=await catalog(port)}catch{}
   return {...data,port,online:!!info.PreviewImage,names:modelNames(info),types:Object.keys(info)}
 }
 if(op==='connect'||op==='portable'){
   if(!starting)starting=start(home,port,roots,op==='portable').finally(()=>starting=undefined)
   await starting;return true
 }
 if(op==='port'){endpoint(q.port);await atomic(config,JSON.stringify({...cfg,port:q.port}));return}
 if(op==='root'){
   const dir=await folder(q.primary?'选择主模型库（包含 checkpoints 等分类目录）':'选择共享模型库或分类目录')
   const next=roots.filter(d=>d.toLowerCase()!==dir.toLowerCase())
   if(q.primary)next.unshift(dir);else if(dir===roots[0])return;else next.push(dir)
   await atomic(config,JSON.stringify({...cfg,roots:next}));return
 }
 if(op==='removeRoot'){
   if(!Number.isInteger(q.index)||q.index<1)throw Error('请保留主目录')
   await atomic(config,JSON.stringify({...cfg,roots:roots.filter((_,i)=>i!==q.index)}));return
 }
 if(op==='folder'){const err=await shell.openPath(roots[0]);if(err)throw Error(err);return}
 if(op==='reveal'){const e=lib.entries.get(q.key);if(e)shell.showItemInFolder(e.path);return}
 if(op==='hash')return lib.hash(q.key)
 if(op==='install'){
   const paths=q.paths??(await dialog.showOpenDialog({title:'导入模型，不覆盖同名文件',properties:['openFile','multiSelections'],filters:[{name:'模型权重',extensions:['safetensors']}]})).filePaths
   if(!Array.isArray(paths)||paths.length>32)throw Error('一次最多导入 32 项')
   for(const path of paths)await lib.install(path,q.kind)
   return
 }
 if(op==='import'){
   const f=(await dialog.showOpenDialog({properties:['openFile'],filters:[{name:'工作流',extensions:['json','png']}]})).filePaths[0]
   if(!f)return
   if((await lstat(f)).size>32*1024*1024)throw Error('工作流文件过大')
   const raw=parseWork(await readFile(f))
   const g=importGraph(raw,raw.nodes?await catalog(port):null)
   let i=0
   for(const n of Object.values(g))if(['LoadImage','LoadImageMask'].includes(n.class_type)&&!String(n.inputs.image).startsWith('@'))n.inputs.image=i++?'@ref'+(i-2):'@source'
   checkGraph(g)
   return g
 }
 if(op==='exportRecord'){
   const f=(await dialog.showSaveDialog({title:'包含私人参考图片和参数，仅用于本机迁移',defaultPath:'Lingxi.lxgen',filters:[{name:'生成记录',extensions:['lxgen']}]})).filePath
   if(f&&f.toLowerCase().endsWith('.lxgen'))await atomic(f,packRun(q.value))
   return
 }
 if(op==='importRecord'){
   const f=(await dialog.showOpenDialog({properties:['openFile'],filters:[{name:'生成记录',extensions:['lxgen']}]})).filePaths[0]
   if(!f)return
   if((await lstat(f)).size>160*1024*1024)throw Error('记录过大')
   const data=unpackRun(await json(f,null))
   if(!data||data.version!==1||!Array.isArray(data.results)||!Array.isArray(data.refs)||!data.p||!Array.isArray(data.p.loras))throw Error('记录格式无效')
   for(const src of [data.source,data.mask,...data.results.map((r:any)=>r.src),...data.refs.map((r:any)=>r.src)])
     if(src&&!/^data:image\/png;base64,/.test(src))throw Error('不允许外链图片')
   if(data.custom)checkGraph(data.custom)
   for(const r of data.results){if(Object.keys(r.graph).length)checkGraph(r.graph);if(r.base)for(const v of [r.base.source,r.base.mask,...r.base.refs.map((a:any)=>a.src)])if(v&&!/^data:image\/png;base64,/.test(v))throw Error('不允许外链图片')}
   return data
 }
 if(op==='export'){
   const f=(await dialog.showSaveDialog({defaultPath:'Lingxi-workflow.json',filters:[{name:'工作流',extensions:['json']}]})).filePath
   if(f&&f.toLowerCase().endsWith('.json'))await atomic(f,JSON.stringify(q.value,null,2))
   return
 }
 if(op==='submit')return runner.submit(port,q.key,q.graph,q.images)
 if(op==='poll')return runner.poll(q.key)
 if(op==='cancel')return runner.cancel(q.key)
 if(op==='check'){checkGraph(q.graph,await catalog(port));return true}
 if(op==='recent'){
   const ids=(await readdir(home)).filter(s=>/^run-[a-f0-9-]{36}\.json$/.test(s))
   return (await Promise.all(ids.map(async f=>({id:f.slice(4,-5),time:(await lstat(join(home,f))).mtimeMs})))).sort((a,b)=>b.time-a.time).slice(0,100)
 }
 if(op==='history')return (await readdir(home)).filter(s=>/^run-[a-f0-9-]{36}\.json$/.test(s)).map(s=>s.slice(4,-5))
 if(['get','put','purge'].includes(op)){
   const name=String(q.name)
   if(!/^(run-[a-f0-9-]{36}|presets|models|refs-[a-z0-9_-]{1,128})$/i.test(name))throw Error('无效的资料标识')
   const file=join(home,name+'.json')
   if(op==='get')return unpackRun(await json(file,null))
   if(op==='purge'){
     if(!name.startsWith('run-'))throw Error('仅能清理生成记录')
     const r=await dialog.showMessageBox({type:'warning',message:q.finalized?'已定稿，是否删除选区的工作流与其余候选？':'永久删除此生成记录？',detail:'关联副本、旧工程和撤销历史将无法恢复这些参数与候选图。已置入的图片保留。',buttons:[q.finalized?'保留历史':'取消','永久删除'],cancelId:0,defaultId:0})
     if(r.response===1){await unlink(file);return true}
     return false
   }
   if(q.value==null)throw Error('记录不能为空')
   await atomic(file,name.startsWith('run-')?packRun(q.value):JSON.stringify(q.value));return
 }
 throw Error('未知的本地创作操作')
}
