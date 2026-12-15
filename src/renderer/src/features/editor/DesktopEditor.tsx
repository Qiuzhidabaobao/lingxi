import type { EditorSessionView } from '@shared/designEditor'
import { isEditableSource } from '@shared/designDocuments'
import SourceEditor from './SourceEditor'
import { useEffect, useRef, useState } from 'react'
import { api } from '@/api'
import FileVersions from './FileVersions'
import type { ProjectFile, FileVersion } from '@shared/types'
import { photoUrl, photoMime } from '@shared/photoSource'
import { supported } from './model'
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
  const initial=file&&!direct?{fileId:file.id,name:file.name,url:photoUrl(file)}:undefined
  const choose=()=>{if(!pending)void loadSource()}
  return <>
    {source ? <SourceEditor key={source.session.sessionId} initial={source.session} name={source.name}
      open={choose} exit={exit} project={project}
      versions={source.entry ? guard=><FileVersions key={source.entry!.id} id={source.entry!.id}
        open={version=>guard(()=>void loadSource(source.entry,version))}/> : undefined} blocked={pending||!!error}/> : direct ? <main className="lx"/> :
      <Editor openSource={choose}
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
      if(blob.size>180*1024*1024)throw new Error('文件超过 180 MB，请减少图片素材')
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
