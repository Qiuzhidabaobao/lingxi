import {useRef,useState} from 'react'
import {categories,nativeSize,sizeTiles,presetsFor,presets as allPresets,type Category,type Preset} from './boardPresets'
import {coverGuide} from './coverGuide'
import {CoverHint} from './CoverOverlay'
import './presetGallery.css'

function SizeIcon({preset:p}:{preset?:Preset}){
  const w=p?Math.max(6,Math.min(50,42*p.w/p.h)):34
  const h=p?Math.max(6,Math.min(42,50*p.h/p.w)):42
  const x=30-w/2,y=25-h/2
  const mobile=p?.category==='手机'||p?.name==='平板'
  const web=p?.category==='网页'&&!mobile
  const video=p?.name==='横版演示'
  const paper=!p||p.category==='打印'||p.category==='常用'&&!video
  const guide=coverGuide(p?.cover,w,h)
  const fold=Math.min(7,w/3,h/3)
  return <svg aria-hidden="true" width="60" height="50" viewBox="0 0 60 50" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" strokeLinecap="round" fill="none">
    {paper?<path d={`M${x+3} ${y}h${w-fold-3}l${fold} ${fold}v${h-fold-3}q0 3 -3 3H${x+3}q-3 0 -3 -3V${y+3}q0 -3 3 -3Z`}/>:
      <rect x={x} y={y} width={w} height={h} rx={mobile?3:1.8}/>}
    {!p?<g transform="translate(30 27) rotate(-45)">
      <rect x="-3" y="-11" width="6" height="22" rx="1"/>
      <path d="M-3-7h3m-3 4h2m-2 4h3m-3 4h2M-3-3h-6l-3 3 3 3h6m6-6h7v6H3M7-3v6"/>
    </g>:mobile?<path d={`M27 ${y+2}h6M27 ${y+h-2.8}h6`}/>:
    web?<g strokeWidth="1.1">
      <path d={`M${x} ${y+5}h${w}M${x+3} ${y+2.5}h3M23 27.5h14`}/>
      <circle cx="30" cy="27.5" r="7"/><ellipse cx="30" cy="27.5" rx="3.2" ry="7"/>
      <path d="M24.4 23.5h11.2m-11.2 8h11.2"/>
    </g>:video?<g><path d="M26 17.5v10l9-5zM10 34h5m5 0h30"/><circle cx="17.5" cy="34" r="1.5"/></g>:
    guide?<rect x={x+w*guide.left} y={y+h*guide.top} width={w*(1-guide.left-guide.right)} height={h*(1-guide.top-guide.bottom)} strokeWidth="1" strokeDasharray="3 3"/>:
    p.category==='电商设计'&&h>32&&w<21?<path d={`M${x} ${y+9}h${w}M${x} ${y+19}h${w}M${x} ${y+29}h${w}`}/>:
    p.category==='电商设计'&&h>20?<g><circle cx="35" cy="20" r="2"/><path d="m20 31 7-8 6 6 3-3 4 5"/></g>:null}
  </svg>
}

export function PresetGallery({w,h,unit,cover,changeCover,select,custom}:{
  w:number;h:number;unit:'px'|'pt';cover?:string;changeCover:(id:string)=>void;select:(p:Preset)=>void;custom:()=>void
}){
  const [category,filter]=useState<Category>(cover?'平台封面':'常用')
  const [choice,choose]=useState<string>()
  const list=useRef<HTMLDivElement>(null)
  const matches=(p:Preset)=>{
    const [x,y]=nativeSize(p,unit)
    const same=Math.abs(x-w)<.001&&Math.abs(y-h)<.001
    const rotated=p.key===choice&&Math.abs(x-h)<.001&&Math.abs(y-w)<.001
    return p.cover===cover&&(same||rotated)
  }
  const presets=presetsFor(category)
  const active=choice===''?undefined:presets.find(p=>p.key===choice&&matches(p))??presets.find(matches)??allPresets.find(matches)
  const tiles=sizeTiles(category)
  function tile(group?:typeof tiles[number]){
    const p=group?.items.find(item=>item.cover===cover)??group?.items[0]
    const name=group?.label??'自定义大小'
    const size=p?p.w+' × '+p.h+' '+(p.unit==='px'?'像素':p.unit):'宽 × 高'
    const title=(group&&group.items.length>1?group.items.map(item=>item.name).join(' / '):name)+'　'+size
    return <button key={p?.key??'custom'} className="lx-preset-tile" type="button" title={title} aria-label={title}
      aria-pressed={group?!!active&&group.items.includes(active):!active} onClick={()=>{
        choose(p?.key??'')
        if(p)select(p)
        else custom()
      }}>
      <SizeIcon preset={p}/><span>{name}</span><small>{size}</small>
    </button>
  }
  return <div className="lx-preset-gallery">
    <div className="lx-preset-tabs" role="group" aria-label="预设分类">
      {categories.map(c=><button key={c} type="button" aria-pressed={category===c} title={'筛选'+c+'预设'}
        onClick={()=>{filter(c);list.current?.scrollTo(0,0)}}>{c}</button>)}
    </div>
    <div className="lx-preset-scroll" ref={list} aria-label="画板预设" role="region">
      <div className="lx-preset-grid" data-category={category}>{tiles.map(tile)}{tile()}</div>
      {category==='平台封面'&&cover&&<CoverHint id={cover} w={w} h={h} change={changeCover}/>}
    </div>
  </div>
}
