import type { EditorSessionView } from '@shared/designEditor'
import { isEditableSource } from '@shared/designDocuments'
import SourceEditor from './SourceEditor'
import { useEffect, useRef, useState } from 'react'
import { api } from '@/api'
import FileVersions from './FileVersions'
import type { ProjectFile, FileVersion } from '@shared/types'
import { photoUrl, photoMime } from '@shared/photoSource'
import { supported,empty,type ArtFile } from './model'
import {SettingsHost,SettingsItem} from './ModelSettings'
import {boardSeries} from './boardLayout'
import {boardDefaults,keyLabel} from './editorKeys'
import BoardDialog from './BoardDialog'
import {PlusOutlined,FolderOpenOutlined,ArrowLeftOutlined,FileImageOutlined} from '@ant-design/icons'
import Editor, { type Material } from './Editor'

export default function DesktopEditor({ projectId, project, file, exit }: {
  projectId: string|null; project: string; file?: ProjectFile; exit:()=>void
}) {
  const direct = file && isEditableSource(file.ext) ? file : undefined
  const [source,setSource] = useState<{name:string;session:EditorSessionView;entry?:ProjectFile}>()
  const [pending,setPending] = useState(!!direct)
  const [error,setError] = useState('')
  const ticket = useRef(0)
  const currentId = useRef('')
  async function loadSource(entry?:ProjectFile,version?:FileVersion) {
    const request = ++ticket.current
    setPending(true)
    setError('')
    try {
      const result = entry ? await api.designEditor.open(entry.id,version?.id).then(r => ({
        ...r, data:r.data && {entry,name:entry.name+(version?' · V'+version.versionNo:''),session:r.data}
      })) : await api.designEditor.choose(projectId??undefined)
      if(!result.ok) throw new Error(result.error || '打开源稿失败')
      const next = result.data
      if(!next)return
      if(request!==ticket.current) {
        void api.designEditor.close(next.session.sessionId)
        return
      }
      if(currentId.current)void api.designEditor.close(currentId.current)
      currentId.current = next.session.sessionId
      setSource(next)
    } catch(e) {
      if(request===ticket.current)setError(e instanceof Error?e.message:'打开源稿失败')
    } finally {
      if(request===ticket.current)setPending(false)
    }
  }
  useEffect(()=>{
    const timer=direct ? setTimeout(()=>void loadSource(direct),0) : undefined
    return ()=>{
      clearTimeout(timer)
      ticket.current++
      if(currentId.current)void api.designEditor.close(currentId.current)
      currentId.current=''
    }
  },[direct])
  const [materials,setMaterials]=useState<Material[]>([])
  const [owner,setOwner]=useState('')
  useEffect(()=>{
    if(!projectId || direct)return
    let cancelled=false
    void api.files.list({projectId}).then(r=>{
      if(cancelled || !r.ok || !r.data)return
      setMaterials(r.data.filter(i=>!i.offline && supported(i.ext)).map(i=>({
        fileId:i.id,name:i.name,url:photoUrl(i),thumb:async()=>(await api.files.thumbSmall(i.id,160)).data?.dataUrl
      })))
    })
    void api.properties.get(projectId).then(r=>{if(!cancelled && r.ok)setOwner(r.data?.leader??'')})
    return ()=>{cancelled=true}
  },[projectId])
  const [picture,pick]=useState<Material>()
  const [,refreshKeys]=useState(0)
  useEffect(()=>{
    const refresh=()=>refreshKeys(n=>n+1)
    window.addEventListener('lx-keys-changed',refresh)
    return ()=>window.removeEventListener('lx-keys-changed',refresh)
  },[])
  const [help,menu]=useState(false)
  const [creating,create]=useState(false)
  const [sheet,start]=useState<ArtFile>()
  const initial=file&&!direct?{fileId:file.id,name:file.name,url:photoUrl(file)}:picture
  const welcome=!file&&!source&&!initial&&!sheet
  useEffect(()=>{
    if(!welcome||error||pending||creating)return
    const key=(e:KeyboardEvent)=>{
      if(e.ctrlKey&&e.code==='KeyN'){e.preventDefault();create(true)}
      if(e.ctrlKey&&e.code==='KeyO'){e.preventDefault();void loadSource()}
      if(e.key==='Escape')exit()
    }
    window.addEventListener('keydown',key)
    return ()=>window.removeEventListener('keydown',key)
  },[welcome,error,pending,creating,exit])
  const choose=()=>{if(!pending)void loadSource()}
  return <>
    <SettingsHost/>
    {source ? <SourceEditor aiProject={projectId??undefined} key={source.session.sessionId} initial={source.session} name={source.name}
      open={choose} exit={exit} project={project}
      versions={source.entry ? guard=><FileVersions key={source.entry!.id} id={source.entry!.id}
        open={version=>guard(()=>void loadSource(source.entry,version))}/> : undefined} blocked={pending||!!error}/> : direct ? <main className="lx"/> :
      welcome?<main className="lx lx-quick-home">
        <header className="lx-top"><button title="返回管理器 Esc" aria-label="返回管理器" onClick={exit}><ArrowLeftOutlined/></button>快速编辑<nav><div className="lx-menu"><button aria-expanded={help} onClick={()=>menu(!help)}>帮助</button>{help&&<div role="menu" className="lx-dropdown"><SettingsItem done={()=>menu(false)}/></div>}</div></nav></header>
        <section className="lai" aria-label="快速编辑欢迎页" style={{width:'min(660px,85vw)',margin:'auto',padding:'30px'}}>
          <h2>{project||'快速编辑'}</h2>
          <div className="lai-row">
            <button className="lai-primary" onClick={()=>create(true)} title={'新建画板 '+keyLabel('Ctrl+N')} aria-keyshortcuts={keyLabel('Ctrl+N').replace('Ctrl','Control')}><PlusOutlined/> 新建画板</button>
            <button title={'打开源稿 '+keyLabel('Ctrl+O')} aria-keyshortcuts={keyLabel('Ctrl+O').replace('Ctrl','Control')} onClick={choose}><FolderOpenOutlined/> 打开源稿</button>
          </div>
          {!!materials.length&&<><h4>项目图片</h4><div className="lai-list">{materials.map(m=><button key={m.fileId} title={m.name} onClick={()=>pick(m)}><FileImageOutlined/><span>{m.name}</span></button>)}</div></>}
        </section>
        {creating&&<BoardDialog mode="new" name="未命名画板" w={boardDefaults()[0]} h={boardDefaults()[1]} cancel={()=>create(false)}
          apply={(name,w,h,count,cover)=>{create(false);start({boards:boardSeries({...empty(w,h,name),cover},count),active:0})}}/>}
      </main>:<Editor aiProject={projectId??undefined} initialSheet={sheet} openSource={choose}
        versions={(id,open)=><FileVersions key={id} id={id} open={version=>{
          const asset=materials.find(m=>m.fileId===id)??initial
          if(!asset || asset.fileId!==id)return
          if(!version){open(asset);return}
          open({...asset,name:'V'+version.versionNo+' '+asset.name,read:async()=>{
            const r=await api.designEditor.image(id,version.id)
            if(!r.ok||!r.data)throw new Error(r.error||'读取版本失败')
            return new Blob([new Uint8Array(r.data)],{type:photoMime(asset.name.slice(asset.name.lastIndexOf('.')))||''})
          }})
        }}/>}
        project={project} owner={owner} materials={materials} exit={exit}
    initial={initial}
    minimize={()=>void api.artboard.window('minimize')}
    maximize={()=>void api.artboard.window('maximize')}
    save={async(name,format,blob)=>{
      const result=await api.artboard.save(name,format,new Uint8Array(await blob.arrayBuffer()))
      if(!result.ok)throw new Error(result.error||'保存失败')
      return !!result.data
    }}/>}
    {(pending||error)&&<div className="lx lx-source-modal"><div className="lx-shade"><div className="lx-dialog" role="dialog">
      <h3>{pending?'正在读取源稿…':'无法打开源稿'}</h3>
      <p>{pending?'正在本地读取图层、文字和路径…':error}</p>
      {!pending&&<button onClick={choose}>选择其他源稿</button>}
      <button onClick={()=>{ticket.current++;setError('');setPending(false);if(direct&&!source)exit()}}>{pending?'取消':'返回'}</button>
    </div></div></div>}
  </>
}
