// 各功能模块的 IPC 注册聚合器。
// 每个子代理在自己的目录 src/main/<module>/index.ts 中导出 registerXxxIpc()。
// 由 lead 在模块完成后在此统一接线（见下方 import 与调用）。
import { registerProjectsIpc } from './projects'
import { registerLabelsIpc } from './labels'
import { registerFilesIpc } from './files'
import { registerAiIpc } from './ai'
import { registerExportIpc } from './export'
import { registerPropertiesIpc } from './properties'
import { registerGithubIpc } from './github'
import { registerQuotationIpc } from './quotation'
import { registerStorageIpc } from './storage'

export function registerAllFeatures(): void {
  registerProjectsIpc()
  registerLabelsIpc()
  registerFilesIpc()
  registerAiIpc()
  registerExportIpc()
  registerPropertiesIpc()
  registerGithubIpc()
  registerQuotationIpc()
  registerStorageIpc()
}
