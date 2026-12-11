// 2026-12-07 · 一键导出拆成「交付导出 / 项目包」两个 tab：项目包不受行业限制。
import { Tabs } from 'antd'
import { useState } from 'react'
import { useAppStore } from '@/store/appStore'
import { resolveIndustry } from '@shared/industry'
import ExportPanel from './ExportPanel'
import PhotoExportPanel from '@/features/photo/PhotoExportPanel'
import ProjectPackagePanel from './ProjectPackagePanel'
import DeliveryHistoryPanel from './DeliveryHistoryPanel'

export default function ExportModule({
  projectId: projectIdProp
}: {
  projectId?: string | null
}): JSX.Element {
  const storeProjectId = useAppStore((state) => state.currentProjectId)
  const projects = useAppStore((state) => state.projects)
  const projectId = projectIdProp ?? storeProjectId
  const industry = resolveIndustry(projects.find((project) => project.id === projectId)?.industry)
  const [activeTab, setActiveTab] = useState('delivery')
  const showHistory = industry !== 'photo' && !!projectId
  return (
    <Tabs
      activeKey={activeTab === 'history' && !showHistory ? 'delivery' : activeTab}
      onChange={setActiveTab}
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
        ...(showHistory ? [{
          key: 'history',
          label: '交付记录',
          children: activeTab === 'history' && <DeliveryHistoryPanel key={projectId} projectId={projectId} />
        }] : []),
        {
          key: 'package',
          label: '项目包',
          children: <ProjectPackagePanel projectId={projectId} />
        }
      ]}
    />
  )
}
