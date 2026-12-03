// 2026-12-03 · 1.1.0 按项目行业切换一键导出：摄影走摄影交付管线，品牌保持原导出页。
import { useAppStore } from '@/store/appStore'
import { resolveIndustry } from '@shared/industry'
import ExportPanel from './ExportPanel'
import PhotoExportPanel from '@/features/photo/PhotoExportPanel'

export default function ExportModule({
  projectId: projectIdProp
}: {
  projectId?: string | null
}): JSX.Element {
  const storeProjectId = useAppStore((state) => state.currentProjectId)
  const projects = useAppStore((state) => state.projects)
  const projectId = projectIdProp ?? storeProjectId
  const industry = resolveIndustry(projects.find((project) => project.id === projectId)?.industry)
  return industry === 'photo' ? <PhotoExportPanel projectId={projectId} /> : <ExportPanel />
}
