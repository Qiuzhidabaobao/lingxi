import type { DesignColorData } from './designColors'
import type { RasterAdjustment, RasterBlendMode, RasterDesign, RasterMask, RasterSmartFilters, RasterVectorMask } from './rasterDesign'
import type { VectorBezierPoint, VectorPoint, VectorDesign, VectorNode, VectorLiveEffect, VectorPaint, VectorTextLayout, VectorTextRun } from './vectorDesign'

export type EditorEdit =
  | {type:'ai-pixels';id:string;aiRun:string;name:string;data:Uint8Array;x:number;y:number;w:number;h:number}
  | {type:'ai-detach';id:string}
  | {type:'exchange';id:string}
  | {type:'project-art';precision?:VectorDesign['precision'];id:'';nodes:VectorNode[];artboards:VectorDesign['artboards'];images:Record<string,string>}
  | {type:'layout';id:'';board:number;boxes:{cover?:string|null;x:number;y:number;w:number;h:number;dx:number;dy:number}[];owners:number[]}
  | {type:'artboard';id:'';board:number;add:boolean;count?:number;cover?:string;name:string;x:number;y:number;w:number;h:number}
  | { type:'clipboard';id:'';ids:string[];cut:boolean }
  | { type:'paste';id:'';inPlace:boolean;relativeTo?:string;behind?:boolean }
  | { type:'group';id:'';ids:string[] }
  | { type:'ungroup';id:string }
  | { type:'arrange';id:string;front:boolean }
  | { type:'matrix';id:string;matrix:number[] }
  | { type:'selection-copy';mask?:import('./rasterDesign').RasterVectorMask;matrix?:number[];id:string;rect:number[] }
  | { type:'batch';id:'';edits:EditorEdit[] }
  | { type:'draw';id:'';board:number;name:string;rgb:number[];width:number;closed:boolean;points:VectorBezierPoint[] }
  | { type:'duplicate';id:string;dx?:number;dy?:number }
  | { type:'lock'; id:string;locked:boolean }
  | { type: 'font'; id:string; font:string }
  | { type: 'insert'; font?:string; id:''; kind:'rect'|'ellipse'|'text'; board:number;at?:VectorPoint;rgb?:number[];text?:string }
  | { type:'transform'; id:string; degrees:number; sx:number; sy:number }
  | { type:'stroke'; id:string; width:number; rgb?:number[] }
  | { type: 'delete'; id:string }
  | { type: 'text-size'; id: string; size: number }
  | { type: 'swap'; id: string; sibling: string }
  | { type: 'move'; id: string; dx: number; dy: number }
  | { type: 'text'; id: string; text: string; runs?: VectorTextRun[] }
  | { type: 'path'; id: string; points: Extract<VectorNode, { type: 'path' }>['points']; subpaths?:Extract<VectorNode,{type:'path'}>['subpaths']; closed?: boolean }
  | { type: 'text-layout'; id: string; layout: VectorTextLayout }
  | { type: 'fill'; id: string; paint?: VectorPaint }
  | { type: 'live-effects'; id: string; effects: VectorLiveEffect[] }
  | { type: 'adjustment'; id: string; value: RasterAdjustment }
  | { type: 'mask'; id: string; properties: Partial<Pick<RasterMask, 'x' | 'y' | 'enabled' | 'density' | 'feather'>> }
  | { type: 'vector-mask'; id: string; value: RasterVectorMask }
  | { type: 'smart-filters'; id: string; value: RasterSmartFilters }
  | { type: 'blend'; id: string; mode: RasterBlendMode }
  | { type: 'layer'; blendMode?:import('./rasterDesign').RasterBlendMode;  id: string; name?: string; visible?: boolean; opacity?: number; order?: number; x?: number; y?: number }

export type EditorResource = 'pixels' | 'mask'

/** Sent once when opening. Never copied into undo entries or a saved working document. */
export type SourcePreview =
  | { kind: 'pdf'; bytes: Uint8Array; thumbnail?: string }
  | { kind: 'composite'; bytes: Uint8Array }
  | { kind: 'thumbnail'; url: string }

export interface EditorSessionView {
  preview?: SourcePreview
  previewOnly?: boolean
  compatibility?: string[]
  sessionId: string
  revision: number
  canUndo?: boolean
  canRedo?: boolean
  document: VectorDesign | RasterDesign
  colors?: DesignColorData
  sourceColorWarnings?: string[]
}
