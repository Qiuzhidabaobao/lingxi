// 2026-12-07 · 一键导出拆成「交付导出 / 项目包」两个 tab：项目包不受行业限制。
import { Tabs } from 'antd'
import { useAppStore } from '@/store/appStore'
import { resolveIndustry } from '@shared/industry'
import ExportPanel from './ExportPanel'
import PhotoExportPanel from '@/features/photo/PhotoExportPanel'
import ProjectPackagePanel from './ProjectPackagePanel'

export default function ExportModule({
  projectId: projectIdProp
}: {
  projectId?: string | null
}): JSX.Element {
  const storeProjectId = useAppStore((state) => state.currentProjectId)
  const projects = useAppStore((state) => state.projects)
  const projectId = projectIdProp ?? storeProjectId
  const industry = resolveIndustry(projects.find((project) => project.id === projectId)?.industry)
  return (
    <Tabs
      defaultActiveKey="delivery"
      items={[
        {
          key: 'delivery',
          label: '交付导出',
          children:
            industry === 'photo' ? (
              <PhotoExportPanel projectId={projectId} />
            ) : (
              <ExportPanel />
            )
        },
        {
          key: 'package',
          label: '项目包',
          children: <ProjectPackagePanel projectId={projectId} />
        }
      ]}
    />
  )
}
