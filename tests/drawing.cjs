const {test}=require('node:test')
const assert=require('node:assert/strict')
const build=require('node:module').createRequire(require.resolve('vite'))('esbuild')
const load=file=>{
  const mod={}
  const out=build.buildSync({entryPoints:['src/renderer/src/features/editor/'+file+'.ts'],bundle:true,write:false,format:'cjs',platform:'node',alias:{'@shared':require('node:path').resolve('src/shared')}})
  new Function('module','require',out.outputFiles[0].text)(mod,require)
  return mod.exports
}
const g=load('drawing'),grid=load('gridLines'),split=load('splitGrid'),pick=load('pixelArea')
test('参考网格与缩放同步，负偏移和正偏移在同一原点相交',()=>{
  assert.equal(grid.gridSpacing(2,.25),32)
  assert.deepEqual(grid.gridLines(-10,50,20).map(i=>i.pos),[10.5,30.5])
  assert.equal(grid.gridLines(20,60,20)[1].major,true)
  assert.deepEqual(grid.gridLines(2,10,0),[])
})
test('矩形拆分保留外框、间距、外观及选项，非矩形和锁定路径不可拆分',()=>{
  const s={cols:3,rows:2,w:100,h:60,gx:2,gy:4,guides:true}
  const r={x:-30,y:7,w:100,h:60,angle:0}
  const p=split.cells(r,s)
  assert.equal(p.length,6)
  assert.equal(p[5].x+p[5].w,70);assert.equal(p[5].y+p[5].h,67)
  assert.equal(p[1].x-p[0].x-p[0].w,2)
  assert.equal(p[3].y-p[0].y-p[0].h,4)
  const n={name:'test',type:'path',closed:true,points:split.cells(r,{...s,gx:0,gy:0})[0].points,id:'a',order:0,appearance:{opacity:.8}}
  assert.equal(split.pathRect({...n,locked:true}),undefined)
  assert.equal(split.pathRect({...n,points:n.points.slice(1)}),undefined)
  const v=split.splitVector({nodes:[n],artboards:[{rect:[-40,10,80,-90]}]},n,s,0)
  assert.equal(v.precision.lines.length,10)
  assert.equal(new Set(v.ids).size,6)
  assert.ok(v.nodes.every(v=>v.appearance.opacity===.8))
  assert.throws(()=>split.cells(r,{...s,gx:51}))
})
test('包络使用同一交点，渐变无透明接缝',()=>{
  const net=g.grid(4,3),b={x:0,y:0,w:116,h:72}
  net.points[7]=[.46,.49]
  const lines=g.wires(net,b)
  assert.equal(lines.length,9)
  assert.deepEqual(lines[1][32],lines[6][16])
  const data=g.pixels(net,b,b.w,b.h)
  for(let i=3;i<data.length;i+=4)assert.equal(data[i],255)
})
test('快速选择限制在连通物体，追加、Alt 减去及带孔轮廓',()=>{
  const pixels=new Uint8ClampedArray(5*5*4)
  for(const i of [0,1,5,6,23,24])pixels.set([11,20,30,255],i*4)
  const take=(at,last,sub)=>pick.combineArea(5,5,pick.connected(pixels,5,at,50),last,sub)
  const first=take(0)
  assert.equal(first.w,2);assert.equal(first.h,2)
  const added=take(23,first)
  assert.equal(added.bits.reduce((a,b)=>a+b),6)
  const last=take(0,added,true)
  assert.equal(last.x,3);assert.equal(last.y,4)
  assert.equal(take(24,last,true),undefined)
  const mask=new Uint8Array(25).fill(1);mask[12]=0
  const rings=g.outline(mask,5,{x:0,y:0,w:5,h:5},.1)
  assert.equal(rings.length,2)
})
test('位图描摹分离两色、去白和简化，切割交点为共享端点',()=>{
  const data=new Uint8ClampedArray(12*6*4)
  for(let i=0;i<72;i++)data.set(i%12<4?[10,20,50,255]:i%12<8?[230,40,10,255]:[255,255,255,255],i*4)
  assert.equal(g.trace({width:12,data},{x:0,y:0,w:12,h:6},2,true,128,.5,1).length,2)
  const [l,r]=g.split({p:[[0,0],[8,0]],closed:false},[3,-1],[3,1])
  assert.deepEqual(l.p.at(-1),[3,0]);assert.deepEqual(l.p.at(-1),r.p[0])
})
