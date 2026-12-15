import {useState} from 'react'
import {arrange,defaultGrid,extent,type Grid} from './boardLayout'
import type {Box} from './model'

export default function ArrangeDialog({boxes,unit,apply,cancel,initial}:{
  boxes:Box[];unit:'pt'|'px';apply:(next:Box[],grid:Grid)=>void;cancel:()=>void;initial?:Grid
}){
  const n=boxes.length
  const [grid,set]=useState(()=>initial&&initial.columns*initial.rows>=n?initial:defaultGrid(n))
  const {rows,columns,gapX,gapY,vertical}=grid
  const valid=rows>=1&&columns>=1&&rows<=n&&columns<=n&&rows*columns>=n&&[rows,columns].every(Number.isInteger)&&
    [gapX,gapY].every(v=>v>=0&&v<=16384&&Number.isFinite(v)&&(unit==='pt'||Number.isInteger(v)))
  const next=valid?arrange(boxes,grid,extent(boxes)):[]
  const area=valid?extent(next):null
  function count(row:boolean,v:number){
    const other=Math.ceil(n/Math.max(1,v))
    set({...grid,rows:row?v:other,columns:row?other:v})
  }
  return <div className="lx-shade" onPointerDown={e=>{if(e.target===e.currentTarget)cancel()}}>
    <form className="lx-dialog lx-arrange" role="dialog" aria-label="自动排布画板" onSubmit={e=>{e.preventDefault();if(valid)apply(next,grid)}}>
      <h3>自动排布画板　<small>共 {n} 块</small></h3>
      <div className="lx-grid-preview">
        {area&&<svg viewBox={`${area.x} ${area.y} ${area.w} ${area.h}`}>
          {next.map((b,i)=><g key={i}>
            <rect x={b.x} y={b.y} width={b.w} height={b.h} stroke="#0b2129" vectorEffect="non-scaling-stroke" fill={i===0?'#8bded7':'#c2d5d9'}/>
            <text x={b.x+b.w/2} y={b.y+b.h/2} fontSize={Math.min(b.w,b.h)*.29} textAnchor="middle" dominantBaseline="central">{i+1}</text>
          </g>)}
        </svg>}
      </div>
      <div className="lx-row"><label>顺序　<select value={vertical?'column':'row'} onChange={e=>set({...grid,vertical:e.target.value==='column'})}>
        <option value="row">按行排列</option><option value="column">按列排列</option></select></label>
        <button type="button" onClick={()=>set(defaultGrid(n))}>自动匹配</button></div>
      <div className="lx-arrange-fields">
        <label>行数<input aria-label="行数" type="number" min="1" max={n} required value={rows||''} onChange={e=>count(true,+e.target.value)}/></label>
        <label>列数<input aria-label="列数" type="number" min="1" max={n} required value={columns||''} onChange={e=>count(false,+e.target.value)}/></label>
        {(['gapX','gapY'] as const).map((k,i)=><label key={k}>{i?'垂直':'水平'}间距<input aria-label={i?'垂直间距':'水平间距'} type="number"
          step={unit==='px'?1:'any'} min="0" max="16384" required value={Number.isFinite(grid[k])?grid[k]:''}
          onChange={e=>set({...grid,[k]:e.target.valueAsNumber})}/></label>)}
      </div>
      <small>间距单位为 {unit}，画板与内容一起移动。</small>
      <div className="lx-row"><button type="button" onClick={cancel}>取消</button>
        <button type="submit" className="primary" disabled={!valid}>应用排布</button></div>
    </form>
  </div>
}
