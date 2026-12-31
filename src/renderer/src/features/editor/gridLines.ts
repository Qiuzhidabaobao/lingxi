// Guide geometry lives only in the interaction overlay, never in the document.
export function gridSpacing(step:number,scale:number){
  if(!(step>0&&scale>0&&Number.isFinite(step*scale)))return 0
  let visible=step
  while(visible*scale<6)visible*=2
  return visible
}
export function gridLines(origin:number,length:number,spacing:number){
  if(!Number.isFinite(origin)||!Number.isFinite(spacing)||spacing<5||!Number.isFinite(length))return []
  const first=Math.ceil(-origin/spacing)
  return Array.from({length:Math.min(20000,Math.ceil(length/spacing)+1)},(_,i)=>({
    pos:Math.round(origin+(first+i)*spacing)+.5,major:(first+i)%5===0
  })).filter(v=>v.pos<length)
}
