const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createRequire } = require('node:module')
const esbuild = createRequire(require.resolve('vite'))('esbuild')
const { outputFiles } = esbuild.buildSync({
  entryPoints: ['src/renderer/src/features/editor/model.ts'],
  bundle: true, platform: 'node', format: 'cjs', write: false
})
const target = {}
new Function('module',outputFiles[0].text)(target)
const { empty, imageSheet, layer, serialize, parseSheet, hit, validSize } = target.exports

test('构建前拒绝源码内的未审核图片、项目文件和内联素材', () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const approved = new Set(['build/icon.ico','build/icon.icns','build/icon.png','build/installer.nsh',
    'src/main/update/publisher.json','src/renderer/src/assets/fonts/misans/LICENSE.txt'])
  for (const root of ['src','build']) {
    for (const entry of fs.readdirSync(root,{recursive:true,withFileTypes:true})) {
      const file = path.join(entry.parentPath,entry.name).split(path.sep).join('/')
      assert.ok(!entry.isSymbolicLink(), '禁止链接外部资源 '+file)
      if (entry.isDirectory() || approved.has(file)) continue
      if (/^src\/renderer\/src\/assets\/fonts\/misans\/MiSans-Regular\.[\w.]+\.woff2$/.test(file)) continue
      assert.match(file, /\.(?:tsx?|css|html)$/, '请检查未审核的资源文件 '+file)
      assert.doesNotMatch(fs.readFileSync(file,'utf8'), /;base64,[A-Za-z0-9+/]{64}/i, '请移除内嵌素材 '+file)
    }
  }
})

test('快捷编辑默认显示一块居中空白画板，指定图片时不先绘制其他内容', () => {
  const { createElement } = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const { outputFiles, metafile } = esbuild.buildSync({
    entryPoints: ['src/renderer/src/features/editor/Editor.tsx'],
    bundle: true, platform: 'node', format: 'cjs', write: false, jsx: 'automatic',
    external: ['react', 'react-dom', '@ant-design/icons', './Stage'],
    loader: { '.png': 'empty', '.css': 'empty' }, metafile: true
  })
  const assets = Object.keys(metafile.inputs).filter(path => !/\.(tsx?|css)$/.test(path))
  assert.deepEqual(assets, ['build/icon.png'], '编辑器仅可静态引用应用图标')
  const module = {}
  const stages = []
  const icons = new Proxy({}, { get: () => () => null })
  new Function('module', 'require', outputFiles[0].text)(module, id => {
    if (id === '@ant-design/icons') return icons
    if (id === './Stage') return props => { stages.push(props); return null }
    return require(id)
  })
  const render = initial => renderToStaticMarkup(createElement(module.exports.default, { openSource() {}, initial }))
  render()
  assert.equal(stages.length, 1)
  assert.deepEqual(stages[0].boards, [{ name: '未命名画板', w: 1080, h: 1920, bg: '#ffffff', layers: [] }])
  assert.equal(stages[0].images.size, 0)
  assert.equal(stages[0].command.type, 'fit')
  assert.notEqual(stages[0].color, stages[0].sheet.bg)
  const pending = render({ name: 'test.png', url: 'lingxi-photo://source/test', fileId: 'test' })
  assert.match(pending, /test\.png/)
  assert.equal(stages.length, 1, '等待指定图片解码时不能挂载默认画板')
})

test('项目图片以原始尺寸直接建板，只使用选中的文件，关闭后新画板保持空白', () => {
  const src = 'data:image/png;base64,AA=='
  const board = imageSheet('test.v2.png', src, 141, 231)
  assert.equal(board.name, 'test.v2')
  assert.deepEqual([board.w, board.h], [141, 231])
  assert.equal(board.layers.length, 1)
  const image = board.layers[0]
  assert.deepEqual([image.kind, image.src, image.x, image.y, image.w, image.h], ['image', src, 0, 0, 141, 231])
  assert.deepEqual(JSON.parse(serialize(board)).assets, [src])
  assert.deepEqual(JSON.parse(serialize(empty())).assets, [])
})

