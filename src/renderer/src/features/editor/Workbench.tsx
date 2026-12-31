import {useEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {PlusOutlined,CloseOutlined,EditOutlined,CheckOutlined,RollbackOutlined,PlayCircleOutlined,StopOutlined,ApartmentOutlined,ImportOutlined,ExportOutlined,DeleteOutlined,SaveOutlined,EyeOutlined,EyeInvisibleOutlined,StarOutlined,StarFilled,SplitCellsOutlined,BranchesOutlined,ClearOutlined,BgColorsOutlined,CopyOutlined,LinkOutlined,PictureOutlined,FormatPainterOutlined,BorderOutlined,SyncOutlined,ColumnWidthOutlined,AppstoreOutlined,FileSearchOutlined} from '@ant-design/icons'
import {defaults,standard,checkGraph,type Graph,type Params,files} from '@shared/localGraph'
import {call,icon,useBlockKeys,type Shelf} from './ModelSettings'
import {canvas,img,photo,prepareMode,removeBackdrop,alignColors,cleanOutput,analyze,roles,type Box,type RefImage} from './aiImages'
import {GraphBoard} from './GraphBoard'
export type Target={box:Box;screen:Box;src:string;mask?:string;refs?:RefImage[];run?:string;project?:string;title:string;vector?:boolean;manager?:boolean;anchor?:string;shared?:boolean;activeSrc?:string;activeName?:string}
export type Placement={sources:string[];run:string;box:Box;action:'place'|'detach'|'trace'|'copy'|'link';colors:number;white:boolean;simplify:number;labels:string[];parent?:string}
type Props={target:Target;commit:(r:Placement)=>Promise<void>;close:()=>void}
type Result={src:string;id:string;time:string;p:Params;graph:Graph;parent?:string;favorite?:boolean;elapsed:number;name:string;inputs:number;base?:{refs:RefImage[];source:string;mask:string;rules:string;avoid:string;palette:string[];margin:number;transparent:boolean}}
type Group={name:string;refs:RefImage[];rules:string;avoid:string;palette:string[];preset?:string}
const uid=()=>crypto.randomUUID()
const clamp=(a:number,min:number,max:number)=>Math.max(min,Math.min(max,a))
const safe=(v:number)=>clamp(Math.round(v/8)*8,64,4096)
const pause=(n:number)=>new Promise(res=>setTimeout(res,n))
const dims=(b:Box)=>{const f=Math.min(1,1024/Math.max(b.w,b.h));return {width:safe(b.w*f),height:safe(b.h*f)}}
function options(names:string[],value:string){
 return <>{value&&!names.includes(value)&&<option value={value}>缺失 · {value}</option>}{names.map(n=><option key={n} value={n}>{n}</option>)}</>
}
export function Workbench({target:t,close,commit}:Props){
 const [p,params]=useState<Params>({...defaults,...dims(t.box),mode:t.refs?.some(r=>r.src)?'参考生图':t.src?'局部重绘':'文生图'})
 const [refs,refer]=useState<RefImage[]>(t.refs||[]),[shelf,models]=useState<Shelf>()
 const [groups,groupList]=useState<Group[]>([]),[title,name]=useState('方向 01'),[rules,guide]=useState(''),[avoid,exclude]=useState(''),[palette,colors]=useState<string[]>([])
 const [busy,lock]=useState(true),[msg,tell]=useState('读取本机资料…'),[tab,panel]=useState('参考'),[advanced,expand]=useState(false)
 const [presets,list]=useState<any[]>([]),[preset,choose]=useState(''),[custom,graph]=useState<Graph>(),[pos,position]=useState<Record<string,Box>>({})
 const [results,output]=useState<Result[]>([]),[chosen,select]=useState<string[]>([]),[compare,diff]=useState(false),[parent,branch]=useState<string>(),[transparent,whiteOut]=useState(false)
 const [source,original]=useState(t.src),[mask,setMask]=useState(t.mask||''),[brush,protect]=useState(''),[radius,size]=useState(28)
 const [count,limit]=useState(6),[white,ignore]=useState(true),[simplify,tolerance]=useState(1),[layer,label]=useState('主体')
 const [recent,records]=useState<{id:string;time:number}[]>([])
 const [margin,pad]=useState(18),[tol,threshold]=useState(40),[plan,arrange]=useState('')
 const [run,key]=useState<string>(t.run||uid()),[root,showRoot]=useState(t.run)
 const file=useRef<HTMLInputElement>(null),drawing=useRef<HTMLCanvasElement>(null),job=useRef(''),stopped=useRef(false),saving=useRef(false)
 const pick=results.filter(r=>chosen.includes(r.id)),last=results.find(r=>r.id===chosen.at(-1))
 const r=t.screen,center=r.x+r.w/2
 const width=Math.min(510,innerWidth-380),left=clamp(center-width/2,12,innerWidth-width-352)
 const style={left,top:clamp(r.y+r.h+8,66,innerHeight-216),width}
 const refKey='refs-'+(t.project||'standalone')
 const update=(a:Partial<Params>)=>params(old=>({...old,...a}))
 const amend=(id:string,a:Partial<RefImage>)=>refer(old=>old.map(r=>r.id===id?{...r,...a}:r))
 const names=(kind:string)=>shelf?.names[kind]||[]
 const current=custom||standard(p)
 const snapshot=(items=results,selected=chosen)=>({version:1,title:t.title,project:t.project,box:t.box,p,plan,margin,refs,rules,avoid,palette,pos,custom,results:items,chosen:selected,source,mask,parent,transparent,layer,advanced,group:title,updated:new Date().toISOString()})
 const store=async(items=results,selected=chosen,k=run)=>{
   const data=snapshot(items,selected)
   const digest=[...items].reverse().find(a=>a.p.model===p.model&&a.p.digest)?.p.digest
   if(digest)data.p={...p,digest}
   await call('put',{name:'run-'+k,value:data})
 }
 function loadGroup(g:Group){
   name(g.name);refer(g.refs);guide(g.rules);exclude(g.avoid);colors(g.palette);choose(g.preset||'')
 }
 function restore(v:any){
   if(v.version!==1||!Array.isArray(v.results)||!Array.isArray(v.refs)||!v.p)throw Error('记录格式不受支持')
   params(v.p);arrange(v.plan||'');pad(v.margin||18);refer(v.refs);guide(v.rules||'');exclude(v.avoid||'');colors(v.palette||[]);position(v.pos||{});graph(v.custom);output(v.results);select(v.chosen||[])
   original(v.source||'');setMask(v.mask||'');branch(v.parent);whiteOut(!!v.transparent);label(v.layer||'主体');expand(!!v.advanced);name(v.group||'方向 01')
 }
 useEffect(()=>{
   let alive=true
   void call('recent').then(records).catch(()=>{})
   void Promise.all([call('scan'),call('get',{name:'presets'}),call('get',{name:refKey}),t.run?call('get',{name:'run-'+t.run}):null,call('get',{name:'models'})]).then(async([s,ps,gs,v,settings])=>{
     if(!alive)return
     models(s);list(ps||[]);groupList(gs||[])
     if(v){
       restore(v);panel('输出')
       if(t.shared){
         const byImage=v.results.find((a:Result)=>a.src===t.activeSrc)
         const byName=v.results.filter((a:Result)=>'AI · '+a.name===t.activeName)
         const active=byImage||(byName.length===1?byName[0]:undefined)
         select(active?[active.id]:[])
       }
       if(v.p.digest&&!s.names.checkpoints?.includes(v.p.model)){
         const match=s.rows.find((row:any)=>row.hash===v.p.digest)
         if(match&&s.names.checkpoints?.includes(match.name))update({model:match.name})
       }
     }else{
       if(t.project&&!t.run&&!t.refs?.length&&gs?.length)loadGroup(gs[0])
       const preset=t.project&&!t.run&&ps?.find((a:any)=>a.name===gs?.[0]?.preset)
       if(preset){params(preset.p);graph(preset.graph)}
       else update({model:settings?.defaultModel||s.names.checkpoints?.find((n:string)=>/\.safetensors$/i.test(n))||''})
     }
     tell(t.run&&!v?'本机缺少生成记录，可导入迁移文件。已采用的图片保留。':!s.online?'未连接 · 请在设置的「模型」页一键连接':'')
   }).catch(e=>tell(String(e))).finally(()=>lock(false))
   return ()=>{alive=false;stopped.current=true;if(job.current)void call('cancel',{key:job.current}).catch(()=>{})}
 },[])
 useEffect(()=>{
   const c=drawing.current
   if(!c)return
   const ctx=c.getContext('2d')!
   ctx.fillStyle='#fff';ctx.fillRect(0,0,c.width,c.height)
   if(mask)void img(mask).then(i=>ctx.drawImage(i,0,0,c.width,c.height)).catch(e=>tell(String(e)))
 },[mask,p.width,p.height])
 async function task(fn:()=>Promise<void>){
   if(busy||saving.current)return
   saving.current=true;lock(true);tell('')
   try{await fn()}catch(e){tell(String(e))}finally{lock(false);saving.current=false}
 }
 async function groupSave(){
   if(!title.trim())throw Error('请填写参考组名')
   const g={name:title,refs,rules,avoid,palette,preset}
   const next=[g,...groups.filter(a=>a.name!==title)]
   await call('put',{name:refKey,value:next});groupList(next);tell('已保存参考组 · '+title)
 }
 async function generate(){
   if(!shelf?.online)throw Error('请先在设置 → 模型中一键连接')
   stopped.current=false
   const include=refs.filter(a=>!a.off&&a.weight>0)
   const positive=[p.positive,rules,...include.filter(a=>a.role==='文字').map(a=>a.title),...palette].filter(Boolean).join(', ')
   const negative=[p.negative,avoid,...include.filter(a=>a.role==='排除').map(a=>a.title)].filter(Boolean).join(', ')
   const sequence=plan.split('\n').map(s=>s.trim()).filter(Boolean).slice(0,8)
   const batch=sequence.length?sequence:Array.from({length:clamp(Math.round(p.count),1,8)},()=>layer)
   const active=include.filter(a=>a.role==='配色'&&a.src)
   const swatches=active.length?(await analyze(active)).colors:[]
   const hints:Record<string,string>={'消除':'clean uninterrupted background, empty space, matching texture','换背景':'new background, coherent lighting and cast shadows','材质替换':'preserve silhouette and perspective, realistic surface','线稿上色':'colored illustration, preserve original outlines','无缝纹样':'seamless tile, repeating pattern','光影匹配':'consistent light direction, contact shadow, ambient occlusion','扩图':'extend the scene, match surrounding texture and lighting'}
   const images=await prepareMode(p,refs,source,mask,margin)
   if(!custom&&!images['@source']&&p.mode!=='文生图')throw Error('请添加参考图，或先选取画板范围')
   if(!custom&&['消除','换背景'].includes(p.mode)&&!mask)throw Error('请先用保护画笔标记需保留的内容，或沿用已有像素选区')
   const base={refs,source,mask,rules,avoid,palette,margin,transparent}

   const entry=shelf.rows.find(e=>e.kind==='checkpoints'&&e.name===p.model)
   let digest
   if(entry&&!custom){
     if(entry.issue)throw Error(entry.issue)
     tell('校验基础模型…');digest=await call('hash',{key:entry.key})
     if(p.digest&&p.digest!==digest)throw Error('模型文件已改变，请重新选择后生成')
     update({digest})
   }
   let all=results,marked:string[]=[]
   for(let i=0;i<batch.length;i++){
     if(stopped.current)break
     const seed=p.seed<0?crypto.getRandomValues(new Uint32Array(1))[0]:p.seed+i
     const [part,...direction]=batch[i].split(/[：:]/)
     const effective={...p,positive:[positive,hints[p.mode],...swatches,sequence.length?direction.join(' ')||part:''].filter(Boolean).join(', '),negative,seed,digest}
     const g:Graph=custom?structuredClone(custom):standard(effective)
     if(custom)for(const n of Object.values(g))for(const [k,v] of Object.entries(n.inputs)){
       if(v==='@positive')n.inputs[k]=effective.positive
       if(v==='@negative')n.inputs[k]=negative
       if(k==='seed'||k==='noise_seed')n.inputs[k]=seed
     }
     checkGraph(g)
     const key=job.current=uid(),start=Date.now()
     try{
       tell('正在提交第 '+(i+1)+' 轮…')
       const ticket=await call('submit',{key,graph:g,images})
       while(!stopped.current){
         await pause(1050)
         if(stopped.current)break
         if(Date.now()-start>3600000){cancel();throw Error('等待超过一小时，已停止接收')}
         const a=await call('poll',{key})
         if(stopped.current)break
         if(!a.output){tell(a.state+' · '+(i+1)+' / '+batch.length+' · '+Math.floor((Date.now()-start)/1000)+' 秒');continue}
         for(const raw of a.output){
           const src=await cleanOutput(raw,mask,transparent)
           const id=uid(),entry={src,id,time:new Date().toLocaleString(),p:{...p,seed,digest},graph:g,parent,elapsed:Date.now()-start,name:part,inputs:refs.length,base}
           all=[...all,entry];marked=[...marked,id]
         }
         output(all);select(marked);panel('输出');await store(all,marked);break
       }
       if(!ticket)throw Error('任务提交失败')
     }finally{job.current=''}
   }
   tell(stopped.current?'已停止接收，运行中的推理可能继续完成':'生成完成，点选要采用的方案')
 }
 async function derive(mode:'去背'|'配色'|'镜像纹样'){
   const raw=last?.src||source||refs.find(a=>a.src&&!a.off)?.src
   if(!raw)throw Error('请先选择图片')
   let src:string
   if(mode==='镜像纹样'){
     const i=await img(await photo(raw,1536)),c=canvas(i.width*2,i.height*2),ctx=c.getContext('2d')!
     for(const x of [1,-1])for(const y of [1,-1]){ctx.setTransform(x,0,0,y,x===1?0:c.width,y===1?0:c.height);ctx.drawImage(i,0,0)}
     src=c.toDataURL()
   }else src=mode==='去背'?await removeBackdrop(raw,tol):await alignColors(raw,palette)
   const id=uid(),entry={src,id,time:new Date().toLocaleString(),p,graph:last?.graph||{},parent:last?.id,elapsed:0,name:mode,inputs:refs.length}
   const all=[...results,entry];output(all);select([id]);panel('输出');await store(all,[id]);tell('已生成'+mode+'副本')
 }
 function cancel(){
   stopped.current=true
   if(job.current)void call('cancel',{key:job.current}).catch(e=>tell(String(e)))
 }
 function use(action:Placement['action']){
   void task(async()=>{
     if(!pick.length&&action!=='detach')throw Error('请先选中输出结果')
     if(action!=='detach'&&action!=='trace')await store()
     await commit({action,run,box:t.box,sources:pick.map(i=>i.src),labels:pick.map(i=>i.name),colors:count,white,simplify,parent:t.anchor})
     // Purge only after a successful edit, with explicit confirmation for other documents.
     if((action==='detach'||action==='trace')&&!t.shared&&results.length&&(!t.run||t.run===run)){
       try{await call('purge',{name:'run-'+run,finalized:true})}
       catch(e){alert('已定稿，本机生成记录清理失败。可在设置中重试。'+String(e))}
     }
     close()
   })
 }
 function leave(){
   if(busy){cancel();return}
   if(results.length||t.run&&root)void task(async()=>{try{await store()}catch(e){if(!confirm(String(e)+'。放弃本次未保存的生成记录并退出？'))throw e}close()})
   else close()
 }
 useBlockKeys(leave,()=>task(generate),()=>{if(pick.length)use('place')})
 async function add(files:File[]){
   const items:RefImage[]=[]
   for(const f of files){
     if(!/^image\/(png|jpeg|webp|bmp|avif)$/.test(f.type)||f.size>40*1024*1024)throw Error('请添加 40 MB 以内的位图')
     const src=await new Promise<string>((ok,no)=>{const r=new FileReader();r.onload=()=>ok(String(r.result));r.onerror=no;r.readAsDataURL(f)})
     items.push({id:uid(),title:f.name,role:'风格',weight:1,src:await photo(src)})
   }
   refer([...refs,...items]);panel('参考')
 }
 function paint(e:React.PointerEvent<HTMLCanvasElement>){
   if(!brush||!(e.buttons&1))return
   const c=e.currentTarget,ctx=c.getContext('2d')!,b=c.getBoundingClientRect()
   c.setPointerCapture(e.pointerId)
   ctx.fillStyle=brush==='保护'?'#000':'#fff'
   ctx.beginPath();ctx.arc((e.clientX-b.left)*c.width/b.width,(e.clientY-b.top)*c.height/b.height,radius*c.width/b.width,0,Math.PI*2);ctx.fill()
 }
 const number=(key:'width'|'height'|'steps'|'cfg'|'count'|'seed'|'denoise',text:string,min:number,max:number,step=1)=><label>{text}<input type="number" value={p[key]} min={min} max={max} step={step} onChange={e=>update({[key]:clamp(+e.target.value,min,max)})}/></label>
 const button=(name:string,el:React.ReactNode,fn:()=>Promise<void>,disabled=false)=>icon(name,el,()=>task(fn),disabled||busy)
 return createPortal(<div className="lai lai-space" role="dialog" aria-modal="true" aria-label="AI 创作" onMouseDown={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()} onPointerDown={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()} onDragOver={e=>{e.stopPropagation();e.preventDefault()}} onDrop={e=>{e.preventDefault();e.stopPropagation();void task(()=>add([...e.dataTransfer.files]))}}>
   <div className="lai-frame" style={{left:r.x,top:r.y,width:r.w,height:r.h}}>
    {(last||source)&&<img alt="方案预览" src={compare?source||pick[0]?.src:last?.src||source}/>}
    <canvas ref={drawing} width={clamp(p.width,64,4096)} height={clamp(p.height,64,4096)} style={{opacity:brush?.36:0,pointerEvents:brush?'auto':'none'}} onPointerDown={paint} onPointerMove={paint} onPointerUp={e=>setMask(e.currentTarget.toDataURL())}/>
   </div>
   {advanced&&<GraphBoard value={current} set={graph} pos={pos} move={position} report={tell}/>}
   <div className="lai-top lai-row"><strong>AI 创作</strong><small>{t.title} · {Math.round(t.box.w)} × {Math.round(t.box.h)}</small>
    {icon('展开节点工作流',<ApartmentOutlined/>,()=>expand(!advanced),busy,advanced)}
    {icon('比较原图与方案',<SplitCellsOutlined/>,()=>diff(!compare),!last||(!source&&pick.length<2),compare)}
    {icon('采用选定方案 Enter',<CheckOutlined/>,()=>use('place'),busy||!pick.length)}
    {icon('退出隔离，保留记录 Esc',<CloseOutlined/>,leave,busy)}
   </div>
   <div className="lai-input" style={style}>
    <textarea aria-label="生成提示词" placeholder="描述品牌调性、画面主体、材质和留白…" value={p.positive} onChange={e=>update({positive:e.target.value})}/>
    <div className="lai-row">
     <select value={p.mode} aria-label="创作方式" disabled={!!custom} onChange={e=>update({mode:e.target.value})}>{['文生图','参考生图','局部重绘','消除','扩图','换背景','材质替换','线稿上色','光影匹配','无缝纹样','高清放大'].map(s=><option key={s}>{s}</option>)}</select>
     <select aria-label="方案预设" value={preset} onChange={e=>{const a=presets.find(s=>s.name===e.target.value);choose(e.target.value);if(a){params(a.p);graph(a.graph)}}}><option value="">方案预设</option>{presets.map(s=><option key={s.name}>{s.name}</option>)}</select>
     {icon('添加参考图',<PictureOutlined/>,()=>file.current?.click(),busy)}
     {icon('生成参数',<EditOutlined/>,()=>panel('参数'),false,tab==='参数')}
     {busy?icon('取消排队或停止接收',<StopOutlined/>,cancel,!job.current):<button className="lai-primary" title="生成 Ctrl+Enter" aria-label="生成 Ctrl+Enter" onClick={()=>task(generate)}><PlayCircleOutlined/> 生成</button>}
    </div>
    <div role="status">{msg||(!custom?'Ctrl+Enter 生成 · Enter 采用 · Esc 返回':'自定义工作流 · 输入 @positive / @negative 引用提示词')}</div>
   </div>
   <aside className="lai-side">
    <nav>{['参考','参数','输出','工作流'].map(a=><button key={a} aria-pressed={tab===a} onClick={()=>panel(a)}>{a}{a==='输出'?' '+results.length:''}</button>)}</nav>
    <input hidden ref={file} type="file" multiple accept="image/png,image/jpeg,image/webp,image/bmp" onChange={e=>{const fs=Array.from(e.target.files||[]);e.target.value='';void task(()=>add(fs))}}/>
    <fieldset disabled={busy}>
    {tab==='参考'&&<>
     <h4>{t.project?'项目参考组':'本机参考组'}</h4>
     <div className="lai-row"><select aria-label="调用参考组" value={groups.some(g=>g.name===title)?title:''} onChange={e=>{const g=groups.find(a=>a.name===e.target.value);if(g)loadGroup(g)}}><option value="">选择已有参考组</option>{groups.map(g=><option key={g.name}>{g.name}</option>)}</select>
     {icon('新建参考组',<PlusOutlined/>,()=>loadGroup({name:'方向 '+(groups.length+1),rules:'',avoid:'',refs:[],palette:[]}))}
     {button('删除所选参考组，保留原图',<DeleteOutlined/>,async()=>{if(!confirm('移除参考组「'+title+'」？'))return;const next=groups.filter(g=>g.name!==title);await call('put',{name:refKey,value:next});groupList(next)},!groups.some(g=>g.name===title))}</div>
     <div className="lai-row"><input aria-label="参考组名称" value={title} onChange={e=>name(e.target.value)}/>{button('保存参考组、品牌规范与预设',<SaveOutlined/>,groupSave)}{icon('导入参考图片',<ImportOutlined/>,()=>file.current?.click())}</div>
     {refs.map((a,i)=><div key={a.id} className="lai-ref">
       {a.src?<img src={a.src} alt={a.title}/>:<span>文</span>}
       <div><small>{a.title}</small><div className="lai-row"><select aria-label={'参考用途 '+(i+1)} value={a.role} onChange={e=>amend(a.id,{role:e.target.value})}>{roles.map(s=><option key={s}>{s}</option>)}</select>
       <input aria-label={'参考权重 '+(i+1)} type="number" min={0} max={1} step={.1} value={a.weight} onChange={e=>amend(a.id,{weight:clamp(+e.target.value,0,1)})}/>
       {icon('启用参考',a.off?<EyeInvisibleOutlined/>:<EyeOutlined/>,()=>amend(a.id,{off:!a.off}),false,!a.off)}
       {icon('移除参考',<CloseOutlined/>,()=>refer(refs.filter(b=>b.id!==a.id)))}</div></div></div>)}
     <p>拖入图片或从无限画布建立参考组。参考生图按位置拼合，权重控制混合比例。文字与排除项写入提示词。</p>
     <div className="lai-row"><b>品牌规范</b>{button('从参考图提取品牌色、明暗与重心',<BgColorsOutlined/>,async()=>{const a=await analyze(refs);colors(a.colors);guide([rules,a.text].filter(Boolean).join(' '));tell(a.text||'请添加参考图')})}
       <input aria-label="添加品牌色" type="color" onChange={e=>colors([...palette.slice(0,7),e.target.value])}/>
     </div>
     <div className="lai-row">{palette.map((color,i)=><button key={i} title={'移除 '+color} aria-label={'移除 '+color} style={{borderBottom:'8px solid '+color}} onClick={()=>colors(palette.filter((_,j)=>j!==i))}>{color}</button>)}</div>
     <textarea aria-label="品牌规则" placeholder="构图规则、视觉方向、固定材质…" value={rules} onChange={e=>guide(e.target.value)}/>
     <textarea aria-label="排除内容" placeholder="排除内容" value={avoid} onChange={e=>exclude(e.target.value)}/>
     {!t.manager&&<><h4>保护选区</h4><div className="lai-row">{['保护','恢复'].map((v,i)=><span key={v}>{icon(v+'画笔',i?<RollbackOutlined/>:<FormatPainterOutlined/>,()=>{protect(brush===v?'':v);expand(false)},false,brush===v)}</span>)}<input aria-label="笔刷半径" type="range" min={2} max={100} value={radius} onChange={e=>size(+e.target.value)}/>
     {icon('重置保护区',<ClearOutlined/>,()=>{setMask(t.mask||'');protect('')})}</div><p>黑色区域保留原稿，白色区域可修改。保护文字和标识后再生成。</p></>}
    </>}
    {tab==='参数'&&<>
     <h4>创作参数</h4>
     {p.mode==='扩图'&&<label>选区内四周扩展 {margin}%<input type="range" min={4} max={38} value={margin} onChange={e=>pad(+e.target.value)}/></label>}
     <p>扩图在选区内缩小原图并补齐四周。结构控制需要匹配的控制模型。更复杂的流程请导入对应工作流。</p>
     {custom&&<p>已载入自定义工作流。请在节点中调整参数，种子和轮数在此设置。</p>}
     <label>基础模型<select disabled={!!custom} aria-label="选择基础模型" value={p.model} onChange={e=>update({model:e.target.value,digest:undefined})}><option value="">选择已连接的模型</option>{options(names('checkpoints').filter(s=>/\.safetensors$/i.test(s)),p.model)}</select></label>
     {button('按 SHA-256 重新关联已移动的模型',<FileSearchOutlined/>,async()=>{
       for(const e of shelf?.rows||[])if(e.kind==='checkpoints'&&await call('hash',{key:e.key})===p.digest){update({model:e.name});tell('已重新关联 '+e.name);return}
       throw Error('未找到相同模型')
     },!p.digest)}
     <textarea aria-label="反向提示词" placeholder="反向提示词" value={p.negative} onChange={e=>update({negative:e.target.value})}/>
     <div className="lai-row">{number('width','宽',64,4096,8)}{number('height','高',64,4096,8)}{number('count','轮数',1,8)}{number('seed','种子 · -1 随机',-1,4294967295)}{number('steps','步数',1,150)}{number('cfg','引导',0,50,.5)}{number('denoise','重绘强度',0,1,.05)}</div>
     <label>高清放大<select value={p.upscale} onChange={e=>update({upscale:e.target.value})}><option value="">请选择</option>{options(names('upscale_models'),p.upscale)}</select></label>
     <label>结构控制<select value={p.control||''} onChange={e=>update({control:e.target.value})}><option value="">关闭</option>{options(names('controlnet'),p.control||'')}</select></label>
     {p.control&&<label>结构权重<input type="range" min={0} max={2} step={.05} value={p.strength??.8} onChange={e=>update({strength:+e.target.value})}/></label>}
     <div className="lai-row">
       <label>采样器<select value={p.sampler} onChange={e=>update({sampler:e.target.value})}>{['euler','euler_ancestral','dpmpp_2m','dpmpp_2m_sde','heun','ddim'].map(n=><option key={n}>{n}</option>)}</select></label>
       <label>调度<select value={p.scheduler} onChange={e=>update({scheduler:e.target.value})}>{['normal','karras','simple','exponential','sgm_uniform'].map(n=><option key={n}>{n}</option>)}</select></label>
     </div>
     <div className="lai-row"><b>风格叠加</b>{icon('添加 LoRA',<PlusOutlined/>,()=>update({loras:[...p.loras,{name:names('loras')[0],weight:.8}]}),!names('loras').length||p.loras.length>=8)}</div>
     {p.loras.map((l,i)=><div key={i} className="lai-row"><select aria-label="风格" value={l.name} onChange={e=>update({loras:p.loras.map(x=>x===l?{...x,name:e.target.value}:x)})}>{options(names('loras'),l.name)}</select><input aria-label="风格强度" type="number" step={.1} value={l.weight} onChange={e=>update({loras:p.loras.map(x=>x===l?{...x,weight:+e.target.value}:x)})}/>{icon('移除风格',<DeleteOutlined/>,()=>update({loras:p.loras.filter(x=>x!==l)}))}</div>)}
     <h4>组合预设</h4><div className="lai-row"><input value={preset} aria-label="预设名称" placeholder="输入预设名称" onChange={e=>choose(e.target.value)}/>
     {button('保存组合预设',<SaveOutlined/>,async()=>{const a=[{name:preset,p,graph:custom},...presets.filter(x=>x.name!==preset)];await call('put',{name:'presets',value:a});list(a);tell('已保存预设')},!preset.trim())}
     {button('移除预设',<DeleteOutlined/>,async()=>{const a=presets.filter(x=>x.name!==preset);await call('put',{name:'presets',value:a});list(a);choose('')},!presets.some(x=>x.name===preset))}</div>
    </>}
    {tab==='输出'&&<>
     <h4>输出图层</h4>
     <div className="lai-row"><input aria-label="输出图层名" value={layer} onChange={e=>label(e.target.value)} list="lai-labels"/>
     <datalist id="lai-labels">{['主体','前景装饰','投影','背景','光影','纹样'].map(n=><option key={n}>{n}</option>)}</datalist>
     <label><input type="checkbox" checked={transparent} onChange={e=>whiteOut(e.target.checked)}/>生成时去白底</label></div>
     <details><summary>按图层分批生成</summary><textarea aria-label="分层提示词" value={plan} onChange={e=>arrange(e.target.value)} placeholder={'每行一层，最多 8 层，覆盖轮数设置。\n图层名：本层提示词'}/><p>每行独立推理，使用同一组参考。可分别选择输出并置入。</p></details>
     <details><summary>品牌素材处理</summary>
       <div className="lai-row"><label>去背容差<input type="number" min={1} max={200} value={tol} onChange={e=>threshold(clamp(+e.target.value,1,200))}/></label>
       {button('从四角去除连续近色背景',<ClearOutlined/>,()=>derive('去背'))}
       {button('按品牌色板重新配色',<BgColorsOutlined/>,()=>derive('配色'))}
       {button('生成镜像平铺纹样',<AppstoreOutlined/>,()=>derive('镜像纹样'))}</div>
       <p>在本机处理选中的方案或底图，适合纯色底和图形素材。</p></details>
     <p>点选多张可分层置入。再次点选会取消，星标保留候选图。</p>
     <div className="lai-grid">{results.map((a,i)=><div key={a.id}>
       <button aria-label={'方案 '+(i+1)} aria-pressed={chosen.includes(a.id)} onClick={()=>select(chosen.includes(a.id)?chosen.filter(v=>v!==a.id):[...chosen,a.id])}><img src={a.src} alt={a.name}/></button>
       <div className="lai-row"><small>{i+1} · {a.name}</small>{icon('收藏',a.favorite?<StarFilled/>:<StarOutlined/>,()=>output(results.map(x=>x===a?{...a,favorite:!a.favorite}:x)),false,!!a.favorite)}
       {icon('从此方案继续生成',<BranchesOutlined/>,()=>{original(a.src);branch(a.id);select([]);params({...a.p,mode:'局部重绘',seed:-1});graph(undefined);tell('已使用方案 '+(i+1)+' 作为底图')})}
       {icon('恢复本次参数和节点',<RollbackOutlined/>,()=>{params(a.p);graph(Object.keys(a.graph).length?a.graph:undefined);branch(a.id);if(a.base){const b=a.base;refer(b.refs);original(b.source);setMask(b.mask);guide(b.rules);exclude(b.avoid);colors(b.palette);pad(b.margin);whiteOut(b.transparent)}tell('已恢复实际执行的工作流')})}</div>
     </div>)}</div>
     {last&&button('将当前方案设为模型预览图',<PictureOutlined/>,async()=>{
       const e=shelf?.rows.find(e=>e.kind==='checkpoints'&&e.name===last.p.model)
       if(!e)throw Error('请先在模型库中添加该模型目录')
       const data=await call('get',{name:'models'})||{}
       data[e.key]={...data[e.key],image:await photo(last.src,144)}
       await call('put',{name:'models',value:data});tell('模型预览已更新')
     })}
     {last&&<p>{last.time} · {(last.elapsed/1000).toFixed(1)} 秒<br/>{last.p.model} · 种子 {last.p.seed} · {last.inputs} 项参考<br/>{last.p.positive}<br/>{last.parent?'源自方案 '+(results.findIndex(a=>a.id===last.parent)+1):'初始方案'}</p>}
     <div className="lai-row">
      {icon('采用为 AI 图层 Enter',<CheckOutlined/>,()=>use('place'),!pick.length)}
      {icon('作为独立副本置入',<CopyOutlined/>,()=>{void task(async()=>{const id=uid();await store(results,chosen,id);await commit({action:'copy',run:id,box:t.box,sources:pick.map(a=>a.src),colors:count,white,simplify,labels:pick.map(a=>a.name)});close()})},!pick.length)}
      {!t.manager&&t.run&&icon('创建关联副本',<LinkOutlined/>,()=>use('link'),!pick.length)}
      {icon('清理未选中且未收藏的候选',<ClearOutlined/>,()=>{if(confirm('移除未选中且未收藏的候选图？'))output(results.filter(a=>a.favorite||chosen.includes(a.id)))},!pick.length)}
     </div>
     {t.vector&&<><h4>转为可编辑矢量路径</h4><div className="lai-row">
      <label>色数<input type="number" value={count} min={0} max={16} onChange={e=>limit(clamp(Math.round(+e.target.value),0,16))}/></label>
      <label>简化<input type="number" value={simplify} step={.1} onChange={e=>tolerance(clamp(+e.target.value,.1,30))}/></label>
      <label><input type="checkbox" checked={white} onChange={e=>ignore(e.target.checked)}/>忽略白色</label>
      {icon('描摹并展开为普通矢量稿',<BranchesOutlined/>,()=>use('trace'),pick.length!==1)}</div></>}
     {t.run&&!t.manager&&<div className="lai-row"><b>定稿</b>{icon('栅格化当前 AI 图层，解除记录关联',<PictureOutlined/>,()=>use('detach'),pick.length>1)}<small>{t.shared?'其他图层仍在使用这份记录，定稿时会保留。':'定稿后可删除本机候选和工作流。'}</small></div>}
    </>}
    {tab==='工作流'&&<>
      <h4>节点工作流</h4>
      <div className="lai-row">
       {icon('显示工作流',<ApartmentOutlined/>,()=>expand(!advanced),false,advanced)}
       {button('导入 ComfyUI JSON 或 PNG',<ImportOutlined/>,async()=>{const g=await call('import');if(g){graph(g);position({});expand(true);tell('已导入，请核对输入和参数')}})}
       {button('导出当前工作流 JSON',<ExportOutlined/>,()=>call('export',{value:current}))}
       {button('检查节点和配套模型',<FileSearchOutlined/>,async()=>{await call('check',{graph:current});tell('节点和模型检查通过，实际兼容性以生成结果为准')})}
       {icon('恢复快速模式',<RollbackOutlined/>,()=>{graph(undefined);position({});expand(false)})}
      </div>
      <p>拖动标题排列，修改连线的上游编号和输出序号。编辑节点后以节点参数为准。图片输入支持 @source、@mask、@guide、@ref0。只运行受支持的本地节点。</p>
      <h4>从本机记录继续</h4>
      <select aria-label="从本机记录创建独立方案" value="" onChange={e=>{const id=e.target.value;if(id)void task(async()=>{
         const data=await call('get',{name:'run-'+id})
         if(!data)throw Error('记录不存在')
         restore(data);key(uid());showRoot(undefined);panel('输出')
       })}}><option value="">选择本机生成时间</option>{recent.map(a=><option key={a.id} value={a.id}>{new Date(a.time).toLocaleString()} · {a.id.slice(0,6)}</option>)}</select>
      <h4>生成记录迁移</h4><p>迁移文件含参考、提示词和候选图，仅用于自己的工作环境。常规置入只写入选定图片及记录标识。</p>
      <div className="lai-row">
      {button('导出本次完整记录',<ExportOutlined/>,()=>call('exportRecord',{value:snapshot()}))}
      {button('导入生成记录为新副本',<ImportOutlined/>,async()=>{const v=await call('importRecord');if(v){restore(v);key(uid());showRoot(undefined);panel('输出')}})}
      </div>
    </>}
    </fieldset>
   </aside>
 </div>,document.body)
}
