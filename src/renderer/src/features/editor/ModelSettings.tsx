import {useEffect,useRef,useState,type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import {ApiOutlined,CloseOutlined,DeleteOutlined,FolderOpenOutlined,FolderAddOutlined,ImportOutlined,ReloadOutlined,StarOutlined,StarFilled,SaveOutlined,FileSearchOutlined,CopyOutlined,CheckOutlined,SettingOutlined,DatabaseOutlined,CloudDownloadOutlined} from '@ant-design/icons'
import {categories,type Entry} from '@shared/localGraph'
import './localAI.css'
export async function call(op:string,q:any={}){
 const r=await (window.api as any).localAI(op,q)
 if(!r?.ok)throw Error(r?.error||'本机服务无响应')
 return r.data
}
export type Shelf={roots:string[];port:number;online:boolean;rows:Entry[];names:Record<string,string[]>;warnings:string[];types:string[]}
export const labels=['基础模型','风格 LoRA','扩散模型','图像编码器','文本编码器','结构控制','视觉编码器','高清放大','嵌入模型','图像分割','语言模型']
export const kindName=(s:string)=>labels[categories.indexOf(s)]||s
export function icon(title:string,content:ReactNode,click:()=>void,disabled=false,active?:boolean){
 return <button type="button" title={title} aria-label={title} aria-pressed={active} disabled={disabled} onClick={click}>{content}</button>
}
export function useBlockKeys(close:()=>void,enter?:()=>void,apply?:()=>void){
 useEffect(()=>{
   const key=(e:KeyboardEvent)=>{
     if(e.isComposing)return
     e.stopImmediatePropagation()
     if(e.key==='Escape')close()
     if(e.key==='Enter'&&e.ctrlKey){e.preventDefault();enter?.()}
     else if(e.key==='Enter'&&!/INPUT|BUTTON|TEXTAREA|SELECT/.test((e.target as HTMLElement)?.tagName))apply?.()
   }
   window.addEventListener('keydown',key,true)
   return ()=>window.removeEventListener('keydown',key,true)
 })
}
export function ModelSettings(){
 const [shelf,set]=useState<Shelf>(),[msg,tell]=useState(''),[busy,lock]=useState(false),[kind,choose]=useState('checkpoints'),[port,edit]=useState(8188)
 const [query,search]=useState(''),[all,filter]=useState(''),[id,pick]=useState(''),[notes,update]=useState<any>({}),[fav,favorites]=useState(false)
 const [records,history]=useState<string[]>([]),[current,inspect]=useState<any>()
 const [defaultModel,setDefault]=useState('')
 const drag=useRef<HTMLInputElement>(null)
 async function refresh(initial=false){
   const data:Shelf=await call('scan')
   if(initial){edit(data.port);const saved=await call('get',{name:'models'})||{};update(saved);setDefault(saved.defaultModel||'');history(await call('history'))}
   set(data)
 }
 async function task(fn:()=>Promise<any>,success=''){
   if(busy)return
   lock(true);tell('正在处理…')
   try{await fn();await refresh();tell(success)}
   catch(e){tell(String(e))}
   finally{lock(false)}
 }
 useEffect(()=>{void refresh(true).catch(e=>tell(String(e)))},[])
 useEffect(()=>{
   if(busy)return
   let pending=false
   const t=setInterval(async()=>{if(!pending&&document.visibilityState==='visible'){
     pending=true
     try{await refresh()}catch(e){tell(String(e))}finally{pending=false}
   }},12000)
   return ()=>clearInterval(t)
 },[busy])
 const act=(op:string,q?:any,msg='')=>()=>task(()=>call(op,q),msg)
 const row=shelf?.rows.find(e=>e.key===id)
 const write=(v:any)=>update({...notes,[id]:{...notes[id],...v}})
 const rows=(shelf?.rows||[]).filter(e=>(!all||all===e.kind)&&(!fav||notes[e.key]?.favorite)&&[e.name,e.arch,e.meta,notes[e.key]?.title,notes[e.key]?.tags].join(' ').toLowerCase().includes(query.toLowerCase()))
 const note=notes[id]||{}
 const status=(r:Entry)=>r.issue||(!shelf?.online?'等待连接':shelf.names[r.kind]?.includes(r.name)?'服务已识别':'服务未列出')
 const duplicates=shelf?.rows.filter(r=>r.hash&&r.hash===row?.hash&&r.key!==id)??[]
 return <div className="lai lai-settings" onDragOver={e=>{e.preventDefault();e.stopPropagation()}} onDrop={e=>{
   e.preventDefault();e.stopPropagation();const files=Array.from(e.dataTransfer.files)
   void task(async()=>{const r=await (window.api as any).importWeights(kind,files);if(!r.ok)throw Error(r.error)},'模型已复制')
 }}>
   <div className="lai-row">
    <button className="lai-primary" title="检测本机服务，必要时启动已授权的便携版" aria-label="一键连接" disabled={busy} onClick={act('connect',{},'已连接本机服务')}><ApiOutlined/> 一键连接</button>
    <strong>{shelf?.online?'已连接':'未连接'}</strong><span>127.0.0.1</span>
    <input aria-label="本机端口" type="number" min={1024} max={65535} value={port} onChange={e=>edit(+e.target.value)}/>
    {icon('保存本机端口',<SaveOutlined/>,act('port',{port}),busy||port===shelf?.port)}
    {icon('重新选择 ComfyUI 便携版并连接',<SettingOutlined/>,act('portable'),busy)}
   </div>
   <div role="status">{msg||shelf?.warnings.join(' · ')}</div>
   <p>优先连接已运行的 ComfyUI。首次启动请选择可信的 Windows 便携版根目录。灵析不会安装第三方节点，运行中的外部服务须自行配置模型路径。</p>
   <div className="lai-row"><b>默认生图模型</b>
    <select aria-label="默认生图模型" value={defaultModel} onChange={e=>{const selected=e.target.value;setDefault(selected);update({...notes,defaultModel:selected});void task(()=>call('put',{name:'models',value:{...notes,defaultModel:selected}}),'已保存默认模型')}}>
    <option value="">自动选择兼容权重</option>
    {defaultModel&&!shelf?.names.checkpoints?.includes(defaultModel)&&<option value={defaultModel}>待关联 · {defaultModel}</option>}
    {shelf?.names.checkpoints?.filter(n=>/\.safetensors$/i.test(n)).map(n=><option key={n}>{n}</option>)}
    </select></div>
   <div className="lai-row"><b>模型目录</b>{icon('打开主模型目录',<FolderOpenOutlined/>,act('folder'),busy)}
    {icon('更改主模型目录，保留原目录为共享库',<DatabaseOutlined/>,act('root',{primary:true},'目录已添加，运行中的服务可能需要重启'),busy)}
    {icon('添加共享模型库',<FolderAddOutlined/>,act('root',{},'已添加共享库'),busy)}
    {icon('重新扫描模型目录',<ReloadOutlined/>,act('scan'),busy)}
   </div>
   {shelf?.roots.map((path,i)=><div className="lai-row" key={path}><small>{i?'共享':'主库'}　{path}</small>{i>0&&icon('移除共享目录，保留文件',<DeleteOutlined/>,act('removeRoot',{index:i}),busy)}</div>)}
   <div className="lai-row"><b>导入到</b><select aria-label="导入模型分类" value={kind} onChange={e=>choose(e.target.value)}>{categories.map(c=><option key={c} value={c}>{kindName(c)}</option>)}</select>
    {icon('导入 safetensors 权重',<ImportOutlined/>,act('install',{kind},'已刷新模型库'),busy)}<small>可拖入权重文件</small></div>
   <p>基础模型放入 checkpoints，风格放入 loras。扫描结果每 12 秒刷新。完整检查点可快速创作，分体模型需要对应工作流与编码器。仅导入可信来源的权重。模型许可和商用范围请核对原发布页。文件识别不代表能完成推理。</p>
   <div className="lai-row"><b>本机模型 · {rows.length}</b><input aria-label="搜索模型" placeholder="名称、架构、标签" value={query} onChange={e=>search(e.target.value)}/>
    <select aria-label="筛选模型" value={all} onChange={e=>filter(e.target.value)}><option value="">全部分类</option>{[...categories,'待分类'].map(c=><option key={c} value={c}>{kindName(c)}</option>)}</select>
    {icon('只看收藏',<StarFilled/>,()=>favorites(!fav),false,fav)}
    {icon('按文件大小和 SHA-256 查找重复模型',<CopyOutlined/>,()=>task(async()=>{
      const items=shelf?.rows||[],seen=new Set(),sizes=new Set()
      let n=0
      for(const e of items){if(seen.has(e.size))sizes.add(e.size);seen.add(e.size)}
      const hashes=new Set()
      for(const e of items.filter(e=>sizes.has(e.size))){const h=await call('hash',{key:e.key});if(hashes.has(h))n++;hashes.add(h)}
      search('');window.alert('重复文件共 '+n+' 项，选择模型可查看同内容文件。')
    }),busy)}
   </div>
   <div className="lai-list">{rows.map(r=><button type="button" key={r.key} onClick={()=>pick(r.key)} aria-pressed={id===r.key} title={r.name}>
     {notes[r.key]?.image&&<img src={notes[r.key].image} alt=""/>}<span>{notes[r.key]?.favorite?'★ ':''}{notes[r.key]?.title||r.name}<small>{kindName(r.kind)} · {r.arch||'架构待核对'} · {(r.size/1048576).toFixed(1)} MB</small></span><small>{status(r)}</small>
   </button>)}</div>
   {row&&<div className="lai-detail"><div className="lai-row"><b>{row.name}</b>
    {icon('检查服务是否识别该模型',<ApiOutlined/>,()=>task(async()=>{
      const data=await call('scan')
      if(!data.online)throw Error('请先一键连接')
      if(!data.names[row.kind]?.includes(row.name))throw Error('服务未发现此文件，请核对目录或重启服务')
      if(row.issue)throw Error(row.issue)
    },'服务已识别。请使用对应工作流试生成，核验配套组件。'),busy)}
    {icon('定位模型文件',<FolderOpenOutlined/>,act('reveal',{key:id}))}
    {icon('计算 SHA-256',<FileSearchOutlined/>,act('hash',{key:id}),busy)}
    {icon('收藏模型',note.favorite?<StarFilled/>:<StarOutlined/>,()=>write({favorite:!note.favorite}),false,!!note.favorite)}
    {icon('保存本机模型资料',<CheckOutlined/>,act('put',{name:'models',value:notes},'已保存'),busy)}</div>
    <small>{row.meta} {row.hash}</small>{duplicates.map(e=><p key={e.key}>相同内容 · {e.name}</p>)}
    <div className="lai-row">{[['title','中文名称'],['tags','标签 / 触发词'],['license','来源及商用许可'],['memo','架构、显存及推荐参数']].map(([key,title])=><input key={key} value={note[key]||''} placeholder={title} aria-label={title} onChange={e=>write({[key]:e.target.value})}/>)}</div>
    <input hidden ref={drag} type="file" accept="image/png,image/jpeg,image/webp" onChange={async e=>{const f=e.target.files?.[0];if(f){const img=await createImageBitmap(f);const c=document.createElement('canvas');c.width=c.height=96;c.getContext('2d')!.drawImage(img,0,0,96,96);write({image:c.toDataURL()});img.close()}}}/>
    {icon('选择模型预览图',<CloudDownloadOutlined/>,()=>drag.current?.click())}
   </div>}
   <details><summary>生成记录与本机存储 · {records.length}</summary>
   <p>记录保留在本机用户目录，含提示词、参考和候选图。清理前请检查关联工程及旧版本。</p>
   <select aria-label="本机生成记录" onChange={e=>{const k=e.target.value;if(k)void call('get',{name:'run-'+k}).then(v=>inspect({...v,id:k})).catch(e=>tell(String(e)));else inspect(null)}}><option value="">查看记录</option>{records.map(k=><option key={k}>{k}</option>)}</select>
   {current&&<div className="lai-row"><small>{current.title} · {current.p?.positive} · {current.p?.model}</small>{icon('永久删除本机记录',<DeleteOutlined/>,()=>task(async()=>{if(await call('purge',{name:'run-'+current.id})){inspect(null);history(await call('history'))}}),busy)}</div>}
   </details>
 </div>
}
function SettingsWindow({close}:{close:()=>void}){
 useBlockKeys(close)
 return createPortal(<div className="lai-shade" onPointerDown={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()}><section className="lai lai-window" role="dialog" aria-modal="true" aria-label="首选项设置">
  <div className="lai-row"><h3>首选项　/　设置　/　模型</h3>{icon('关闭设置 Esc',<CloseOutlined/>,close)}</div>
  <ModelSettings/>
 </section></div>,document.body)
}
export function Preferences({done}:{done:()=>void}){
 const [level,show]=useState(0)
 return <div className="lai-pref" onPointerDown={e=>e.stopPropagation()}>
  <button role="menuitem" aria-expanded={level>0} onClick={()=>show(level?0:1)}>首选项<small>›</small></button>
  {level>0&&<button role="menuitem" aria-expanded={level>1} onClick={()=>show(level===1?2:1)}>　设置<small>›</small></button>}
  {level>1&&<button role="menuitem" onClick={()=>show(3)}>　　模型<SettingOutlined/></button>}
  {level===3&&<SettingsWindow close={done}/>}
 </div>
}