test('锚点移动转换 AI 的纵坐标，保留曲线手柄和 PSD 独立子路径', () => {
  const module = {}
  const result = esbuild.buildSync({entryPoints:['src/renderer/src/features/editor/sourceModel.ts'],
    bundle:true,platform:'node',format:'cjs',write:false})
  new Function('module',result.outputFiles[0].text)(module)
  const {curves,dragPoint,changeCurve}=module.exports
  const point={anchor:[8,20],left:[7,21],right:[9,19],smooth:true}
  const item={id:'a',type:'path',appearance:{opacity:1},closed:true,points:[point]}
  const handle={curve:0,index:0,part:'anchor'}
  const edited=changeCurve(item,dragPoint(curves(item),handle,5,4))
  assert.deepEqual(edited.points[0],{anchor:[13,16],left:[12,17],right:[14,15],smooth:true})
  const path={open:false,fillRule:'even-odd',operation:'combine',knots:[{linked:false,points:[7,21,8,20,9,19]}]}
  const mask={id:'p',type:'pixels',vectorMask:{paths:[path,path]}}
  const value=changeCurve(mask,dragPoint(curves(mask),handle,5,4)).value
  assert.deepEqual(value.paths[0].knots[0].points,[12,25,13,24,14,23])
  assert.deepEqual(value.paths[1],path)
})

test('灵析画板保存后仍保留原图数据、对象顺序、文字和独立变换', () => {
  const src = 'data:image/png;base64,AAAA'
  const image = layer('image',{ src, w:300, h:200, flipX:true, angle:15 })
  const doc = {...empty(),layers:[image,layer('text',{text:'灵析', color:'#113344', locked:true}),
    layer('image',{src,x:100,y:200,hidden:true})]}
  const data = serialize(doc)
  assert.equal(JSON.parse(data).assets.length,1)
  assert.equal(serialize(parseSheet(data)),data)
})

test('同一 LXART 保存多画板和素材库，验证活动画板、所有图层和素材引用',()=>{
  const url='data:image/png;base64,AA=='
  const i=layer('image',{src:url})
  const doc={boards:[{...empty(800,600),layers:[i]},{...empty(300,200),layers:[{...i,x:10}]}],active:1,library:[{name:'图',url}]}
  const file=JSON.parse(serialize(doc))
  assert.equal(file.assets.length,1)
  assert.deepEqual(parseSheet(JSON.stringify(file)),doc)
  for(const bad of [{active:2},{active:-1},{boards:[]},{boards:[doc.boards[0],null]},
    {boards:[file.boards[0],{...file.boards[1],w:0}]},{catalog:[{name:'图',index:3}]}]){
    assert.throws(()=>parseSheet(JSON.stringify({...file,...bad})))
  }
})

test('损坏、远程引用、重复标识和无效尺寸不会作为可编辑文件导入', () => {
  const file = JSON.parse(serialize({...empty(),layers:[layer('image',{src:'data:image/png;base64,AA=='})]}))
  for (const patch of [{assets:['https://invalid.invalid/image.png']}, {assets:[]}, {layers:[...file.layers,...file.layers]},
    {version:2}, {h:Number.MAX_SAFE_INTEGER}, {w:0}, {layers:[{...file.layers[0],angle:null}]}]) {
    assert.throws(()=>parseSheet(JSON.stringify({...file,...patch})))
  }
  assert.ok(validSize(6000,4000))
  assert.equal(validSize(16000,16000),true)
  assert.ok(validSize(35000,3000))
  assert.equal(parseSheet(JSON.stringify({...file,h:50000,w:20000})).boards[0].w,20000)
  assert.ok(!validSize(1.5,2)&&!validSize(Infinity,4)&&!validSize(2,Number.MAX_SAFE_INTEGER))
})

