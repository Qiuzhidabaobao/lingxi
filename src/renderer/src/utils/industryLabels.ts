// 2026-12-03 · 1.0.0 渲染端按当前项目行业取语义角色对应的标注名。
// 业务判定在主进程按 roleBindings 完成，这里只负责把「定稿 / 印刷交付」等文案
// 换成当前行业实际使用的标注名（品牌「定稿」/ 摄影「已交付」），避免界面文案与判定不一致。
import { resolveIndustry, roleLabelName, type Industry } from '@shared/industry'
import { useAppStore } from '@/store/appStore'

/** 当前项目行业（无项目时 brand）。 */
export function currentIndustry(): Industry {
  const { currentProjectId, projects } = useAppStore.getState()
  return resolveIndustry(projects.find((project) => project.id === currentProjectId)?.industry)
}

/** final 角色对应的标注名。 */
export function finalLabelName(): string {
  return roleLabelName('final', currentIndustry()) ?? '定稿'
}

/** printDelivery 角色对应的标注名。 */
export function printDeliveryLabelName(): string {
  return roleLabelName('printDelivery', currentIndustry()) ?? '印刷交付'
}

/** selected 角色对应的标注名（摄影选片）。 */
export function selectedLabelName(): string {
  return roleLabelName('selected', currentIndustry()) ?? '选片中'
}

/** 导出范围 final 的展示文案，如「定稿文件」/「已交付文件」。 */
export function finalScopeLabel(): string {
  return `${finalLabelName()}文件`
}
