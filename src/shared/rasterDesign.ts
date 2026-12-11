export const RASTER_BLEND_MODES = [
  'pass through', 'normal', 'dissolve', 'darken', 'multiply', 'color burn', 'linear burn', 'darker color',
  'lighten', 'screen', 'color dodge', 'linear dodge', 'lighter color', 'overlay', 'soft light', 'hard light',
  'vivid light', 'linear light', 'pin light', 'hard mix', 'difference', 'exclusion', 'subtract', 'divide',
  'hue', 'saturation', 'color', 'luminosity'
] as const

export type RasterBlendMode = (typeof RASTER_BLEND_MODES)[number]

export type RasterAdjustment =
  | { type: 'invert' }
  | { type: 'brightness/contrast'; brightness?: number; contrast?: number; meanValue?: number;
      useLegacy?: boolean; labColorOnly?: boolean; auto?: boolean }
  | { type: 'exposure'; exposure?: number; offset?: number; gamma?: number; presetKind?: number; presetFileName?: string }
  | { type: 'levels'; presetKind?: number; presetFileName?: string; channels?: {
      shadowInput: number; highlightInput: number; shadowOutput: number; highlightOutput: number; midtoneInput: number
    }[] }
  | { type: 'curves'; presetKind?: number; presetFileName?: string;
      channels?: { input: number; output: number }[][]; values?: number[][] }

export interface RasterMask {
  x: number
  y: number
  width: number
  height: number
  defaultColor: number
  enabled: boolean
  relative: boolean
  density?: number
  feather?: number
  pixels?: string
}

export interface RasterVectorMask {
  invert?: boolean
  notLink?: boolean
  disable?: boolean
  fillStartsWithAllPixels?: boolean
  density?: number
  feather?: number
  paths: {
    open: boolean
    operation?: 'exclude' | 'combine' | 'subtract' | 'intersect'
    fillRule: 'even-odd' | 'non-zero'
    knots: { linked: boolean; points: number[] }[]
  }[]
}

export interface RasterSmartFilters {
  enabled: boolean
  validAtPosition: boolean
  filters: ({
    name: string
    enabled: boolean
    opacity: number
    blendMode: RasterBlendMode
  } & (
    { type: 'average' | 'blur' | 'blur more' | 'despeckle' | 'sharpen' | 'sharpen edges' | 'sharpen more' } |
    { type: 'box blur' | 'gaussian blur' | 'median'; radius: number } |
    { type: 'motion blur'; angle: number; distance: number } |
    { type: 'surface blur' | 'dust and scratches'; radius: number; threshold: number } |
    { type: 'radial blur'; amount: number; method: 'spin' | 'zoom'; quality: 'draft' | 'good' | 'best' } |
    { type: 'smart blur'; radius: number; threshold: number; quality: 'low' | 'medium' | 'high';
      mode: 'normal' | 'edge only' | 'overlay edge' } |
    { type: 'add noise'; amount: number; distribution: 'uniform' | 'gaussian'; monochromatic: boolean; randomSeed: number } |
    { type: 'unsharp mask'; amount: number; radius: number; threshold: number }
  ))[]
}

export interface RasterLayer {
  id: string
  parentId: string
  name: string
  type: 'group' | 'pixels' | 'adjustment' | 'smart'
  visible: boolean
  opacity: number
  order: number
  blendMode?: RasterBlendMode
  clipping?: boolean
  referencePoint?: { x: number; y: number }
  bounds?: { x: number; y: number; width: number; height: number }
  pixels?: string
  mask?: RasterMask
  vectorMask?: RasterVectorMask
  adjustment?: RasterAdjustment
  smart?: { documentPart: string; transform: number[]; filters?: RasterSmartFilters; sourceName?: string }
}

export interface RasterDesign {
  format: 'lingxi.raster'
  version: 1
  pixelFormat: 'rgba8' | 'cmyka8' | 'graya8' | 'rgba16' | 'cmyka16' | 'graya16' | 'rgba32f' | 'graya32f'
  width: number
  height: number
  layers: RasterLayer[]
}