test('打印、手机、网页预设与批量画板按本机单位换算并独立编辑',()=>{
  const load=file=>{
    const result=esbuild.buildSync({entryPoints:['src/renderer/src/features/editor/'+file+'.ts'],
      bundle:true,platform:'node',format:'cjs',write:false})
    const mod={}
    new Function('module',result.outputFiles[0].text)(mod)
    return mod.exports
  }
  const {presets,nativeSize,categories,sizeTiles}=load('boardPresets')
  assert.deepEqual(categories,['常用','平台封面','电商设计','打印','手机','网页'])
  const available=new Set()
  for(const category of categories){
    const sizes=new Set()
    for(const {items,label} of sizeTiles(category)){
      const {w,h,unit}=items[0]
      assert.ok(label&&items.every(p=>p.w===w&&p.h===h&&p.unit===unit))
      assert.ok(!sizes.has(w+'x'+h+unit))
      sizes.add(w+'x'+h+unit)
      for(const p of items)available.add(p.key)
    }
  }
  assert.deepEqual(available,new Set(presets.map(p=>p.key)))
  const common=sizeTiles('常用').map(t=>t.label)
  assert.deepEqual(common,['竖版海报','方形','社交图文','横版演示','A4','iPhone X'])
  assert.deepEqual(nativeSize(presets.find(p=>p.name==='iPhone X'),'px'),[1125,2436])
  assert.deepEqual(nativeSize(presets.find(p=>p.name==='横版演示'),'px'),[1920,1080])
  assert.ok(presets.some(p=>p.unit==='mm'&&p.w===197.6&&p.h===101.6))
  const {boardSeries,sheetBoxes}=load('boardLayout')
  const {coverGuide,covers,pngDimension}=load('coverGuide')
  assert.equal(pngDimension(1440),1440)
  const ecommerce=presets.filter(p=>p.category==='电商设计')
  assert.equal(new Set(ecommerce.map(p=>p.group)).size,3)
  for(const p of ecommerce){
    assert.equal(p.cover,undefined)
    assert.deepEqual(nativeSize(p,'pt').map(x=>pngDimension(x,undefined,true)),[p.w,p.h])
  }
  for(const platform of ['抖音','B站','小红书','微信公众号','快手'])
    assert.ok(presets.some(p=>p.category==='平台封面'&&p.cover&&p.name.includes(platform)))
  const bili=presets.find(p=>p.cover==='bili')
  assert.deepEqual(nativeSize(bili,'px'),[1920,1440])
  assert.deepEqual(nativeSize(presets.find(p=>p.cover==='bili-player'),'px'),[1920,1080])
  for(const [id,w,h] of [['bili',1920,1440],['bili',1920,1080],['bili-player',1920,1080],['bili',1080,1440]]){
    const g=coverGuide(id,w,h)
    assert.equal(g.ratio,'4∶3')
    assert.ok(Math.abs(w*(1-g.left-g.right)/(h*(1-g.top-g.bottom))-4/3)<1e-8)
  }
  assert.equal(coverGuide('bili',1920,1080).cropX,.125)
  const listGuide=coverGuide('bili',1920,1440)
  assert.equal(listGuide.cropX,0)
  assert.deepEqual([listGuide.top,listGuide.bottom,listGuide.left,listGuide.right],[.06,.18,.12,.12])
  assert.equal(coverGuide('bili-player',1920,1080).bottom,.18)
  const square=coverGuide('wechat',900,383)
  assert.equal(square.ratio,'1∶1')
  assert.equal(Math.round(900*(1-2*square.cropX)),383)
  const guide=coverGuide('douyin',1080,1920)
  assert.equal(guide.cropY,.125)
  assert.equal(guide.right,.06)
  assert.ok(Math.abs(guide.bottom-.17)<1e-8)
  assert.equal(coverGuide('douyin-home',1080,1440).cropY,0)
  assert.equal(coverGuide(undefined,1080,1920),undefined)
  for(const c of covers){
    const preset=presets.find(p=>p.cover===c.id)
    assert.deepEqual(nativeSize(preset,'pt').map(v=>pngDimension(v,c.id)),[c.w,c.h])
    for(const [w,h] of [[c.w,c.h],[c.h,c.w],[1,100],[100,1]]){
      const g=coverGuide(c.id,w,h)
      assert.equal(g.left,g.right)
      if(c.id==='bili'||c.id==='bili-player')assert.ok(g.bottom>g.top)
      else assert.equal(g.top,g.bottom)
      assert.ok(g.left+g.right<1&&g.top+g.bottom<1&&g.left>=g.cropX&&g.top>=g.cropY)
    }
  }
  const pages=boardSeries({...empty(),cover:'douyin'},2)
  pages.push(empty(),{...empty(),cover:'unknown'})
  assert.deepEqual(parseSheet(serialize({boards:pages,active:0})).boards.map(b=>b.cover),['douyin','douyin',undefined,undefined])
  assert.equal(new Set(presets.map(p=>p.key)).size,presets.length)
  const a4=presets.find(p=>p.name==='A4'&&p.unit==='mm')
  assert.deepEqual(nativeSize(a4,'px'),[794,1123])
  assert.deepEqual(nativeSize(a4,'pt'),[595.27559,841.88976])
  assert.deepEqual(nativeSize(presets.find(p=>p.name==='A4'&&p.unit==='px'),'px'),[2480,3508])
  for(const group of ['手机页面','网页'])assert.ok(presets.some(p=>p.group===group&&p.unit==='px'))
  const boards=boardSeries(empty(390,844,'画板 3'),3)
  assert.deepEqual(boards.map(b=>b.name),['画板 3','画板 4','画板 5'])
  assert.deepEqual(sheetBoxes(boards).map(b=>[b.x,b.y]),[[0,0],[454,0],[0,908]])
  boards[0].layers.push(layer('text',{x:10,y:20,text:'测试'}))
  assert.deepEqual(boards[1].layers,[])
  for(const n of [0,1.2,101,NaN])assert.throws(()=>boardSeries(empty(),n))
})

