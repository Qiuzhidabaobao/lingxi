// 2026-12-01 · 0.29.0 注册客户对账主进程入口。
// 各功能模块的 IPC 注册聚合器。
// 每个子代理在自己的目录 src/main/<module>/index.ts 中导出 registerXxxIpc()。
// 由 lead 在模块完成后在此统一接线（见下方 import 与调用）。
import { registerProjectsIpc } from './projects'
import { registerLabelsIpc } from './labels'
import { registerGroupsIpc } from './groups'
import { registerFilesIpc } from './files'
import { registerExternalImportIpc } from './files/externalImport'
import { registerAiIpc } from './ai'
import { registerExportIpc } from './export'
import { registerPropertiesIpc } from './properties'
import { registerGithubIpc } from './github'
import { registerQuotationIpc } from './quotation'
import { registerAccountingIpc } from './accounting'
import { registerStorageIpc } from './storage'
import { registerSettingsIpc } from './settings'
import { registerCanvasIpc } from './canvas'
import { registerBrandIpc } from './brand'

export function registerAllFeatures(): void {
  registerProjectsIpc()
  registerLabelsIpc()
  registerGroupsIpc()
  registerFilesIpc()
  registerExternalImportIpc()
  registerAiIpc()
  registerExportIpc()
  registerPropertiesIpc()
  registerGithubIpc()
  registerQuotationIpc()
  registerAccountingIpc()
  registerStorageIpc()
  registerSettingsIpc()
  registerCanvasIpc()
  registerBrandIpc()
}
