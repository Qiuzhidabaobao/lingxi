export type Guide={axis:'x'|'y';at:number}
export type Precision={
  unit:'pt'|'mm'|'cm'|'px'
  rulers:boolean
  guides:boolean
  locked:boolean
  snap:boolean
  grid:boolean
  step:number
  layout:boolean
  columns:number
  gutter:number
  margin:number
  lines:Guide[]
}

export function validPrecision(value:unknown):value is Precision{
  if(!value||typeof value!=='object'||Array.isArray(value))return false
  const p=value as Precision
  const range=(n:number,min=0,max=100000)=>Number.isFinite(n)&&n>=min&&n<=max
  return ['pt','mm','cm','px'].includes(p.unit)&&
    [p.rulers,p.guides,p.locked,p.snap,p.grid,p.layout].every(flag=>typeof flag==='boolean')&&
    range(p.step,.01)&&range(p.gutter)&&range(p.margin)&&Number.isInteger(p.columns)&&range(p.columns,1,64)&&
    Array.isArray(p.lines)&&p.lines.length<=512&&p.lines.every(g=>g&&(g.axis==='x'||g.axis==='y')&&range(g.at,-1e6,1e6))
}
