const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const fs=require('node:fs/promises')
const http=require('node:http')
const build=require('node:module').createRequire(require.resolve('vite'))('esbuild')
function load(name){
 const mod={}
 const a=build.buildSync({entryPoints:['src/'+name+'.ts'],bundle:true,write:false,platform:'node',format:'cjs'})
 new Function('module','require',a.outputFiles[0].text)(mod,require)
 return mod.exports
}
const {standard,defaults,checkGraph,importGraph}=load('shared/localGraph')
const {Library,packRun,unpackRun}=load('main/localLibrary')
test('同一次创作的重复图片只存一份，保留分支和锚点并拒绝断开的引用',()=>{
 const png='data:image/png;base64,'+Buffer.from('fixture').toString('base64')
 const value={bounds:[20,15,100,90],refs:[png],items:[{images:[png]},{images:[png],parent:0}]}
 const raw=JSON.parse(packRun(value))
 assert.equal(raw.assets.length,1)
 assert.deepEqual(unpackRun(raw),value)
 assert.throws(()=>unpackRun({...raw,assets:[]}))
})
const {Runner,endpoint,modelNames}=load('main/localRunner')
test('编辑器快捷键按组合键记录并检测重复和保留键',()=>{
 const {commands,keyOf,conflict}=load('renderer/src/features/editor/editorKeys')
 assert.equal(new Set(commands.map(a=>a[2])).size,commands.length)
 assert.equal(keyOf({code:'KeyN',key:'n',ctrlKey:true,altKey:true}),'Ctrl+Alt+N')
 assert.match(conflict({},'Ctrl+N','Ctrl+O'),/打开文件/)
 assert.match(conflict({},'Ctrl+N','Alt+F4'),/保留/)
 assert.equal(conflict({},'Ctrl+N','Ctrl+Alt+N'),'')
 assert.match(conflict({'Ctrl+N':'Ctrl+Alt+N'},'Ctrl+O','Ctrl+Alt+N'),/新建文档/)
})
const {ModelDownloads,installDownload,projectName,repositoryFiles,domestic}=load('main/modelDownloads')
function fixtureWeight(){
 const data=Buffer.from(JSON.stringify({'lora_up.weight':{dtype:'U8',shape:[1],data_offsets:[0,1]}}))
 const prefix=Buffer.alloc(8);prefix.writeBigUInt64LE(BigInt(data.length))
 const bytes=Buffer.concat([prefix,data,Buffer.alloc(1)])
 const file={Path:'loras/unit.safetensors',Size:bytes.length,Sha256:require('node:crypto').createHash('sha256').update(bytes).digest('hex')}
 return {bytes,file,model:repositoryFiles('test/fixture',[file])[0]}
}
test('魔搭仓库可查，拒绝第三方跳转、分片、目录穿越和不带摘要的文件',async()=>{
 const {file}=fixtureWeight()
 assert.equal(projectName('https://www.modelscope.cn/models/test/fixture/files'),'test/fixture')
 assert.throws(()=>projectName('https://example.org/models/test/fixture'))
 const bad=['../unit.safetensors','foo.exe','foo-00001-of-00003.safetensors','CON.safetensors','file.safetensors:ads']
 assert.deepEqual(repositoryFiles('test/fixture',[...bad.map(Path=>({...file,Path})),{...file,Sha256:''}]),[])
 await assert.rejects(()=>domestic('https://modelscope.cn/a',new AbortController().signal,undefined,
   async()=>new Response(null,{status:302,headers:{Location:'https://outside.invalid/'}})),/重定向/)
})
test('选择共享库下载、断点续传、分类入库、校验失败和禁止覆盖',async t=>{
 const root=await fs.mkdtemp(join(require('node:os').tmpdir(),'lx-weights-'))
 t.after(()=>fs.rm(root,{recursive:true,force:true}))
 const lib=new Library(root),{model,bytes}=fixtureWeight()
 const dir=join(root,'extra','loras'),target=join(dir,model.name)
 await fs.mkdir(dir,{recursive:true})
 await fs.writeFile(join(root,'config.json'),JSON.stringify({roots:[join(root,'extra')],port:8188}))
 const partial=join(dir,'.lingxi-'+model.sha+'.part')
 await fs.writeFile(partial,bytes.subarray(0,15))
 assert.equal((await lib.scan()).rows.length,0)
 const job={model,controller:new AbortController(),info:{root:join(root,'extra')}}
 await installDownload(job,async (url,opts)=>{
   assert.equal(opts.headers.Range,'bytes=15-'+(bytes.length-1))
   return new Response(bytes.subarray(15),{status:206,headers:{'content-range':'bytes 15-'+(bytes.length-1)+'/'+bytes.length}})
 })
 assert.deepEqual(await fs.readFile(target),bytes)
 assert.equal((await lib.scan()).rows[0].kind,'loras')
 await assert.rejects(()=>installDownload(job),/同名/)
 await assert.rejects(()=>installDownload({...job,model:{...model,name:'bad.safetensors',sha:'1'.repeat(64)}},async()=>new Response(bytes)),/SHA-256/)
 assert.deepEqual(await fs.readdir(dir),[model.name])
 await assert.rejects(()=>installDownload({...job,info:{root:dir},model:{...model,kind:'vae'}}),/仅用于/)
})
test('下载队列可暂停再继续，退出设置不影响任务，权重不重复套分类目录',async t=>{
 const root=await fs.mkdtemp(join(require('node:os').tmpdir(),'lx-pause-'))
 t.after(()=>fs.rm(root,{recursive:true,force:true}))
 const dir=join(root,'loras'),{bytes,file}=fixtureWeight()
 await fs.mkdir(dir)
 let pending=true
 const queue=new ModelDownloads(async(url,options)=>{
   if(url.includes('/repo/files'))return Response.json({Data:{Files:[file]}})
   if(pending)return new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(Error('stop'))))
   return new Response(bytes)
 })
 const [model]=await queue.lookup('test/fixture')
 const wait=async state=>{
   for(let i=0;i<200;i++){if(queue.list()[0]?.state===state)return;await new Promise(ok=>setTimeout(ok,15))}
   assert.fail(JSON.stringify(queue.list()))
 }
 queue.start(model.id,dir)
 assert.throws(()=>queue.start(model.id,dir),/队列/)
 await new Promise(ok=>setTimeout(ok,60))
 queue.pause(model.id)
 await wait('paused')
 pending=false
 queue.start(model.id,dir)
 await wait('done')
 await queue.discard(model.id)
 assert.deepEqual(await fs.readdir(dir),[model.name])
})
const p={...defaults,model:'synthetic.safetensors',seed:123}
test('普通工作流、遮罩、多个 LoRA 和输出节点',()=>{
 const a=standard({...p,mode:'局部重绘',control:'test.safetensors',loras:[{name:'a.safetensors',weight:1},{name:'b.safetensors',weight:.5}]})
 checkGraph(a)
 assert.equal(a[18].class_type,'SetLatentNoiseMask')
 assert.deepEqual(a[21].inputs.model,['20',0])
 assert.deepEqual(a[3].inputs.positive,['15',0])
 assert.equal(a[9].class_type,'PreviewImage')
 assert.throws(()=>checkGraph(a,{}),/缺少节点/)
 const b=standard({...p,mode:'高清放大',upscale:'scale.safetensors'})
 checkGraph(b)
 assert.equal(b[10].class_type,'ImageUpscaleWithModel')
})
test('拒绝外部节点、任意文件名、越界参数和循环',()=>{
 assert.throws(()=>endpoint(80))
 const a=standard(p)
 assert.throws(()=>checkGraph({...a,10:{class_type:'ThirdParty',inputs:{}}}),/未授权/)
 a[3].inputs.model=['3',0]
 assert.throws(()=>checkGraph(a),/循环/)
 const b=standard({...p,model:'../test'})
 assert.throws(()=>checkGraph(b),/本机模型/)
 const c=standard({...p,mode:'参考生图'})
 c[12].inputs.image='outside.png'
 assert.throws(()=>checkGraph(c),/输入/)
 assert.throws(()=>checkGraph(standard({...p,width:50000})),/范围/)
})
test('模型扫描、元数据、校验、损坏提示与禁止覆盖',async t=>{
 const root=await fs.mkdtemp(join(require('node:os').tmpdir(),'lx-library-'))
 t.after(()=>fs.rm(root,{recursive:true,force:true}))
 const lib=new Library(root),base=join(root,p.model)
 const data=Buffer.from(JSON.stringify({__metadata__:{'modelspec.architecture':'test-only'},dummy:{dtype:'U8',shape:[1],data_offsets:[0,1]}}))
 const prefix=Buffer.alloc(8);prefix.writeBigUInt64LE(BigInt(data.length))
 await fs.writeFile(base,Buffer.concat([prefix,data,Buffer.alloc(1)]))
 await lib.install(base,'checkpoints')
 await assert.rejects(()=>lib.install(base,'checkpoints'),/同名/)
 const {rows}=await lib.scan()
 assert.equal(rows[0].arch,'test-only')
 assert.match(await lib.hash(rows[0].key),/^[a-f0-9]{64}$/)
 await fs.writeFile(join(root,'models','checkpoints',p.model),'')
 assert.match((await lib.scan()).rows[0].issue,/不完整/)
})
test('核心工作流转换保留连线',()=>{
 const g=importGraph({nodes:[{id:4,type:'CheckpointLoaderSimple',widgets_values:[p.model]},{id:6,type:'CLIPTextEncode',widgets_values:['test'],inputs:[{name:'clip',link:2}]}],links:[[2,4,1,6,0]]},{CheckpointLoaderSimple:{input:{required:{ckpt_name:[[p.model]]}}},CLIPTextEncode:{input:{required:{clip:['CLIP'],text:['STRING']}}}})
 assert.deepEqual(g[6].inputs,{text:'test',clip:['4',1]})
})
test('本机模拟服务按任务编号提交、读取、排队取消，不影响其他用户任务',async t=>{
 const g=standard({...p,mode:'局部重绘'})
 const info=Object.fromEntries(Object.values(g).map(n=>[n.class_type,{input:{required:{}}}]))
 info.CheckpointLoaderSimple.input.required.ckpt_name=[[p.model]]
 assert.equal(modelNames(info).checkpoints[0],p.model)
 const {PNG}=require('pngjs')
 const output=PNG.sync.write(new PNG({width:8,height:8}))
 const received=[]
 const server=http.createServer(async(req,res)=>{
   const body=[]
   for await(const bytes of req)body.push(bytes)
   const s=Buffer.concat(body).toString()
   const send=data=>res.end(JSON.stringify(data))
   received.push(req.url)
   if(req.url==='/object_info')return send(info)
   if(req.url==='/upload/image')return send({name:s.match(/lx-[a-f0-9-]+\.png/)[0],type:'temp'})
   if(req.url==='/prompt'){assert.match(s,/\[temp\]/);return send({prompt_id:'job'})}
   if(req.url==='/queue'){assert.deepEqual(JSON.parse(s),{delete:['job']});return send({})}
   if(req.url==='/history/job')return send({job:{outputs:{9:{images:[{type:'temp',filename:'result.png',subfolder:''}]}}}})
   if(req.url.startsWith('/view?'))return res.end(output)
   res.writeHead(404).end()
 })
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 t.after(()=>server.close())
 const port=server.address().port,runner=new Runner(),pic='data:image/png;base64,'+output.toString('base64')
 const submit=k=>runner.submit(port,k,g,{'@source':pic,'@mask':pic})
 await submit('a')
 assert.deepEqual((await runner.poll('a')).output,[pic])
 await submit('b');await runner.cancel('b')
 await assert.rejects(()=>runner.poll('b'),/取消/)
 assert(!received.includes('/interrupt'))
})
