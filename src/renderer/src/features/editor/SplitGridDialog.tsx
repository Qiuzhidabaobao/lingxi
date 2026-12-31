import {useState} from 'react'
import {createPortal} from 'react-dom'
import {TableOutlined,CloseOutlined,CheckOutlined} from '@ant-design/icons'
import {dimensions,type Rectangle,type GridSpec} from './splitGrid'
import './drawing.css'

export function SplitGrid({rect,apply,unit}:{rect:Rectangle;apply:(s:GridSpec)=>void;unit:'pt'|'px'}){
  const [spec,set]=useState<GridSpec>(),[error,fail]=useState(''),[preview,show]=useState(true)
  const close=()=>{fail('');set(undefined)}
  const s=spec??{rows:2,cols:2,gx:0,gy:0,w:rect.w,h:rect.h,guides:false}
  const {w,h,ok}=dimensions(s)
  const put=(p:Partial<GridSpec>)=>{set({...s,...p});fail('')}
  const field=(label:string,value:number,change:(v:number)=>void,int=false)=><label>{label}
    <input type="number" aria-label={label} value={Number.isFinite(value)?+value.toFixed(5):0} min={int?1:0} max={int?100:1e6} step={int?1:'any'} onChange={e=>change(+e.target.value)}/></label>
  return <>
    <button type="button" title="拆分为网格 · 矩形路径" aria-label="拆分为网格" onClick={()=>set(s)}><TableOutlined/></button>
    {spec&&createPortal(<div className="lx-workdrop" onPointerDown={e=>e.stopPropagation()} onKeyDown={e=>{e.stopPropagation();if(e.key==='Escape')close()}}>
      <form noValidate role="dialog" aria-modal="true" aria-label="拆分为网格" className="lx-split" onSubmit={e=>{
        e.preventDefault();if(!ok)return
        try{apply(s);close()}catch(err){fail((err as Error).message)}
      }}>
        <header>拆分为网格 · {unit}<button type="button" aria-label="取消" title="取消 Esc" onClick={close}><CloseOutlined/></button></header>
        <div className="lx-cellform">
          <section><b>行</b>{field('行数',s.rows,rows=>put({rows}),true)}
            {field('行高',h,v=>put({h:v*s.rows+s.gy*(s.rows-1)}))}
            {field('行间距',s.gy,gy=>put({gy}))}{field('总高度',s.h,h=>put({h}))}</section>
          <section><b>列</b>{field('列数',s.cols,cols=>put({cols}),true)}
            {field('列宽',w,v=>put({w:v*s.cols+s.gx*(s.cols-1)}))}
            {field('列间距',s.gx,gx=>put({gx}))}{field('总宽度',s.w,w=>put({w}))}</section>
        </div>
        {preview&&ok&&<svg viewBox={'0 0 '+s.w+' '+s.h} width="100%" height="152" aria-label="网格拆分预览">
          {Array.from({length:s.rows*s.cols},(_,i)=><rect key={i} x={i%s.cols*(w+s.gx)} y={Math.floor(i/s.cols)*(h+s.gy)} width={w} height={h} stroke="#0e756c" fill="#d1f1eb" strokeWidth="1" vectorEffect="non-scaling-stroke"/>)}
        </svg>}
        <small>{error||(!ok?'请检查尺寸与间距，支持 2 至 2500 格':s.rows*s.cols+' 个独立矩形 · 保留填色与描边')}</small>
        <footer><label><input type="checkbox" checked={preview} onChange={e=>show(e.target.checked)}/>预览</label>
          <label title={rect.angle?'旋转矩形无法添加轴向参考线':'沿单元格边缘添加参考线'}><input type="checkbox" checked={s.guides} disabled={!!rect.angle} onChange={e=>put({guides:e.target.checked})}/>添加参考线</label>
          <button type="submit" className="accept" title="拆分并替换矩形 Enter" aria-label="确认拆分" disabled={!ok}><CheckOutlined/></button></footer>
      </form>
    </div>,document.body)}
  </>
}
