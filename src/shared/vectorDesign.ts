export type VectorPoint = [number, number]
export type VectorRect = [number, number, number, number]

export type VectorProcessPaint = { model: 'rgb'; channels: [number, number, number] }
  | { model: 'cmyk'; channels: [number, number, number, number] }

export type VectorPaint = VectorProcessPaint | {
  model: 'spot'
  name: string
  tint: number
  alternate: VectorProcessPaint
}

export interface VectorTextRun {
  start: number
  end: number
  font: string
  size: number
  fill?: VectorPaint
}

export interface VectorBezierPoint { anchor: VectorPoint; left: VectorPoint; right: VectorPoint; smooth: boolean }

export type VectorTextLayout = {
  points: VectorBezierPoint[]
  closed: boolean
} & (
  { kind: 'area'; rows: number; columns: number; rowGutter: number; columnGutter: number; spacing: number } |
  { kind: 'path'; start: number; end: number }
)

export type VectorLiveEffect =
  | { type: 'round-corners'; radius: number }
  | { type: 'offset-path'; offset: number; join: 0 | 1 | 2; miterLimit: number }

export interface VectorAppearance {
  finish?:{dash?:number[];blend?:import('./paintModes').Mix;side?:import('./paintModes').Side;ramp?:{kind:'linear'|'radial';from:VectorPoint;to:VectorPoint;pitch:number;stops:{at:number;color:string;opacity:number}[]}}
  effects?: VectorLiveEffect[]
  opacity: number
  fill?: VectorPaint
  stroke?: { paint: VectorPaint; width: number; cap: 'butt' | 'round' | 'square'; join: 'miter' | 'round' | 'bevel'; miterLimit: number }
}

interface VectorNodeBase {
  groupContour?:{color:string;width:number}
  frameMask?:{generated?:boolean;kind:'clip'|'fade';angle:number;start:number;end:number;reverse:boolean}
  image?:string
  glyphMatrix?:number[]
  id: string
  parentId: string
  name: string
  visible: boolean
  locked: boolean
  order: number
  appearance: VectorAppearance
}

export type VectorNode = VectorNodeBase & (
  | { type: 'layer' | 'group' | 'compound' }
  | { type: 'path'; closed: boolean; fillRule: 'nonzero' | 'evenodd';
      points: VectorBezierPoint[]; subpaths?: {points:VectorBezierPoint[];closed:boolean}[] }
  | { type: 'text'; text: string; anchor: VectorPoint; font: string; size: number; runs?: VectorTextRun[]; layout?: VectorTextLayout }
)

export interface VectorDesign {
  precision?:import('./precision').Precision
  format: 'lingxi.vector'
  version: 1
  units: 'pt'
  coordinates: 'y-up'
  artboards: { name: string; rect: VectorRect; cover?:string }[]
  images?:Record<string,string>
  nodes: VectorNode[]
  sourceColorWarnings?: string[]
  sourceColorMode?: 'rgb' | 'cmyk'
}
