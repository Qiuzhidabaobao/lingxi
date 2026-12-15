import { useEffect, useState } from 'react'
import type { FileVersion } from '@shared/types'
import { api } from '@/api'

export default function FileVersions({id, open, studio}: { studio?:boolean; id:string; open:(v?:FileVersion)=>void }) {
  const [items,setItems]=useState<FileVersion[]>([])
  const [note,setNote]=useState('')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [refresh,setRefresh]=useState(0)
  useEffect(()=>{
    let disposed=false
    setBusy(true)
    setError('')
    void api.files.listVersions(id).then(r=>{
      if(disposed)return
      if(!r.ok)throw new Error(r.error)
      setItems((r.data||[]).filter(v=>v.fileId===id))
    }).catch(e=>{if(!disposed)setError(String(e))}).finally(()=>{if(!disposed)setBusy(false)})
    return ()=>{disposed=true}
  },[id,refresh])
  async function save(){
    setBusy(true)
    try{
      const r=await api.files.createVersion(id,note.trim())
      if(!r.ok)throw new Error(r.error)
      setNote('')
      setRefresh(n=>n+1)
    }catch(e){setError(String(e));setBusy(false)}
  }
  return <div className="lx-stack lx-versions">
    <div className="lx-row"><button onClick={()=>open()}>打开当前文件</button>
      <button disabled={busy} onClick={()=>setRefresh(n=>n+1)}>刷新</button></div>
    <small>快照只保存磁盘上的文件，不含尚未保存的修改。打开历史版本不会覆盖原件。</small>
    <input disabled={busy} placeholder="版本备注（可选）" value={note} onChange={e=>setNote(e.target.value)}/>
    <button disabled={busy} onClick={()=>void save()}>{studio?'创建本地快照':'为项目文件创建快照'}</button>
    {error&&<span role="alert">{error}</span>}
    {!items.length&&!error&&<small>{busy?'读取中…':'该文件尚无历史版本'}</small>}
    {items.map(v=><button key={v.id} onClick={()=>open(v)} title="打开此版本的副本">
      {studio?(v.id.startsWith('project-')?'项目 ':'本地 '):''}V{v.versionNo}　{new Date(v.createdAt).toLocaleString('zh-CN')}
      <small>{v.note||'无备注'}　·　{(v.size/1024/1024).toFixed(2)} MB</small>
    </button>)}
  </div>
}
