const {test}=require('node:test')
const assert=require('node:assert/strict')
const {createRequire}=require('node:module')
const fs=require('node:fs/promises')
const os=require('node:os')
const path=require('node:path')
const {PDFDocument,PDFName,degrees,BlendMode}=require('pdf-lib')
const {PNG}=require('pngjs')
const esbuild=createRequire(require.resolve('vite'))('esbuild')
const {outputFiles}=esbuild.buildSync({
  stdin:{contents:['illustratorNative','illustratorPdf','illustratorImport','vector','codec','displaySource'].map(m=>"export * from './"+m+"'").join('\n'),resolveDir:path.resolve('src/main/designDocuments')},
  bundle:true,platform:'node',format:'cjs',packages:'external',write:false
})
const target={exports:{}}
new Function('require','module',outputFiles[0].text)(require,target)
const {parseNativeAI,parseCompatibleAI,readVectorDocument,openAdobeForDisplay,nativeDesignDocumentCodec:codec}=target.exports
async function reopen(t,bytes){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'lingxi-synthetic-ai-'))
  t.after(()=>fs.rm(dir,{recursive:true,force:true}))
  const file=path.join(dir,'input.ai'),out=path.join(dir,'save.lxvt')
  await fs.writeFile(file,bytes)
  const view=await openAdobeForDisplay(file)
  assert.ok(view.document,view.compatibility?.join(','))
  await codec.writeNew(out,view.document)
  const vector=readVectorDocument(await codec.read(out))
  assert.deepEqual(vector,readVectorDocument(view.document))
  assert.deepEqual(await fs.readFile(file),Buffer.from(bytes))
  return vector
}
function content(pdf,page,s){
  page.node.addContentStream(pdf.context.register(pdf.context.flateStream(s)))
}
test('AI 兼容画板保留复合镂空、虚线、描边、混合及剪切作用域',async t=>{
  const pdf=await PDFDocument.create(),p=pdf.addPage([200,100])
  content(pdf,p,'q 0 0 100 80 re W n 1 0 0 rg 2 w 1 J 2 j 6 M [4 3] 0 d 0 0 60 60 re 10 10 30 30 re B* Q\n')
  p.drawRectangle({width:20,height:20,blendMode:BlendMode.Multiply,opacity:.5})
  const doc=await reopen(t,await pdf.save())
  const [clip,shape,after]=doc.nodes.filter(n=>n.type==='path')
  assert.equal(clip.frameMask.kind,'clip')
  assert.equal(shape.parentId,clip.id)
  assert.equal(shape.subpaths.length,1)
  assert.equal(shape.fillRule,'evenodd')
  assert.deepEqual(shape.appearance.finish.dash,[4,3])
  const s=shape.appearance.stroke
  assert.deepEqual([s.cap,s.join,s.miterLimit,s.width],['round','bevel',6,2])
  assert.equal(after.parentId,clip.parentId)
  assert.equal(after.appearance.finish.blend,'multiply')
  assert.equal(after.appearance.opacity,.5)
})
test('AI 旋转画板、文字变换、透明图片复用，保存重开仍有完整像素',async t=>{
  const pdf=await PDFDocument.create(),p=pdf.addPage([200,100])
  p.setRotation(degrees(90))
  const data=Buffer.alloc(16*12*4,255)
  for(let i=0;i<data.length;i+=4){data[i]=i%256;data[i+3]=125}
  const img=await pdf.embedPng(PNG.sync.write({width:16,height:12,data}))
  for(const x of [10,70])p.drawImage(img,{x,y:15,width:50,height:40})
  p.drawText('T1',{size:16,x:20,y:85})
  const p2=pdf.addPage([40,80])
  p2.drawText('T2',{size:12,x:10,y:20,rotate:degrees(30)})
  const doc=await reopen(t,await pdf.save())
  assert.deepEqual(doc.artboards.map(b=>b.rect),[[0,200,100,0],[148,80,188,0]])
  const [a,b]=doc.nodes.filter(n=>n.image)
  assert.equal(a.image,b.image)
  assert.equal(Object.keys(doc.images).length,1)
  assert.deepEqual(a.points.map(p=>p.anchor),[[55,190],[55,140],[15,140],[15,190]])
  assert.deepEqual(PNG.sync.read(Buffer.from(doc.images[a.image].split(',')[1],'base64')).data,data)
  const [t1,t2]=doc.nodes.filter(n=>n.type==='text')
  assert.deepEqual(t1.anchor,[85,180])
  assert.deepEqual(t1.glyphMatrix,[0,1,-1,0])
  assert.ok(Math.abs(t2.glyphMatrix[1]+.5)<1e-5)
})
test('AI 兼容页的轴向及径向渐变转换为可调色标',async t=>{
  const pdf=await PDFDocument.create(),page=pdf.addPage([100,100])
  const shade=(type,coords)=>({ShadingType:type,ColorSpace:'DeviceRGB',Coords:coords,Extend:[true,true],
    Function:{FunctionType:2,Domain:[0,1],C0:[1,0,0],C1:[0,0,1],N:1}})
  page.node.set(PDFName.of('Resources'),pdf.context.obj({Shading:{S:shade(2,[0,0,100,0])},
    Pattern:{P:{Type:'Pattern',PatternType:2,Shading:shade(3,[50,50,0,50,50,50])}}}))
  content(pdf,page,'q 0 0 90 90 re W n /S sh Q /Pattern cs /P scn 0 0 100 100 re f')
  const doc=await reopen(t,await pdf.save())
  const ramps=doc.nodes.map(n=>n.appearance.finish?.ramp).filter(Boolean)
  assert.deepEqual(ramps.map(r=>r.kind),['linear','radial'])
  assert.deepEqual(ramps[0].from,[0,1])
  assert.deepEqual(ramps[1].from,[.5,.5])
  assert.equal(ramps[0].stops[0].color,'#ff0000')
  assert.equal(ramps[1].stops.at(-1).color,'#0000ff')
})
const raw=['%!PS-Adobe-3.0','%%Creator: Adobe Illustrator','%%BoundingBox: 0 0 21 20','%%HiResBoundingBox: 0 0 20.25 20','%%EndComments',
  '0 1 0 0 k','2 J','1 j','6 M','[3 1] 0 d','0 0 m','10 0 L','10 10 L','h','2 2 m','4 2 L','4 4 L','b','showpage','%%EOF']
