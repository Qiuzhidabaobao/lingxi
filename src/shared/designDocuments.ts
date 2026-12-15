export const DESIGN_DOCUMENT_FORMAT = 'lingxi.design-document'

export const DESIGN_DOCUMENT_EXTENSIONS = {
  vector: '.lxvt',
  raster: '.lxpx'
} as const

export type DesignDocumentKind = keyof typeof DESIGN_DOCUMENT_EXTENSIONS

export interface DesignDocumentPart {
  /** Stable logical name such as document, layer/outline or asset/photo. */
  key: string
  sha256: string
  size: number
}

export interface DesignDocumentManifest {
  format: typeof DESIGN_DOCUMENT_FORMAT
  version: 1
  kind: DesignDocumentKind
  documentId: string
  /** Version of the editor-owned payload schema, independent of the container. */
  schemaVersion: number
  parts: DesignDocumentPart[]
}

export const ADOBE_DESIGN_EXTENSIONS: readonly string[] = ['.ai', '.psd', '.psb']
export const EDITABLE_SOURCES = [...ADOBE_DESIGN_EXTENSIONS, ...Object.values(DESIGN_DOCUMENT_EXTENSIONS)]
export const isEditableSource = (ext: string) => EDITABLE_SOURCES.includes(ext.toLowerCase())
