const assert=require('node:assert/strict')
const test=require('node:test')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net')
const {buildSync}=require('node:module').createRequire(require.resolve('vite'))('esbuild')
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lingxi-project-test-'))
process.env.LINGXI_TEST_ROOT=root
const stub=require('./electron-stub.cjs')
stub.nativeImage.createFromDataURL=()=>({isEmpty:()=>false})
const project=path.resolve(__dirname,'..'),alias={'@':path.join(project,'src/main'),'@shared':path.join(project,'src/shared'),electron:path.join(__dirname,'electron-stub.cjs'),'@/media/process':path.join(__dirname,'media-inline.ts')}
const {outputFiles}=buildSync({
  stdin:{contents:['designDocuments/projectLink','pick/repository','../shared/workflow','store','util/ipc','files','quotation','projects','canvas','brand','export','properties'].map(name=>"export * from './src/main/"+name+"'").join(';'),resolveDir:project,loader:'ts'},
  alias,external:[alias.electron],packages:'external',bundle:true,write:false,platform:'node',format:'cjs'
})
const mod={}
new Function('module','require','__dirname',outputFiles[0].text)(mod,require,project)
const m=mod.exports
test('项目管道隔离、素材、选片、品牌新旧引用、画布回传、报价及定稿保护',async t=>{
 const src=path.join(root,'project')
 fs.mkdirSync(src)
 const {PNG}=require('pngjs'),png=PNG.sync.write(new PNG({width:12,height:8}))
 const img='data:image/png;base64,'+png.toString('base64')
 const file=path.join(src,'test.png')
 fs.writeFileSync(file,png)
 const sender=stub.fixture.contents
 m.setIpcOwner(sender,()=>true)
 m.store.init()
 for(const fn of ['registerFilesIpc','registerProjectsIpc','registerBrandIpc','registerCanvasIpc','registerQuotationIpc','registerExportIpc'])m[fn]()
 const projectId='test-project'
 m.store.data.projects.push({id:projectId,name:'test',rootPath:src,industry:'brand'})
 const order=[]
 const link=await m.projectLink({sender},projectId,order)
 t.after(async()=>{
   link.close();m.closeAllPropertiesWatch();await m.store.flush()
   if(path.dirname(root)===os.tmpdir()&&path.basename(root).startsWith('lingxi-project-test-'))fs.rmSync(root,{recursive:true,force:true})
 })
 const [token,key]=link.env.split(':')
 const call=(op,data={})=>new Promise((ok,no)=>{
   const socket=net.connect('\\\\.\\pipe\\lingxi-'+token),chunks=[]
   socket.on('error',no).on('data',d=>chunks.push(d)).on('end',()=>{
     try{const r=JSON.parse(Buffer.concat(chunks));if(!r.ok)throw Error(r.error);ok(r.data)}catch(e){no(e)}
   })
   socket.on('connect',()=>socket.write(JSON.stringify({op,key,...data})+'\n'))
 })
 await assert.rejects(call('list',{key:'wrong'}),/不匹配/)
 // A forwarded document still needs project information after its launcher exits.
 await assert.rejects(call('retain',{key:'wrong'}),/不匹配/)
 const retained=net.connect('\\\\.\\pipe\\lingxi-'+token)
 t.after(()=>retained.destroy())
 await new Promise((ok,no)=>{
   let line=''
   retained.setTimeout(5000,()=>no(Error('retain timeout')))
   retained.on('error',no)
   retained.once('connect',()=>retained.write(JSON.stringify({op:'retain',key})+'\n'))
   retained.on('data',chunk=>{
     line+=chunk.toString()
     if(!line.includes('\n'))return
     retained.setTimeout(0)
     try{assert.deepEqual(JSON.parse(line),{ok:true,projectId});ok()}catch(e){no(e)}
   })
 })
 link.releaseLauncher()
 await assert.rejects(call('retain'),/已结束/)
 await call('saved',{path:file,rows:[]})
 const id=(await call('list',{path:file})).current
 assert.ok(id)
 const f=m.store.data.files.find(f=>f.id===id)
 f.picks={client:{status:'selected',updatedAt:1}}
 assert.equal((await call('list')).files[0].picked,true)
 await assert.rejects(call('path',{file:'other'}))
 assert.equal(await call('path',{file:id}),file)
 const asset={title:'test',category:'x',variant:'y',scheme:'z',kind:'graphic',src:img}
 const first=await call('publish',{asset})
 await call('saved',{path:file,rows:[{...first,count:2,board:'B'}]})
 await call('publish',{asset:{...asset,...first}})
 await assert.rejects(call('publish',{asset:{...asset,...first}}))
 const [a]=(await call('list')).brands
 assert.equal(a.version,2);assert.equal(a.refs[0].assetVersion,1)
 assert.equal((await call('brand',first)).src,img)
 await call('canvas',{file:id,name:'test',src:img,board:0})
 await call('canvas',{file:id,name:'test',src:img,board:0,refresh:true})
 const cat=await call('list',{path:file})
 assert.equal(cat.canvas.length,1);assert.deepEqual(cat.linkedBoards,[0])
 assert.ok(fs.existsSync(await call('canvasFile',{id:cat.canvas[0].id})))
 const quote=await call('quote',{name:'test',size:'12x8',src:img})
 assert.equal(quote.rows[0].links.length,1)
 const args={file:id,path:file,name:'board',size:'12x8',board:0,src:img,quoteId:quote.id,updated:quote.updatedAt}
 const added=await call('quote',args)
 assert.equal(added.rows.length,2)
 assert.equal(added.rows[1].artwork.source,id)
 assert.notEqual(added.rows[1].fileId,id)
 await assert.rejects(call('quote',args),/报价/)
 const review=require('node:crypto').randomUUID()
 await call('review',{file:id,path:file,name:'board',board:0,id:review,price:4})
 const reply={file:id,path:file,feedback:{id:review,state:'返修',note:'A',x:.35,y:.2}}
 await assert.rejects(call('feedback',{...reply,feedback:{...reply.feedback,x:3}}))
 await call('feedback',reply)
 await assert.rejects(call('feedback',reply))
 assert.equal((await call('list',{path:file})).reviews[0].note,'A')
 await call('version',{file:id})
 await call('final',{file:id})
 await assert.rejects(call('path',{file:id,batch:true}),/跳过/)
 stub.fixture.choices.open=path.join(root,'delivery')
 fs.mkdirSync(stub.fixture.choices.open)
 const delivery=await call('deliver',{file:id})
 assert.ok(fs.existsSync(delivery))
 assert.ok((await call('list')).files.find(f=>f.id===id).sent)
 assert.deepEqual(fs.readFileSync(file),png)
 const second=await call('material',{name:'02',src:img})
 const g=m.store.data.files.find(f=>f.id===second)
 f.picks={local:{status:'selected'}}
 g.picks={effective:{status:'selected'}}
 order.push(...m.retouchOrder([f,{...g,offline:true},{...g,picks:{local:{status:'selected'},effective:{status:'rejected'}}},g]))
 assert.deepEqual(order,[id,second])
 assert.deepEqual((await call('queue',{path:file})).map(f=>f.id),order)
 assert.deepEqual(await call('queue',{path:path.join(src,g.relativePath)}),[])
 const photo={id:'synthetic',industry:'photo',rootPath:src}
 const files=['seq.jpg','seq.DNG','other.ori'].map((name,i)=>({...f,id:'test'+i,projectId:photo.id,relativePath:name,ext:path.extname(name)}))
 m.store.data.projects.push(photo)
 m.store.data.files.push(...files)
 assert.deepEqual(m.resolveRetouchOrder(photo.id,['test2','test0']),['test2','test1'])
 assert.throws(()=>m.resolveRetouchOrder(photo.id,['test0','test0']))
 assert.throws(()=>m.resolveRetouchOrder(photo.id,['test0',id]))
 files[1].offline=true
 assert.deepEqual(m.resolveRetouchOrder(photo.id,['test0']),['test0'])
 files[1].offline=false
 photo.industry='brand'
 assert.deepEqual(m.resolveRetouchOrder(photo.id,['test0','test1']),['test0','test1'])
 m.store.data.projects.pop()
 m.store.data.files.splice(-3)
 if(process.env.LINGXI_QA_HUB==='1'&&process.env.LINGXI_QA_PATH){
   const qa=process.env.LINGXI_QA_PATH
   assert.match(path.basename(qa),/^qa-(?:131|150)-\d+$/)
   for(const resume of ['', '1'])await new Promise((ok,no)=>{
     const child=require('node:child_process').spawn(path.join(qa,'LingxiStudio.exe'),[file],{
       cwd:qa,windowsHide:true,env:{...process.env,LINGXI_LINK:link.env,LINGXI_QA_RESUME:resume}})
     child.on('error',no).on('exit',code=>code===0?ok():no(Error('测试副本退出 '+code)))
   })
   assert.match(fs.readFileSync(path.join(qa,'report.log'),'utf8'),/PASS brand/)
   assert.match(fs.readFileSync(path.join(qa,'report.log'),'utf8'),/PASS relaunch/)
   const result=await call('list',{path:path.join(src,'brand.lxvt')})
   assert.deepEqual(fs.readFileSync(file),png)
   assert.equal(result.files.filter(f=>f.name.endsWith('.png.lxpx')).length,2)
   assert.equal(result.files.filter(f=>f.name.endsWith('.lxvt')).length,1)
   assert.equal(result.linkedBoards.length,3)
   assert.ok(result.files.filter(f=>f.name.includes('.lxpx.')&&f.name.endsWith('.png')).length>=2)
   const brand=result.brands.find(a=>a.title==='T1')
   assert.ok(brand.refs.some(r=>r.studioFile===result.current&&r.assetVersion===2))
   assert.ok(!brand.refs.some(r=>r.studioFile===result.current&&r.assetVersion===1))
 }
})
