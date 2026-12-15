import { useState } from 'react'
import { CloseOutlined, CheckOutlined } from '@ant-design/icons'
import { validSize } from './model'

export type BoardMode='new'|'add'
export default function BoardDialog({mode,name,w,h,unit='px',cancel,apply,vector}:{
  mode:BoardMode;name:string;w:number;h:number;unit?:'pt'|'px'
  cancel:()=>void;apply:(name:string,w:number,h:number)=>void;vector?:(w:number,h:number)=>void
}){
  const [title,setTitle]=useState(name)
  const [size,setSize]=useState([w,h])
  const [width,height]=size
  const valid=unit==='px'?validSize(width,height):size.every(n=>n>0&&n<=16384)
  return <div className="lx-shade" onPointerDown={e=>{if(e.currentTarget===e.target)cancel()}}>
    <form className="lx-dialog" role="dialog" onSubmit={e=>{e.preventDefault();if(valid)apply(title.trim()||name,width,height)}}>
      <button type="button" className="lx-close" title="关闭" onClick={cancel}><CloseOutlined/></button>
      <h3>{mode==='add'?'新建画板':'新建文档'}</h3>
      <input aria-label="名称" value={title} maxLength={200} onChange={e=>setTitle(e.target.value)}/>
      <div className="lx-row">{[[1080,1920],[1080,1080],[1920,1080]].map(([x,y])=>
        <button type="button" key={x+'x'+y} onClick={()=>setSize([x,y])}>{x}×{y}</button>)}</div>
      <div className="lx-row">{['宽','高'].map((s,i)=><label key={s}>{s} <input aria-label={'画板'+s} type="number"
        autoFocus={i===0} onFocus={e=>e.target.select()} min={unit==='pt'?0:1} step={unit==='pt'?'any':1} max={16384} value={size[i]||''}
        onChange={e=>setSize(size.map((n,j)=>i===j?+e.target.value:n))}/> {unit}</label>)}</div>
      {!valid&&<small role="alert">{unit==='px'?'边长需为 1 至 16384 的整数，总像素不超过 5000 万。':'边长需大于 0 且不超过 16384 pt。'}</small>}
      <button type="submit" className="primary" disabled={!valid}><CheckOutlined/> 创建画板</button>
      {vector&&<button type="button" disabled={!valid} onClick={()=>vector(width,height)}>创建矢量稿</button>}
    </form>
  </div>
}
