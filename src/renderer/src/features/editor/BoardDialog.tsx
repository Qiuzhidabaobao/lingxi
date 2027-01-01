import {BoardCount,BoardSizes,Orientation} from './BoardSizes'
import {PresetGallery} from './PresetGallery'
import {defaultCover} from './editorKeys'
import {validCount,nativeSize,type Preset} from './boardPresets'
import { useId, useRef, useState } from 'react'
import { CloseOutlined, CheckOutlined } from '@ant-design/icons'
import { validSize } from './model'

export type BoardMode='new'|'add'
export default function BoardDialog({mode,initialCover,name,w,h,unit='px',cancel,apply,vector}:{
  mode:BoardMode;initialCover?:string;name:string;w:number;h:number;unit?:'pt'|'px'
  cancel:()=>void;apply:(name:string,w:number,h:number,count:number,cover?:string)=>void;vector?:(w:number,h:number,count:number,name:string,cover?:string)=>void
}){
  const [cover,setCover]=useState(()=>mode==='new'?defaultCover():initialCover)
  const nameId=useId()
  const widthField=useRef<HTMLInputElement>(null)
  const [count,setCount]=useState(1)
  const [title,setTitle]=useState(name)
  const [size,setSize]=useState([w,h])
  const [width,height]=size
  const selectPreset=(p:Preset)=>{setCover(p.cover);setSize(nativeSize(p,unit))}
  const swap=()=>setSize([height,width])
  const valid=validCount(count)&&(unit==='px'?validSize(width,height):size.every(n=>n>0&&Number.isFinite(n)))
  return <div className="lx-shade" onPointerDown={e=>{if(e.currentTarget===e.target)cancel()}}>
    <form className={'lx-dialog lx-board-dialog'+(mode==='new'?' lx-preset-dialog':'')} role="dialog" onSubmit={e=>{e.preventDefault();if(valid)apply(title.trim()||name,width,height,count,cover)}}>
      <button type="button" className="lx-close" aria-label="关闭" title="关闭" onClick={cancel}><CloseOutlined/></button>
      <h3>{mode==='add'?'新建画板':'新建文档'}</h3>
      {mode==='new'&&<PresetGallery w={width} h={height} unit={unit} cover={cover} changeCover={setCover} select={selectPreset}
        custom={()=>{setCover(undefined);widthField.current?.focus();widthField.current?.select()}}/>}
      <div className="lx-preset-settings">
      {mode==='new'&&<label htmlFor={nameId}>文档名称</label>}
      <input id={nameId} aria-label="名称" value={title} maxLength={200} onChange={e=>setTitle(e.target.value)}/>
      {mode==='new'?<div className="lx-preset-format"><span>画板尺寸</span><Orientation w={width} h={height} swap={swap}/></div>:<BoardSizes cover={cover} onCover={setCover} w={width} h={height} unit={unit} resize={(w,h)=>setSize([w,h])}/>}
      <small>{unit==='px'?'毫米按 96 ppi 换算为像素':'毫米按 72 pt / 英寸换算'}</small>
      <div className="lx-row">{['宽','高'].map((s,i)=><label key={s}>{s} <input aria-label={'画板'+s} type="number"
        ref={i===0?widthField:undefined} autoFocus={i===0} onFocus={e=>e.target.select()} min={unit==='pt'?0:1} step={unit==='pt'?'any':1} value={size[i]||''}
        onChange={e=>setSize(size.map((n,j)=>i===j?+e.target.value:n))}/> {unit}</label>)}</div>
      <BoardCount count={count} change={setCount}/>
      <div className="lx-preset-actions">
      {!validCount(count)&&<small role="alert">请输入 1 到 100 之间的整数。</small>}
      {validCount(count)&&!valid&&<small role="alert">请输入有效的正数，像素尺寸须为整数。</small>}
      <button type="submit" className="primary" disabled={!valid}><CheckOutlined/> 创建画板</button>
      {vector&&<button type="button" disabled={!valid} onClick={()=>vector(width,height,count,title.trim()||name,cover)}>创建矢量稿</button>}
      </div>
      </div>
    </form>
  </div>
}
