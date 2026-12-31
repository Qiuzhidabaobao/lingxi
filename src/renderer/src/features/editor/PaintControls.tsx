import {blends,blendNames,type Side,type Mix} from '@shared/paintModes'
import {useState} from 'react'
import {BorderOuterOutlined} from '@ant-design/icons'
export function Mixing({value,change,disabled}:{value?:string;change:(v:Mix)=>void;disabled?:boolean}){
  const mix=value?.replaceAll(' ','-')
  return <label className="lx-channel">混合模式<select style={{flex:1,minWidth:0}} aria-label="图层混合模式" disabled={disabled} value={mix&&mix!=='normal'?mix:'source-over'} onChange={e=>change(e.target.value as Mix)}>
    {mix&&mix!=='normal'&&!blends.some(v=>v===mix)&&<option value={mix}>{value}</option>}
    {blends.map((v,i)=><option key={v} value={v}>{blendNames[i]}</option>)}
  </select></label>
}
export function Sides({value,change}:{value?:Side;change:(v:Side)=>void}){
  return <div className="lx-ink-pair" role="group" aria-label="描边位置">描边位置
    {(['inside','center','outside'] as const).map((s,i)=>{
      const label=['内描边','居中描边','外描边'][i]
      return <button key={s} type="button" title={label} aria-label={label} aria-pressed={(value??'center')===s} onClick={()=>change(s)}>
        <svg width="20" height="20" viewBox="0 0 22 22" fill="none" aria-hidden="true">
          <rect x={7-i*2} y={7-i*2} width={8+i*4} height={8+i*4} stroke="currentColor" strokeWidth="3.5"/>
          <rect x="5" y="5" width="12" height="12" stroke="#3bc2ac" strokeWidth="1"/>
        </svg></button>
    })}
  </div>
}
export function GroupContour({value,id,children}:{value?:{color:string;width:number};id:string;children:React.ReactNode}){
  if(!value||!Number.isFinite(value.width)||value.width<=0||!/^#[0-9a-f]{6}$/i.test(value.color))return <>{children}</>
  return <><defs><filter id={id+'rim'} x="-100%" y="-100%" width="300%" height="300%">
    <feMorphology in="SourceAlpha" operator="dilate" radius={Math.min(100,value.width)} result="outer"/>
    <feComposite in="outer" in2="SourceAlpha" operator="out" result="shell"/>
    <feFlood floodColor={value.color} result="paint"/>
    <feComposite in="paint" in2="shell" operator="in" result="rim"/>
    <feMerge><feMergeNode in="rim"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter></defs><g filter={'url(#'+id+'rim)'}>{children}</g></>
}
export function GroupEdge({apply}:{apply:(ink:string,w:number)=>void}){
  const [ink,choose]=useState('#19766e'),[w,size]=useState(6)
  return <div className="lx-ink-pair">组轮廓<input type="color" value={ink} aria-label="轮廓颜色" onChange={e=>choose(e.target.value)}/>
    <input style={{width:52}} type="number" min={0} max={100} aria-label="轮廓宽度" value={w} onChange={e=>size(Math.max(0,Math.min(100,+e.target.value)))}/>
    <button aria-label="添加组外轮廓" title="根据整组可见内容添加外轮廓" onClick={()=>apply(ink,w)}><BorderOuterOutlined/></button></div>
}
