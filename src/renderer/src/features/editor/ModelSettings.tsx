import {useEffect,useRef,useState,type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import {ApiOutlined,CloseOutlined,DeleteOutlined,FolderOpenOutlined,FolderAddOutlined,ImportOutlined,ReloadOutlined,StarOutlined,StarFilled,SaveOutlined,FileSearchOutlined,CopyOutlined,CheckOutlined,SettingOutlined,DatabaseOutlined,CloudDownloadOutlined,SearchOutlined,PauseCircleOutlined,PlayCircleOutlined,ExportOutlined,RollbackOutlined,ControlOutlined} from '@ant-design/icons'
import {categories,type Entry} from '@shared/localGraph'
import {offers,type ModelOffer,type DownloadInfo} from '@shared/modelCatalog'
import './localAI.css'
import './modelDownloads.css'
import {BoardSizes} from './BoardSizes'
import {defaultCover,boardDefaults,commands,conflict,keyOf,readKeys,remapKey,saveKeys} from './editorKeys'
export async function call(op:string,q:any={}){
 const r=await (window.api as any).localAI(op,q)
 if(!r?.ok)throw Error(r?.error||'本机服务无响应')
 return r.data
}
export type Shelf={roots:string[];rootKinds?:(string|null)[];port:number;online:boolean;rows:Entry[];names:Record<string,string[]>;warnings:string[];types:string[]}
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
function readable(bytes:number){
 return bytes>=1024**3?(bytes/1024**3).toFixed(2)+' GiB':(bytes/1024**2).toFixed(1)+' MiB'
}
function DownloadPanel({shelf,refresh,visible}:{shelf?:Shelf;refresh:()=>Promise<void>;visible:boolean}){
 const [selected,target]=useState(''),[query,search]=useState(''),[filter,category]=useState('')
 const [repo,edit]=useState(''),[extra,update]=useState<ModelOffer[]|null>(null)
 const [choices,choose]=useState<Record<string,string>>({})
 const [jobs,list]=useState<DownloadInfo[]>([]),[error,report]=useState(''),[looking,lookup]=useState(false)
 const done=useRef('')
 const root=shelf?.roots.includes(selected)?selected:shelf?.roots[0]||''
 const direct=shelf?.rootKinds?.[shelf.roots.indexOf(root)]
 useEffect(()=>{
   let live=true,timer:ReturnType<typeof setTimeout>
   async function check(){
     let active=false
     try{
       const data:DownloadInfo[]=await call('transfers')
       if(!live)return
       list(data)
       active=data.some(j=>['queued','loading','checking','stopping'].includes(j.state))
       const completed=data.filter(j=>j.state==='done').map(j=>j.id).join(',')
       if(completed!==done.current){done.current=completed;await refresh()}
     }catch(e){if(live)report(String(e))}
     finally{if(live)timer=setTimeout(check,active?700:2500)}
   }
   void check()
   return ()=>{live=false;clearTimeout(timer)}
 },[])
 async function manage(op:string,q:any){
   report('')
   try{await call(op,q);list(await call('transfers'))}catch(e){report(String(e))}
 }
 async function find(){
   if(looking)return
   lookup(true);report('')
   try{update(await call('modelLookup',{repo}));search('');category('')}
   catch(e){report(String(e))}
   finally{lookup(false)}
 }
 if(!visible)return null
 const rows=(extra||offers).filter(o=>(!filter||(choices[o.id]||o.kind)===filter)&&[o.name,o.title,o.repo,o.file,o.hint].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
 return <section className="lai-downloads" aria-label="下载新模型">
   <div className="lai-row"><b>保存到</b>
    <select aria-label="下载目标模型库" value={root} onChange={e=>target(e.target.value)}>
     {shelf?.roots.map((p,i)=><option value={p} key={p}>{i?'共享库 '+i:'主模型库'} · {p}</option>)}
    </select></div>
   <p>优先从魔搭国内站下载，失败时自动重试备用入口。请先打开模型页确认许可与商用范围。关闭设置后继续下载，退出软件后再次下载同一文件可续传。</p>
   {error&&<div role="alert">{error}</div>}
   {!!jobs.length&&<section aria-label="下载任务">
    {jobs.map(j=>{
      const stopped=['paused','failed'].includes(j.state),end=j.state==='done'
      return <div className="lai-offer" key={j.id}>
       <div><strong>{j.title}</strong>
       <small>{j.message} · {readable(j.received)} / {readable(j.size)}</small>
       {!end&&<progress aria-label={j.title+' 下载进度'} max={j.size} value={j.received}/>}
       <small>{j.root} · {kindName(j.kind)} {end?' · 若服务仍未识别，请核对路径或重启服务':''}</small></div>
       <div className="lai-actions">
        {stopped?icon('继续下载 '+j.name,<PlayCircleOutlined/>,()=>manage('download',{id:j.id,kind:j.kind,root:j.root})):
        !end&&icon('暂停下载 '+j.name,<PauseCircleOutlined/>,()=>manage('pauseDownload',{id:j.id}),j.state==='stopping')}
        {(stopped||end)&&icon((end?'收起已完成任务 ':'移除任务及断点文件 ')+j.name,end?<CloseOutlined/>:<DeleteOutlined/>,()=>{
          if(end||!j.received||confirm('移除这项下载及未完成的临时文件？'))void manage('clearDownload',{id:j.id})
        })}
       </div>
      </div>
    })}
   </section>}
   <div className="lai-row">
    <h4>{extra?'仓库文件':'推荐模型'}</h4>
    <input placeholder="搜索用途、模型名" aria-label="搜索可下载模型" value={query} onChange={e=>search(e.target.value)}/>
    <select aria-label="筛选下载分类" value={filter} onChange={e=>category(e.target.value)}><option value="">全部分类</option>
      {categories.map(k=><option value={k} key={k}>{kindName(k)}</option>)}
    </select>
    {extra&&icon('返回推荐模型',<RollbackOutlined/>,()=>{update(null);report('');category('');search('')})}
   </div>
   <div className="lai-row">
    <input placeholder="粘贴魔搭模型页链接或输入 作者/模型名" aria-label="魔搭模型仓库" value={repo} onChange={e=>edit(e.target.value)}
      onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();void find()}}}/>
    {icon('查询魔搭仓库中的单文件权重',<SearchOutlined/>,find,looking||!repo.trim())}
   </div>
   {looking&&<div role="status">正在获取权重清单…</div>}
   {!rows.length&&<p>没有匹配的模型，请更改搜索词或分类。</p>}
   {rows.map(o=>{
     const kind=choices[o.id]||o.kind
     const same=shelf?.rows.find(r=>r.root===root&&r.kind===kind&&r.name.toLowerCase()===o.name.toLowerCase())
     const job=jobs.find(j=>j.id===o.id)
     const path=root+(direct?'':'\\'+kind)+'\\'+o.name
     const mismatch=direct&&kind&&direct!==kind
     const blocked=!kind?'请选择分类':mismatch?'目标仅接受'+kindName(direct!):same?'已有同名文件':!root?'请连接模型目录':job?'已在任务中':''
     return <article key={o.id} className="lai-offer">
       <div><strong>{o.title}</strong> <span>{readable(o.size)}</span>
        <small>{o.hint}</small>
        {o.external&&<><small>{o.file}</small>
         <select value={kind} aria-label={'选择下载分类 '+o.name} onChange={e=>choose({...choices,[o.id]:e.target.value})}>
          <option value="">请选择文件分类</option>{categories.map(k=><option value={k} key={k}>{kindName(k)}</option>)}
         </select></>}
        <small>{kindName(kind)} · 魔搭 / {o.repo}</small>
        <small title={'SHA-256 '+o.sha}>{blocked||path}</small>
       </div>
       <div className="lai-actions">
        {icon('查看模型说明和许可 '+o.name,<ExportOutlined/>,()=>manage('modelPage',{id:o.id}))}
        {icon('下载 '+o.name,<CloudDownloadOutlined/>,()=>manage('download',{id:o.id,kind,root}),!!blocked)}
       </div>
     </article>
   })}
 </section>
}

