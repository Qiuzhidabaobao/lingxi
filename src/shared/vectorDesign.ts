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
  effects?: VectorLiveEffect[]
  opacity: number
  fill?: VectorPaint
  stroke?: { paint: VectorPaint; width: number; cap: 'butt' | 'round' | 'square'; join: 'miter' | 'round' | 'bevel'; miterLimit: number }
}

interface VectorNodeBase {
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
      points: VectorBezierPoint[] }
  | { type: 'text'; text: string; anchor: VectorPoint; font: string; size: number; runs?: VectorTextRun[]; layout?: VectorTextLayout }
)

export interface VectorDesign {
  format: 'lingxi.vector'
  version: 1
  units: 'pt'
  coordinates: 'y-up'
  artboards: { name: string; rect: VectorRect }[]
  nodes: VectorNode[]
  sourceColorWarnings?: string[]
  sourceColorMode?: 'rgb' | 'cmyk'
}
