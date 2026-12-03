// 2026-12-03 · 1.0.0 标注语义角色解析（主进程唯一入口）。
// 业务判定只认角色（final / printDelivery / selected），标注名由行业 profile 绑定，
// 品牌版「定稿」与摄影版「已交付」都能正确触发定稿导出，互不串味。
import {
  protectedLabelNames as configProtectedLabelNames,
  resolveIndustry,
  roleLabelName,
  type Industry
} from '@shared/industry'
import type { LabelRole, Project, ProjectFile } from '@shared/types'
import { store } from '@/store'

/** 取项目行业；项目不存在 / 未设置时按 brand 解析。 */
export function projectIndustry(projectId: string | undefined | null): Industry {
  if (!projectId) return 'brand'
  const project = store.data.projects.find((item) => item.id === projectId)
  return resolveIndustry(project?.industry)
}

/** 文件所属项目的行业。 */
export function fileIndustry(file: Pick<ProjectFile, 'projectId'>): Industry {
  return projectIndustry(file.projectId)
}

/** 角色 → 标注 id（按当前 db 的标注名匹配）；未绑定或标注被删时返回 null。 */
export function roleLabelId(role: LabelRole, industry: Industry): string | null {
  const name = roleLabelName(role, industry)
  if (!name) return null
  return store.data.labels.find((label) => label.name === name)?.id ?? null
}

/** 角色 → 标注 id 数组（正常只有一个；兼容历史上同名重复的坏数据）。 */
export function roleLabelIds(role: LabelRole, industry: Industry): string[] {
  const name = roleLabelName(role, industry)
  if (!name) return []
  return store.data.labels.filter((label) => label.name === name).map((label) => label.id)
}

/** 文件是否带有某语义角色的标注。 */
export function hasRoleLabel(
  file: Pick<ProjectFile, 'labelIds' | 'projectId'>,
  role: LabelRole,
  industry: Industry = fileIndustry(file)
): boolean {
  const ids = roleLabelIds(role, industry)
  return ids.some((id) => file.labelIds.includes(id))
}

/** 某项目/行业下所有 final 标注 id（扫描 / 统计批量用）。 */
export function finalLabelIds(industry: Industry): Set<string> {
  return new Set(roleLabelIds('final', industry))
}

/** 受保护标注名（所有行业 final / printDelivery 并集），供标注模块禁止改名 / 删除。 */
export function protectedLabelNames(): Set<string> {
  return configProtectedLabelNames()
}

/**
 * 重算所有文件的 isFinal 标记：按各自项目行业解析 final 角色。
 * 标注改名 / 删除 / 项目切换行业后调用。
 */
export function recomputeAllFinalFlags(): void {
  const industries = new Map<string, Industry>()
  for (const project of store.data.projects) {
    industries.set(project.id, resolveIndustry(project.industry))
  }
  for (const file of store.data.files) {
    const industry = industries.get(file.projectId) ?? 'brand'
    file.isFinal = hasRoleLabel(file, 'final', industry)
  }
}

/** 项目对象 → 行业（渲染 / IPC 复用）。 */
export function industryOfProject(project: Pick<Project, 'industry'> | undefined): Industry {
  return resolveIndustry(project?.industry)
}
