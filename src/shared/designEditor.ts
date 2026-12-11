import type { DesignColorData } from './designColors'
import type { RasterAdjustment, RasterBlendMode, RasterDesign, RasterMask, RasterSmartFilters, RasterVectorMask } from './rasterDesign'
import type { VectorDesign, VectorNode, VectorLiveEffect, VectorPaint, VectorTextLayout, VectorTextRun } from './vectorDesign'

export type EditorEdit =
  | { type: 'text'; id: string; text: string; runs?: VectorTextRun[] }
  | { type: 'path'; id: string; points: Extract<VectorNode, { type: 'path' }>['points']; closed?: boolean }
  | { type: 'text-layout'; id: string; layout: VectorTextLayout }
  | { type: 'fill'; id: string; paint?: VectorPaint }
  | { type: 'live-effects'; id: string; effects: VectorLiveEffect[] }
  | { type: 'adjustment'; id: string; value: RasterAdjustment }
  | { type: 'mask'; id: string; properties: Partial<Pick<RasterMask, 'x' | 'y' | 'enabled' | 'density' | 'feather'>> }
  | { type: 'vector-mask'; id: string; value: RasterVectorMask }
  | { type: 'smart-filters'; id: string; value: RasterSmartFilters }
  | { type: 'blend'; id: string; mode: RasterBlendMode }
  | { type: 'layer';  id: string; name?: string; visible?: boolean; opacity?: number; order?: number; x?: number; y?: number }

export type EditorResource = 'pixels' | 'mask'

export interface EditorSessionView {
  sessionId: string
  revision: number
  document: VectorDesign | RasterDesign
  colors?: DesignColorData
  sourceColorWarnings?: string[]
}
