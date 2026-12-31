import {gridLines} from './gridLines'
export function ReferenceGrid({left,top,width,height,spacing}:{left:number;top:number;width:number;height:number;spacing:number}){
  const xs=gridLines(left,width,spacing),ys=gridLines(top,height,spacing)
  return <g aria-hidden="true" data-reference-grid="" pointerEvents="none" fill="none" shapeRendering="crispEdges">
    {[false,true].map(major=><path key={String(major)} fill="none" style={{fill:'none',pointerEvents:'none'}} stroke="#4189ac" strokeOpacity={major?.52:.26} strokeWidth={1}
      d={xs.filter(p=>p.major===major).map(p=>'M'+p.pos+' 0V'+height).join(' ')+
      ys.filter(p=>p.major===major).map(p=>'M0 '+p.pos+'H'+width).join(' ')}/>)}
  </g>
}
