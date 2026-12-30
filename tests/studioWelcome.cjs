const {test}=require('node:test')
const assert=require('node:assert/strict')
const path=require('node:path')
const {buildSync}=require('node:module').createRequire(require.resolve('vite'))('esbuild')
const mod={}
const {outputFiles}=buildSync({entryPoints:[path.resolve(__dirname,'../src/main/designDocuments/studioWelcome.ts')],bundle:true,platform:'node',write:false})
new Function('module','require',outputFiles[0].text)(mod,require)
const {welcomeRequest,projectMatch}=mod.exports
test('项目识别只接受在线已收录文件，拒绝含糊的项目归属',()=>{
  const a={id:'a',rootPath:path.resolve('test')},b={...a,id:'b'}
  const f={relativePath:'one.dng',projectId:'a'}
  const db={projects:[a,b],files:[f]}
  const lookup=()=>projectMatch(db,path.resolve('test/one.dng'),p=>path.join(p.rootPath,'one.dng'))
  assert.equal(lookup(),a)
  f.offline=true;assert.equal(lookup(),undefined);f.offline=false
  db.files.push({...f,projectId:'b'});assert.throws(lookup,/多个项目/)
})

test('欢迎页按项目访问时间排序，仅返回可编辑文件，查找来源限于所属项目',()=>{
  const db={
    projects:[{id:'a',name:'A',updatedAt:2},{id:'b',name:'B',lastOpenedAt:5,updatedAt:1}],
    files:[
      {projectId:'a',id:'1',relativePath:'test.PNG',mtime:2},
      {projectId:'b',id:'2',relativePath:'test.NEF',mtime:4},
      {projectId:'b',id:'3',relativePath:'test.zip',mtime:5},
      {projectId:'b',id:'4',relativePath:'test.lxvt',mtime:1,offline:true},
      {projectId:'b',id:'5',relativePath:'sub/test.lxpx',mtime:8}
    ]
  }
  let calls=0
  const request=q=>welcomeRequest(db,q,(p,f)=>{calls++;return p.id+'/'+f.id})
  assert.deepEqual(request({op:'projects'}),[{id:'b',name:'B',at:5,count:2},{id:'a',name:'A',at:2,count:1}])
  assert.deepEqual(request({op:'files',projectId:'b'}).items.map(f=>f.id),['5','2'])
  assert.deepEqual(request({op:'files',projectId:'b',query:'.nef'}).items.map(f=>f.id),['2'])
  for(const fileId of ['1','3','4','bad'])assert.throws(()=>request({op:'open',projectId:'b',fileId}))
  assert.equal(calls,0)
  assert.equal(request({op:'open',projectId:'b',fileId:'5'}),'b/5')
  assert.throws(()=>request({op:'delete',projectId:'b',fileId:'5'}))
})
