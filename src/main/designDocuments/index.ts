export { createDesignDocumentIO, nativeDesignDocumentCodec, type DesignDocumentCodec } from './codec'
export { createDesignDocument, type DesignDocument } from './document'
export { DesignSnapshotStore, type DesignSnapshot } from './snapshots'
export {
  DesignBranchConflict,
  DesignBranchStore,
  type DesignBranch,
  type DesignSnapshotComparison
} from './branches'
export {
  checkoutDesignArchiveBranch,
  collectDesignArchive,
  forkDesignArchive,
  getDesignArchiveDocument,
  restoreDesignArchive,
  updateDesignArchive,
  type DesignArchive,
  type DesignHistory
} from './archive'
export type { NativeDesignArchiveOptions } from './codec'
export { readDesignColors, setDesignColors } from './colors'
export type { ColorPalette, ColorProfile, ColorSwatch, DesignColorData, ProcessColor, SpotColor } from '../../shared/designColors'
export { importDesignSwatches, parseDesignSwatches, type SwatchImportOptions } from './swatches'
export { convertDesignPalette, convertIccColors, type IccColorSpace, type IccConversionOptions } from './icc'
export { parseIllustratorInventory, type IllustratorInventory, type IllustratorPathPoint } from './illustrator'
export { importIllustratorEditable, readIllustratorEditable, illustratorToVector } from './illustratorImport'
export { createVectorDocument, readVectorDocument, setVectorDocument } from './vector'
export type { VectorDesign, VectorNode, VectorAppearance, VectorPaint } from '../../shared/vectorDesign'
export { decodePhotoshopEditable, importPhotoshopEditable } from './photoshopImport'
export type { RasterDesign, RasterLayer } from '../../shared/rasterDesign'
export { openAdobeForDisplay } from './displaySource'
export { DesignEditorSessions } from './editorSessions'
export { readRasterDocument } from './raster'
