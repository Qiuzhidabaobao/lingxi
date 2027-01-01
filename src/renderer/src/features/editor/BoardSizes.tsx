import {CoverHint} from './CoverOverlay'
import {useState} from 'react'
import {categories,type Category,presetsFor,nativeSize,maxCount,type Preset} from './boardPresets'

export function Orientation({w,h,swap}:{w:number;h:number;swap:()=>void}){
  const valid=w>0&&h>0&&Number.isFinite(w+h)
  const width=valid?Math.max(2,18*Math.min(1,w/h)):18
  const height=valid?Math.max(2,18*Math.min(1,h/w)):18
  const orientation=!valid?'尺寸无效':w===h?'正方形':w>h?'横版':'竖版'
  const hint='交换宽高 · 当前'+orientation+(valid&&w!==h?'，切换为'+(w>h?'竖版':'横版'):'')
  return <button type="button" className="lx-orientation" title={hint} aria-label={hint}
      disabled={!valid||w===h} onClick={swap}>
      <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
        <rect x={12-width/2} y={12-height/2} width={width} height={height} rx="1"
          fill="currentColor" fillOpacity=".16" stroke="currentColor" strokeWidth="1.5"/>
      </svg>
    </button>
}

export function BoardSizes({w,h,unit,resize,select,swap,cover,onCover}:{
  cover?:string;onCover?:(cover?:string)=>void
  w:number;h:number;unit:'px'|'pt';resize:(w:number,h:number,cover?:string)=>void
  select?:(p:Preset)=>void;swap?:()=>void
}){
  const [category,filter]=useState<Category>(cover?'平台封面':'常用')
  const presets=presetsFor(category)
  const [choice,choose]=useState('')
  const matches=(p:Preset)=>{
    if(p.cover!==cover)return false
    const [x,y]=nativeSize(p,unit)
    return Math.abs(x-w)<.001&&Math.abs(y-h)<.001
  }
  const current=presets.find(p=>p.key===choice&&matches(p))??presets.find(matches)
  return <><div className="lx-board-categories" role="group" aria-label="预设分类">
    {categories.map(c=><button key={c} type="button" aria-pressed={category===c}
      title={'筛选'+c+'预设'} onClick={()=>filter(c)}>{c}</button>)}
  </div>
  <div className="lx-board-sizes">
    <select aria-label="画板预设" title="选择画板预设" value={current?.key??''} onChange={e=>{
      const p=presets.find(item=>item.key===e.target.value)
      if(p){choose(p.key);onCover?.(p.cover);if(select)select(p);else resize(...nativeSize(p,unit),p.cover)}
    }}>
      <option value="" disabled>{category==='常用'?'自定义尺寸':'选择'+category+'尺寸'}</option>
      {presets.map(p=><option key={p.key} value={p.key}>
        {p.name}　{p.w} × {p.h} {p.unit}{p.category==='打印'&&p.unit==='px'?' · 300 ppi':''}
      </option>)}
    </select>
    <Orientation w={w} h={h} swap={swap??(()=>resize(h,w,cover))}/>
  </div>
  {cover&&<CoverHint id={cover} w={w} h={h}/>}</>
}

export function BoardCount({count,change}:{count:number;change:(n:number)=>void}){
  return <label className="lx-board-count">画板数量
    <input type="number" aria-label="画板数量" min={1} max={maxCount} step={1}
      value={count||''} onChange={e=>change(+e.target.value)}/>
    <small>{count>1?'自动编号并排列':'1 – '+maxCount+' 个'}</small>
  </label>
}