test('AI 无分层标记的旧稿与二进制预览头、精确画板和复合描边',async t=>{
  const data=Buffer.from(raw.join('\r')),header=Buffer.alloc(30)
  header.writeUInt32LE(0xc6d3d0c5);header.writeUInt32LE(30,4);header.writeUInt32LE(data.length,8)
  const v=await reopen(t,Buffer.concat([header,data]))
  assert.equal(v.artboards[0].rect[2],20.25)
  const p=v.nodes[1]
  assert.equal(p.subpaths[0].closed,true)
  assert.deepEqual(p.appearance.fill.channels,[0,100,0,0])
  assert.equal(p.appearance.stroke.cap,'square')
  assert.deepEqual(p.appearance.finish.dash,[3,1])
})
test('AI 分块 Flate 与内层压缩、转义中文图层名称、损坏块安全失败',async t=>{
  const pdf=await PDFDocument.create(),page=pdf.addPage([40,40])
  const data=Buffer.from([...raw.slice(0,5),'%AI5_BeginLayer','1 1 Lb','(\\345\\261\\202\\(A\\)) Ln',...raw.slice(5,-2),'LB','%AI5_EndLayer'].join('\n'))
  const packed=Buffer.concat([Buffer.from('%AI24_ZLib_Data\r\n'),require('node:zlib').deflateSync(data)])
  const stream=b=>pdf.context.register(pdf.context.flateStream(b))
  const piece=pdf.context.obj({Illustrator:{Private:{AIPrivateData1:stream(packed.subarray(0,15)),AIPrivateData2:stream(packed.subarray(15))}}})
  page.node.set(PDFName.of('PieceInfo'),piece)
  const v=await reopen(t,await pdf.save())
  assert.equal(v.nodes[0].name,'层(A)')
  await assert.rejects(parseNativeAI(packed.subarray(0,27)))
  await assert.rejects(parseCompatibleAI(Buffer.from(await pdf.save())),/未找到可编辑/)
})

test('交互式 AI 打开显式提示部分恢复，严格转换拒绝未识别对象',async t=>{
  const bytes=Buffer.from([...raw.slice(0,-2),'unexpectedAppearance',...raw.slice(-2)].join('\n'))
  await assert.rejects(parseNativeAI(bytes),/未支持/)
  const v=await reopen(t,bytes)
  assert.ok(v.nodes.some(p=>p.type==='path'))
  assert.ok(v.sourceColorWarnings.some(s=>s.includes('部分恢复')))
})
