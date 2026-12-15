import { useEffect, useRef, useState } from 'react'
import { StopOutlined } from '@ant-design/icons'
import { clamp } from './model'

function rgb(hex: string) {
  return [1,3,5].map(i => parseInt(hex.slice(i,i+2),16) || 0)
}
const hex = (channels: number[]) => '#' + channels.map(c=>clamp(Math.round(c),0,255).toString(16).padStart(2,'0')).join('')
function hsv(h: number, s: number, v: number) {
  return [5,3,1].map(n => {
    const k = (n+h*6)%6
    return 255*v*(1-s*Math.max(0,Math.min(k,4-k,1)))
  })
}
const colors = [1,.74,.49].flatMap(v=>Array.from({length:16},(_,i)=>hex(hsv(i/16,.83,v))))
  .concat(Array.from({length:16},(_,i)=>hex([i*17,i*17,i*17])))

export function ColorPanel({ value, pick }: { value: string; pick: (value:string)=>void }) {
  const [mode, setMode] = useState('RGB')
  const [draft, setDraft] = useState('')
  const area = useRef<HTMLCanvasElement>(null)
  useEffect(()=>{ setDraft(value==='none' ? '' : value.slice(1)) },[value])
  useEffect(()=>{
    const c = area.current!
    const ctx = c.getContext('2d')!
    const pixels = ctx.createImageData(c.width,c.height)
    for (let y=0;y<c.height;y++) for (let x=0;x<c.width;x++) {
      const v = y/(c.height-1)
      pixels.data.set([...hsv(x/c.width,Math.min(1,v*2),Math.min(1,2-2*v)),255],4*(y*c.width+x))
    }
    ctx.putImageData(pixels,0,0)
  },[])
  const channels = rgb(value)
  const max = Math.max(...channels)
  const values = mode==='RGB' ? channels : [...channels.map(n=>max ? Math.round((1-n/max)*100) : 0), Math.round((1-max/255)*100)]
  function set(index: number, number: number) {
    const next = [...values]
    next[index] = number
    pick(hex(mode==='RGB' ? next : next.slice(0,3).map(n=>255*(1-n/100)*(1-next[3]/100))))
  }
  return <>
    <div className="lx-color-head">
      <button title="无色" onClick={()=>pick('none')}><StopOutlined/></button>
      {['#000000','#ffffff'].map(c=><button key={c} title={c} style={{background:c}} onClick={()=>pick(c)}/>)}
      <select value={mode} onChange={e=>setMode(e.target.value)} title="颜色数值模式（CMYK 为近似值）"><option>RGB</option><option>CMYK</option></select>
      <label># <input aria-label="十六进制颜色" maxLength={7} value={draft}
        onChange={e=>{const v=e.target.value.replace('#','');setDraft(v);if (/^[a-f0-9]{6}$/i.test(v)) pick('#'+v)}}
        onBlur={()=>setDraft(value==='none'?'':value.slice(1))}
        onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur()}} /></label>
    </div>
    <canvas ref={area} width={512} height={162} className="lx-spectrum" title="单击或拖动取色"
      onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);sample(e)}}
      onPointerMove={e=>{if(e.buttons===1)sample(e)}}/>
    {values.map((n,i)=><label className="lx-channel" key={mode[i]}>{mode[i]}
      <input type="range" min={0} max={mode==='RGB'?255:100} value={n} onChange={e=>set(i,+e.target.value)}/>
      <input type="number" value={n} min={0} max={mode==='RGB'?255:100} onChange={e=>set(i,clamp(+e.target.value,0,mode==='RGB'?255:100))}/>
    </label>)}
    <div className="lx-swatches">{colors.map(c=><button key={c} title={c} aria-label={c}
      style={{ background:c }} onClick={()=>pick(c)}/>)}</div>
  </>
  function sample(e: React.PointerEvent<HTMLCanvasElement>) {
    const c=e.currentTarget, b=c.getBoundingClientRect()
    pick(hex(Array.from(c.getContext('2d')!.getImageData(clamp((e.clientX-b.left)*c.width/b.width,0,c.width-1),
      clamp((e.clientY-b.top)*c.height/b.height,0,c.height-1),1,1).data.slice(0,3))))
  }
}
