// 2026-12-03 · 1.0.0 接入摄影（场次 / 选片包）与自动更新模块。
// 各功能模块的 IPC 注册聚合器。
// 每个子代理在自己的目录 src/main/<module>/index.ts 中导出 registerXxxIpc()。
// 由 lead 在模块完成后在此统一接线（见下方 import 与调用）。
import { registerProjectsIpc } from './projects'
import { registerLabelsIpc } from './labels'
import { registerGroupsIpc } from './groups'
import { registerFilesIpc } from './files'
import { registerDesignEditorIpc } from './designDocuments/editorIpc'
import { registerRawOpenIpc } from './files/rawOpen'
import { registerExternalImportIpc } from './files/externalImport'
import { registerAiIpc } from './ai/ipc'
import { registerExportIpc } from './export'
import { registerPhotoExportIpc } from './photoExport'
import { registerProjectPackageIpc } from './projectPackage'
import { registerPropertiesIpc } from './properties'
import { registerGithubIpc } from './github'
import { registerQuotationIpc } from './quotation'
import { registerAccountingIpc } from './accounting'
import { registerStorageIpc } from './storage'
import { registerSettingsIpc } from './settings'
import { registerCanvasIpc } from './canvas'
import { registerBrandIpc } from './brand'
import { registerPhotoIpc } from './photo'
import { registerPickIpc } from './pick'
import { registerUpdateIpc } from './update'
import { registerMcpIpc } from './mcp'

export function registerAllFeatures(): void {
  registerProjectsIpc()
  registerLabelsIpc()
  registerGroupsIpc()
  registerFilesIpc()
  registerDesignEditorIpc()
  registerRawOpenIpc()
  registerExternalImportIpc()
  registerAiIpc()
  registerExportIpc()
  registerPhotoExportIpc()
  registerProjectPackageIpc()
  registerPropertiesIpc()
  registerGithubIpc()
  registerQuotationIpc()
  registerAccountingIpc()
  registerStorageIpc()
  registerSettingsIpc()
  registerCanvasIpc()
  registerBrandIpc()
  registerPhotoIpc()
  registerPickIpc()
  registerUpdateIpc()
  registerMcpIpc()
}