test('画板网格采用每行、每列的最大值，排布后图层仍在原有局部位置',()=>{
  const mod={}
  const result=esbuild.buildSync({entryPoints:['src/renderer/src/features/editor/boardLayout.ts'],
    bundle:true,platform:'node',format:'cjs',write:false})
  new Function('module',result.outputFiles[0].text)(mod)
  const {arrange,atPositions,sheetBoxes,owners}=mod.exports
  const boards=[empty(100,40),empty(70,50),empty(110,90),empty(35,40)]
  boards[1].layers.push(layer('text',{x:20,y:30,text:'文字'}))
  const grid={rows:2,columns:2,gapX:17,gapY:29,vertical:false}
  const placed=atPositions(boards,arrange(boards,grid,{x:-13,y:9}))
  assert.deepEqual(placed.map(b=>b.origin),[{x:-13,y:9},{x:114,y:9},{x:-13,y:88},{x:114,y:88}])
  const reopened=parseSheet(serialize({boards:placed,active:2}))
  assert.deepEqual(JSON.parse(JSON.stringify(reopened.boards)),placed)
  assert.deepEqual(placed[1].layers,boards[1].layers)
  const vertical=arrange(boards,{...grid,vertical:true})
  assert.deepEqual(vertical.map(b=>[b.x,b.y]),[[0,0],[0,119],[117,0],[117,119]])
  assert.throws(()=>arrange(boards,{...grid,rows:1}))
  assert.equal(sheetBoxes(boards)[1].x,174)
  const assigned=owners({nodes:[
    {id:'g',type:'group'},{id:'a',type:'text',anchor:[125,-25],locked:true,parentId:'g'},
    {id:'b',type:'path',points:[{anchor:[120,-20]},{anchor:[160,-40]}],parentId:'g'},
    {id:'c',type:'text',anchor:[500,-10]}
  ]},sheetBoxes(placed))
  assert.deepEqual([...assigned],[['a',1],['b',1]])
})

test('拾取使用旋转后的几何和笔迹距离，排除锁定或不可见对象', () => {
  const rect = layer('rect',{w:100,h:20,angle:90})
  assert.equal(hit(rect,{x:50,y:-20},0),true)
  assert.equal(hit(rect,{x:1,y:1},0),false)
  const pen = layer('stroke',{w:100,h:100,points:[{x:0,y:0},{x:1,y:1}],weight:4})
  assert.ok(hit(pen,{x:20,y:21},1))
  assert.equal(hit(pen,{x:12,y:56},1),false)
  for (const patch of [{hidden:true},{locked:true}]) assert.equal(hit({...pen,...patch},{x:20,y:20},1),false)
})