export function ModelSettings(){
 const [mode,setMode]=useState<'library'|'download'>('library')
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
 const linked=Object.entries(shelf?.names||{}).flatMap(([kind,names])=>names.map(name=>({kind,name})))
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
   <nav className="lai-model-nav" aria-label="模型管理">
    <button type="button" aria-pressed={mode==='library'} onClick={()=>setMode('library')} title="查看已连接服务和本机权重"><DatabaseOutlined/> 已连接模型 · {linked.length}</button>
    <button type="button" aria-pressed={mode==='download'} onClick={()=>setMode('download')} title="从魔搭国内站下载模型"><CloudDownloadOutlined/> 下载新模型</button>
   </nav>
   <DownloadPanel shelf={shelf} refresh={refresh} visible={mode==='download'}/>
   {mode==='library'&&<>
   {!shelf?.online?<p>连接后可查看服务识别的模型。本机文件仍可扫描和下载。</p>:!linked.length?<p>服务已连接，尚未识别模型。请下载并核对服务使用的模型目录。</p>:
    <div className="lai-linked">{linked.map(({kind,name})=><div key={kind+':'+name}>
      <small>{kindName(kind)}</small><span>{name}</span>
      <small>{shelf.rows.some(r=>r.name===name&&r.kind===kind)?'本机已收录':'服务目录'}</small>
    </div>)}</div>}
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
   </>}
   <details><summary>生成记录与本机存储 · {records.length}</summary>
   <p>记录保留在本机用户目录，含提示词、参考和候选图。清理前请检查关联工程及旧版本。</p>
   <select aria-label="本机生成记录" onChange={e=>{const k=e.target.value;if(k)void call('get',{name:'run-'+k}).then(v=>inspect({...v,id:k})).catch(e=>tell(String(e)));else inspect(null)}}><option value="">查看记录</option>{records.map(k=><option key={k}>{k}</option>)}</select>
   {current&&<div className="lai-row"><small>{current.title} · {current.p?.positive} · {current.p?.model}</small>{icon('永久删除本机记录',<DeleteOutlined/>,()=>task(async()=>{if(await call('purge',{name:'run-'+current.id})){inspect(null);history(await call('history'))}}),busy)}</div>}
   </details>
 </div>
}
type Section='快捷键'|'软件设置'|'模型设置'
export function openSettings(page:Section='软件设置'){
 window.dispatchEvent(new CustomEvent('lx-editor-settings',{detail:page}))
}
export function SettingsItem({done}:{done:()=>void}){
 return <button role="menuitem" title="设置" onClick={()=>{done();openSettings()}}><span><SettingOutlined/>　设置</span></button>
}
function KeyboardSettings({studio}:{studio:boolean}){
 const [map,update]=useState(readKeys)
 const [capture,record]=useState(''),[search,filter]=useState(''),[message,tell]=useState('')
 function change(k:string,v:string){
   const err=conflict(map,k,v)
   if(err){tell(err);return}
   const next={...map,[k]:v}
   try{saveKeys(next);update(next);record('');tell('已保存')}catch{tell('保存失败，请检查本地存储')}
 }
 useEffect(()=>{
   if(!capture)return
   function pressed(e:KeyboardEvent){
     e.stopImmediatePropagation();e.preventDefault()
     if(e.key==='Escape'){record('');tell('');return}
     if(e.repeat||e.isComposing||['Shift','Control','Alt','Meta'].includes(e.key))return
     change(capture,keyOf(e))
   }
   window.addEventListener('keydown',pressed,true)
   return ()=>window.removeEventListener('keydown',pressed,true)
 },[capture,map])
 return <section aria-label="自定义快捷键">
  <div className="lai-row">
    <input type="search" aria-label="搜索快捷键" placeholder="搜索命令或按键" value={search} onChange={e=>filter(e.target.value)}/>
    {icon('恢复所有默认快捷键',<RollbackOutlined/>,()=>{
      if(confirm('恢复全部默认快捷键？')){saveKeys({});update({});record('');tell('已恢复默认快捷键')}
    })}
  </div>
  <p>点击按键后输入新组合，按 Esc 取消。只在支持该命令的模式中生效。文本输入保留系统快捷键。</p>
  <div role="status">{message}</div>
  {commands.filter(([group,name,key])=>(studio||group!=='图像')&&[group,name,key,map[key]].join(' ').toLowerCase().includes(search.toLowerCase()))
    .map(([group,name,key])=><div key={key} className="lai-key-row">
      <small>{group}</small><span>{name}</span>
      <button title={'修改'+name+'的快捷键'} aria-label={'修改快捷键 '+name} aria-pressed={capture===key} onClick={()=>{record(capture===key?'':key);tell('')}}>
       {capture===key?'请按下新组合…':map[key]||key}
      </button>
      {icon('恢复默认 '+name+' '+key,<RollbackOutlined/>,()=>change(key,key),!map[key]||map[key]===key)}
    </div>)}
 </section>
}
async function invoke(channel:string,...args:any[]){
 const r=await (window.api as any).invoke(channel,...args)
 if(!r.ok)throw Error(r.error||'操作未完成')
 return r.data
}
export function SoftwareSettings({studio=false,colors}:{studio?:boolean;colors?:()=>void}){
 const [project,location]=useState(''),[data,storage]=useState(''),[message,tell]=useState(''),[busy,wait]=useState(false)
 const [size,resize]=useState(boardDefaults)
 const [cover,setCover]=useState(defaultCover)
 async function run(job:()=>Promise<any>,ok=''){
   wait(true);tell('正在处理…')
   try{await job();tell(ok)}catch(e){tell(String(e))}finally{wait(false)}
 }
 const load=async()=>storage((await invoke(studio?'studio:storage':'app:getStorage')).dataDir)
 useEffect(()=>{void run(async()=>{location(await call('projectLocation'));await load()})},[])
 async function move(){
   if(studio){storage((await invoke('studio:storage',true)).dataDir);return}
   const dir=await invoke('app:chooseStorage')
   if(dir&&confirm('将管理器数据复制到 '+dir+'？校验后会切换目录，原数据保留。')){
     await invoke('app:setStorage',{dir});await load()
   }
 }
 return <section className="lai-software" aria-label="软件设置">
   <h4>默认数据位置</h4>
   <div className="lai-row"><small>{data||'正在读取'}</small>{icon('更改数据位置并迁移',<FolderOpenOutlined/>,()=>run(move),busy)}</div>
   <p>{studio?'包含最近文件列表、调色预设和本地历史版本。':'管理器数据、缓存与历史记录。'}请选择空目录，复制校验后切换，原目录保留。模型库在模型设置中单独管理。</p>
   <h4>默认项目位置</h4>
   <div className="lai-row"><small>{project}</small>
    {icon('更改默认项目位置',<FolderOpenOutlined/>,()=>run(async()=>location(await call('projectLocation',{change:true}))),busy)}
    {icon('恢复系统文档目录',<RollbackOutlined/>,()=>run(async()=>location(await call('projectLocation',{reset:true}))),busy)}
   </div>
   <p>用于管理器创建项目和编辑器打开、另存文件。已有项目和文件保留原位置。</p>
   <h4>新建画板</h4>
   <BoardSizes cover={cover} onCover={setCover} w={size[0]} h={size[1]} unit="px" resize={(w,h)=>resize([w,h])}/>
   <div className="lai-row lx-default-size">{['宽度','高度'].map((name,i)=><label key={name}>{name} <input type="number" min={1} max={16384} aria-label={'默认'+name} value={size[i]||''}
     onChange={e=>resize(i===0?[+e.target.value,size[1]]:[size[0],+e.target.value])}/></label>)}<span>px</span>
     {icon('保存新建画板默认尺寸',<SaveOutlined/>,()=>{localStorage.setItem('lx-default-board',JSON.stringify(size));localStorage.setItem('lx-default-cover',cover||'');tell('已保存默认尺寸')},size.some(v=>!Number.isInteger(v)||v<1||v>16384)||size[0]*size[1]>64000000)}
     {icon('恢复默认画板尺寸',<RollbackOutlined/>,()=>{localStorage.removeItem('lx-default-board');localStorage.removeItem('lx-default-cover');setCover(undefined);resize(boardDefaults());tell('已恢复默认尺寸')})}
   </div>
   {colors&&<><h4>颜色管理</h4><button onClick={colors} title="设置颜色空间、转换和打样方案"><SettingOutlined/> 颜色设置</button></>}
   <div role="status">{message}</div>
 </section>
}
export function SettingsHost({studio=false,colors}:{studio?:boolean;colors?:()=>void}){
 const [page,show]=useState<Section>()
 const modal=useRef<HTMLDialogElement>(null)
 useEffect(()=>{
   function launch(e:Event){show((e as CustomEvent<Section>).detail)}
   window.addEventListener('lx-editor-settings',launch)
   window.addEventListener('keydown',remapKey,true)
   return ()=>{window.removeEventListener('lx-editor-settings',launch);window.removeEventListener('keydown',remapKey,true)}
 },[])
 useEffect(()=>{if(page&&!modal.current?.open)modal.current?.showModal()},[page])
 if(!page)return null
 const close=()=>{modal.current?.close();show(undefined)}
 return createPortal(<dialog className="lai lai-settings-window" ref={modal} aria-label="设置"
   onCancel={e=>{e.preventDefault();close()}} onKeyDown={e=>e.stopPropagation()} onKeyUp={e=>e.stopPropagation()}
   onPointerDown={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()}>
   <header><h3>设置</h3>{icon('关闭设置 Esc',<CloseOutlined/>,close)}</header>
   <div className="lai-pages">
     <nav aria-label="设置分类">{(['快捷键','软件设置','模型设置'] as Section[]).map((name,i)=>
       <button key={name} aria-pressed={page===name} onClick={()=>show(name)} title={name}>
         {[<ControlOutlined/>,<SettingOutlined/>,<DatabaseOutlined/>][i]}{name}
       </button>)}</nav>
     <div key={page} className="lai-settings-content">
       {page==='快捷键'?<KeyboardSettings studio={studio}/>:page==='软件设置'?<SoftwareSettings studio={studio} colors={colors&&(()=>{close();colors()})}/>:<ModelSettings/>}
     </div>
   </div>
 </dialog>,document.body)
}
