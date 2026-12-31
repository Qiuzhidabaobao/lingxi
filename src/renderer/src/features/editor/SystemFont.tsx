import {useEffect,useState,useRef} from 'react'
import {DownOutlined,SwapOutlined} from '@ant-design/icons'
import './inspector.css'

import {localFamilies} from './machineFonts'
type Family=Awaited<ReturnType<typeof localFamilies>>[number]
const norm=(s:string)=>s.toLowerCase().replace(/^[a-z]{6}\+/,'').replace(/[-_\s]/g,'')
export const familyNames=()=>localFamilies().then(rows=>rows.map(f=>f.name))
export function SystemFont({value,preview,apply,sample}:{value?:string;preview:(font?:string)=>void;apply:(font:string)=>void;sample?:string}){
  const [rows,load]=useState<Family[]>([]),[open,toggle]=useState(false),[query,search]=useState(''),[error,fail]=useState('')
  const [hover,show]=useState('')
  const current=useRef(preview);current.current=preview
  useEffect(()=>{let done=false
    localFamilies().then(v=>{if(!done)load(v)}).catch(e=>{if(!done)fail(e.message)})
    return ()=>{done=true;current.current()}
  },[])
  useEffect(()=>{if(!open)return
    let stopped=false
    localFamilies(true).then(list=>{if(!stopped){load(list);fail('')}}).catch(e=>{if(!stopped){load([]);fail(e.message)}})
    return ()=>{stopped=true}
  },[open])
  const key=norm(value||'')
  const resolved=rows.find(f=>[f.name,...f.aliases].some(a=>norm(a)===key))??
    rows.find(f=>[f.name,...f.aliases].some(a=>norm(a)===key.replace(/(regular|bold|italic|bolditalic|mt|psmt)$/,'')))
  const label=error||(!rows.length?'读取本机字体…':resolved?.name??(value?'缺失字体 · '+value:'选择字体'))
  const change=(name='')=>{show(name);preview(name||undefined)}
  const close=()=>{change();toggle(false);search('')}
  return <div className="lx-installed" onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))close()}} onKeyDown={e=>{
    e.stopPropagation();if(e.key==='Escape')close()
  }}>
    <button type="button" aria-label="选择系统字体" aria-expanded={open} title={label} onClick={()=>open?close():toggle(true)}><span>{label}</span><DownOutlined/></button>
    {open&&<section><input autoFocus placeholder="搜索已安装字体" aria-label="搜索字体" value={query} onChange={e=>search(e.target.value)}/>
      <div className="lx-font-preview" style={{fontFamily:hover||resolved?.name}}>{sample?.slice(0,40)||'字形预览 Aa 123'}</div>
      <div className="lx-font-list" onMouseLeave={()=>change()}>{rows.filter(f=>[f.name,...f.aliases].some(n=>norm(n).includes(norm(query)))).map(f=>
        <button type="button" key={f.name} title={f.name} aria-pressed={resolved===f} onMouseEnter={()=>change(f.name)} onFocus={()=>change(f.name)}
          onClick={()=>{close();apply(f.name)}}><span>{f.name}</span><b style={{fontFamily:f.name}}>字 Aa</b></button>)}</div>
    </section>}
  </div>
}
export function InkPair({fill,stroke,swap}:{fill:string;stroke:string;swap:()=>void}){
  return <div className="lx-inkpair"><i style={{backgroundColor:fill==='none'?'transparent':fill}}/>填充
    <button title="交换填充和描边 · Shift+X" aria-label="交换填充和描边" aria-keyshortcuts="Shift+X" onClick={swap}><SwapOutlined/></button>
    描边<i style={{border:'3px solid '+(stroke==='none'?'transparent':stroke)}}/></div>
}
