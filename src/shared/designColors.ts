export type ProcessColor =
  | { model: 'rgb'; channels: [number, number, number]; profileId?: string }
  | { model: 'cmyk'; channels: [number, number, number, number]; profileId?: string }
  | { model: 'lab'; channels: [number, number, number] }

export interface SpotColor {
  model: 'spot'
  /** Preserve the original library and swatch identity for future separation/output. */
  library: { provider: string; name: string; version?: string }
  code: string
  tint?: number
  /** Embedded appearance for offline preview. Values come from the imported swatch. */
  alternate: ProcessColor
}

export interface ColorSwatch {
  id: string
  name: string
  color: ProcessColor | SpotColor
}

export interface ColorPalette {
  id: string
  name: string
  swatches: ColorSwatch[]
}

export interface ColorProfile {
  id: string
  name: string
  model: 'rgb' | 'cmyk'
}

export interface DesignColorData {
  version: 1
  palettes: ColorPalette[]
  profiles: ColorProfile[]
  workingProfileIds?: { rgb?: string; cmyk?: string }
}
