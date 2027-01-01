import type {Box,Point,Sheet} from './model'
import type {VectorDesign} from '@shared/vectorDesign'

import {validCount} from './boardPresets'

export function seriesName(name:string,count:number,index:number){
  if(count===1)return name
  const numbered=/^画板 (\d+)$/.exec(name)
  return numbered?'画板 '+(Number(numbered[1])+index):name+' '+(index+1)
}

export function boardSeries(first:Sheet,count:number){
  if(!validCount(count))throw Error('画板数量无效')
  if(count===1)return [first]
  return Array.from({length:count},(_,i)=>({...structuredClone(first),name:seriesName(first.name,count,i)}))
}

export type Grid={rows:number;columns:number;gapX:number;gapY:number;vertical:boolean}
export function defaultGrid(n:number):Grid{
  const columns=Math.ceil(Math.sqrt(n))
  return {columns,rows:Math.ceil(n/columns),gapX:64,gapY:64,vertical:false}
}
export function extent(boxes:Box[]):Box{
  let x=Infinity,y=Infinity,right=-Infinity,bottom=-Infinity
  for(const b of boxes){
    x=Math.min(x,b.x);y=Math.min(y,b.y)
    right=Math.max(right,b.x+b.w);bottom=Math.max(bottom,b.y+b.h)
  }
  return {x,y,w:right-x,h:bottom-y}
}

// A track takes the largest board in it. Keep the layout's top-left in document space.
export function arrange(sizes:Pick<Box,'w'|'h'>[],grid:Grid,origin:Point={x:0,y:0}):Box[]{
  const {rows,columns,gapX,gapY,vertical}=grid
  if(!Number.isInteger(rows)||!Number.isInteger(columns)||rows<1||columns<1||rows*columns<sizes.length||
     ![gapX,gapY].every(v=>Number.isFinite(v)&&v>=0))throw new Error('画板排列参数无效')
  const widths:number[]=[],heights:number[]=[]
  const tracks=sizes.map(({w,h},i)=>{
    const col=vertical?Math.floor(i/rows):i%columns,row=vertical?i%rows:Math.floor(i/columns)
    widths[col]=Math.max(widths[col]??0,w)
    heights[row]=Math.max(heights[row]??0,h)
    return {col,row,w,h}
  })
  function offsets(lengths:number[],start:number,gap:number){
    return lengths.map(length=>{const pos=start;start+=length+gap;return pos})
  }
  const xs=offsets(widths,origin.x,gapX),ys=offsets(heights,origin.y,gapY)
  return tracks.map(({col,row,w,h})=>({x:xs[col],y:ys[row],w,h}))
}

export function sheetBoxes(boards:Sheet[]):Box[]{
  const fallback=boards.some(b=>!b.origin)?arrange(boards,defaultGrid(boards.length)):[]
  return boards.map(({w,h,origin},i)=>({w,h,x:origin?.x??fallback[i].x,y:origin?.y??fallback[i].y}))
}
export function atPositions(boards:Sheet[],boxes:Point[]){
  return boards.map((b,i)=>({...b,origin:{x:boxes[i].x,y:boxes[i].y}}))
}

export function vectorBoxes(doc:VectorDesign):Box[]{
  return doc.artboards.map(({rect:[x,y,right,bottom]})=>({x,y:-y,w:right-x,h:y-bottom}))
}

// AI documents store paths and text in global coordinates. Assign each leaf once,
// before moving any boards. A group travels as a unit, including hidden/locked art.
export function owners(doc:VectorDesign,boxes:Box[]){
  const byId=new Map(doc.nodes.map(i=>[i.id,i]))
  const groups=new Map<string,{ids:string[];bounds:Box}>()
  for(const node of doc.nodes){
    if(node.type!=='text'&&node.type!=='path')continue
    const coords=node.type==='path'?node.points:node.layout?.points??[]
    const points=coords.map(p=>({x:p.anchor[0],y:-p.anchor[1],w:0,h:0}))
    if(node.type==='text')points.push({x:node.anchor[0],y:-node.anchor[1],w:0,h:0})
    if(!points.length)continue
    let root=node.id,parent=byId.get(node.parentId)
    while(parent&&(parent.type==='group'||parent.type==='compound')){
      root=parent.id;parent=byId.get(parent.parentId)
    }
    const bounds=extent(points),group=groups.get(root)
    if(group){group.ids.push(node.id);group.bounds=extent([group.bounds,bounds])}
    else groups.set(root,{ids:[node.id],bounds})
  }
  const result=new Map<string,number>()
  for(const {bounds:b,ids} of groups.values()){
    let best=0,owner=-1
    for(const [i,r] of boxes.entries()){
      const overlap=(a:number,size:number,x:number,w:number)=>size===0?Number(a>=x&&a<=x+w):Math.max(0,Math.min(a+size,x+w)-Math.max(a,x))
      const area=overlap(b.x,b.w,r.x,r.w)*overlap(b.y,b.h,r.y,r.h)
      if(area>best){best=area;owner=i}
    }
    if(owner>=0)for(const id of ids)result.set(id,owner)
  }
  return result
}
